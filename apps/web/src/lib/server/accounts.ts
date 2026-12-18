/**
 * Server-side Facebook Accounts data functions (spec 286 slice 1).
 *
 * The list read logic moved here verbatim from
 * `app/api/tenant/[subdomain]/accounts/route.ts` so server components
 * can load the data directly instead of looping back through the
 * worker's own public host (Cloudflare 522 — the loopback self-fetch
 * `serverApiFetch` performed). The API route delegates to the data
 * functions below, so the route and the pages can never drift apart.
 */
import {
  evaluateAccountHealth,
  isSessionAuthorizedForSubdomain,
  ListFacebookAccountsResponseSchema,
  ListThreadsAccountsResponseSchema,
  type DatabaseClient,
  type Database,
  type FacebookAccountStatus,
  type ListThreadsAccountsResponse,
  type SessionPayload,
  type ThreadsAccountView,
} from '@fbuploadpro/contracts';
import { getSupabaseAdminClient } from '@/lib/auth/clients';
import {
  paginateMeta,
  type PaginationMeta,
} from '@/lib/server/pagination';
import { resolveWorkspaceIdFromSession } from '@/lib/server/workspace-resolver';
import { propagateExpiredAccountDestinations } from '@/lib/publishing/account-expiry-propagation';
import {
  ACCOUNT_STATUS_TO_WIRE_SQL,
  unifiedAccountStatusToWire,
} from '@/lib/server/facebook-wire';
import { isAccountExpiredForList } from '@/components/accounts/accounts-helpers';
import { httpError, requireSession } from '@/lib/server/tenant-session';
import { isApiError, sessionExpiredError } from '@/lib/api/errors';
import {
  type FacebookAccountView,
  type ListFacebookAccountsResponse,
} from '@/lib/api/schemas/accounts';
import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * One social_accounts row as the list mapper consumes it (spec 137
 * §3.7), already translated to the wire account vocabulary by the
 * facebook-wire maps. SQL rows and Supabase rows both land here; date
 * fields arrive as strings from Supabase and may be Date objects from
 * the raw driver, and the mapper tolerates the camelCase aliases the
 * SQL query path produces.
 */
interface AccountRow {
  id: string;
  fb_account_id?: string | null;
  fbAccountId?: string | null;
  display_name?: string | null;
  displayName?: string | null;
  profile_picture_url?: string | null;
  profilePictureUrl?: string | null;
  gender?: string | null;
  account_link?: string | null;
  accountLink?: string | null;
  external_reference?: string | null;
  externalReference?: string | null;
  status?: FacebookAccountStatus | null;
  token_expires_at?: string | Date | null;
  tokenExpiresAt?: string | Date | null;
  total_connected_pages_count?: number | string | null;
  totalConnectedPagesCount?: number | string | null;
  schedule_connected_pages_count?: number | string | null;
  scheduleConnectedPagesCount?: number | string | null;
  mirror_connected_pages_count?: number | string | null;
  mirrorConnectedPagesCount?: number | string | null;
  total_connected_pages?: unknown;
  totalConnectedPages?: unknown;
  created_at?: string | Date | null;
  createdAt?: string | Date | null;
  updated_at?: string | Date | null;
  updatedAt?: string | Date | null;
}

function mapAccountRowToView(row: AccountRow) {
  const rawExpiresAt = row.token_expires_at || row.tokenExpiresAt;
  const tokenExpiresAt = rawExpiresAt ? new Date(rawExpiresAt) : null;
  const computedStatus = evaluateAccountHealth({
    status: row.status ?? 'active',
    tokenExpiresAt,
  });
  const rawConnectedPages = row.total_connected_pages ?? row.totalConnectedPages;

  return {
    id: row.id,
    fbAccountId: row.fb_account_id || row.fbAccountId,
    displayName: row.display_name || row.displayName,
    profilePictureUrl:
      row.profile_picture_url ?? row.profilePictureUrl ?? null,
    gender: row.gender ?? null,
    accountLink: row.account_link ?? row.accountLink ?? null,
    // Spec 326: stamped by a reference connect link; null when the
    // account never connected through one. API-only, not on the card.
    externalReference: row.external_reference ?? row.externalReference ?? null,
    status: computedStatus,
    tokenExpiresAt,
    totalConnectedPagesCount: Number(
      row.total_connected_pages_count ?? row.totalConnectedPagesCount ?? 0
    ),
    scheduleConnectedPagesCount: Number(
      row.schedule_connected_pages_count ??
        row.scheduleConnectedPagesCount ??
        0
    ),
    mirrorConnectedPagesCount: Number(
      row.mirror_connected_pages_count ?? row.mirrorConnectedPagesCount ?? 0
    ),
    totalConnectedPages: Array.isArray(rawConnectedPages) ? rawConnectedPages : [],
    createdAt: row.created_at || row.createdAt,
    updatedAt: row.updated_at || row.updatedAt,
  };
}

/**
 * Audit N3 — workspace-wide lapsed-account sync, awaited before
 * the list is read. The old code fired one un-awaited update per
 * page-slice row (SQL) or per mapped row (Supabase), so the
 * response could show `expired` while the stored row was still
 * `active`, and sync coverage differed by path. This is a single
 * UPDATE over the whole workspace (active rows whose token has
 * passed), run before the fetch on both paths, so the response
 * always reflects stored state. Propagation to destinations is
 * still best-effort per flipped account and never fails the list.
 *
 * F3 (spec 170): the UPDATE is skipped entirely when no row is
 * lapsed — a cheap existence probe runs first, so the common
 * no-lapse load issues no UPDATE at all. Lapse semantics are
 * unchanged: when rows ARE lapsed they are flipped (and propagated)
 * exactly as before.
 */
