/**
 * Server-side Media Library data functions (spec 286 slice 4).
 *
 * The folder reads live here so server components can load them
 * directly instead of looping back through the worker's own public
 * host (Cloudflare 522 — the loopback self-fetch `serverApiFetch`
 * performed). The API routes delegate to the data functions below,
 * so the routes and the pages can never drift apart.
 *
 * Spec 351: folders are children-only. The whole-tree list (every
 * folder row plus a per-item tally, both paged 1,000 at a time)
 * is deleted; one level, ancestry chains, and subtree impact each
 * answer in a single grouped/recursive query (RPCs in migration
 * 20261219140000; the legacy-SQL branch runs the same SQL inline).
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
  FolderChildrenResponseSchema,
  FolderImpactResponseSchema,
  FolderPathsResponseSchema,
  MediaListResponseSchema,
  type FolderChildrenResponse,
  type FolderImpactResponse,
  type FolderPathsResponse,
  type MediaListResponse,
} from '@/lib/api/schemas/media';
import type { SupabaseClient } from '@supabase/supabase-js';

export interface MediaFolderReadInput {
  /** Verified session (null when there is no/invalid cookie). */
  session: SessionPayload | null;
  subdomain: string;
  /** Test double / Supabase client; production passes none (admin client). */
  dbClient?: DatabaseClient | SupabaseClient | undefined;
}

async function requireMediaFolderAccess(
  input: MediaFolderReadInput
): Promise<SessionPayload> {
  const session = requireSession(input.session);

  // Audit S1: live session validation — suspension and password
  // changes take effect immediately.
  const { validateSessionActive } = await import('@/lib/auth/session');
  if (!(await validateSessionActive(session))) {
    throw sessionExpiredError();
  }

  const access = canAccessTenant(session, input.subdomain);
  if (!access.allowed) {
    throw httpError(403, 'Forbidden');
  }
  return session;
}

interface FolderChildRow {
  id: string;
  user_id: string;
  parent_id: string | null;
  name: string;
  item_count: number;
  subfolder_count: number;
  created_at: string;
  updated_at: string;
}

