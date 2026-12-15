/**
 * Server-side publishing-queue data function (spec 286 slice 1 Part 2).
 *
 * The queue-list read logic moved here verbatim from
 * `app/api/tenant/[subdomain]/publishing/queue/route.ts` so server
 * components can load the data directly instead of looping back
 * through the worker's own public host (Cloudflare 522 — the
 * loopback self-fetch `serverApiFetch` performed). The API route
 * delegates to the data function below, so the route and the pages
 * can never drift apart.
 *
 * The route keeps the query-string validation: the INVALID_QUERY
 * body carries the zod `details`, which the data function cannot
 * reproduce through the ApiError ladder — the validated query is
 * passed down instead.
 */
import {
  canAccessTenant,
  ListQueueItemsResponseSchema,
  type DatabaseClient,
  type Database,
  type QueueItemStatus,
  type SessionPayload,
} from '@fbuploadpro/contracts';
import { getRouteSupabase, isLegacyClient } from '@/lib/route-auth';
import { logServerError } from '@/lib/server-analytics';
import { resolveWorkspaceIdFromSession } from '@/lib/server/workspace-resolver';
import {
  unifiedQueueRowToPostFormat,
  unifiedQueueStatusToWire,
  wireQueueStatusToUnified,
} from '@/lib/server/facebook-wire';
import { httpError, requireSession } from '@/lib/server/tenant-session';
import type { ListQueueItemsResponse } from '@/lib/api/schemas/queue';
import type { SupabaseClient } from '@supabase/supabase-js';

interface QueueListRow {
  id: string;
  destination_id: string;
  slot_id: string | null;
  media_item_id: string | null;
  kind: string | null;
  platform_format: string | null;
  link_url: string | null;
  // Null for publisher-driven (Facebook) queued posts: no stored time.
  scheduled_time: string | null;
  caption: string | null;
  first_comment: string | null;
  status: string;
  retry_count: number | string | null;
  max_retries: number | string | null;
  external_post_id: string | null;
  external_comment_id: string | null;
  published_at: string | null;
  created_at: string;
  updated_at: string;
  media_name?: string | null;
  media_type?: string | null;
  media_thumbnail_url?: string | null;
  media_url?: string | null;
  media_aspect_ratio?: string | null;
  media_duration_seconds?: number | string | null;
  /**
   * The queue row's OWN media_url (post-owned bytes), distinct
   * from the joined library url above: for a post-owned row
   * (media_item_id NULL) the join yields nothing, and this is the
   * only media the row has. Legacy branch selects it as
   * `queue_media_url`; the Supabase branch maps its `media_url`
   * column onto it at the call site.
   */
  queue_media_url?: string | null;
  /**
   * Spec 323: ordered photo count for carousel items, counted
   * from queue_item_media (legacy branch: SQL subquery; Supabase
   * branch: one bounded follow-up query for the page's carousel
   * items). Absent for other kinds — mediaCount derives 1/0.
   */
  carousel_media_count?: number | string | null;
}

interface QueueListSupabaseRow extends Omit<QueueListRow, 'media_name' | 'media_type' | 'media_thumbnail_url' | 'media_url' | 'media_aspect_ratio' | 'media_duration_seconds'> {
  /** The queue row's own media_url column (post-owned rows). */
  media_url: string | null;
  media: {
    name: string;
    media_type: string;
    thumbnail_url: string | null;
    url: string;
    aspect_ratio: string | null;
    duration_seconds: number | null;
  } | null;
}

/**
 * Display name for a post-owned queue row's media: the row has no
 * library row to name it, so the public URL's basename is the name
 * ('' when the URL carries none).
 */