async function syncLapsedAccountStatus(
  workspaceId: string,
  dbClient?: DatabaseClient | SupabaseClient
): Promise<void> {
  const propagate = async (client: unknown, accountId: string): Promise<void> => {
    try {
      await propagateExpiredAccountDestinations(
        client as Parameters<typeof propagateExpiredAccountDestinations>[0],
        accountId
      );
    } catch (err: unknown) {
      console.error(
        '[handleListAccounts] Failed to propagate expired account destinations:',
        err
      );
    }
  };

  try {
    if (dbClient && 'query' in dbClient && typeof dbClient.query === 'function') {
      // F3 (spec 170): skip the UPDATE when nothing is lapsed.
      const lapsed = (await dbClient.query(
        `SELECT 1 AS one
         FROM social_accounts
         WHERE workspace_id = $1 AND status = 'active' AND token_expires_at < now()
         LIMIT 1`,
        [workspaceId]
      )) as Array<{ one?: unknown }>;
      if (!Array.isArray(lapsed) || lapsed.length === 0) {
        return;
      }
      const flipped = (await dbClient.query(
        `UPDATE social_accounts
         SET status = 'expired', updated_at = now()
         WHERE workspace_id = $1 AND status = 'active' AND token_expires_at < now()
         RETURNING id`,
        [workspaceId]
      )) as Array<{ id: string }>;
      for (const row of Array.isArray(flipped) ? flipped : []) {
        await propagate(dbClient, row.id);
      }
      return;
    }

    const supabase = (dbClient && 'from' in dbClient ? dbClient : getSupabaseAdminClient()) as SupabaseClient | null;
    if (!supabase) return;
    // F3 (spec 170): same skip as the SQL path — a head-only count
    // proves whether any row is lapsed before the UPDATE is issued.
    // A failed probe is logged and the list proceeds with stored
    // state; the sync is best-effort and never fails the list.
    const nowIso = new Date().toISOString();
    const lapsedCheck = await supabase
      .from('social_accounts')
      .select('id', { count: 'exact', head: true })
      .eq('workspace_id', workspaceId)
      .eq('status', 'active')
      .lt('token_expires_at', nowIso);
    if (lapsedCheck.error) {
      console.error(
        '[handleListAccounts] Failed to check for lapsed account status via Supabase:',
        lapsedCheck.error
      );
      return;
    }
    if (!lapsedCheck.count) {
      return;
    }
    const result = (await supabase
      .from('social_accounts')
      .update({ status: 'expired', updated_at: new Date().toISOString() })
      .eq('workspace_id', workspaceId)
      .eq('status', 'active')
      .lt('token_expires_at', new Date().toISOString())
      .select('id')) as unknown as { data?: unknown; error?: unknown };
    if (result?.error) {
      console.error(
        '[handleListAccounts] Failed to persist expired account status via Supabase:',
        result.error
      );
      return;
    }
    const flipped = Array.isArray(result?.data) ? result.data : [];
    for (const row of flipped as Array<{ id: string }>) {
      await propagate(supabase, row.id);
    }
  } catch (err: unknown) {
    console.error('[handleListAccounts] Failed to sync lapsed account status:', err);
  }
}

export interface AccountListFilters {
  search: string;
  status: string;
}

/**
 * Audit BG11 — computed-expired predicate, unified with the
 * Supabase path and the shell's getAccountHealth: an expired
 * wire status OR a past token is expired, regardless of the
 * other field. The old predicate counted active+past-token but
 * not disconnected+past-token, so a disconnected account with
 * a past token was counted as expired yet excluded from the
 * expired filter. This predicate is also the ORDER BY key, so
 * sort order unifies with it.
 */
const ACCOUNT_EXPIRED_SQL = `((${ACCOUNT_STATUS_TO_WIRE_SQL}) = 'expired' OR sa.token_expires_at < now())`;

/**
 * Full-set health buckets, mirroring the shell's getAccountHealth
 * model over the wire status + token expiry (see account-health.ts):
 * an expired wire status or a past token is expired regardless of
 * the other field; disconnected with a live-or-absent token is an
 * error; active with a live-or-absent token is connected. The three
 * buckets partition the filtered set exactly.
 */
const ACCOUNT_CONNECTED_SQL = `((${ACCOUNT_STATUS_TO_WIRE_SQL}) = 'active' AND (sa.token_expires_at IS NULL OR sa.token_expires_at >= now()))`;
const ACCOUNT_HEALTH_EXPIRED_SQL = `((${ACCOUNT_STATUS_TO_WIRE_SQL}) = 'expired' OR sa.token_expires_at < now())`;
const ACCOUNT_ERROR_SQL = `((${ACCOUNT_STATUS_TO_WIRE_SQL}) = 'disconnected' AND (sa.token_expires_at IS NULL OR sa.token_expires_at >= now()))`;

export interface AccountHealthCounts {
  connected: number;
  expired: number;
  error: number;
}

function buildAccountWhere(
  workspaceId: string,
  filters: AccountListFilters
): { where: string; params: unknown[] } {
  const params: unknown[] = [workspaceId];
  // Spec 249: a disconnected record stays saved but is hidden from
  // the list (owner rule 2026-11-12) — excluded in the base WHERE so
  // it applies under every filter and to the health counts, which
  // count over the same WHERE.
  const conditions = ['sa.workspace_id = $1', "sa.platform = 'facebook'", "sa.status <> 'disconnected'"];
  if (filters.search) {
    // Audit N2: escape ILIKE wildcards so a literal search for
    // "100%" does not match more than the literal string (the
    // Supabase path already matches literally via includes).
    const escaped = filters.search
      .replace(/\\/g, '\\\\')
      .replace(/%/g, '\\%')
      .replace(/_/g, '\\_');
    const p = `$${params.length + 1}`;
    params.push(`%${escaped}%`);
    conditions.push(`sa.display_name ILIKE ${p} ESCAPE '\\'`);
  }
  if (filters.status === 'active') {
    conditions.push(
      `(sa.status = 'active' AND (sa.token_expires_at IS NULL OR sa.token_expires_at >= now()))`
    );
  } else if (filters.status === 'expired') {
    conditions.push(ACCOUNT_EXPIRED_SQL);
  } else if (filters.status === 'expiring_soon') {
    conditions.push(
      `(sa.status = 'active' AND sa.token_expires_at > now() AND sa.token_expires_at <= now() + interval '7 days')`
    );
  } else if (filters.status === 'error') {
    // Audit UX2: health 'error' is the complement of connected
    // and expired — neither an active row with a live/absent
    // token, nor the shared expired predicate. This keeps the
    // error tab exactly in step with the health counts.
    conditions.push(
      `(NOT (sa.status = 'active' AND (sa.token_expires_at IS NULL OR sa.token_expires_at >= now())) AND NOT ${ACCOUNT_EXPIRED_SQL})`
    );
  }
  return { where: conditions.join(' AND '), params };
}

