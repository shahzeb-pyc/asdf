/**
 * Server-side Media Library data functions (spec 286 slice 4).
 *
 * The folders-list read moved here from
 * `app/api/tenant/[subdomain]/media/folders/route.ts` so server
 * components can load it directly instead of looping back through
 * the worker's own public host (Cloudflare 522 — the loopback
 * self-fetch `serverApiFetch` performed). The API route delegates to
 * the data function below, so the route and the pages can never
 * drift apart.
 */
import {
  canAccessTenant,
  type Database,
  type DatabaseClient,
  type DatabaseMediaItemRow,
  type MediaListQuery,
  type SessionPayload,
} from '@fbuploadpro/contracts';
import { getSupabaseAdminClient } from '@/lib/auth/clients';
import { getRouteSupabase, isLegacyClient } from '@/lib/route-auth';
import { httpError, requireSession } from '@/lib/server/tenant-session';
import { isApiError, sessionExpiredError } from '@/lib/api/errors';
import {
  FolderListResponseSchema,
  MediaListResponseSchema,
  type FolderListResponse,
  type MediaListResponse,
} from '@/lib/api/schemas/media';
import type { SupabaseClient } from '@supabase/supabase-js';

export interface ListMediaFoldersInput {
  /** Verified session (null when there is no/invalid cookie). */
  session: SessionPayload | null;
  subdomain: string;
  /** Test double / Supabase client; production passes none (admin client). */
  dbClient?: DatabaseClient | SupabaseClient | undefined;
}

