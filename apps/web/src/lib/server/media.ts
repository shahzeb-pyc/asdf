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
  type DatabaseClient,
  type SessionPayload,
} from '@fbuploadpro/contracts';
import { getRouteSupabase, isLegacyClient } from '@/lib/route-auth';
import { httpError, requireSession } from '@/lib/server/tenant-session';
import { isApiError, sessionExpiredError } from '@/lib/api/errors';
import {
  FolderListResponseSchema,
  type FolderListResponse,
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