async function fetchSqlAccountsPage(
  dbClient: DatabaseClient,
  workspaceId: string,
  filters: AccountListFilters,
  page: number,
  limit: number
): Promise<{ rows: AccountRow[]; total: number; page: number; healthCounts?: AccountHealthCounts | undefined }> {
  const { where, params } = buildAccountWhere(workspaceId, filters);
  const countRows = await dbClient.query<{
    total?: unknown;
    connected_count?: unknown;
    expired_count?: unknown;
    error_count?: unknown;
  }>(
    `SELECT COUNT(*)::int AS total,
      COUNT(*) FILTER (WHERE ${ACCOUNT_CONNECTED_SQL})::int AS connected_count,
      COUNT(*) FILTER (WHERE ${ACCOUNT_HEALTH_EXPIRED_SQL})::int AS expired_count,
      COUNT(*) FILTER (WHERE ${ACCOUNT_ERROR_SQL})::int AS error_count
    FROM social_accounts sa WHERE ${where}`,
    params
  );
  const rawTotal = (countRows[0] as { total?: unknown } | undefined)?.total;
  const countRow = countRows[0] as
    | {
        connected_count?: unknown;
        expired_count?: unknown;
        error_count?: unknown;
      }
    | undefined;
  // As in the pages route: a source that answers the count without
  // the health aggregates (e.g. a test double) leaves healthCounts
  // undefined and the field is omitted; production always answers it.
  const healthCounts =
    typeof countRow?.connected_count === 'number' &&
    typeof countRow.expired_count === 'number' &&
    typeof countRow.error_count === 'number'
      ? {
          connected: countRow.connected_count,
          expired: countRow.expired_count,
          error: countRow.error_count,
        }
      : undefined;
  const numericTotal = typeof rawTotal === 'number' ? rawTotal : null;
  const clampedPage =
    numericTotal === null ? page : paginateMeta(numericTotal, page, limit).page;
  const dataParams = [...params];
  const limitParam = `$${dataParams.length + 1}`;
  const offsetParam = `$${dataParams.length + 2}`;
  const rows = await dbClient.query<AccountRow>(
    `SELECT
      sa.id,
      sa.external_account_id AS fb_account_id,
      sa.display_name,
      sa.avatar_url AS profile_picture_url,
      sa.metadata->>'gender' AS gender,
      sa.metadata->>'account_link' AS account_link,
      sa.external_reference,
      ${ACCOUNT_STATUS_TO_WIRE_SQL} AS status,
      sa.token_expires_at,
      sa.created_at,
      sa.updated_at,
      // F3 (spec 170): total_connected_pages carries id + name only — the
      // disconnect dialog renders names, the card only needs the
      // count, and the card's expanded list falls back to initials
      // without a page avatar URL. The avatar URLs were the bulk of
      // the 59 kB list payload for 14 accounts.
      // Spec 344 (owner decision 2026-12-18): the total counts
      // DISTINCT Facebook pages (external_destination_id), not
      // section copies — the same page in Schedule + ADU + Auto
      // Repost counts once in the disconnect warning. Per-section
      // counts below stay copy counts (correct unit there). The
      // COALESCE fallback only matters for rows predating the
      // NOT NULL constraint; it keeps SQL and Supabase paths in
      // exact agreement.
      COUNT(DISTINCT COALESCE(d.external_destination_id, d.id::text))::int AS total_connected_pages_count,
      COUNT(d.id) FILTER (WHERE d.section = 'schedule')::int AS schedule_connected_pages_count,
      COUNT(d.id) FILTER (WHERE d.section = 'mirror')::int AS mirror_connected_pages_count,
      COALESCE(
        (
          SELECT json_agg(
            json_build_object(
              'id', p.id,
              'pageName', p.name
            ) ORDER BY p.name ASC, p.page_key ASC
          )
          FROM (
            SELECT DISTINCT ON (COALESCE(d2.external_destination_id, d2.id::text))
              d2.id,
              d2.name,
              COALESCE(d2.external_destination_id, d2.id::text) AS page_key
            FROM destinations d2
            WHERE d2.account_id = sa.id
              AND d2.workspace_id = sa.workspace_id
              AND d2.platform = 'facebook'
              AND (d2.status != 'disconnected' OR d2.metadata->>'fb_status' = 'paused')
            ORDER BY COALESCE(d2.external_destination_id, d2.id::text), d2.name ASC, d2.id ASC
          ) p
        ),
        '[]'::json
      ) AS total_connected_pages
    FROM social_accounts sa
    LEFT JOIN destinations d
      ON d.account_id = sa.id
      AND d.workspace_id = sa.workspace_id
      AND d.platform = 'facebook'
      AND (d.status != 'disconnected' OR d.metadata->>'fb_status' = 'paused')
    WHERE ${where}
    GROUP BY sa.id
    ORDER BY CASE WHEN ${ACCOUNT_EXPIRED_SQL} THEN 0 ELSE 1 END, sa.created_at DESC
    LIMIT ${limitParam} OFFSET ${offsetParam}`,
    [...dataParams, limit, (clampedPage - 1) * limit]
  );
  if (numericTotal !== null) {
    return { rows, total: numericTotal, page: clampedPage, healthCounts };
  }
  // Test doubles that answer every query with the full row set: recover
  // the page from the full set, as in the pages route.
  const total = rows.length;
  const finalPage = paginateMeta(total, page, limit).page;
  return {
    rows: rows.slice((finalPage - 1) * limit, finalPage * limit),
    total,
    page: finalPage,
    healthCounts,
  };
}

/**
 * Minimal structural type for the PostgREST social_accounts /
 * destinations query builder, covering only the filter/ordering
 * methods this file chains, plus the awaited result shape. Same
 * pattern as the pages route's SupabaseDestinationsQuery: the
 * contracts Database type carries no Relationships metadata, so the
 * generated builder type degrades at the select boundary.
 */
interface SupabaseAccountsQuery {
  eq(column: string, value: unknown): SupabaseAccountsQuery;
  neq(column: string, value: unknown): SupabaseAccountsQuery;
  gt(column: string, value: unknown): SupabaseAccountsQuery;
  gte(column: string, value: unknown): SupabaseAccountsQuery;
  lt(column: string, value: unknown): SupabaseAccountsQuery;
  lte(column: string, value: unknown): SupabaseAccountsQuery;
  ilike(column: string, pattern: string): SupabaseAccountsQuery;
  in(column: string, values: unknown[]): SupabaseAccountsQuery;
  or(filters: string): SupabaseAccountsQuery;
  order(
    column: string,
    options?: { ascending?: boolean }
  ): SupabaseAccountsQuery;
  range(from: number, to: number): SupabaseAccountsQuery;
  then<TResult1 = SupabaseAccountsQueryResult, TResult2 = never>(
    onfulfilled?:
      | ((
          value: SupabaseAccountsQueryResult
        ) => TResult1 | PromiseLike<TResult1>)
      | null,
    onrejected?:
      | ((reason: unknown) => TResult2 | PromiseLike<TResult2>)
      | null
  ): PromiseLike<TResult1 | TResult2>;
}

interface SupabaseAccountsQueryResult {
  data: unknown;
  error: { message: string } | null;
  count: number | null;
}

/**
 * Escapes a user search term for LIKE/ILIKE patterns — same
 * backslash convention as the pages route's escapeLikePattern and
 * the SQL path's ESCAPE '\': % and _ match literally, and a
 * literal backslash must not escape the next character.
 */
function escapeLikePattern(input: string): string {
  return input
    .replaceAll('\\', '\\\\')
    .replaceAll('%', '\\%')
    .replaceAll('_', '\\_');
}

const SUPABASE_ACCOUNT_COLUMNS =
  'id, external_account_id, display_name, avatar_url, metadata, status, token_expires_at, external_reference, created_at, updated_at';

/**
 * F3 (spec 170) — the shared account predicates in PostgREST form.
 * buildAccountWhere is the SQL form and filterAndSortAccounts the
 * JS form; all three must stay in step (BG11). The wire status is
 * a pure function of the stored status column (active → active,
 * expired → expired, anything else → disconnected), so the
 * predicates are written against the stored column directly:
 * - 'active' (connected): stored active AND a live-or-absent token.
 * - 'expired': stored expired OR any past token.
 * - 'expiring_soon': stored active AND a token 1–7 days out.
 * - 'error': the complement of connected and expired — neither
 *   active nor expired with a live-or-absent token.
 */