function basenameFromMediaUrl(url: string): string {
  const path = url.split('?')[0].split('#')[0];
  const last = path.split('/').pop() ?? '';
  if (!last) return '';
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

function mapQueueRow(
  row: QueueListRow,
  userId: string,
  media: QueueListRow | QueueListSupabaseRow['media']
) {
  const mediaRecord = media as QueueListSupabaseRow['media'];
  const flat = row as QueueListRow;
  const mediaName = mediaRecord ? mediaRecord.name : flat.media_name;
  const mediaType = mediaRecord ? mediaRecord.media_type : flat.media_type;
  const mediaThumb = mediaRecord ? mediaRecord.thumbnail_url : flat.media_thumbnail_url;
  const mediaUrl = mediaRecord ? mediaRecord.url : flat.media_url;
  const mediaAspect = mediaRecord ? mediaRecord.aspect_ratio : flat.media_aspect_ratio;
  const mediaDuration = mediaRecord ? mediaRecord.duration_seconds : flat.media_duration_seconds;

  // Post-owned rows (media_item_id NULL) have no joined media, so
  // the joined name is empty — but the row itself carries its
  // bytes' URL. Fall back to it (mirroring the media_url fallback
  // in toUnifiedQueueItemView, destination-queue lib) so the queue
  // UI shows a thumbnail/name instead of nothing; without this
  // the list returned media: undefined for every new Facebook
  // media post. A text post has no media_url either, so it still
  // returns no media, as before.
  const fallbackMedia =
    !mediaName && flat.queue_media_url
      ? {
          name: basenameFromMediaUrl(flat.queue_media_url),
          mediaType: row.kind === 'video' ? 'video' : 'image',
          thumbnailUrl: null,
          url: flat.queue_media_url,
          aspectRatio: 'unknown',
          durationSeconds: null,
        }
      : undefined;

  return {
    id: row.id,
    userId,
    pageId: row.destination_id,
    slotId: row.slot_id ?? null,
    mediaId: row.media_item_id ?? null,
    postFormat: unifiedQueueRowToPostFormat(row.kind, row.platform_format),
    mediaCount:
      row.kind === 'carousel'
        ? Number(row.carousel_media_count ?? 0)
        : mediaName || fallbackMedia || row.media_item_id || flat.queue_media_url
          ? 1
          : 0,
    linkUrl: row.link_url ?? null,
    scheduledTime: row.scheduled_time ? new Date(row.scheduled_time).toISOString() : null,
    caption: row.caption ?? '',
    firstComment: row.first_comment ?? null,
    status: unifiedQueueStatusToWire(row.status),
    retryCount: Number(row.retry_count ?? 0),
    maxRetries: Number(row.max_retries ?? 3),
    fbPostId: row.external_post_id ?? null,
    fbCommentId: row.external_comment_id ?? null,
    publishedAt: row.published_at ? new Date(row.published_at).toISOString() : null,
    createdAt: new Date(row.created_at as string).toISOString(),
    updatedAt: new Date(row.updated_at as string).toISOString(),
    media: mediaName
      ? {
          name: mediaName,
          mediaType: mediaType ?? 'image',
          thumbnailUrl: mediaThumb ?? null,
          url: mediaUrl ?? '',
          aspectRatio: mediaAspect ?? 'unknown',
          durationSeconds: mediaDuration != null ? Number(mediaDuration) : null,
        }
      : fallbackMedia,
  };
}

interface StatusCounts {
  queuedCount: number;
  publishedCount: number;
  failedCount: number;
  skippedCount: number;
  cancelledCount: number;
  publishingCount: number;
}

const EMPTY_COUNTS: StatusCounts = {
  queuedCount: 0,
  publishedCount: 0,
  failedCount: 0,
  skippedCount: 0,
  cancelledCount: 0,
  publishingCount: 0,
};

export interface ListQueueItemsInput {
  /** Verified session (null when there is no/invalid cookie). */
  session: SessionPayload | null;
  subdomain: string;
  /** Page filter; the detail page passes its pageId. */
  pageId?: string | undefined;
  /** Wire status filter (validated by the route's ListQueueItemsQuerySchema). */
  status?: QueueItemStatus | undefined;
  /** Defaults mirror ListQueueItemsQuerySchema (50 / 0). */
  limit?: number | undefined;
  offset?: number | undefined;
  /** Test double / SQL client; production passes none (Supabase admin). */
  dbClient?: DatabaseClient | SupabaseClient<Database> | undefined;
}

export async function listQueueItems(
  input: ListQueueItemsInput
): Promise<ListQueueItemsResponse> {
  const session = requireSession(input.session);
  const { subdomain } = input;

  // Tenant isolation check.
  const access = canAccessTenant(session, subdomain);
  if (!access.allowed) {
    throw httpError(403, 'Forbidden');
  }

  const { pageId, status } = input;
  const limit = input.limit ?? 50;
  const offset = input.offset ?? 0;

  const workspaceId = await resolveWorkspaceIdFromSession(session, subdomain, input.dbClient, session.role);
  if (!workspaceId) {
    throw httpError(404, 'Workspace not found');
  }

  // The wire status filter speaks the legacy vocabulary; the unified
  // table has no 'skipped' (backfilled to 'cancelled').
  const unifiedStatusFilter = status ? wireQueueStatusToUnified(status) : undefined;

  if (isLegacyClient(input.dbClient)) {
    const dbClient = input.dbClient as DatabaseClient;
    const ownerRows = (await dbClient.query(
      'SELECT owner_id FROM workspaces WHERE id = $1',
      [workspaceId]
    )) as Record<string, unknown>[];
    const ownerId =
      typeof ownerRows?.[0]?.owner_id === 'string'
        ? (ownerRows[0].owner_id as string)
        : session.userId;

    // 4. Build query filters scoped to the workspace
    const conditions = ['qi.workspace_id = $1'];
    const params: unknown[] = [workspaceId];

    if (pageId) {
      params.push(pageId);
      conditions.push(`qi.destination_id = $${params.length}`);
    }

    if (unifiedStatusFilter) {
      params.push(unifiedStatusFilter);
      conditions.push(`qi.status = $${params.length}`);
    }

    const whereClause = conditions.join(' AND ');

    // 5. Total count
    const countSql = `SELECT COUNT(*) AS total FROM queue_items qi WHERE ${whereClause}`;
    const countRows = (await dbClient.query(countSql, params)) as Record<string, unknown>[];
    const total = countRows.length > 0 ? Number(countRows[0].total) : 0;

    // 6. Paginated list with joined media
    const listParams = [...params, limit, offset];
    const listSql = `
      SELECT
        qi.id,
        qi.destination_id,
        qi.slot_id,
        qi.media_item_id,
        qi.kind,
        qi.platform_format,
        qi.link_url,
        qi.scheduled_time,
        qi.caption,
        qi.first_comment,
        qi.status,
        qi.retry_count,
        qi.max_retries,
        qi.external_post_id,
        qi.external_comment_id,
        CASE WHEN qi.status = 'published' THEN qi.updated_at END AS published_at,
        qi.created_at,
        qi.updated_at,
        m.name AS media_name,
        m.media_type AS media_type,
        m.thumbnail_url AS media_thumbnail_url,
        m.url AS media_url,
        m.aspect_ratio AS media_aspect_ratio,
        m.duration_seconds AS media_duration_seconds,
        qi.media_url AS queue_media_url,
        (SELECT COUNT(*) FROM queue_item_media qim
         WHERE qim.queue_item_id = qi.id) AS carousel_media_count
      FROM queue_items qi
      LEFT JOIN media_items m ON qi.media_item_id = m.id AND m.user_id = $${params.length + 3}
      WHERE ${whereClause}
      ORDER BY qi.queue_seq ASC NULLS LAST, qi.created_at ASC
      LIMIT $${params.length + 1} OFFSET $${params.length + 2}
    `;

    const rows = await dbClient.query<QueueListRow>(listSql, [...listParams, ownerId]);

    const items = (rows || []).map((row) => mapQueueRow(row, ownerId, null));

    const counts: StatusCounts = { ...EMPTY_COUNTS };
    const statusCountSql = `
      SELECT qi.status, COUNT(*) as cnt
      FROM queue_items qi
      WHERE qi.workspace_id = $1
        ${pageId ? 'AND qi.destination_id = $2' : ''}
      GROUP BY qi.status
    `;
    const countParams = pageId ? [workspaceId, pageId] : [workspaceId];
    try {
      const statusRows = (await dbClient.query(statusCountSql, countParams)) as Record<string, unknown>[];
      for (const row of statusRows || []) {
        const cnt = Number(row.cnt ?? 0);
        if (row.status === 'queued') counts.queuedCount = cnt;
        else if (row.status === 'published') counts.publishedCount = cnt;
        else if (row.status === 'failed') counts.failedCount = cnt;
        else if (row.status === 'cancelled') counts.cancelledCount = cnt;
        else if (row.status === 'publishing') counts.publishingCount = cnt;
      }
    } catch (err) {
      // Non-fatal counter fallback — counts stay at zero, but the
      // failure is logged (spec 139 B19), not silent.
      logServerError('[publishing/queue] status-count query failed', err, {
        source: 'publishing-queue-list',
        subdomain,
      });
    }

    const responsePayload = ListQueueItemsResponseSchema.parse({
      items,
      total,
      limit,
      offset,
      ...counts,
    });

    // The route answered with NextResponse.json, which serializes
    // Date values to ISO strings; the data function returns that
    // same wire shape, so the page receives exactly what the API
    // used to return.
    return JSON.parse(JSON.stringify(responsePayload)) as ListQueueItemsResponse;
  }

  const supabase = getRouteSupabase(input.dbClient);
  if (!supabase) {
    throw httpError(500, 'Database service unavailable');
  }

  // R7: the destinations fetch gates the whole list. Its failure
  // used to fall through to `workspacePages || []` and answer
  // items:[] total:0 with HTTP 200 — indistinguishable from an
  // empty queue. Fail loud instead. The fetch is also paged in
  // 1,000-row chunks (PostgREST's default cap), so a workspace
  // with more than 1,000 destinations does not silently lose the
  // queue rows of the destinations past the cap.
  const workspaceRowPromise = supabase
    .from('workspaces')
    .select('owner_id')
    .eq('id', workspaceId)
    .maybeSingle();
  const allWorkspacePages: Array<{
    id: string;
    status: string;
    // Slim projection (spec 211): the only metadata read below is the
    // paused marker, so fetch that key alone — never whole `metadata`.
    fb_status: string | null;
  }> = [];
  const DESTINATIONS_CHUNK = 1000;
  let destinationsError: { message: string } | null = null;
  for (let from = 0; ; from += DESTINATIONS_CHUNK) {
    const { data, error } = await supabase
      .from('destinations')
      .select('id, status, metadata->>fb_status')
      .eq('workspace_id', workspaceId)
      .eq('platform', 'facebook')
      .range(from, from + DESTINATIONS_CHUNK - 1);
    if (error) {
      destinationsError = error;
      break;
    }
    const page = (data || []) as Array<{
      id: string;
      status: string;
      fb_status: string | null;
    }>;
    allWorkspacePages.push(...page);
    if (page.length < DESTINATIONS_CHUNK) break;
  }
  if (destinationsError) {
    logServerError('[publishing/queue] destinations fetch failed', destinationsError, {
      source: 'publishing-queue-list',
      subdomain,
    });
    throw httpError(500, 'Failed to list queue items');
  }
  const { data: workspaceRow } = await workspaceRowPromise;

  const ownerId = workspaceRow?.owner_id ?? session.userId;

  // Visible destinations: everything not disconnected, plus paused
  // pages (stored as disconnected + the fb_status marker).
  const workspacePageIds = allWorkspacePages
    .filter((p) => p.status !== 'disconnected' || p.fb_status === 'paused')
    .map((p) => p.id);
  if (workspacePageIds.length === 0) {
    // Unparsed, exactly as the route answered it: no counts keys.
    return { items: [], total: 0, limit, offset };
  }

  let queryBuilder = supabase
    .from('queue_items')
    .select(
      'id, destination_id, slot_id, media_item_id, kind, platform_format, link_url, scheduled_time, caption, first_comment, status, retry_count, max_retries, external_post_id, external_comment_id, created_at, updated_at, media_url, media:media_items(name, media_type, thumbnail_url, url, aspect_ratio, duration_seconds)',
      { count: 'exact' }
    )
    .eq('workspace_id', workspaceId)
    .in('destination_id', workspacePageIds);

  if (pageId) {
    queryBuilder = queryBuilder.eq('destination_id', pageId);
  }
  if (unifiedStatusFilter) {
    queryBuilder = queryBuilder.eq('status', unifiedStatusFilter);
  }

  // Queue order is queue_seq — the one ordering. (Legacy rows
  // without a sequence fall back to creation order.)
  queryBuilder = queryBuilder
    .order('queue_seq', { ascending: true, nullsFirst: false })
    .order('created_at', { ascending: true })
    .range(offset, offset + limit - 1);

  const { data: rows, count: totalCount, error } = await queryBuilder;

  if (error) {
    throw httpError(500, 'Failed to list queue items');
  }

  // supabase-js models the embedded media relation as an array; the
  // runtime value is the single joined object (or null), which is what
  // QueueListSupabaseRow describes — hence the bridge through unknown
  // for this one inference gap (spec 137 §3.7). published_at is derived:
  // the unified table has no published-at column; a published row's
  // updated_at is its settle time (the destination queue lib's rule).
  const typedRows = (rows || []) as unknown as QueueListSupabaseRow[];

  // Spec 323: mediaCount for the page's carousel items — ONE
  // bounded query (carousel items on this page × at most 10
  // photos each), never N+1 and never an unbounded select. A
  // failure fails the list loud rather than rendering a wrong
  // ×N badge.
  const carouselIds = typedRows
    .filter((row) => row.kind === 'carousel')
    .map((row) => row.id);
  const carouselCounts = new Map<string, number>();
  if (carouselIds.length > 0) {
    const { data: mediaRows, error: mediaError } = await supabase
      .from('queue_item_media')
      .select('queue_item_id')
      .in('queue_item_id', carouselIds)
      .limit(carouselIds.length * 10);
    if (mediaError) {
      logServerError('[publishing/queue] carousel media count failed', mediaError, {
        source: 'publishing-queue-list',
        subdomain,
      });
      throw httpError(500, 'Failed to list queue items');
    }
    for (const mediaRow of (mediaRows || []) as Array<{
      queue_item_id: string;
    }>) {
      carouselCounts.set(
        mediaRow.queue_item_id,
        (carouselCounts.get(mediaRow.queue_item_id) ?? 0) + 1
      );
    }
  }

  const items = typedRows.map((row) =>
    mapQueueRow(
      {
        ...row,
        queue_media_url: row.media_url ?? null,
        carousel_media_count: carouselCounts.get(row.id) ?? null,
        published_at: row.status === 'published' ? row.updated_at : null,
      },
      ownerId,
      row.media
    )
  );

  // Bounded per-status counts (spec 139 A14): one head/count query per
  // status — a constant number of queries transferring zero rows. The
  // grouped counts RPC that used to serve this was dropped with the
  // legacy schema (Phase 7); 'skipped' has no unified equivalent and
  // stays zero.
  const counts: StatusCounts = { ...EMPTY_COUNTS };
  try {
    const QUEUE_LIST_COUNT_STATUSES = [
      'queued',
      'published',
      'failed',
      'cancelled',
      'publishing',
    ] as const;
    const perStatus = await Promise.all(
      QUEUE_LIST_COUNT_STATUSES.map(async (countStatus) => {
        let countQuery = supabase
          .from('queue_items')
          .select('id', { head: true, count: 'exact' })
          .eq('workspace_id', workspaceId);
        countQuery = pageId
          ? countQuery.eq('destination_id', pageId)
          : countQuery.in('destination_id', workspacePageIds);
        const { count, error: countError } = await countQuery.eq('status', countStatus);
        if (countError) throw countError;
        return [countStatus, count ?? 0] as const;
      })
    );
    const COUNT_FIELDS = {
      queued: 'queuedCount',
      published: 'publishedCount',
      failed: 'failedCount',
      cancelled: 'cancelledCount',
      publishing: 'publishingCount',
    } as const;
    for (const [countStatus, count] of perStatus) {
      counts[COUNT_FIELDS[countStatus]] = count;
    }
  } catch (err) {
    // Counts stay at zero, as before — logged (spec 139 B19).
    logServerError('[publishing/queue] Bounded status-count query failed', err, {
      source: 'publishing-queue-list',
      subdomain,
    });
  }

  const responsePayload = ListQueueItemsResponseSchema.parse({
    items,
    total: totalCount ?? 0,
    limit,
    offset,
    ...counts,
  });

  return JSON.parse(JSON.stringify(responsePayload)) as ListQueueItemsResponse;
}