export async function listMediaFolders(
  input: ListMediaFoldersInput
): Promise<FolderListResponse> {
  const session = requireSession(input.session);
  const { subdomain } = input;

  // Audit S1: live session validation — suspension and password
  // changes take effect immediately.
  const { validateSessionActive } = await import('@/lib/auth/session');
  if (!(await validateSessionActive(session))) {
    throw sessionExpiredError();
  }

  const access = canAccessTenant(session, subdomain);
  if (!access.allowed) {
    throw httpError(403, 'Forbidden');
  }

  // Verbatim move of the route's list read (handleListFolders), with
  // the NextResponse answers replaced by the payload / ApiError
  // throws the thin route wrapper maps back through
  // `tenantErrorResponse`. One deliberate divergence, fail-loud by
  // design: a Supabase query failure used to answer
  // `{ error: 'INTERNAL_ERROR', message: 'Failed to list folders' }`,
  // which the ApiError ladder cannot reproduce — it now answers
  // `{ error: 'Failed to list folders' }` (same status 500, same
  // message; no caller branches on the INTERNAL_ERROR code).
  try {
    if (isLegacyClient(input.dbClient)) {
      const folderRows = (await input.dbClient.query(
        `SELECT 
           f.id,
           f.user_id,
           f.parent_id,
           f.name,
           COALESCE(COUNT(DISTINCT m.id), 0)::int AS item_count,
           COALESCE(COUNT(DISTINCT sf.id), 0)::int AS subfolder_count,
           f.created_at,
           f.updated_at
         FROM media_folders f
         LEFT JOIN media_items m ON m.folder_id = f.id AND m.user_id = f.user_id
         LEFT JOIN media_folders sf ON sf.parent_id = f.id AND sf.user_id = f.user_id
         WHERE f.user_id = $1
         GROUP BY f.id, f.user_id, f.parent_id, f.name, f.created_at, f.updated_at
         ORDER BY f.name ASC`,
        [session.userId]
      )) as Record<string, unknown>[];

      const unorganizedRows = (await input.dbClient.query(
        `SELECT COUNT(*)::int AS unorganized_count
         FROM media_items
         WHERE user_id = $1 AND folder_id IS NULL`,
        [session.userId]
      )) as Record<string, unknown>[];

      const unorganizedCount = Number(unorganizedRows[0]?.unorganized_count ?? 0);

      const folders = folderRows.map((row) => ({
        id: row.id,
        userId: row.user_id,
        parentId: row.parent_id ?? null,
        name: row.name,
        itemCount: Number(row.item_count ?? 0),
        subfolderCount: Number(row.subfolder_count ?? 0),
        createdAt: new Date(row.created_at as string).toISOString(),
        updatedAt: new Date(row.updated_at as string).toISOString(),
      }));

      // The route returned this payload unparsed; the data function
      // parses it so the server-component caller is guaranteed the
      // shape the page validates against (fetchServerFirst does not
      // validate serverFn output).
      return FolderListResponseSchema.parse({
        folders,
        unorganizedCount,
      });
    }

    const supabase = getRouteSupabase(input.dbClient);
    if (!supabase) {
      throw httpError(500, 'Database service unavailable');
    }

    // Paged, never truncated: PostgREST silently caps an unpaged
    // select at 1,000 rows, so both the folder list and the item
    // tally below are fetched in 1,000-row pages (facets pattern).
    // The legacy-SQL branch above is already a single grouped query
    // with no such cap.
    const folderRows: Array<{
      id: string;
      user_id: string;
      parent_id: string | null;
      name: string;
      created_at: string;
      updated_at: string;
    }> = [];
    {
      const pageSize = 1000;
      let from = 0;
      for (;;) {
        const pageRes = await supabase
          .from('media_folders')
          .select('id, user_id, parent_id, name, created_at, updated_at')
          .eq('user_id', session.userId)
          .order('name', { ascending: true })
          .order('id', { ascending: true })
          .range(from, from + pageSize - 1);
        if (pageRes.error) {
          throw httpError(500, 'Failed to list folders');
        }
        const page = (pageRes.data || []) as typeof folderRows;
        folderRows.push(...page);
        if (page.length < pageSize) break;
        from += pageSize;
      }
    }

    // Grouped counts in O(1) requests (spec 139): one folder_id per
    // media item owned by the user, tallied in JS — fetched in pages
    // so libraries past 1,000 items are counted in full instead of
    // silently undercounting at the PostgREST cap. This mirrors the
    // fallback pattern used for queue status counts (single select of
    // the grouping column + in-memory tally in pages/[pageId]).
    // Follow-up: for libraries with very large item counts, a grouped
    // RPC would avoid transferring one folder_id row per item; that
    // requires a migration and is out of scope for this PR.
    let unorganizedCount = 0;
    const itemCounts = new Map<string, number>();
    {
      const pageSize = 1000;
      let from = 0;
      for (;;) {
        const pageRes = await supabase
          .from('media_items')
          .select('folder_id')
          .eq('user_id', session.userId)
          .order('id', { ascending: true })
          .range(from, from + pageSize - 1);
        if (pageRes.error) {
          throw httpError(500, 'Failed to list folders');
        }
        const page = (pageRes.data || []) as Array<{ folder_id: string | null }>;
        for (const row of page) {
          if (row.folder_id == null) {
            unorganizedCount++;
          } else {
            itemCounts.set(row.folder_id, (itemCounts.get(row.folder_id) || 0) + 1);
          }
        }
        if (page.length < pageSize) break;
        from += pageSize;
      }
    }

    const subfolderCounts = new Map<string, number>();
    for (const folder of folderRows) {
      if (folder.parent_id) {
        subfolderCounts.set(folder.parent_id, (subfolderCounts.get(folder.parent_id) || 0) + 1);
      }
    }

    const folders = folderRows.map((row) => ({
      id: row.id,
      userId: row.user_id,
      parentId: row.parent_id ?? null,
      name: row.name,
      itemCount: itemCounts.get(row.id) || 0,
      subfolderCount: subfolderCounts.get(row.id) || 0,
      createdAt: new Date(row.created_at as string).toISOString(),
      updatedAt: new Date(row.updated_at as string).toISOString(),
    }));

    return FolderListResponseSchema.parse({
      folders,
      unorganizedCount,
    });
  } catch (err) {
    // ApiErrors carry the route's own status (e.g. 500 query failure);
    // anything else is the route's 500 'Failed to list folders',
    // exactly as before. (The route's legacy branch used to let a
    // query throw reject the handler; the data function answers the
    // structured 500 instead — fail loud, never a bare crash.)
    if (isApiError(err)) throw err;
    console.error('[Media Folders API] Unhandled list exception:', err);
    throw httpError(500, 'Failed to list folders');
  }
}