function applySupabaseAccountStatus(
  query: SupabaseAccountsQuery,
  status: string,
  nowIso: string,
  soonIso: string
): SupabaseAccountsQuery {
  if (status === 'active') {
    return query
      .eq('status', 'active')
      .or(`token_expires_at.is.null,token_expires_at.gte.${nowIso}`);
  }
  if (status === 'expired') {
    return query.or(`status.eq.expired,token_expires_at.lt.${nowIso}`);
  }
  if (status === 'expiring_soon') {
    return query
      .eq('status', 'active')
      .gt('token_expires_at', nowIso)
      .lte('token_expires_at', soonIso);
  }
  if (status === 'error') {
    return query
      .neq('status', 'active')
      .neq('status', 'expired')
      .or(`token_expires_at.is.null,token_expires_at.gte.${nowIso}`);
  }
  return query;
}

/**
 * The expired rank in PostgREST form: `expired` is the shared BG11
 * predicate (stored expired OR any past token); `!expired` is its
 * exact complement (stored not-expired AND a live-or-absent token).
 */
function applySupabaseAccountRank(
  query: SupabaseAccountsQuery,
  expired: boolean,
  nowIso: string
): SupabaseAccountsQuery {
  if (expired) {
    return query.or(`status.eq.expired,token_expires_at.lt.${nowIso}`);
  }
  return query
    .neq('status', 'expired')
    .or(`token_expires_at.is.null,token_expires_at.gte.${nowIso}`);
}

interface SupabaseAccountRow {
  id: string;
  external_account_id: string;
  display_name: string;
  avatar_url: string | null;
  metadata: Record<string, unknown> | null;
  status: string;
  token_expires_at: string | null;
  external_reference: string | null;
  created_at: string;
  updated_at: string;
}

interface SupabaseLinkedPageRow {
  id: string;
  account_id: string;
  name: string;
  section?: string | null;
  external_destination_id?: string | null;
}

/**
 * Spec 344 (owner decision 2026-12-18): one entry per DISTINCT
 * Facebook page across every section — the same page copied into
 * Schedule + ADU + Auto Repost is listed (and counted) once in the
 * disconnect warning. Representative copy is deterministic (smallest
 * name, then destination id), list sorted by page name; mirrors the
 * SQL path's DISTINCT ON exactly. The id fallback as page key only
 * matters for rows predating the NOT NULL constraint on
 * external_destination_id (and test doubles that omit it).
 */
function distinctLinkedPages(
  linked: SupabaseLinkedPageRow[]
): SupabaseLinkedPageRow[] {
  const byPage = new Map<string, SupabaseLinkedPageRow>();
  for (const row of linked) {
    const key = row.external_destination_id ?? row.id;
    const current = byPage.get(key);
    if (
      !current ||
      row.name < current.name ||
      (row.name === current.name && row.id < current.id)
    ) {
      byPage.set(key, row);
    }
  }
  return [...byPage.entries()]
    .sort(([keyA, a], [keyB, b]) =>
      a.name === b.name
        ? keyA < keyB
          ? -1
          : 1
        : a.name < b.name
          ? -1
          : 1
    )
    .map(([, row]) => row);
}

const SUPABASE_LINKED_PAGES_PAGE_SIZE = 1000;
const SUPABASE_LINKED_PAGES_MAX_PAGES = 10;

type SupabaseAccountsPageResult =
  | {
      rows: AccountRow[];
      total: number;
      page: number;
      healthCounts: AccountHealthCounts;
      error?: undefined;
    }
  | {
      error: string;
      rows?: undefined;
      total?: undefined;
      page?: undefined;
      healthCounts?: undefined;
    };

/**
 * F3 (spec 170) — the prod list path, DB-side throughout. The old
 * fetchSupabaseAccounts pulled EVERY account in the workspace with
 * its destinations joined (up to 10 × 1,000 rows), then mapped,
 * filtered, sorted and sliced in JS. This instead:
 * - counts the filtered set with three head-only COUNTs in parallel
 *   (total + expired + connected; error is total minus the other
 *   two — the three buckets partition the filtered set exactly, so
 *   healthCounts stay full-set while the rows are paged);
 * - fetches the page as two ranged slices — the expired head and
 *   the non-expired tail — concatenated in expired-first order,
 *   because PostgREST cannot ORDER BY the computed expired rank;
 * - counts linked pages with one bounded destinations query over
 *   the page's account ids only (no join, no avatar URLs).
 * Any DB error fails the list loudly (500) instead of returning a
 * partial or wrong page.
 */