function toFolderChild(row: FolderChildRow) {
  return {
    id: row.id,
    userId: row.user_id,
    parentId: row.parent_id,
    name: row.name,
    itemCount: Number(row.item_count),
    subfolderCount: Number(row.subfolder_count),
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

/**
 * One level of the folder tree (spec 351): the children of
 * `parentId` (null = library root) with direct item/subfolder
 * counts grouped in SQL. Fail loud on any query error — there is
 * no fallback scan.
 */
export async function listMediaFolderChildren(
  input: MediaFolderReadInput & { parentId: string | null }
): Promise<FolderChildrenResponse> {
  const session = await requireMediaFolderAccess(input);
  const { parentId } = input;

  try {
    if (isLegacyClient(input.dbClient)) {
      const folderRows = (await input.dbClient.query(
        `WITH children AS (
           SELECT f.id, f.user_id, f.parent_id, f.name, f.created_at, f.updated_at
             FROM media_folders f
            WHERE f.user_id = $1
              AND f.parent_id IS NOT DISTINCT FROM $2
         )
         SELECT
           c.id, c.user_id, c.parent_id, c.name,
           COALESCE(ic.cnt, 0)::int AS item_count,
           COALESCE(sc.cnt, 0)::int AS subfolder_count,
           c.created_at, c.updated_at
         FROM children c
         LEFT JOIN (
           SELECT m.folder_id, COUNT(*) AS cnt
             FROM media_items m
            WHERE m.user_id = $1
              AND m.folder_id IN (SELECT id FROM children)
            GROUP BY m.folder_id
         ) ic ON ic.folder_id = c.id
         LEFT JOIN (
           SELECT sf.parent_id, COUNT(*) AS cnt
             FROM media_folders sf
            WHERE sf.user_id = $1
              AND sf.parent_id IN (SELECT id FROM children)
            GROUP BY sf.parent_id
         ) sc ON sc.parent_id = c.id
         ORDER BY c.name ASC, c.id ASC`,
        [session.userId, parentId]
      )) as FolderChildRow[];

      const unorganizedRows = (await input.dbClient.query(
        `SELECT COUNT(*)::int AS unorganized_count
         FROM media_items
         WHERE user_id = $1 AND folder_id IS NULL`,
        [session.userId]
      )) as Record<string, unknown>[];

      return FolderChildrenResponseSchema.parse({
        folders: folderRows.map(toFolderChild),
        parentId,
        unorganizedCount: Number(unorganizedRows[0]?.unorganized_count ?? 0),
      });
    }

    const supabase = getRouteSupabase(input.dbClient);
    if (!supabase) {
      throw httpError(500, 'Database service unavailable');
    }

    const [childrenRes, unorganizedRes] = await Promise.all([
      supabase.rpc('media_folder_children', {
        p_user_id: session.userId,
        p_parent_id: parentId,
      }),
      supabase
        .from('media_items')
        .select('id', { count: 'exact', head: true })
        .eq('user_id', session.userId)
        .is('folder_id', null),
    ]);
    if (childrenRes.error || unorganizedRes.error) {
      throw httpError(500, 'Failed to list folders');
    }

    return FolderChildrenResponseSchema.parse({
      folders: ((childrenRes.data ?? []) as FolderChildRow[]).map(
        toFolderChild
      ),
      parentId,
      unorganizedCount: unorganizedRes.count ?? 0,
    });
  } catch (err) {
    if (isApiError(err)) throw err;
    console.error('[Media Folders API] Unhandled children exception:', err);
    throw httpError(500, 'Failed to list folders');
  }
}

interface FolderPathRow {
  folder_id: string;
  depth: number;
  id: string;
  parent_id: string | null;
  name: string;
}

/**
 * Ancestor chains for the asked folders (spec 351), root first,
 * the folder itself last. A folder the caller does not own answers
 * an empty path — never another user's names.
 */
export async function getMediaFolderPaths(
  input: MediaFolderReadInput & { folderIds: string[] }
): Promise<FolderPathsResponse> {
  const session = await requireMediaFolderAccess(input);
  const folderIds = [...new Set(input.folderIds)];

  try {
    let rows: FolderPathRow[];
    if (isLegacyClient(input.dbClient)) {
      rows = (await input.dbClient.query(
        `WITH RECURSIVE chain AS (
           SELECT f.id AS folder_id, 0 AS depth, f.id, f.parent_id, f.name
             FROM media_folders f
            WHERE f.user_id = $1 AND f.id = ANY($2::uuid[])
           UNION ALL
           SELECT c.folder_id, c.depth + 1, p.id, p.parent_id, p.name
             FROM chain c
             JOIN media_folders p
               ON p.id = c.parent_id AND p.user_id = $1
            WHERE c.depth < 100
         )
         SELECT folder_id, depth, id, parent_id, name
           FROM chain
          ORDER BY folder_id, depth DESC`,
        [session.userId, folderIds]
      )) as FolderPathRow[];
    } else {
      const supabase = getRouteSupabase(input.dbClient);
      if (!supabase) {
        throw httpError(500, 'Database service unavailable');
      }
      const res = await supabase.rpc('media_folder_paths', {
        p_user_id: session.userId,
        p_folder_ids: folderIds,
      });
      if (res.error) {
        throw httpError(500, 'Failed to load folder paths');
      }
      rows = (res.data ?? []) as FolderPathRow[];
    }

    const byFolder = new Map<string, FolderPathRow[]>();
    for (const row of rows) {
      const list = byFolder.get(row.folder_id) ?? [];
      list.push(row);
      byFolder.set(row.folder_id, list);
    }
    return FolderPathsResponseSchema.parse({
      paths: folderIds.map((folderId) => ({
        folderId,
        path: (byFolder.get(folderId) ?? [])
          .sort((a, b) => b.depth - a.depth)
          .map((row) => ({
            id: row.id,
            parentId: row.parent_id,
            name: row.name,
          })),
      })),
    });
  } catch (err) {
    if (isApiError(err)) throw err;
    console.error('[Media Folders API] Unhandled paths exception:', err);
    throw httpError(500, 'Failed to load folder paths');
  }
}

/**
 * Exact recursive counts for the delete-folder confirmation
 * (spec 351). 404 when the folder is not the caller's.
 */
export async function getMediaFolderImpact(
  input: MediaFolderReadInput & { folderId: string }
): Promise<FolderImpactResponse> {
  const session = await requireMediaFolderAccess(input);
  const { folderId } = input;

  try {
    let rows: Array<{ subfolder_count: number; total_media_count: number }>;
    if (isLegacyClient(input.dbClient)) {
      rows = (await input.dbClient.query(
        `WITH RECURSIVE subtree AS (
           SELECT f.id, 0 AS depth
             FROM media_folders f
            WHERE f.id = $2 AND f.user_id = $1
           UNION ALL
           SELECT sf.id, s.depth + 1
             FROM subtree s
             JOIN media_folders sf
               ON sf.parent_id = s.id AND sf.user_id = $1
            WHERE s.depth < 100
         )
         SELECT
           (COUNT(*) - 1)::int AS subfolder_count,
           COALESCE((
             SELECT COUNT(*)
               FROM media_items m
              WHERE m.user_id = $1
                AND m.folder_id IN (SELECT id FROM subtree)
           ), 0)::int AS total_media_count
         FROM subtree
         HAVING COUNT(*) > 0`,
        [session.userId, folderId]
      )) as typeof rows;
    } else {
      const supabase = getRouteSupabase(input.dbClient);
      if (!supabase) {
        throw httpError(500, 'Database service unavailable');
      }
      const res = await supabase.rpc('media_folder_subtree_impact', {
        p_user_id: session.userId,
        p_folder_id: folderId,
      });
      if (res.error) {
        throw httpError(500, 'Failed to load folder contents');
      }
      rows = (res.data ?? []) as typeof rows;
    }

    const row = rows[0];
    if (!row) {
      throw httpError(404, 'Folder not found');
    }
    return FolderImpactResponseSchema.parse({
      folderId,
      subfolderCount: Number(row.subfolder_count),
      totalMediaCount: Number(row.total_media_count),
    });
  } catch (err) {
    if (isApiError(err)) throw err;
    console.error('[Media Folders API] Unhandled impact exception:', err);
    throw httpError(500, 'Failed to load folder contents');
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