/**
 * Sanitizes and escapes user search input for safe interpolation into PostgREST `.or()` filter strings.
 *
 * Moved here from `app/api/tenant/[subdomain]/media/route.ts` with
 * the list read (spec 286 slice 4 Part 3); the route re-exports it
 * so the existing `media-list-filter` test import keeps working.
 */
export function sanitizePostgrestSearchPattern(input: string): string {
  const escaped = input
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .replaceAll('%', '\\%')
    .replaceAll('_', '\\_');
  return `"%${escaped}%"`;
}

/** Media row as the handlers consume it (spec 137 §3.7): the contracts
 * row minus workspace_id (not projected by these selects), plus the
 * width/height columns the contracts type does not model yet. */
type MediaItemRow = Omit<DatabaseMediaItemRow, 'workspace_id'> & {
  width: number | null;
  height: number | null;
};

export interface ListMediaItemsInput {
  /** Verified session (null when there is no/invalid cookie). */
  session: SessionPayload | null;
  subdomain: string;
  /** Validated list query (the route validates with
   * `MediaListQuerySchema` and passes the parsed values down). */
  folderId?: MediaListQuery['folderId'];
  mediaType?: MediaListQuery['mediaType'];
  excludeMediaType?: MediaListQuery['excludeMediaType'];
  aspectRatio?: MediaListQuery['aspectRatio'];
  captionStatus?: MediaListQuery['captionStatus'];
  search?: MediaListQuery['search'];
  sortBy: MediaListQuery['sortBy'];
  sortOrder: MediaListQuery['sortOrder'];
  limit: MediaListQuery['limit'];
  offset: MediaListQuery['offset'];
  cursor?: MediaListQuery['cursor'];
  postFormat?: MediaListQuery['postFormat'];
  /** Test double / Supabase client; production passes none (admin client). */
  dbClient?: DatabaseClient | SupabaseClient<Database> | undefined;
}