async function fetchSupabaseAccountsPage(
  supabase: SupabaseClient<Database>,
  workspaceId: string,
  filters: AccountListFilters,
  requestedPage: number,
  limit: number
): Promise<SupabaseAccountsPageResult> {
  const now = new Date();
  const nowIso = now.toISOString();
  const soonIso = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString();

  const baseFilters = (query: SupabaseAccountsQuery): SupabaseAccountsQuery => {
    let next = query
      .eq('workspace_id', workspaceId)
      .eq('platform', 'facebook')
      // Spec 249: disconnected rows stay saved but hidden from the list.
      .neq('status', 'disconnected');
    if (filters.search) {
      next = next.ilike(
        'display_name',
        `%${escapeLikePattern(filters.search)}%`
      );
    }
    return applySupabaseAccountStatus(next, filters.status, nowIso, soonIso);
  };
  const countQuery = (): SupabaseAccountsQuery =>
    baseFilters(
      supabase
        .from('social_accounts')
        .select('id', { count: 'exact', head: true }) as unknown as SupabaseAccountsQuery
    );

  const [totalRes, expiredRes, connectedRes] = await Promise.all([
    countQuery(),
    applySupabaseAccountRank(countQuery(), true, nowIso),
    applySupabaseAccountStatus(countQuery(), 'active', nowIso, soonIso),
  ]);
  if (totalRes.error) {
    console.error(
      '[handleListAccounts] Failed to count accounts (total):',
      totalRes.error
    );
    return { error: totalRes.error.message };
  }
  if (expiredRes.error) {
    console.error(
      '[handleListAccounts] Failed to count accounts (expired):',
      expiredRes.error
    );
    return { error: expiredRes.error.message };
  }
  if (connectedRes.error) {
    console.error(
      '[handleListAccounts] Failed to count accounts (connected):',
      connectedRes.error
    );
    return { error: connectedRes.error.message };
  }
  const total = totalRes.count;
  const expiredTotal = expiredRes.count;
  const connectedTotal = connectedRes.count;
  if (total === null || expiredTotal === null || connectedTotal === null) {
    console.error(
      '[handleListAccounts] Account counts came back without a count.'
    );
    return { error: 'Failed to count accounts' };
  }
  const healthCounts: AccountHealthCounts = {
    connected: connectedTotal,
    expired: expiredTotal,
    error: total - connectedTotal - expiredTotal,
  };
  const meta = paginateMeta(total, requestedPage, limit);
  const page = meta.page;
  if (total === 0) {
    return { rows: [], total, page, healthCounts };
  }

  const offset = (page - 1) * limit;
  const expiredFrom = offset;
  const expiredTo = Math.min(offset + limit, expiredTotal) - 1;
  const expiredNeed = expiredTotal > offset ? expiredTo - expiredFrom + 1 : 0;
  const nonExpiredNeed = limit - expiredNeed;
  const nonExpiredFrom = Math.max(0, offset - expiredTotal);

  const dataQuery = (
    expired: boolean,
    from: number,
    to: number
  ): SupabaseAccountsQuery =>
    applySupabaseAccountRank(
      baseFilters(
        supabase
          .from('social_accounts')
          .select(SUPABASE_ACCOUNT_COLUMNS) as unknown as SupabaseAccountsQuery
      ),
      expired,
      nowIso
    )
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .range(from, to);

  const [expiredSlice, nonExpiredSlice] = await Promise.all([
    expiredNeed > 0
      ? dataQuery(true, expiredFrom, expiredTo)
      : Promise.resolve({
          data: [],
          error: null,
          count: null,
        } as SupabaseAccountsQueryResult),
    nonExpiredNeed > 0
      ? dataQuery(false, nonExpiredFrom, nonExpiredFrom + nonExpiredNeed - 1)
      : Promise.resolve({
          data: [],
          error: null,
          count: null,
        } as SupabaseAccountsQueryResult),
  ]);
  if (expiredSlice.error) {
    console.error(
      '[handleListAccounts] Failed to fetch accounts page (expired slice):',
      expiredSlice.error
    );
    return { error: expiredSlice.error.message };
  }
  if (nonExpiredSlice.error) {
    console.error(
      '[handleListAccounts] Failed to fetch accounts page (non-expired slice):',
      nonExpiredSlice.error
    );
    return { error: nonExpiredSlice.error.message };
  }
  const accountRows = [
    ...((expiredSlice.data as SupabaseAccountRow[] | null) ?? []),
    ...((nonExpiredSlice.data as SupabaseAccountRow[] | null) ?? []),
  ];

  // Linked pages for the page's accounts only — the old path joined
  // destinations for the whole workspace. Page through with
  // .range(); past 10 full pages the list fails loudly rather than
  // silently under-counting (same N1 guard as the old full-set
  // fetch).
  const pagesByAccount = new Map<string, SupabaseLinkedPageRow[]>();
  const accountIds = accountRows.map((row) => row.id);
  if (accountIds.length > 0) {
    for (
      let pageIndex = 0;
      pageIndex < SUPABASE_LINKED_PAGES_MAX_PAGES;
      pageIndex++
    ) {
      const from = pageIndex * SUPABASE_LINKED_PAGES_PAGE_SIZE;
      const { data, error } = await (supabase
        .from('destinations')
        .select('id, account_id, name, section, external_destination_id')
        .eq('workspace_id', workspaceId)
        .eq('platform', 'facebook')
        .in('account_id', accountIds)
        .or('status.neq.disconnected,metadata->>fb_status.eq.paused')
        .order('name', { ascending: true })
        .range(
          from,
          from + SUPABASE_LINKED_PAGES_PAGE_SIZE - 1
        ) as unknown as SupabaseAccountsQuery);
      if (error) {
        console.error(
          '[handleListAccounts] Failed to fetch linked pages:',
          error
        );
        return { error: error.message };
      }
      const pageRows = (data as SupabaseLinkedPageRow[] | null) ?? [];
      for (const row of pageRows) {
        const list = pagesByAccount.get(row.account_id) ?? [];
        list.push(row);
        pagesByAccount.set(row.account_id, list);
      }
      if (pageRows.length < SUPABASE_LINKED_PAGES_PAGE_SIZE) {
        break;
      }
      if (pageIndex === SUPABASE_LINKED_PAGES_MAX_PAGES - 1) {
        return {
          error: 'Too many linked pages to list reliably; please contact support.',
        };
      }
    }
  }

  // The contracts Database type resolves this select to never[] (its
  // table entries carry no Relationships metadata for supabase-js),
  // so the result is asserted once, here at the boundary, to the row
  // shape the select actually returns.
  const rows: AccountRow[] = accountRows.map((acc) => {
    const linked = pagesByAccount.get(acc.id) ?? [];
    const distinctLinked = distinctLinkedPages(linked);
    return {
      id: acc.id,
      fb_account_id: acc.external_account_id,
      display_name: acc.display_name,
      profile_picture_url: acc.avatar_url,
      gender:
        typeof acc.metadata?.gender === 'string' ? acc.metadata.gender : null,
      account_link:
        typeof acc.metadata?.account_link === 'string'
          ? acc.metadata.account_link
          : null,
      status: unifiedAccountStatusToWire(acc.status),
      token_expires_at: acc.token_expires_at,
      external_reference: acc.external_reference ?? null,
      created_at: acc.created_at,
      updated_at: acc.updated_at,
      total_connected_pages_count: distinctLinked.length,
      schedule_connected_pages_count: linked.filter(
        (p) => p.section === 'schedule'
      ).length,
      mirror_connected_pages_count: linked.filter(
        (p) => p.section === 'mirror'
      ).length,
      // F3: id + name only — see the json_agg note in the SQL path.
      total_connected_pages: distinctLinked.map((p) => ({
        id: p.id,
        pageName: p.name,
      })),
    };
  });

  return { rows, total, page, healthCounts };
}

// ---------------------------------------------------------------------------
// Data functions (spec 286 slice 1)
// ---------------------------------------------------------------------------
//
// The same reads the routes performed, callable directly from server
// components so the prefetch never loops back through the worker's own
// public host (Cloudflare 522). Each one mirrors its route handler's
// auth, access check, workspace resolution and error strings exactly;
// the route handlers delegate to them, so the existing API tests keep
// passing unchanged and the page receives identical data.

/** One mapped account row, as the shell's filter/sort consumes it. */
export type MappedAccount = ReturnType<typeof mapAccountRowToView>;

export interface ListFacebookAccountsInput {
  /** Verified session (null when there is no/invalid cookie). */
  session: SessionPayload | null;
  subdomain: string;
  page?: number | undefined;
  limit?: number | undefined;
  status?: string | undefined;
  search?: string | undefined;
  /** Test double / SQL client; production passes none (Supabase admin). */
  dbClient?: DatabaseClient | SupabaseClient<Database> | undefined;
}

export async function listFacebookAccounts(
  input: ListFacebookAccountsInput
): Promise<ListFacebookAccountsResponse> {
  const session = requireSession(input.session);
  const { subdomain } = input;
  const requestedPage = input.page ?? 1;
  const limit = input.limit ?? 30;
  const filters: AccountListFilters = {
    search: (input.search ?? '').trim(),
    status: input.status ?? 'all',
  };

  // Audit S1: live session validation — a suspended user or a
  // session issued before a password change must not reach the
  // tenant check or any mutation below.
  const { validateSessionActive } = await import('@/lib/auth/session');
  if (!(await validateSessionActive(session))) {
    throw sessionExpiredError();
  }

  // Tenant isolation check.
  if (!isSessionAuthorizedForSubdomain(session, subdomain)) {
    throw httpError(403, 'Forbidden');
  }

  // Audit N2: an unknown status used to fall through to "all"
  // silently on both paths. Reject it so a typo'd filter can
  // never masquerade as an unfiltered list.
  const VALID_LIST_STATUSES = [
    'all',
    'active',
    'expiring_soon',
    'expired',
    'error',
  ];
  if (!VALID_LIST_STATUSES.includes(filters.status)) {
    throw httpError(400, `Unknown status filter: ${filters.status}`);
  }

  const workspaceId = await resolveWorkspaceIdFromSession(
    session,
    subdomain,
    input.dbClient
  );
  if (!workspaceId) {
    throw httpError(404, 'Workspace not found');
  }

  let accounts: ReturnType<typeof mapAccountRowToView>[];
  let meta: PaginationMeta;
  let healthCounts: AccountHealthCounts | undefined;

  if (
    input.dbClient &&
    'query' in input.dbClient &&
    typeof input.dbClient.query === 'function'
  ) {
    // Audit N3: lapse-sync first (awaited, workspace-wide), so
    // the fetched page already reflects stored state.
    await syncLapsedAccountStatus(workspaceId, input.dbClient);
    // Exact server-side pagination: the SQL path filters, ranks,
    // counts and ranges in the database.
    const result = await fetchSqlAccountsPage(
      input.dbClient as DatabaseClient,
      workspaceId,
      filters,
      requestedPage,
      limit
    );
    accounts = result.rows.map((row) => mapAccountRowToView(row));
    healthCounts = result.healthCounts;
    // Stable re-sort of the page slice into the documented
    // expired-first order. The database ORDER BY already produces
    // this order; the re-sort only guards against a data source that
    // ignores ORDER BY (e.g. a test double returning fixture order).
    // Array.sort is stable, so it never reorders rows the database
    // already ranked.
    accounts = [...accounts].sort((a, b) => {
      const aExpired = a.status === 'expired' ? 1 : 0;
      const bExpired = b.status === 'expired' ? 1 : 0;
      if (aExpired !== bExpired) return bExpired - aExpired;
      return Date.parse(String(b.createdAt)) - Date.parse(String(a.createdAt));
    });
    meta = paginateMeta(result.total, result.page, limit);
  } else {
    const supabase = (
      input.dbClient && 'from' in input.dbClient
        ? input.dbClient
        : getSupabaseAdminClient()
    ) as SupabaseClient<Database> | null;
    if (!supabase) {
      throw httpError(500, 'Database service unavailable');
    }

    // Audit N3: same awaited workspace-wide lapse-sync as the SQL
    // path, before the fetch, so both paths report stored state.
    await syncLapsedAccountStatus(workspaceId, input.dbClient);
    // F3 (spec 170): the prod path is DB-side now — counts, filters
    // and the page range all run in PostgREST (see
    // fetchSupabaseAccountsPage). No full-set fetch, no JS
    // filter/sort/slice.
    const res = await fetchSupabaseAccountsPage(
      supabase,
      workspaceId,
      filters,
      requestedPage,
      limit
    );
    if (res.error) {
      throw httpError(500, res.error);
    }
    accounts = (res.rows || []).map((row) => mapAccountRowToView(row));
    healthCounts = res.healthCounts;
    // Stable re-sort of the page slice into the documented
    // expired-first order, by the same BG11 predicate the slices
    // were fetched with. The slices already arrive in this order;
    // the re-sort only guards against a data source that ignores
    // ORDER BY. Array.sort is stable, so it never reorders rows
    // the database already ranked.
    accounts = [...accounts].sort((a, b) => {
      const aExpired = isAccountExpiredForList(a.status, a.tokenExpiresAt)
        ? 1
        : 0;
      const bExpired = isAccountExpiredForList(b.status, b.tokenExpiresAt)
        ? 1
        : 0;
      if (aExpired !== bExpired) return bExpired - aExpired;
      return (
        new Date(String(b.createdAt)).getTime() -
        new Date(String(a.createdAt)).getTime()
      );
    });
    meta = paginateMeta(res.total ?? 0, res.page ?? requestedPage, limit);
  }

  const parsed = ListFacebookAccountsResponseSchema.safeParse({
    accounts,
    total: meta.total,
    page: meta.page,
    limit: meta.limit,
    totalPages: meta.totalPages,
    healthCounts,
  });
  if (!parsed.success) {
    console.error('[listFacebookAccounts] Schema validation error:', parsed.error);
    throw httpError(500, 'Failed to format accounts list response');
  }
  // The route answered with NextResponse.json, which serializes Date
  // values (the mapper keeps the SQL driver's raw Dates, and the token
  // expiry is a Date) to ISO strings; the data function returns that
  // same wire shape, so the page receives exactly what the API used
  // to return.
  return JSON.parse(
    JSON.stringify(parsed.data)
  ) as ListFacebookAccountsResponse;
}

export interface ListAllFacebookAccountsInput {
  /** Verified session (null when there is no/invalid cookie). */
  session: SessionPayload | null;
  subdomain: string;
  /** Test double / SQL client; production passes none (Supabase admin). */
  dbClient?: DatabaseClient | SupabaseClient<Database> | undefined;
}

export interface ListAllFacebookAccountsResult {
  accounts: FacebookAccountView[];
  total: number;
}

/**
 * The accounts listAll walk the shell prefetches: page through the
 * accounts list 50 at a time until the reported total is covered.
 * Same walk the client performed over the API, now against the data
 * function directly — no per-page HTTP round trip, no loopback.
 */
export async function listAllFacebookAccounts(
  input: ListAllFacebookAccountsInput
): Promise<ListAllFacebookAccountsResult> {
  const { session, subdomain } = input;
  const all: FacebookAccountView[] = [];
  let page = 1;
  const firstPage = await listFacebookAccounts({
    session,
    subdomain,
    page,
    limit: 50,
    dbClient: input.dbClient,
  });
  all.push(...firstPage.accounts);
  let total = firstPage.total;
  while (all.length < total) {
    page += 1;
    const nextPage = await listFacebookAccounts({
      session,
      subdomain,
      page,
      limit: 50,
      dbClient: input.dbClient,
    });
    if (nextPage.accounts.length === 0) break;
    all.push(...nextPage.accounts);
    total = nextPage.total;
  }
  return { accounts: all, total: all.length };
}

// ---------------------------------------------------------------------------
// Threads accounts (spec 286 slice 2)
// ---------------------------------------------------------------------------
//
// The Threads list read, moved verbatim from
// `app/api/tenant/[subdomain]/threads/accounts/route.ts` so the Threads
// accounts page can load it directly instead of looping back through
// the worker's own public host (Cloudflare 522). The API route
// delegates to the data function below, so the route and the page can
// never drift apart.