export async function listMediaItems(
  input: ListMediaItemsInput
): Promise<MediaListResponse> {
  const session = requireSession(input.session);
  const { subdomain } = input;

  // Audit S1: live session validation — suspension and password
  // changes take effect immediately.
  const { validateSessionActive } = await import('@/lib/auth/session');
  if (!(await validateSessionActive(session))) {
    throw sessionExpiredError();
  }

  const access = canAccessTenant(session, subdomain);
  if (!access.allowed) {
    throw httpError(403, 'Forbidden');
  }

  const {
    folderId,
    mediaType,
    excludeMediaType,
    aspectRatio,
    captionStatus,
    search,
    sortBy,
    sortOrder,
    limit,
    offset,
    cursor,
    postFormat,
  } = input;

  // Verbatim move of the route's list read (handleListMedia), with
  // the NextResponse answers replaced by the payload / ApiError
  // throws the thin route wrapper maps back through
  // `tenantErrorResponse`. Query validation stays in the route: the
  // INVALID_QUERY body carries the zod `details`, which the data
  // function cannot reproduce through the ApiError ladder.
  try {
    let total = 0;
    let rows: MediaItemRow[] = [];

    if (input.dbClient && 'query' in input.dbClient && typeof input.dbClient.query === 'function') {
      const dbClient = input.dbClient;
      const conditions: string[] = ['user_id = $1'];
      const params: unknown[] = [session.userId];

      if (folderId === 'unorganized') {
        conditions.push('folder_id IS NULL');
      } else if (folderId) {
        params.push(folderId);
        conditions.push(`folder_id = $${params.length}`);
      }

      if (mediaType) {
        params.push(mediaType);
        conditions.push(`media_type = $${params.length}`);
      }

      if (excludeMediaType) {
        params.push(excludeMediaType);
        conditions.push(`media_type <> $${params.length}`);
      }

      if (aspectRatio) {
        params.push(aspectRatio);
        conditions.push(`aspect_ratio = $${params.length}`);
      }

      if (captionStatus === 'has_caption') {
        conditions.push("caption_text IS NOT NULL AND BTRIM(caption_text) <> ''");
      } else if (captionStatus === 'empty_caption') {
        conditions.push("(caption_text IS NULL OR BTRIM(caption_text) = '')");
      }

      if (search) {
        params.push(`%${search}%`);
        const paramIndex = params.length;
        conditions.push(`(name ILIKE $${paramIndex} OR caption_text ILIKE $${paramIndex})`);
      }

      // Format compatibility filter
      if (postFormat === 'image') {
        conditions.push("media_type = 'image'");
      } else if (postFormat === 'reel') {
        conditions.push("media_type = 'video' AND (duration_seconds IS NULL OR duration_seconds <= 90)");
      } else if (postFormat === 'video') {
        conditions.push("media_type = 'video'");
      } else if (postFormat === 'story') {
        conditions.push(
          "((media_type = 'image' AND file_size <= 10485760) OR (media_type = 'video' AND (duration_seconds IS NULL OR duration_seconds <= 60)))"
        );
      }

      const whereClause = conditions.join(' AND ');

      // 1. Total count
      const countSql = `SELECT COUNT(*)::int AS total FROM media_items WHERE ${whereClause}`;
      const countRows = (await dbClient.query(countSql, params)) as Record<string, unknown>[];
      total = Number(countRows[0]?.total ?? 0);

      // Keyset cursor pagination condition
      if (cursor) {
        const [cursorCreatedAt, cursorId] = cursor.split('|');
        if (cursorCreatedAt && cursorId) {
          params.push(cursorCreatedAt, cursorId);
          conditions.push(
            `(created_at < $${params.length - 1} OR (created_at = $${params.length - 1} AND id < $${params.length}))`
          );
        }
      }

      const cursorWhereClause = conditions.join(' AND ');

      const SORT_COLUMN_MAP: Record<'created_at' | 'name' | 'file_size', string> = {
        created_at: 'created_at',
        name: 'LOWER(name)',
        file_size: 'file_size',
      };
      const orderColumn = SORT_COLUMN_MAP[sortBy] ?? 'created_at';
      const orderDirection = sortOrder === 'asc' ? 'ASC' : 'DESC';

      // 2. Fetch page items
      if (cursor) {
        const queryParams = [...params, limit];
        const itemsSql = `SELECT * FROM media_items WHERE ${cursorWhereClause} ORDER BY created_at DESC, id DESC LIMIT $${queryParams.length}`;
        rows = await dbClient.query<MediaItemRow>(itemsSql, queryParams);
      } else {
        const queryParams = [...params, limit, offset];
        const itemsSql = `SELECT * FROM media_items WHERE ${cursorWhereClause} ORDER BY ${orderColumn} ${orderDirection} LIMIT $${queryParams.length - 1} OFFSET $${queryParams.length}`;
        rows = await dbClient.query<MediaItemRow>(itemsSql, queryParams);
      }
    } else {
      const supabase = (input.dbClient && 'from' in input.dbClient ? input.dbClient : getSupabaseAdminClient()) as SupabaseClient<Database> | null;
      if (!supabase) {
        throw httpError(500, 'Database service unavailable');
      }

      let queryBuilder = supabase
        .from('media_items')
        .select('*', { count: 'exact' })
        .eq('user_id', session.userId);

      if (folderId === 'unorganized') {
        queryBuilder = queryBuilder.is('folder_id', null);
      } else if (folderId) {
        queryBuilder = queryBuilder.eq('folder_id', folderId);
      }

      if (mediaType) {
        queryBuilder = queryBuilder.eq('media_type', mediaType);
      }

      if (excludeMediaType) {
        queryBuilder = queryBuilder.neq('media_type', excludeMediaType);
      }

      if (aspectRatio) {
        queryBuilder = queryBuilder.eq('aspect_ratio', aspectRatio);
      }

      if (captionStatus === 'has_caption') {
        queryBuilder = queryBuilder.not('caption_text', 'is', null).neq('caption_text', '');
      } else if (captionStatus === 'empty_caption') {
        queryBuilder = queryBuilder.or('caption_text.is.null,caption_text.eq.');
      }

      if (search) {
        const pattern = sanitizePostgrestSearchPattern(search);
        queryBuilder = queryBuilder.or(`name.ilike.${pattern},caption_text.ilike.${pattern}`);
      }

      if (postFormat === 'image') {
        queryBuilder = queryBuilder.eq('media_type', 'image');
      } else if (postFormat === 'reel') {
        queryBuilder = queryBuilder.eq('media_type', 'video').or('duration_seconds.is.null,duration_seconds.lte.90');
      } else if (postFormat === 'video') {
        queryBuilder = queryBuilder.eq('media_type', 'video');
      } else if (postFormat === 'story') {
        queryBuilder = queryBuilder.or(
          'and(media_type.eq.image,file_size.lte.10485760),and(media_type.eq.video,or(duration_seconds.is.null,duration_seconds.lte.60))'
        );
      }

      if (cursor) {
        // Keyset cursor, parity with the legacy-SQL branch: the
        // (created_at, id) pair is the cursor, so rows sharing a
        // timestamp are neither skipped nor repeated. Cursor mode is
        // created_at-DESC-only on both branches (the legacy branch
        // also forces created_at DESC, id DESC here); sortBy/sortOrder
        // apply to offset paging only. A cursor without an id part
        // keeps the previous created_at-only behaviour.
        const [cursorCreatedAt, cursorId] = cursor.split('|');
        if (cursorCreatedAt && cursorId) {
          queryBuilder = queryBuilder.or(
            `created_at.lt.${cursorCreatedAt},and(created_at.eq.${cursorCreatedAt},id.lt.${cursorId})`
          );
        } else if (cursorCreatedAt) {
          queryBuilder = queryBuilder.lt('created_at', cursorCreatedAt);
        }
        queryBuilder = queryBuilder
          .order('created_at', { ascending: false })
          .order('id', { ascending: false })
          .limit(limit);
      } else {
        let sortCol = 'created_at';
        if (sortBy === 'name') {
          sortCol = 'name';
        } else if (sortBy === 'file_size') {
          sortCol = 'file_size';
        }
        queryBuilder = queryBuilder.order(sortCol as string, { ascending: sortOrder === 'asc' });
        queryBuilder = queryBuilder.range(offset, offset + limit - 1);
      }

      const { data: mediaRows, count, error } = await queryBuilder;
      if (error) {
        throw httpError(500, error.message);
      }

      total = count ?? (mediaRows || []).length;
      rows = mediaRows || [];
    }

    const items = rows.map((row) => ({
      id: row.id,
      userId: row.user_id,
      folderId: row.folder_id ?? null,
      name: row.name,
      fileSize: Number(row.file_size),
      mimeType: row.mime_type,
      mediaType: row.media_type,
      storageKey: row.storage_key,
      url: row.url,
      thumbnailKey: row.thumbnail_key ?? null,
      thumbnailUrl: row.thumbnail_url ?? null,
      durationSeconds:
        row.duration_seconds !== null && row.duration_seconds !== undefined
          ? Number(row.duration_seconds)
          : null,
      aspectRatio: row.aspect_ratio ?? 'unknown',
      captionText: row.caption_text ?? null,
      width: row.width ? Number(row.width) : null,
      height: row.height ? Number(row.height) : null,
      createdAt: new Date(row.created_at as string).toISOString(),
      updatedAt: new Date(row.updated_at as string).toISOString(),
    }));

    let nextCursor: string | null = null;
    if (items.length === limit && items.length > 0) {
      const lastItem = items[items.length - 1];
      nextCursor = `${lastItem.createdAt}|${lastItem.id}`;
    }

    // The route returned this payload unparsed; the data function
    // parses it so the server-component caller is guaranteed the
    // shape the page validates against (fetchServerFirst does not
    // validate serverFn output).
    return MediaListResponseSchema.parse({
      items,
      total,
      limit,
      offset,
      nextCursor,
    });
  } catch (err) {
    // ApiErrors carry the route's own status (e.g. 500 query failure
    // with the database's own message); anything else is the route's
    // 500 'Failed to list media'. (The route's legacy branch used to
    // let a query throw reject the handler; the data function
    // answers the structured 500 instead — fail loud, never a bare
    // crash.)
    if (isApiError(err)) throw err;
    console.error('[Media API] Unhandled list exception:', err);
    throw httpError(500, 'Failed to list media');
  }
}