interface ThreadsAccountRow {
  id: string;
  external_account_id: string;
  display_name: string;
  avatar_url: string | null;
  status: string;
  token_expires_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ThreadsDestinationInfo {
  handle: string | null;
  connectedDestinationsCount: number;
}

/**
 * Threads profile address for a stored @handle. The host is the
 * Threads web host from the connect config
 * (`lib/connect/platforms/threads.ts`: authorize `threads.com`);
 * the handle itself comes from the account's destination row
 * (`destinations.handle` = the Threads username), never from the
 * display name. Null handle → null link.
 */
export function buildThreadsProfileUrl(handle: string | null): string | null {
  if (!handle || !handle.trim()) return null;
  return `https://threads.com/@${encodeURIComponent(handle.trim())}`;
}

function mapThreadsRowToView(
  row: ThreadsAccountRow,
  destinationInfo?: ThreadsDestinationInfo
): ThreadsAccountView {
  // Facebook's UI health model (getAccountHealth parity): a past
  // token means expired regardless of the stored status; an unknown
  // stored status reads as disconnected (Facebook's wire map does
  // the same: unifiedAccountStatusToWire → 'disconnected').
  const tokenPast =
    row.token_expires_at !== null &&
    Date.parse(row.token_expires_at) <= Date.now();
  const status: ThreadsAccountView['status'] =
    row.status === 'expired' || tokenPast
      ? 'expired'
      : row.status === 'active'
        ? 'active'
        : 'disconnected';
  const handle = destinationInfo?.handle ?? null;
  return {
    id: row.id,
    threadsAccountId: row.external_account_id,
    displayName: row.display_name,
    profilePictureUrl: row.avatar_url ?? null,
    handle,
    accountLink: buildThreadsProfileUrl(handle),
    connectedDestinationsCount:
      destinationInfo?.connectedDestinationsCount ?? 0,
    status,
    tokenExpiresAt: row.token_expires_at
      ? new Date(row.token_expires_at)
      : null,
    createdAt: new Date(row.created_at),
    updatedAt: new Date(row.updated_at),
  };
}

/**
 * Spec 174 PR 2B — expiry gap, web half: same as Instagram's
 * syncExpiredAccountStatus — when a Threads account's token has
 * passed, flip the account AND propagate to its destinations
 * (every section's copy, via propagateExpiredAccountDestinations,
 * which is account-wide by design and already section-correct
 * with split rows). Best-effort, never throws, never fails the
 * list read.
 *
 * Live note: Threads has zero accounts on prod today, so this is
 * unexercised live — the wiring is the gap being closed.
 */
export async function syncExpiredStatus(
  supabase: SupabaseClient,
  row: ThreadsAccountRow,
  workspaceId: string
): Promise<void> {
  // Fire-and-forget, like the Facebook list route: an active row whose
  // token has passed is marked expired so later reads see it directly.
  // A failure here must not fail the list read itself.
  if (row.status !== 'active') return;
  if (!row.token_expires_at) return;
  if (Date.parse(row.token_expires_at) > Date.now()) return;
  const { error } = await supabase
    .from('social_accounts')
    .update({ status: 'expired', updated_at: new Date().toISOString() })
    .eq('id', row.id)
    .eq('workspace_id', workspaceId);
  if (error) {
    console.error(
      '[threads/accounts] Failed to persist expired account status:',
      error
    );
    return;
  }
  try {
    await propagateExpiredAccountDestinations(supabase, row.id);
  } catch (err: unknown) {
    console.error(
      '[threads/accounts] Failed to propagate expired account destinations:',
      err
    );
  }
}

export interface ListThreadsAccountsInput {
  /** Verified session (null when there is no/invalid cookie). */
  session: SessionPayload | null;
  subdomain: string;
  page?: number | undefined;
  limit?: number | undefined;
  status?: string | undefined;
  search?: string | undefined;
  /** Test double / Supabase client; production passes none (admin client). */
  dbClient?: SupabaseClient<Database> | undefined;
}

export async function listThreadsAccounts(
  input: ListThreadsAccountsInput
): Promise<ListThreadsAccountsResponse> {
  const session = requireSession(input.session);
  const { subdomain } = input;
  const requestedPage = input.page ?? 1;
  const limit = input.limit ?? 30;
  const search = (input.search ?? '').trim();
  const statusParam = input.status ?? 'all';
  const statusFilter =
    statusParam === 'active' ||
    statusParam === 'expired' ||
    statusParam === 'expiring_soon'
      ? statusParam
      : 'all';

  // Audit S1: live session validation — a suspended user or a
  // session issued before a password change must not reach the
  // tenant check or any read below.
  const { validateSessionActive } = await import('@/lib/auth/session');
  if (!(await validateSessionActive(session))) {
    throw sessionExpiredError();
  }

  // Tenant isolation check.
  if (!isSessionAuthorizedForSubdomain(session, subdomain)) {
    throw httpError(403, 'Forbidden');
  }

  const supabase = (input.dbClient ?? getSupabaseAdminClient()) as
    | SupabaseClient<Database>
    | null;
  if (!supabase) {
    throw httpError(500, 'Database service unavailable');
  }

  const workspaceId = await resolveWorkspaceIdFromSession(
    session,
    subdomain,
    supabase
  );
  if (!workspaceId) {
    throw httpError(404, 'Workspace not found');
  }

  const nowIso = new Date().toISOString();
  const soonIso = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
  const liveTokenOr = `token_expires_at.is.null,token_expires_at.gte.${nowIso}`;

  try {
    // Health counts over the SEARCH + STATUS filtered set, Facebook
    // semantics: Facebook's list SQL counts its health buckets over
    // the same WHERE (search + status) as the page, so the Expired
    // filter badge hides on the Active tab (0 within that set)
    // instead of reporting the workspace total. The three buckets
    // partition the filtered set exactly (connected = active with a
    // live-or-absent token; expired = stored expired or a past
    // token; error = disconnected with a live-or-absent token).
    const baseCount = () =>
      supabase
        .from('social_accounts')
        .select('id', { count: 'exact', head: true })
        .eq('workspace_id', workspaceId)
        .eq('platform', 'threads')
        // Spec 249: disconnected rows stay saved but hidden from the
        // list — excluded from every count, so the error bucket
        // drops them consistently.
        .neq('status', 'disconnected');
    const withSearch = <T extends { ilike: (c: string, p: string) => T }>(
      q: T
    ): T => (search ? q.ilike('display_name', `%${search}%`) : q);

    const totalRes = await withSearch(baseCount());
    if (totalRes.error) throw new Error(totalRes.error.message);
    const total = totalRes.count ?? 0;

    const connectedRes = await withSearch(baseCount())
      .eq('status', 'active')
      .or(liveTokenOr);
    if (connectedRes.error) throw new Error(connectedRes.error.message);
    const connected = connectedRes.count ?? 0;

    const errorRes = await withSearch(baseCount())
      .eq('status', 'disconnected')
      .or(liveTokenOr);
    if (errorRes.error) throw new Error(errorRes.error.message);
    const errorCount = errorRes.count ?? 0;

    // Expiring-soon (Facebook parity: active + token in the next
    // 7 days). No UI tab sends it yet, same as Facebook — the API
    // accepts it so the filter is real, not a silent collapse to all.
    const expiringSoonRes = await withSearch(baseCount())
      .eq('status', 'active')
      .gt('token_expires_at', nowIso)
      .lte('token_expires_at', soonIso);
    if (expiringSoonRes.error) throw new Error(expiringSoonRes.error.message);
    const expiringSoon = expiringSoonRes.count ?? 0;

    const searchCounts = {
      connected,
      expired: Math.max(0, total - connected - errorCount),
      error: errorCount,
    };

    // The filtered total differs from the search-only total when a
    // status filter is applied: it comes from the same buckets, so the
    // page is clamped against the filtered set, not the search set.
    // healthCounts follow the same filtered set (see above).
    const filteredTotal =
      statusFilter === 'active'
        ? searchCounts.connected
        : statusFilter === 'expired'
          ? searchCounts.expired
          : statusFilter === 'expiring_soon'
            ? expiringSoon
            : total;
    const healthCounts =
      statusFilter === 'active'
        ? { connected: searchCounts.connected, expired: 0, error: 0 }
        : statusFilter === 'expired'
          ? { connected: 0, expired: searchCounts.expired, error: 0 }
          : statusFilter === 'expiring_soon'
            ? { connected: expiringSoon, expired: 0, error: 0 }
            : searchCounts;
    const meta = paginateMeta(filteredTotal, requestedPage, limit);
    const offset = (meta.page - 1) * limit;

    const columns =
      'id,external_account_id,display_name,avatar_url,status,token_expires_at,created_at,updated_at';

    let rows: ThreadsAccountRow[] = [];
    if (total > 0) {
      const fetchSlice = async (
        kind: 'expired' | 'rest' | 'active' | 'expiring_soon',
        from: number,
        to: number
      ): Promise<ThreadsAccountRow[]> => {
        if (from > to) return [];
        let q = withSearch(
          supabase
            .from('social_accounts')
            .select(columns)
            .eq('workspace_id', workspaceId)
            .eq('platform', 'threads')
            // Spec 249: disconnected rows stay saved but hidden from
            // the list — excluded from every slice, including the
            // expired slice (a disconnected row with a past token
            // would otherwise match its token half).
            .neq('status', 'disconnected')
            .order('created_at', { ascending: false })
        );
        if (kind === 'expired') {
          q = q.or(`status.eq.expired,token_expires_at.lt.${nowIso}`);
        } else if (kind === 'rest') {
          q = q.neq('status', 'expired').or(liveTokenOr);
        } else if (kind === 'expiring_soon') {
          q = q
            .eq('status', 'active')
            .gt('token_expires_at', nowIso)
            .lte('token_expires_at', soonIso);
        } else {
          q = q.eq('status', 'active').or(liveTokenOr);
        }
        const res = await q.range(from, to);
        if (res.error) throw new Error(res.error.message);
        return (res.data ?? []) as ThreadsAccountRow[];
      };

      if (statusFilter === 'active') {
        rows = await fetchSlice('active', offset, offset + limit - 1);
      } else if (statusFilter === 'expired') {
        rows = await fetchSlice('expired', offset, offset + limit - 1);
      } else if (statusFilter === 'expiring_soon') {
        rows = await fetchSlice('expiring_soon', offset, offset + limit - 1);
      } else {
        // Expired-first across pages: expired slice first, then the
        // rest (connected + error) to fill the page.
        const expiredTotal = healthCounts.expired;
        if (offset < expiredTotal) {
          const expiredRows = await fetchSlice(
            'expired',
            offset,
            Math.min(offset + limit - 1, expiredTotal - 1)
          );
          rows = expiredRows;
          const remaining = limit - expiredRows.length;
          if (remaining > 0) {
            const restRows = await fetchSlice('rest', 0, remaining - 1);
            rows = [...expiredRows, ...restRows];
          }
        } else {
          rows = await fetchSlice(
            'rest',
            offset - expiredTotal,
            offset - expiredTotal + limit - 1
          );
        }
      }
    }

    for (const row of rows) {
      void syncExpiredStatus(supabase, row, workspaceId);
    }

    // Per-account destination info (bounded to the page slice):
    // the @handle for the profile link and the destination count
    // the disconnect dialog shows. Facebook's list returns
    // totalConnectedPagesCount from a join; Threads returns the
    // destination equivalent. Non-disconnected destinations only.
    const destinationInfoByAccount = new Map<string, ThreadsDestinationInfo>();
    if (rows.length > 0) {
      const destRes = await supabase
        .from('destinations')
        .select('account_id,handle')
        .eq('workspace_id', workspaceId)
        .eq('platform', 'threads')
        .neq('status', 'disconnected')
        .in(
          'account_id',
          rows.map((row) => row.id)
        );
      if (destRes.error) throw new Error(destRes.error.message);
      for (const dest of (destRes.data ?? []) as Array<{
        account_id: string;
        handle: string | null;
      }>) {
        const prev = destinationInfoByAccount.get(dest.account_id) ?? {
          handle: null,
          connectedDestinationsCount: 0,
        };
        destinationInfoByAccount.set(dest.account_id, {
          handle: prev.handle ?? dest.handle ?? null,
          connectedDestinationsCount: prev.connectedDestinationsCount + 1,
        });
      }
    }

    const parsed = ListThreadsAccountsResponseSchema.safeParse({
      accounts: rows.map((row) =>
        mapThreadsRowToView(row, destinationInfoByAccount.get(row.id))
      ),
      total: filteredTotal,
      page: meta.page,
      limit: meta.limit,
      totalPages:
        filteredTotal === 0
          ? 0
          : Math.ceil(filteredTotal / meta.limit),
      healthCounts,
    });
    if (!parsed.success) {
      console.error(
        '[threads/accounts] Schema validation error:',
        parsed.error
      );
      throw httpError(500, 'Failed to format accounts list response');
    }
    // The route answered with NextResponse.json, which serializes
    // Date values (the mapper keeps Dates) to ISO strings; the data
    // function returns that same wire shape, so the page receives
    // exactly what the API used to return.
    return JSON.parse(
      JSON.stringify(parsed.data)
    ) as ListThreadsAccountsResponse;
  } catch (err) {
    // ApiErrors carry the route's own status (e.g. 404 Workspace not
    // found); anything else is the route's 500 "Couldn't load your
    // Threads accounts. Please try again.", exactly as before.
    if (isApiError(err)) throw err;
    console.error('[threads/accounts] Failed to list accounts:', err);
    throw httpError(
      500,
      "Couldn't load your Threads accounts. Please try again."
    );
  }
}
