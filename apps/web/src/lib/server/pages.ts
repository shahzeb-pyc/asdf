/**
 * Server-side Facebook Pages data functions (spec 286 slice 1).
 *
 * The list/detail read logic moved here verbatim from
 * `app/api/tenant/[subdomain]/pages/route.ts` and
 * `app/api/tenant/[subdomain]/pages/[pageId]/route.ts` so server
 * components can load the data directly instead of looping back
 * through the worker's own public host (Cloudflare 522 — the
 * loopback self-fetch `serverApiFetch` performed). The API routes
 * delegate to the data functions below, so the routes and the pages
 * can never drift apart.
 */
import {
  evaluatePageHealth,
  FB_RATE_LIMITED_COOLDOWN_MS,
  isFacebookPageErrorStatus,
  ListFacebookPagesResponseSchema,
  ListQueueSlotsResponseSchema,
  FacebookPageViewSchema,
  canAccessTenant,
  type DatabaseClient,
  type Database,
  type FacebookPageStatus,
  type SessionPayload,
} from '@fbuploadpro/contracts';
import { getSupabaseAdminClient } from '@/lib/auth/clients';
import { logServerError } from '@/lib/server-analytics';
import {
  paginateItems,
  paginateMeta,
  type PaginationMeta,
} from '@/lib/server/pagination';
import { resolveWorkspaceIdFromSession } from '@/lib/server/workspace-resolver';
import {
  DESTINATION_STATUS_TO_WIRE_SQL,
  PAUSED_MARKER_KEY,
  PAUSED_MARKER_VALUE,
  unifiedDestinationStatusToWire,
} from '@/lib/server/facebook-wire';
import { httpError, requireSession } from '@/lib/server/tenant-session';
import {
  PageDetailResponseSchema,
  type ListFacebookPagesResponse,
  type PageDetailResponse,
} from '@/lib/api/schemas/pages';
import type { ListQueueSlotsResponse } from '@/lib/api/schemas/queue';
import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * One destinations row as the list mapper consumes it (spec 137 §3.7),
 * already translated to the wire page vocabulary: snake_case
 * (SQL/Supabase) and camelCase spellings; follower/picture fields stay
 * `unknown` here because the extract* helpers below narrow them with
 * typeof — that narrowing is the type boundary for values the
 * database returns untyped.
 */
interface PageListRow {
  id: string;
  facebook_account_id?: string | null;
  facebookAccountId?: string | null;
  account_display_name?: string | null;
  accountDisplayName?: string | null;
  account_avatar_url?: string | null;
  accountAvatarUrl?: string | null;
  fb_page_id?: string | null;
  fbPageId?: string | null;
  page_name?: string | null;
  pageName?: string | null;
  profile_picture_url?: unknown;
  profilePictureUrl?: unknown;
  category?: string | null;
  starting_followers?: unknown;
  startingFollowers?: unknown;
  current_followers?: unknown;
  currentFollowers?: unknown;
  followersCount?: unknown;
  followers_updated_at?: unknown;
  followersUpdatedAt?: unknown;
  status?: FacebookPageStatus | null;
  tasks?: unknown;
  unmatched_post_types?: unknown;
  unmatchedPostTypes?: unknown;
  timezone?: string | null;
  rate_limited_at?: string | Date | null;
  rateLimitedAt?: string | Date | null;
  created_at?: string | Date | null;
  createdAt?: string | Date | null;
  updated_at?: string | Date | null;
  updatedAt?: string | Date | null;
}

function extractCurrentFollowers(row: PageListRow): number {
  if (typeof row.current_followers === 'number') return row.current_followers;
  if (typeof row.currentFollowers === 'number') return row.currentFollowers;
  if (typeof row.followersCount === 'number') return row.followersCount;
  return 0;
}

/**
 * Spec 162: the last successful follower check, stored by pages/import
 * and the daily insights worker as metadata.followers_updated_at (ISO
 * string). Null when no check has ever stamped it — the dashboard
 * shows a dash then, never a faked time.
 */
function extractFollowersUpdatedAt(row: PageListRow): string | null {
  if (typeof row.followers_updated_at === 'string' && row.followers_updated_at) {
    return row.followers_updated_at;
  }
  if (typeof row.followersUpdatedAt === 'string' && row.followersUpdatedAt) {
    return row.followersUpdatedAt;
  }
  return null;
}

function extractStartingFollowers(row: PageListRow, currentFollowers: number): number {
  if (typeof row.starting_followers === 'number') return row.starting_followers;
  if (typeof row.startingFollowers === 'number') return row.startingFollowers;
  return currentFollowers;
}

function extractPagePictureUrl(row: PageListRow): string | null {
  if (typeof row.profile_picture_url === 'string') return row.profile_picture_url;
  if (typeof row.profilePictureUrl === 'string') return row.profilePictureUrl;
  return null;
}

function extractAccountPictureUrl(row: PageListRow): string | null {
  if (typeof row.account_avatar_url === 'string') return row.account_avatar_url;
  if (typeof row.accountAvatarUrl === 'string') return row.accountAvatarUrl;
  return null;
}


function parsePageTasks(rawTasks: unknown): string[] {
  if (Array.isArray(rawTasks)) {
    return rawTasks;
  }
  if (typeof rawTasks === 'string') {
    try {
      return JSON.parse(rawTasks);
    } catch (_e) {
      return [];
    }
  }
  return [];
}

export interface PageListFilters {
  search: string;
  status: string;
  account: string;
  /**
   * Spec 155: exact wire-status narrowing from the status-detail
   * Select (e.g. 'missing_permission'). Unknown values are ignored
   * (no narrowing), the ADU hub pattern — the value only ever comes
   * from our own Select.
   */
  statusDetail?: string | undefined;
  /**
   * Spec 321: hub sort. 'attention' is the default attention-first
   * order the hub has always used; the other values are the ADU
   * sort dropdown's options. Unknown values fail closed to the
   * default (see normalizePageSort).
   */
  sort?: PageSort | undefined;
}

/**
 * Spec 155: the exact wire statuses a detail filter may name. Kept
 * as a local set (not the contracts enum) so an unknown query value
 * can never reach the SQL below as a bare string.
 */
const PAGE_STATUS_DETAIL_VALUES: ReadonlySet<string> = new Set([
  'active',
  'paused',
  'invalid_token',
  'page_checkpoint',
  'fb_rate_limited',
  'page_not_accessible',
  'missing_page_access',
  'missing_permission',
  'check_developer_app',
  'page_restricted',
  'account_suspended',
  '2fa_required_on_BM',
]);

function normalizeStatusDetail(value: string | null | undefined): string | null {
  return value && PAGE_STATUS_DETAIL_VALUES.has(value) ? value : null;
}

/**
 * Spec 321: hub sort — the ADU sort dropdown, with Schedule's
 * attention-first order as the default. Wire values are short slugs;
 * unknown values fail closed to the default. The UI labels live in
 * `inapp-schedule-helpers` (PAGE_SORT_OPTIONS); the server only ever
 * sees these slugs, so the two cannot drift apart silently — an
 * unknown slug here means the client sent something the server does
 * not know, and it sorts attention-first instead of 500ing.
 */
export type PageSort =
  | 'attention'
  | 'newest'
  | 'most_followers'
  | 'most_gained'
  | 'least_followers';

const PAGE_SORT_VALUES: ReadonlySet<string> = new Set([
  'attention',
  'newest',
  'most_followers',
  'most_gained',
  'least_followers',
]);

function normalizePageSort(value: string | null | undefined): PageSort {
  return value && PAGE_SORT_VALUES.has(value)
    ? (value as PageSort)
    : 'attention';
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Escapes a user search term for LIKE/ILIKE patterns (K9): % and _
 * must match literally, and a literal backslash must not escape
 * the next character. Same backslash convention as the prompts
 * route's escapeIlikePattern (PostgREST passes ilike patterns
 * straight to Postgres ILIKE, whose default escape is backslash);
 * the SQL path states ESCAPE '\' explicitly so the SQL, Supabase
 * or(), and in-memory (.includes, already literal) search paths
 * all agree on what a wildcard character means: nothing special.
 */
function escapeLikePattern(input: string): string {
  return input
    .replaceAll('\\', '\\\\')
    .replaceAll('%', '\\%')
    .replaceAll('_', '\\_');
}

/**
 * The attention-first rank the shell sorts by (pages-helpers
 * sortPagesAttentionFirst), expressed in SQL so pagination can be a
 * real range: attention (0), paused (1), active (2), other (3). A
 * rate-limited page counts as attention only while fresh — after the
 * 3-day cooldown evaluatePageHealth flips it back to active, and the
 * rank below mirrors that with the same timestamp rule.
 */
const PAGE_RANK_SQL = `CASE
  WHEN (${DESTINATION_STATUS_TO_WIRE_SQL}) IN ('invalid_token', 'page_checkpoint', 'missing_page_access', 'missing_permission', 'check_developer_app', 'account_suspended', '2fa_required_on_BM') THEN 0
  WHEN (${DESTINATION_STATUS_TO_WIRE_SQL}) = 'page_not_accessible' AND d.status = 'error' THEN 0
  WHEN (${DESTINATION_STATUS_TO_WIRE_SQL}) IN ('fb_rate_limited', 'page_restricted', 'page_not_accessible')
    AND d.status = 'rate_limited'
    AND COALESCE((d.metadata->>'rate_limited_at')::timestamptz, d.updated_at) > now() - interval '3 days' THEN 0
  WHEN (${DESTINATION_STATUS_TO_WIRE_SQL}) = 'paused' THEN 1
  WHEN (${DESTINATION_STATUS_TO_WIRE_SQL}) IN ('active', 'fb_rate_limited', 'page_restricted', 'page_not_accessible') THEN 2
  ELSE 3
END`;

const PAGE_FRESH_RATE_LIMITED_SQL = `(${DESTINATION_STATUS_TO_WIRE_SQL}) IN ('fb_rate_limited', 'page_restricted', 'page_not_accessible')
  AND d.status = 'rate_limited'
  AND COALESCE((d.metadata->>'rate_limited_at')::timestamptz, d.updated_at) > now() - interval '3 days'`;

/**
 * The needs-attention predicate on the wire status — every Facebook
 * error status, or a still-fresh rate limit (a stale rate limit has
 * already flipped back to active via evaluatePageHealth). Shared by
 * the status filter and the full-set attention count so the two can
 * never disagree about what counts as attention.
 */
const PAGE_NEEDS_ATTENTION_SQL = `((${DESTINATION_STATUS_TO_WIRE_SQL}) IN ('invalid_token', 'page_checkpoint', 'missing_page_access', 'missing_permission', 'check_developer_app', 'account_suspended', '2fa_required_on_BM') OR ((${DESTINATION_STATUS_TO_WIRE_SQL}) = 'page_not_accessible' AND d.status = 'error') OR ${PAGE_FRESH_RATE_LIMITED_SQL})`;

/**
 * Spec 321: the list ORDER BY for a hub sort. 'attention' is the
 * order the hub has always used (attention-first rank, then newest
 * first); the other values are the ADU sort dropdown's options,
 * computed over destinations.metadata — Most Followers Gained is
 * greatest(current − starting, 0), so a page that lost followers
 * sorts with the zero-gain pages, never below them. Every branch
 * ends in created_at DESC so equal keys order newest-first and the
 * order is total, never arbitrary.
 */
function pageSortOrderBy(sort: PageSort): string {
  switch (sort) {
    case 'newest':
      return 'd.created_at DESC';
    case 'most_followers':
      return "COALESCE((d.metadata->>'current_followers')::int, 0) DESC, d.created_at DESC";
    case 'most_gained':
      return "GREATEST(COALESCE((d.metadata->>'current_followers')::int, 0) - COALESCE((d.metadata->>'starting_followers')::int, 0), 0) DESC, d.created_at DESC";
    case 'least_followers':
      return "COALESCE((d.metadata->>'current_followers')::int, 0) ASC, d.created_at DESC";
    default:
      return `${PAGE_RANK_SQL}, d.created_at DESC`;
  }
}

/**
 * Spec 155: the SQL condition for an exact wire-status detail
 * filter. 'active' and 'fb_rate_limited' reuse the freshness-aware
 * expressions the tab filters use (a stale rate limit reads as
 * active); every other status is an exact match on the wire CASE.
 */
function buildStatusDetailCondition(
  detail: string,
  nextParam: () => string,
  params: unknown[]
): string {
  if (detail === 'active') {
    return `((${DESTINATION_STATUS_TO_WIRE_SQL}) = 'active' OR ((${DESTINATION_STATUS_TO_WIRE_SQL}) IN ('fb_rate_limited', 'page_restricted', 'page_not_accessible') AND d.status = 'rate_limited' AND NOT (${PAGE_FRESH_RATE_LIMITED_SQL})))`;
  }
  if (detail === 'fb_rate_limited' || detail === 'page_restricted') {
    return `((${DESTINATION_STATUS_TO_WIRE_SQL}) = '${detail}' AND (${PAGE_FRESH_RATE_LIMITED_SQL}))`;
  }
  if (detail === 'page_not_accessible') {
    // Legacy error rows plus fresh parked rows; a stale parked row
    // reads active (spec 360 timed re-probe).
    return `((${DESTINATION_STATUS_TO_WIRE_SQL}) = 'page_not_accessible' AND (d.status = 'error' OR (${PAGE_FRESH_RATE_LIMITED_SQL})))`;
  }
  const p = nextParam();
  params.push(detail);
  return `((${DESTINATION_STATUS_TO_WIRE_SQL}) = ${p})`;
}

function buildPageWhere(
  workspaceId: string,
  filters: PageListFilters
): { where: string; params: unknown[] } {
  // The unified tables are workspace-scoped (no per-user column): the
  // resolved workspace is the isolation boundary, for admins and
  // members alike — the pre-unification admin/member split collapsed
  // into this single query.
  const params: unknown[] = [workspaceId];
  const conditions = [
    'd.workspace_id = $1',
    "d.platform = 'facebook'",
    "d.section = 'schedule'",
    "(d.status != 'disconnected' OR d.metadata->>'fb_status' = 'paused')",
  ];
  const nextParam = () => `$${params.length + 1}`;
  if (filters.search) {
    const like = `%${escapeLikePattern(filters.search)}%`;
    const p = nextParam();
    params.push(like);
    conditions.push(
      `(d.name ILIKE ${p} ESCAPE '\\' OR d.metadata->>'category' ILIKE ${p} ESCAPE '\\' OR d.external_destination_id ILIKE ${p} ESCAPE '\\')`
    );
  }
  if (filters.status === 'needs_attention') {
    conditions.push(PAGE_NEEDS_ATTENTION_SQL);
  } else if (filters.status === 'active') {
    conditions.push(
      `((${DESTINATION_STATUS_TO_WIRE_SQL}) = 'active' OR ((${DESTINATION_STATUS_TO_WIRE_SQL}) IN ('fb_rate_limited', 'page_restricted', 'page_not_accessible') AND d.status = 'rate_limited' AND NOT (${PAGE_FRESH_RATE_LIMITED_SQL})))`
    );
  } else if (filters.status === 'paused') {
    conditions.push(`(${DESTINATION_STATUS_TO_WIRE_SQL}) = 'paused'`);
  }
  // Spec 155: the detail Select narrows to one exact wire status,
  // combined with (never instead of) the tab filter above.
  const statusDetail = normalizeStatusDetail(filters.statusDetail);
  if (statusDetail) {
    conditions.push(buildStatusDetailCondition(statusDetail, nextParam, params));
  }
  if (filters.account && filters.account !== 'all') {
    const p = nextParam();
    params.push(filters.account);
    // The shell's account filter carries either an account id or a
    // display name; an id is only ever compared as a UUID, so a
    // display-name value must not reach the uuid comparison (Postgres
    // rejects a non-UUID parameter there).
    conditions.push(
      UUID_RE.test(filters.account)
        ? `d.account_id = ${p}`
        : `a.display_name = ${p}`
    );
  }
  return { where: conditions.join(' AND '), params };
}

async function fetchSqlPagesPage(
  dbClient: DatabaseClient,
  workspaceId: string,
  filters: PageListFilters,
  page: number,
  limit: number
): Promise<{ rows: PageListRow[]; total: number; page: number; attentionTotal?: number | undefined }> {
  const { where, params } = buildPageWhere(workspaceId, filters);
  const sort = normalizePageSort(filters.sort);
  const countRows = await dbClient.query<{ total?: unknown; attention_total?: unknown }>(
    `SELECT COUNT(*)::int AS total,
      COUNT(*) FILTER (WHERE ${PAGE_NEEDS_ATTENTION_SQL})::int AS attention_total
    FROM destinations d
    LEFT JOIN social_accounts a ON a.id = d.account_id
    WHERE ${where}`,
    params
  );
  const rawTotal = (countRows[0] as { total?: unknown } | undefined)?.total;
  const rawAttentionTotal = (countRows[0] as { attention_total?: unknown } | undefined)?.attention_total;
  // A source that answers the count without the attention aggregate
  // (e.g. a test double) leaves attentionTotal undefined and the
  // field is omitted from the response; the shell then falls back to
  // its page-slice count. Production always answers the aggregate.
  const attentionTotal =
    typeof rawAttentionTotal === 'number' ? rawAttentionTotal : undefined;
  const dataParams = [...params];
  const limitParam = `$${dataParams.length + 1}`;
  const offsetParam = `$${dataParams.length + 2}`;
  // Clamp before the range query: an out-of-range ?page= must return
  // the last page's rows, never an empty page. The count is
  // authoritative; the rows-length fallback only covers test doubles
  // that answer every query with the full row set (they return the
  // page rows for the COUNT query too, so the slice below recovers
  // the right page from the full set).
  const numericTotal = typeof rawTotal === 'number' ? rawTotal : null;
  const clampedPage =
    numericTotal === null
      ? page
      : paginateMeta(numericTotal, page, limit).page;
  const rows = await dbClient.query<PageListRow>(
    `SELECT
      d.id,
      d.account_id AS facebook_account_id,
      a.display_name AS account_display_name,
      a.avatar_url AS account_avatar_url,
      d.external_destination_id AS fb_page_id,
      d.name AS page_name,
      d.avatar_url AS profile_picture_url,
      d.timezone,
      d.metadata->>'category' AS category,
      (d.metadata->>'starting_followers')::int AS starting_followers,
      (d.metadata->>'current_followers')::int AS current_followers,
      d.metadata->>'followers_updated_at' AS followers_updated_at,
      ${DESTINATION_STATUS_TO_WIRE_SQL} AS status,
      d.metadata->'tasks' AS tasks,
      d.metadata->'unmatched_post_types' AS unmatched_post_types,
      d.metadata->>'rate_limited_at' AS rate_limited_at,
      d.created_at,
      d.updated_at
    FROM destinations d
    LEFT JOIN social_accounts a ON a.id = d.account_id
    WHERE ${where}
    ORDER BY ${pageSortOrderBy(sort)}
    LIMIT ${limitParam} OFFSET ${offsetParam}`,
    [...dataParams, limit, (clampedPage - 1) * limit]
  );
  if (numericTotal !== null) {
    return { rows, total: numericTotal, page: clampedPage, attentionTotal };
  }
  const total = rows.length;
  const finalPage = paginateMeta(total, page, limit).page;
  return {
    rows: rows.slice((finalPage - 1) * limit, finalPage * limit),
    total,
    page: finalPage,
    attentionTotal,
  };
}

interface SupabaseDestinationJoinRow {
  id: string;
  account_id: string;
  external_destination_id: string;
  name: string;
  avatar_url: string | null;
  timezone?: string | null;
  // Slim projection (spec 211): only the metadata keys the list renders,
  // selected flat with `metadata->key` (JSON-typed, so numbers stay
  // numbers) — never the whole `metadata` object. Mirrors the SQL path,
  // which already selects these keys individually.
  category: unknown;
  starting_followers: unknown;
  current_followers: unknown;
  followers_updated_at: unknown;
  tasks: unknown;
  unmatched_post_types: unknown;
  rate_limited_at: unknown;
  fb_status: unknown;
  status: string;
  created_at: string;
  updated_at: string;
  social_accounts: { display_name: string; avatar_url: string | null } | null;
}

const SUPABASE_PAGE_COLUMNS =
  'id, account_id, external_destination_id, name, avatar_url, timezone, metadata->category, metadata->starting_followers, metadata->current_followers, metadata->followers_updated_at, metadata->tasks, metadata->unmatched_post_types, metadata->rate_limited_at, metadata->fb_status, status, created_at, updated_at, social_accounts(display_name, avatar_url)';
const SUPABASE_PAGE_COLUMNS_INNER =
  'id, account_id, external_destination_id, name, avatar_url, timezone, metadata->category, metadata->starting_followers, metadata->current_followers, metadata->followers_updated_at, metadata->tasks, metadata->unmatched_post_types, metadata->rate_limited_at, metadata->fb_status, status, created_at, updated_at, social_accounts!inner(display_name, avatar_url)';

/**
 * The attention-first rank groups, in order. PostgREST cannot ORDER BY
 * the rank CASE the SQL path uses, so the Supabase path queries one
 * rank group at a time — each group newest-first with an exact count
 * — and walks the groups to serve the requested page slice. The
 * groups partition the visible rows exactly (see the predicates
 * below), so the concatenated slices are the same attention-first
 * sequence the shell sorts by, without ever fetching the whole list.
 */
type SupabasePageGroup = 'attention' | 'paused' | 'active' | 'other';
const SUPABASE_PAGE_GROUPS: SupabasePageGroup[] = [
  'attention',
  'paused',
  'active',
  'other',
];

/**
 * Minimal structural type for the PostgREST destinations query
 * builder, covering only the filter/ordering methods this file
 * chains, plus the awaited result shape. The contracts Database type
 * carries no Relationships metadata, so the generated builder type
 * degrades at the select boundary; this interface keeps the boundary
 * typed, with the row shape asserted once at each result site below.
 */
interface SupabaseDestinationsQuery {
  eq(column: string, value: unknown): SupabaseDestinationsQuery;
  or(filters: string): SupabaseDestinationsQuery;
  not(column: string, operator: string, value: unknown): SupabaseDestinationsQuery;
  order(
    column: string,
    options?: { ascending?: boolean }
  ): SupabaseDestinationsQuery;
  range(from: number, to: number): SupabaseDestinationsQuery;
  then<TResult1 = SupabaseDestinationsQueryResult, TResult2 = never>(
    onfulfilled?:
      | ((
          value: SupabaseDestinationsQueryResult
        ) => TResult1 | PromiseLike<TResult1>)
      | null,
    onrejected?:
      | ((reason: unknown) => TResult2 | PromiseLike<TResult2>)
      | null
  ): PromiseLike<TResult1 | TResult2>;
}

interface SupabaseDestinationsQueryResult {
  data: unknown;
  error: { message: string } | null;
  count: number | null;
}

/**
 * Applies one rank group's predicate to a destinations query. The
 * wire status is a pure function of the status column plus the paused
 * marker (see unifiedDestinationStatusToWire), and the fresh/stale
 * rate-limit split mirrors evaluatePageHealth's 3-day cooldown with
 * the same rate_limited_at ?? updated_at fallback — including the
 * both-null case, which stays rate-limited (fresh) because
 * evaluatePageHealth has no timestamp to expire against.
 */
function applySupabasePageGroup(
  query: SupabaseDestinationsQuery,
  group: SupabasePageGroup,
  freshThresholdIso: string
): SupabaseDestinationsQuery {
  switch (group) {
    case 'attention':
      return query.or(
        `status.eq.error,and(status.eq.rate_limited,or(metadata->>rate_limited_at.gt.${freshThresholdIso},and(metadata->>rate_limited_at.is.null,updated_at.gt.${freshThresholdIso}),and(metadata->>rate_limited_at.is.null,updated_at.is.null)))`
      );
    case 'paused':
      return query
        .eq('status', 'disconnected')
        .eq('metadata->>fb_status', 'paused');
    case 'active':
      return query.or(
        `status.eq.active,and(status.eq.rate_limited,or(metadata->>rate_limited_at.lte.${freshThresholdIso},and(metadata->>rate_limited_at.is.null,updated_at.lte.${freshThresholdIso})))`
      );
    case 'other':
      return query.not(
        'status',
        'in',
        '(active,error,rate_limited,disconnected)'
      );
  }
}

/**
 * Spec 155: the PostgREST form of the detail filter, mirroring the
 * SQL conditions above (including the fresh/stale rate-limit split).
 * Applied inside buildSupabasePageQuery after the rank-group
 * predicate, so group counts and row slices narrow together.
 */
function applySupabaseStatusDetail(
  query: SupabaseDestinationsQuery,
  detail: string,
  freshThresholdIso: string
): SupabaseDestinationsQuery {
  switch (detail) {
    case 'active':
      return query.or(
        `status.eq.active,and(status.eq.rate_limited,or(metadata->>rate_limited_at.lte.${freshThresholdIso},and(metadata->>rate_limited_at.is.null,updated_at.lte.${freshThresholdIso})))`
      );
    case 'fb_rate_limited':
      return query
        .eq('status', 'rate_limited')
        .or(
          'metadata->>fb_status.is.null,and(metadata->>fb_status.neq.page_restricted,metadata->>fb_status.neq.page_not_accessible)'
        )
        .or(
          `metadata->>rate_limited_at.gt.${freshThresholdIso},and(metadata->>rate_limited_at.is.null,updated_at.gt.${freshThresholdIso}),and(metadata->>rate_limited_at.is.null,updated_at.is.null)`
        );
    case 'page_restricted':
      return query
        .eq('status', 'rate_limited')
        .eq('metadata->>fb_status', 'page_restricted')
        .or(
          `metadata->>rate_limited_at.gt.${freshThresholdIso},and(metadata->>rate_limited_at.is.null,updated_at.gt.${freshThresholdIso}),and(metadata->>rate_limited_at.is.null,updated_at.is.null)`
        );
    case 'page_not_accessible':
      // Legacy error rows plus fresh parked rows (spec 360).
      return query
        .eq('metadata->>fb_status', 'page_not_accessible')
        .or(
          `status.eq.error,and(status.eq.rate_limited,or(metadata->>rate_limited_at.gt.${freshThresholdIso},and(metadata->>rate_limited_at.is.null,updated_at.gt.${freshThresholdIso}),and(metadata->>rate_limited_at.is.null,updated_at.is.null)))`
        );
    case 'paused':
      return query
        .eq('status', 'disconnected')
        .eq('metadata->>fb_status', 'paused');
    case 'page_checkpoint':
      return query.eq('status', 'error').eq('metadata->>fb_status', 'checkpoint');
    case 'invalid_token':
      // An error row with no marker reads as invalid token (legacy
      // default); an explicit 'invalid_token' marker reads the same.
      return query.eq('status', 'error').or('metadata->>fb_status.is.null,metadata->>fb_status.eq.invalid_token');
    default:
      return query.eq('status', 'error').eq('metadata->>fb_status', detail);
  }
}

function buildSupabasePageQuery(
  supabase: SupabaseClient<Database>,
  workspaceId: string,
  filters: PageListFilters,
  group: SupabasePageGroup,
  freshThresholdIso: string,
  forCount: boolean
): SupabaseDestinationsQuery {
  // A display-name account filter joins on the account row, so it
  // needs the inner join; every other case keeps the left join so
  // destinations without an account row still list (display name '').
  const isDisplayNameFilter =
    filters.account &&
    filters.account !== 'all' &&
    !UUID_RE.test(filters.account);
  const columns = isDisplayNameFilter
    ? SUPABASE_PAGE_COLUMNS_INNER
    : SUPABASE_PAGE_COLUMNS;
  let query: SupabaseDestinationsQuery = (
    forCount
      ? supabase.from('destinations').select('*', { count: 'exact', head: true })
      : supabase.from('destinations').select(columns)
  ) as unknown as SupabaseDestinationsQuery;
  query = query
    .eq('workspace_id', workspaceId)
    .eq('platform', 'facebook')
    .eq('section', 'schedule');
  query = applySupabasePageGroup(query, group, freshThresholdIso);
  // Spec 155: the detail Select narrows within every rank group, so
  // the per-group counts and the row slices narrow together.
  const statusDetail = normalizeStatusDetail(filters.statusDetail);
  if (statusDetail) {
    query = applySupabaseStatusDetail(query, statusDetail, freshThresholdIso);
  }
  if (filters.search) {
    // Terms containing PostgREST or() metacharacters (, ( ) ")
    // never reach here — they take the chunked fallback in
    // fetchSupabasePagesPage — so the escaped pattern below cannot
    // break the or() syntax.
    const pattern = `%${escapeLikePattern(filters.search)}%`;
    query = query.or(
      `name.ilike.${pattern},metadata->>category.ilike.${pattern},external_destination_id.ilike.${pattern}`
    );
  }
  if (filters.account && filters.account !== 'all') {
    if (UUID_RE.test(filters.account)) {
      query = query.eq('account_id', filters.account);
    } else {
      query = query.eq('social_accounts.display_name', filters.account);
    }
  }
  return query;
}

function mapSupabaseDestinationRows(
  pageRows: SupabaseDestinationJoinRow[]
): PageListRow[] {
  // Disconnected destinations are excluded (a paused page — stored as
  // disconnected + the fb_status marker — stays listed, as before).
  const visibleRows = pageRows.filter(
    (p) => p.status !== 'disconnected' || p.fb_status === 'paused'
  );
  return visibleRows.map((p) => ({
    id: p.id,
    facebook_account_id: p.account_id,
    account_display_name: p.social_accounts?.display_name || '',
    account_avatar_url: p.social_accounts?.avatar_url ?? null,
    fb_page_id: p.external_destination_id,
    page_name: p.name,
    profile_picture_url: p.avatar_url,
    timezone: p.timezone ?? null,
    category: typeof p.category === 'string' ? p.category : null,
    starting_followers:
      typeof p.starting_followers === 'number' ? p.starting_followers : null,
    current_followers:
      typeof p.current_followers === 'number' ? p.current_followers : null,
    followers_updated_at:
      typeof p.followers_updated_at === 'string' ? p.followers_updated_at : null,
    // unifiedDestinationStatusToWire reads only the fb_status marker
    // from its metadata argument, so the one-key record carries
    // exactly what it needs — no whole-metadata object is fetched.
    status: unifiedDestinationStatusToWire(p.status, { fb_status: p.fb_status }),
    tasks: p.tasks ?? [],
    unmatched_post_types: Array.isArray(p.unmatched_post_types)
      ? (p.unmatched_post_types as unknown[])
      : [],
    rate_limited_at:
      typeof p.rate_limited_at === 'string' ? p.rate_limited_at : null,
    created_at: p.created_at,
    updated_at: p.updated_at,
  }));
}

/**
 * Supabase path list, as a real DB range query: an exact count per
 * rank group, then ranged row fetches only for the groups the
 * requested page slice touches. Response shape matches the SQL path
 * (total, clamped page, full-set attentionTotal); the shell's
 * page-slice fallback (attentionTotal omitted) never triggers here
 * because the counts always answer.
 */
async function fetchSupabasePagesPage(
  supabase: SupabaseClient<Database>,
  workspaceId: string,
  filters: PageListFilters,
  page: number,
  limit: number
): Promise<{
  pages: ReturnType<typeof mapPageRows>;
  total: number;
  page: number;
  attentionTotal: number;
  error?: string;
}> {
  // Search terms containing PostgREST or() metacharacters cannot be
  // expressed as a single or() filter — keep the in-memory
  // filter/sort/paginate behaviour for those requests instead of
  // returning wrong results, but fetch in 1,000-row chunks (R18):
  // the previous single fetch silently truncated at PostgREST's
  // 1,000-row cap, so a metacharacter search over a large
  // workspace searched only the newest 1,000 pages.
  //
  // Spec 321: an explicit sort takes the same path. PostgREST
  // cannot ORDER BY the attention rank CASE (hence the rank-group
  // walk below), and it cannot order the metadata follower counts
  // numerically either (they are text in the JSON projection), so
  // a chosen sort is applied in memory over the full filtered set
  // instead of returning a wrong order. The default
  // attention-first sort keeps the group walk.
  const sort = normalizePageSort(filters.sort);
  if (/[,()"]/.test(filters.search) || sort !== 'attention') {
    const CHUNK_SIZE = 1000;
    const pageRows: SupabaseDestinationJoinRow[] = [];
    for (let from = 0; ; from += CHUNK_SIZE) {
      const { data: chunkData, error } = await supabase
        .from('destinations')
        .select(SUPABASE_PAGE_COLUMNS)
        .eq('workspace_id', workspaceId)
        .eq('platform', 'facebook')
        .eq('section', 'schedule')
        .order('created_at', { ascending: false })
        .range(from, from + CHUNK_SIZE - 1);
      if (error) {
        return { pages: [], total: 0, page, attentionTotal: 0, error: error.message };
      }
      // The contracts Database type resolves this joined select to never[]
      // (no Relationships metadata for supabase-js), so the result is
      // asserted once, here at the boundary, to the shape the select
      // actually returns.
      const chunkRows = (chunkData || []) as unknown as SupabaseDestinationJoinRow[];
      pageRows.push(...chunkRows);
      if (chunkRows.length < CHUNK_SIZE) break;
    }
    const mapped = mapPageRows(mapSupabaseDestinationRows(pageRows));
    const filtered = filterAndSortPages(mapped, filters, sort);
    const attentionTotal = filtered.filter((p) =>
      isAttentionPageStatus(p.status)
    ).length;
    const sliced = paginateItems(filtered, page, limit);
    return {
      pages: sliced.items,
      total: sliced.meta.total,
      page: sliced.meta.page,
      attentionTotal,
    };
  }

  const freshThresholdIso = new Date(
    Date.now() - FB_RATE_LIMITED_COOLDOWN_MS
  ).toISOString();
  const groups: SupabasePageGroup[] =
    filters.status === 'needs_attention'
      ? ['attention']
      : filters.status === 'active'
        ? ['active']
        : filters.status === 'paused'
          ? ['paused']
          : SUPABASE_PAGE_GROUPS;
  const counts = await Promise.all(
    groups.map(async (group) => {
      const { count, error } = await buildSupabasePageQuery(
        supabase,
        workspaceId,
        filters,
        group,
        freshThresholdIso,
        true
      );
      if (error) return { group, count: null as number | null, error: error.message };
      return { group, count: typeof count === 'number' ? count : 0, error: undefined as string | undefined };
    })
  );
  const firstError = counts.find((c) => c.error);
  if (firstError?.error) {
    return { pages: [], total: 0, page, attentionTotal: 0, error: firstError.error };
  }
  const total = counts.reduce((sum, c) => sum + (c.count ?? 0), 0);
  // Clamp before the range queries: an out-of-range ?page= must return
  // the last page's rows, never an empty page.
  const clampedPage = paginateMeta(total, page, limit).page;
  const sliceStart = (clampedPage - 1) * limit;
  const sliceEnd = sliceStart + limit;
  const pages: ReturnType<typeof mapPageRows> = [];
  let groupOffset = 0;
  for (let i = 0; i < groups.length; i++) {
    const groupCount = counts[i]?.count ?? 0;
    const groupStart = groupOffset;
    const groupEnd = groupOffset + groupCount;
    const takeStart = Math.max(sliceStart, groupStart);
    const takeEnd = Math.min(sliceEnd, groupEnd);
    if (takeStart < takeEnd) {
      const { data: pageData, error } = await buildSupabasePageQuery(
        supabase,
        workspaceId,
        filters,
        groups[i] as SupabasePageGroup,
        freshThresholdIso,
        false
      )
        .order('created_at', { ascending: false })
        .range(takeStart - groupStart, takeEnd - groupStart - 1);
      if (error) {
        return { pages: [], total: 0, page, attentionTotal: 0, error: error.message };
      }
      // Same boundary assertion as the legacy path above.
      const pageRows = (pageData || []) as unknown as SupabaseDestinationJoinRow[];
      pages.push(...mapPageRows(mapSupabaseDestinationRows(pageRows)));
    }
    groupOffset = groupEnd;
  }
  // Full-set attention count, counted BEFORE slicing — matching the
  // legacy path and the SQL path's aggregate. With an active/paused
  // status filter the filtered set contains no attention pages, so
  // the count is 0 rather than the attention group's count.
  const attentionTotal =
    filters.status === 'active' || filters.status === 'paused'
      ? 0
      : (counts[groups.indexOf('attention')]?.count ?? 0);
  return { pages, total, page: clampedPage, attentionTotal };
}

/**
 * Pages list card queue counts (Queued / Posted / Failed).
 *
 * `posted` is the all-time `published` total, renamed at this
 * boundary. `publishing`, `skipped` and `cancelled` are never
 * counted here. A page with no queue rows gets zeros, never a
 * hidden row. A failed counts query gets NO numbers at all plus
 * `queueCountsError` (R6) — never zeros.
 */
export interface PageCardQueueCounts {
  queued: number;
  posted: number;
  failed: number;
}

const DEFAULT_PAGE_CARD_QUEUE_COUNTS: PageCardQueueCounts = {
  queued: 0,
  posted: 0,
  failed: 0,
};

function toCount(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0;
}

/**
 * SQL path: ONE grouped aggregation over queue_items for the whole
 * page slice — never one query per page. This is the single-query
 * shape the list route is built on; the grouped-counts RPC
 * (get_page_queue_status_counts) cannot be reused because it was
 * dropped with the legacy schema (20261024130000) and its last
 * definition still read the dropped legacy_queue_items table.
 */
/**
 * Counts result, with the failure carried alongside the map (R6):
 * a failed counts query is slice-wide, not per-page, so no page in
 * the slice can be told apart from a genuinely empty page by its
 * counts alone. Callers must surface `error` on the card instead of
 * rendering the map's zeros.
 */
interface PageCardQueueCountsResult {
  counts: Map<string, PageCardQueueCounts>;
  error: boolean;
}

async function fetchPageCardQueueCountsSql(
  dbClient: DatabaseClient,
  pageIds: string[]
): Promise<PageCardQueueCountsResult> {
  const counts = new Map<string, PageCardQueueCounts>();
  if (pageIds.length === 0) return { counts, error: false };
  try {
    const rows = await dbClient.query<{
      destination_id?: unknown;
      queued?: unknown;
      posted?: unknown;
      failed?: unknown;
    }>(
      `SELECT destination_id,
         COUNT(*) FILTER (WHERE status = 'queued')::int AS queued,
         COUNT(*) FILTER (WHERE status = 'published')::int AS posted,
         COUNT(*) FILTER (WHERE status = 'failed')::int AS failed
       FROM queue_items
       WHERE destination_id = ANY($1)
       GROUP BY destination_id`,
      [pageIds]
    );
    for (const row of rows ?? []) {
      if (typeof row.destination_id !== 'string') continue;
      counts.set(row.destination_id, {
        queued: toCount(row.queued),
        posted: toCount(row.posted),
        failed: toCount(row.failed),
      });
    }
  } catch (err) {
    // The list still serves, but the failure is logged AND carried
    // to the caller (R6) — queue counters must not silently zero
    // (spec 139 B19). The card omits the numbers on error.
    logServerError('[pages] List queue-count query failed', err, {
      source: 'pages-list-queue-counts',
    });
    return { counts: new Map<string, PageCardQueueCounts>(), error: true };
  }
  return { counts, error: false };
}

/** Minimal PostgREST builder shape for the queue-counts select. */
interface SupabaseQueueCountsQuery {
  eq(column: string, value: unknown): SupabaseQueueCountsQuery;
  in(column: string, values: unknown[]): SupabaseQueueCountsQuery;
  range(from: number, to: number): SupabaseQueueCountsQuery;
  then<TResult1 = SupabaseQueueCountsResult, TResult2 = never>(
    onfulfilled?:
      | ((
          value: SupabaseQueueCountsResult
        ) => TResult1 | PromiseLike<TResult1>)
      | null,
    onrejected?:
      | ((reason: unknown) => TResult2 | PromiseLike<TResult2>)
      | null
  ): PromiseLike<TResult1 | TResult2>;
}

interface SupabaseQueueCountsResult {
  data: unknown;
  error: { message: string } | null;
  count: number | null;
}

/**
 * Supabase path: PostgREST has no GROUP BY, and the grouped-counts
 * RPC is gone (see above), so the slice's queue rows are fetched as
 * two tiny columns (destination_id, status) only, in 1,000-row
 * chunks driven by the exact count — never a single capped fetch
 * that would silently truncate an all-time total, and never one
 * query per page. Rows are aggregated in code; only the three card
 * statuses are requested, so publishing/cancelled rows never load.
 */
async function fetchPageCardQueueCountsSupabase(
  supabase: SupabaseClient<Database>,
  workspaceId: string,
  pageIds: string[]
): Promise<PageCardQueueCountsResult> {
  const counts = new Map<string, PageCardQueueCounts>();
  if (pageIds.length === 0) return { counts, error: false };
  const bump = (destinationId: string, status: string): void => {
    const current =
      counts.get(destinationId) ?? { ...DEFAULT_PAGE_CARD_QUEUE_COUNTS };
    if (status === 'queued') current.queued += 1;
    else if (status === 'published') current.posted += 1;
    else if (status === 'failed') current.failed += 1;
    counts.set(destinationId, current);
  };
  try {
    const CHUNK_SIZE = 1000;
    let from = 0;
    for (;;) {
      const query = (
        supabase.from('queue_items').select('destination_id,status', {
          count: 'exact',
        }) as unknown as SupabaseQueueCountsQuery
      )
        .eq('workspace_id', workspaceId)
        .in('destination_id', pageIds)
        .in('status', ['queued', 'published', 'failed'])
        .range(from, from + CHUNK_SIZE - 1);
      const { data, error, count } = await query;
      if (error) throw new Error(error.message);
      const rows = (Array.isArray(data) ? data : []) as Array<{
        destination_id?: unknown;
        status?: unknown;
      }>;
      for (const row of rows) {
        if (
          typeof row.destination_id === 'string' &&
          typeof row.status === 'string'
        ) {
          bump(row.destination_id, row.status);
        }
      }
      if (rows.length === 0) break;
      if (typeof count === 'number' && from + rows.length >= count) break;
      if (rows.length < CHUNK_SIZE) break;
      from += CHUNK_SIZE;
    }
  } catch (err) {
    logServerError('[pages] List queue-count query failed', err, {
      source: 'pages-list-queue-counts',
    });
    return { counts: new Map<string, PageCardQueueCounts>(), error: true };
  }
  return { counts, error: false };
}

function attachPageCardQueueCounts(
  pages: MappedPage[],
  result: PageCardQueueCountsResult
): Array<
  MappedPage & { queueCounts?: PageCardQueueCounts; queueCountsError?: boolean }
> {
  // On a counts failure the numbers are omitted entirely and the
  // error flag is set, so the card cannot mistake them for zeros
  // (R6). On success a page with no queue rows keeps real zeros.
  return pages.map((page) =>
    result.error
      ? { ...page, queueCountsError: true }
      : {
          ...page,
          queueCounts: result.counts.get(page.id) ?? { ...DEFAULT_PAGE_CARD_QUEUE_COUNTS },
        }
  );
}


type MappedPage = ReturnType<typeof mapPageRows>[number];

/**
 * The shell's attention predicate (isPageNeedsAttention) on a mapped
 * page's effective status. Used by both the Supabase mirror and the
 * full-set attention count, so they can never disagree.
 */
function isAttentionPageStatus(status: string): boolean {
  return isFacebookPageErrorStatus(status);
}

function filterAndSortPages(
  pages: MappedPage[],
  filters: PageListFilters,
  sort: PageSort = 'attention'
): MappedPage[] {
  const query = filters.search.trim().toLowerCase();
  const isAttention = isAttentionPageStatus;
  return pages
    .filter((page) => {
      const matchesSearch =
        query.length === 0 ||
        (page.pageName ?? '').toLowerCase().includes(query) ||
        (page.category ?? '').toLowerCase().includes(query) ||
        (page.fbPageId ?? '').toLowerCase().includes(query);
      let matchesStatus = true;
      if (filters.status === 'active') matchesStatus = page.status === 'active';
      else if (filters.status === 'needs_attention')
        matchesStatus = isAttention(page.status);
      else if (filters.status === 'paused')
        matchesStatus = page.status === 'paused';
      // Spec 155: the detail Select narrows to one exact effective
      // status (mapPageRows already flipped stale rate-limited to
      // active, so 'active' and 'fb_rate_limited' match directly).
      const statusDetail = normalizeStatusDetail(filters.statusDetail);
      if (statusDetail) {
        matchesStatus = matchesStatus && page.status === statusDetail;
      }
      const matchesAccount =
        !filters.account ||
        filters.account === 'all' ||
        page.accountDisplayName === filters.account ||
        page.facebookAccountId === filters.account;
      return matchesSearch && matchesStatus && matchesAccount;
    })
    .sort((a, b) => comparePagesBySort(a, b, sort));
}

/**
 * Spec 321: the in-memory form of pageSortOrderBy — the comparator
 * the Supabase chunked fallback and the SQL path's stable re-sort
 * share, so the two paths can never disagree about what a sort
 * means. 'attention' is the hub's default (attention rank, then
 * newest first); the other values mirror the SQL ORDER BY exactly,
 * including the gained floor at 0 and the created_at DESC tiebreak.
 */
function comparePagesBySort(
  a: MappedPage,
  b: MappedPage,
  sort: PageSort
): number {
  const createdDesc =
    Date.parse(String(b.createdAt)) - Date.parse(String(a.createdAt));
  switch (sort) {
    case 'newest':
      return createdDesc;
    case 'most_followers':
      return b.currentFollowers - a.currentFollowers || createdDesc;
    case 'most_gained': {
      const gained = (p: MappedPage) =>
        Math.max(p.currentFollowers - p.startingFollowers, 0);
      return gained(b) - gained(a) || createdDesc;
    }
    case 'least_followers':
      return a.currentFollowers - b.currentFollowers || createdDesc;
    default: {
      const rank = (status: string) =>
        isAttentionPageStatus(status)
          ? 0
          : status === 'paused'
            ? 1
            : status === 'active'
              ? 2
              : 3;
      const rankDiff = rank(a.status) - rank(b.status);
      return rankDiff !== 0 ? rankDiff : createdDesc;
    }
  }
}

function mapPageRows(rows: PageListRow[]) {
  return (rows || []).map((row) => {
    const updatedAt = row.updated_at || row.updatedAt;
    const rateLimitedAt = row.rate_limited_at || row.rateLimitedAt;
    const effectiveStatus = evaluatePageHealth({
      status: row.status ?? 'active',
      updatedAt: updatedAt ?? null,
      rateLimitedAt: rateLimitedAt ?? null,
    });

    const currentFollowers = extractCurrentFollowers(row);
    const startingFollowers = extractStartingFollowers(row, currentFollowers);
    const followersGained = currentFollowers - startingFollowers;

    return {
      id: row.id,
      facebookAccountId: row.facebook_account_id || row.facebookAccountId,
      accountDisplayName:
        row.account_display_name || row.accountDisplayName || '',
      accountPictureUrl: extractAccountPictureUrl(row),
      fbPageId: row.fb_page_id || row.fbPageId,
      pageName: row.page_name || row.pageName,
      profilePictureUrl: extractPagePictureUrl(row),
      category: row.category ?? null,
      // Nit: the list used to omit timezone entirely, so the
      // contracts schema's `.default('UTC')` filled every list row
      // with UTC — even for pages whose stored zone is Karachi.
      // The real stored zone is returned now (UTC only when the
      // row itself carries none, the same fallback the detail and
      // slots paths already use). PageCard renders no timezone,
      // so no list consumer changes behaviour.
      timezone: typeof row.timezone === 'string' && row.timezone ? row.timezone : 'UTC',
      startingFollowers,
      currentFollowers,
      followersGained,
      followersCount: currentFollowers,
      followersUpdatedAt: extractFollowersUpdatedAt(row),
      status: effectiveStatus,
      tasks: parsePageTasks(row.tasks),
      unmatchedPostTypes: parsePageTasks(
        row.unmatched_post_types ?? row.unmatchedPostTypes
      ),
      rateLimitedAt: rateLimitedAt ? new Date(rateLimitedAt) : null,
      createdAt: row.created_at || row.createdAt,
      updatedAt: row.updated_at || row.updatedAt,
    };
  });
}


/**
 * One destinations row as formatPageRow consumes it (spec 137 §3.7),
 * already translated to the wire page vocabulary: snake_case
 * (SQL/Supabase) and camelCase spellings, plus the joined account
 * display name. `tasks` stays unknown — the formatter narrows it
 * (array | JSON string) itself.
 */
interface PageDetailRow {
  id: string;
  facebook_account_id?: string | null;
  facebookAccountId?: string | null;
  account_display_name?: string | null;
  account_avatar_url?: string | null;
  fb_page_id?: string | null;
  fbPageId?: string | null;
  page_name?: string | null;
  pageName?: string | null;
  profile_picture_url?: string | null;
  category?: string | null;
  timezone?: string | null;
  starting_followers?: number | string | null;
  current_followers?: number | string | null;
  followers_updated_at?: string | null;
  status: FacebookPageStatus;
  tasks?: unknown;
  unmatched_post_types?: unknown;
  created_at: string;
  updated_at: string;
  rate_limited_at?: string | null;
}

function formatPageRow(row: PageDetailRow) {
  let parsedTasks: string[] = [];
  if (Array.isArray(row.tasks)) {
    parsedTasks = row.tasks;
  } else if (typeof row.tasks === 'string') {
    try {
      parsedTasks = JSON.parse(row.tasks);
    } catch (_e) {
      parsedTasks = [];
    }
  }
  const unmatchedPostTypes = Array.isArray(row.unmatched_post_types)
    ? (row.unmatched_post_types as unknown[]).filter(
        (t): t is string => typeof t === 'string'
      )
    : [];

  const startingFollowers = Number(row.starting_followers ?? 0);
  const currentFollowers = Number(row.current_followers ?? 0);
  const followersGained = currentFollowers - startingFollowers;

  return FacebookPageViewSchema.parse({
    id: row.id,
    facebookAccountId: row.facebook_account_id || row.facebookAccountId,
    accountDisplayName: row.account_display_name ?? null,
    accountPictureUrl: row.account_avatar_url ?? null,
    fbPageId: row.fb_page_id || row.fbPageId,
    pageName: row.page_name || row.pageName,
    profilePictureUrl: row.profile_picture_url ?? null,
    category: row.category ?? null,
    timezone: row.timezone ?? 'UTC',
    startingFollowers,
    currentFollowers,
    followersGained,
    followersUpdatedAt:
      typeof row.followers_updated_at === 'string' && row.followers_updated_at
        ? row.followers_updated_at
        : null,
    status: row.status,
    tasks: parsedTasks,
    unmatchedPostTypes,
    createdAt: new Date(row.created_at as string).toISOString(),
    updatedAt: new Date(row.updated_at as string).toISOString(),
  });
}

/**
 * Status family 5A: the dedicated detail path must agree with the
 * Pages list (mapPageRows applies evaluatePageHealth there). A
 * rate-limited page past the 3-day cooldown reads as Active here
 * too, so the detail header/banner and the list can never disagree
 * about the same page. Other statuses pass through unchanged
 * (evaluatePageHealth returns paused/checkpoint/expired as-is).
 */
function applyRateLimitCooldown<
  T extends { status: FacebookPageStatus; updatedAt: string | Date },
>(page: T, rateLimitedAt: string | null | undefined): T {
  if (
    page.status !== 'fb_rate_limited' &&
    page.status !== 'page_restricted' &&
    page.status !== 'page_not_accessible'
  )
    return page;
  return {
    ...page,
    status: evaluatePageHealth({
      status: page.status,
      updatedAt: page.updatedAt,
      rateLimitedAt: rateLimitedAt ?? null,
    }),
  };
}

export async function fetchActivePageById(
  client: DatabaseClient | SupabaseClient | null | undefined,
  pageId: string,
  workspaceId: string
) {
  if (client && 'query' in client && typeof client.query === 'function') {
    const rows = await client.query<PageDetailRow>(
      `SELECT
        d.id,
        d.account_id AS facebook_account_id,
        a.display_name AS account_display_name,
        a.avatar_url AS account_avatar_url,
        d.external_destination_id AS fb_page_id,
        d.name AS page_name,
        d.avatar_url AS profile_picture_url,
        d.metadata->>'category' AS category,
        d.timezone,
        (d.metadata->>'starting_followers')::int AS starting_followers,
        (d.metadata->>'current_followers')::int AS current_followers,
        d.metadata->>'followers_updated_at' AS followers_updated_at,
        ${DESTINATION_STATUS_TO_WIRE_SQL} AS status,
        d.metadata->'tasks' AS tasks,
        d.metadata->'unmatched_post_types' AS unmatched_post_types,
        d.metadata->>'rate_limited_at' AS rate_limited_at,
        d.created_at,
        d.updated_at
      FROM destinations d
      LEFT JOIN social_accounts a ON a.id = d.account_id
      WHERE d.id = $1 AND d.workspace_id = $2 AND d.platform = 'facebook'
        AND (d.status != 'disconnected' OR d.metadata->>'fb_status' = 'paused')`,
      [pageId, workspaceId]
    );

    if (!rows || rows.length === 0 || !rows[0]) {
      return null;
    }
    return applyRateLimitCooldown(formatPageRow(rows[0]), rows[0].rate_limited_at);
  }

  const supabase = (client && 'from' in client ? client : getSupabaseAdminClient()) as SupabaseClient | null;
  if (!supabase) return null;

  const { data, error } = await supabase
    .from('destinations')
    .select(
      'id, account_id, external_destination_id, name, avatar_url, timezone, metadata, status, created_at, updated_at, social_accounts(display_name, avatar_url)'
    )
    .eq('id', pageId)
    .eq('workspace_id', workspaceId)
    .eq('platform', 'facebook')
    .maybeSingle();

  if (error || !data) return null;

  const row = data as unknown as {
    id: string;
    account_id: string;
    external_destination_id: string;
    name: string;
    avatar_url: string | null;
    timezone: string;
    metadata: Record<string, unknown> | null;
    status: string;
    created_at: string;
    updated_at: string;
    social_accounts: { display_name: string; avatar_url: string | null } | null;
  };

  // Disconnected destinations are not fetchable here; a paused page
  // (disconnected + the fb_status marker) is.
  if (
    row.status === 'disconnected' &&
    row.metadata?.[PAUSED_MARKER_KEY] !== PAUSED_MARKER_VALUE
  ) {
    return null;
  }

  return applyRateLimitCooldown(
    formatPageRow({
      id: row.id,
      facebook_account_id: row.account_id,
      account_display_name: row.social_accounts?.display_name ?? null,
      account_avatar_url: row.social_accounts?.avatar_url ?? null,
      fb_page_id: row.external_destination_id,
      page_name: row.name,
      profile_picture_url: row.avatar_url,
      category: typeof row.metadata?.category === 'string' ? row.metadata.category : null,
      timezone: row.timezone,
      starting_followers:
        typeof row.metadata?.starting_followers === 'number'
          ? row.metadata.starting_followers
          : null,
      current_followers:
        typeof row.metadata?.current_followers === 'number'
          ? row.metadata.current_followers
          : null,
      followers_updated_at:
        typeof row.metadata?.followers_updated_at === 'string'
          ? row.metadata.followers_updated_at
          : null,
      status: unifiedDestinationStatusToWire(row.status, row.metadata),
      tasks: row.metadata?.tasks ?? [],
      unmatched_post_types: Array.isArray(row.metadata?.unmatched_post_types)
        ? row.metadata.unmatched_post_types
        : [],
      created_at: row.created_at,
      updated_at: row.updated_at,
    }),
    typeof row.metadata?.rate_limited_at === 'string'
      ? row.metadata.rate_limited_at
      : null
  );
}

interface QueueStatusCounts {
  queued: number;
  publishing: number;
  published: number;
  failed: number;
}

const DEFAULT_QUEUE_STATUS_COUNTS: QueueStatusCounts = {
  queued: 0,
  publishing: 0,
  published: 0,
  failed: 0,
};

async function fetchQueueCountsSql(
  client: DatabaseClient,
  pageId: string
): Promise<QueueStatusCounts | null> {
  try {
    const rows = (await client.query(
      `SELECT
         COUNT(*) FILTER (WHERE status = 'queued') AS queued,
         COUNT(*) FILTER (WHERE status = 'publishing') AS publishing,
         COUNT(*) FILTER (WHERE status = 'published') AS published,
         COUNT(*) FILTER (WHERE status = 'failed') AS failed
       FROM queue_items
       WHERE destination_id = $1`,
      [pageId]
    )) as Record<string, unknown>[];
    if (rows && rows[0]) {
      return {
        queued: Number(rows[0].queued ?? 0),
        publishing: Number(rows[0].publishing ?? 0),
        published: Number(rows[0].published ?? 0),
        failed: Number(rows[0].failed ?? 0),
      };
    }
  } catch (err) {
    // Caller serves the default counts — logged (spec 139 B19):
    // queue counters must not silently zero.
    logServerError('[pages] Queue-count query failed', err, {
      source: 'page-queue-counts',
      pageId,
    });
  }
  return null;
}

const QUEUE_COUNT_STATUSES = ['queued', 'publishing', 'published', 'failed'] as const;

/**
 * Bounded counts on the unified queue (spec 139 A14): one head/count
 * query per status — a constant number of queries that transfers zero
 * rows, instead of selecting every queue row for the page and counting
 * in JS (which grew with queue history and silently truncated at the
 * PostgREST row cap). This replaced the grouped counts RPC when that
 * function was dropped with the legacy schema (Phase 7). A
 * count-query error returns null, so the caller serves the default
 * zero counts exactly as before on failure — there is no silent JS
 * fallback.
 */
async function fetchQueueCountsBounded(
  supabase: SupabaseClient,
  pageId: string
): Promise<QueueStatusCounts | null> {
  try {
    const counts: QueueStatusCounts = { ...DEFAULT_QUEUE_STATUS_COUNTS };
    const perStatus = await Promise.all(
      QUEUE_COUNT_STATUSES.map(async (status) => {
        const { count, error } = await supabase
          .from('queue_items')
          .select('id', { head: true, count: 'exact' })
          .eq('destination_id', pageId)
          .eq('status', status);
        if (error) throw error;
        return [status, count ?? 0] as const;
      })
    );
    for (const [status, count] of perStatus) {
      counts[status] = count;
    }
    return counts;
  } catch (err) {
    // Caller serves the default zero counts — logged (spec 139 B19).
    logServerError('[pages] Bounded queue-count query failed', err, {
      source: 'page-queue-counts',
      pageId,
    });
  }
  return null;
}

async function fetchPageQueueCounts(
  client: DatabaseClient | SupabaseClient | null | undefined,
  pageId: string
): Promise<QueueStatusCounts> {
  if (!client) return { ...DEFAULT_QUEUE_STATUS_COUNTS };

  if ('query' in client && typeof client.query === 'function') {
    const counts = await fetchQueueCountsSql(client, pageId);
    return counts ?? { ...DEFAULT_QUEUE_STATUS_COUNTS };
  }

  const supabase = ('from' in client ? client : getSupabaseAdminClient()) as SupabaseClient | null;
  if (!supabase) return { ...DEFAULT_QUEUE_STATUS_COUNTS };

  const counts = await fetchQueueCountsBounded(supabase, pageId);
  return counts ?? { ...DEFAULT_QUEUE_STATUS_COUNTS };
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

export interface ListFacebookPagesInput {
  /** Verified session (null when there is no/invalid cookie). */
  session: SessionPayload | null;
  subdomain: string;
  page?: number | undefined;
  limit?: number | undefined;
  search?: string | undefined;
  status?: string | undefined;
  account?: string | undefined;
  statusDetail?: string | undefined;
  /** Spec 321: hub sort slug (see PageSort). Unknown values fail closed to the default. */
  sort?: string | undefined;
  /** Test double / SQL client; production passes none (Supabase admin). */
  dbClient?: DatabaseClient | SupabaseClient<Database> | undefined;
}

export async function listFacebookPages(
  input: ListFacebookPagesInput
): Promise<ListFacebookPagesResponse> {
  const session = requireSession(input.session);
  const { subdomain } = input;
  const requestedPage = input.page ?? 1;
  const limit = input.limit ?? 30;

  // Tenant isolation check.
  const access = canAccessTenant(session, subdomain);
  if (!access.allowed) {
    throw httpError(403, 'Forbidden');
  }

  // Resolve workspace ID scoped to user.
  const workspaceId = await resolveWorkspaceIdFromSession(
    session,
    subdomain,
    input.dbClient,
    session.role
  );
  if (!workspaceId) {
    throw httpError(404, 'Workspace not found');
  }

  // Query imported pages with parent account display name scoped to
  // workspace. Filters apply BEFORE pagination in both paths, and the
  // page slice is taken from the filtered, attention-first sequence —
  // never the unfiltered list filtered after the fact.
  const filters: PageListFilters = {
    search: (input.search ?? '').trim(),
    status: input.status ?? 'all',
    account: input.account ?? 'all',
    statusDetail: input.statusDetail ?? undefined,
    sort: normalizePageSort(input.sort),
  };

  let pages: ReturnType<typeof mapPageRows>;
  let meta: PaginationMeta;
  let attentionTotal: number | undefined;

  if (
    input.dbClient &&
    'query' in input.dbClient &&
    typeof input.dbClient.query === 'function'
  ) {
    // Exact server-side pagination: the SQL path filters, ranks, counts
    // and ranges in the database (see fetchSqlPagesPage).
    const result = await fetchSqlPagesPage(
      input.dbClient as DatabaseClient,
      workspaceId,
      filters,
      requestedPage,
      limit
    );
    pages = mapPageRows(result.rows);
    attentionTotal = result.attentionTotal;
    // Stable re-sort of the page slice into the documented order
    // (same guard as the accounts route: the database ORDER BY
    // already produces this order; a source that ignores ORDER BY
    // must not change it). The comparator is the sort-aware one, so
    // an explicit sort survives the guard instead of being
    // re-imposed as attention-first.
    pages = [...pages].sort((a, b) =>
      comparePagesBySort(a, b, filters.sort ?? 'attention')
    );
    pages = attachPageCardQueueCounts(
      pages,
      await fetchPageCardQueueCountsSql(
        input.dbClient as DatabaseClient,
        pages.map((p) => p.id)
      )
    );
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

    const res = await fetchSupabasePagesPage(
      supabase,
      workspaceId,
      filters,
      requestedPage,
      limit
    );
    if (res.error) {
      throw httpError(500, res.error);
    }
    // Supabase path is now a real DB range query too (see
    // fetchSupabasePagesPage): exact counts plus ranged slices per
    // attention rank group, so the returned page is exact and the
    // database round-trip never fetches the whole list — except the
    // documented search fallback inside that function, which
    // fetches or()-inexpressible terms in 1,000-row chunks (R18)
    // and filters in memory over the full set.
    pages = res.pages;
    attentionTotal = res.attentionTotal;
    pages = attachPageCardQueueCounts(
      pages,
      await fetchPageCardQueueCountsSupabase(
        supabase,
        workspaceId,
        pages.map((p) => p.id)
      )
    );
    meta = paginateMeta(res.total, res.page, limit);
  }

  const payload = ListFacebookPagesResponseSchema.parse({
    pages,
    total: meta.total,
    page: meta.page,
    limit: meta.limit,
    totalPages: meta.totalPages,
    attentionTotal,
  });
  // The route answered with NextResponse.json, which serializes Date
  // values (the mappers keep the SQL driver's raw Dates) to ISO
  // strings; the data function returns that same wire shape, so the
  // page receives exactly what the API used to return.
  return JSON.parse(JSON.stringify(payload)) as ListFacebookPagesResponse;
}

/**
 * Spec 321: Schedule hub stats (the ADU hub's `adu_hub_stats`
 * pattern, over `destinations` instead of `adu_configs`).
 *
 * The four numbers are GLOBAL (spec 296 rule): the caller always
 * asks for the unfiltered workspace numbers — no search/status
 * arguments exist — so typing or filtering can never change them.
 * Definitions mirror the list query exactly: Total is the visible
 * Schedule destinations (platform 'facebook', section 'schedule',
 * disconnected excluded except paused); Active is the wire status
 * 'active', with a rate-limited page reading as active once its
 * 3-day cooldown has passed (stale) — a still-fresh rate-limited
 * page reads as needs attention, not active — the same rule the
 * list's 'active' tab uses; Gained is the per-page
 * greatest(current − starting, 0) summed, never negative; Followers
 * is the sum of current_followers.
 *
 * Two paths, like listFacebookPages: the SQL path runs the same
 * aggregate inline (the test-double path); the Supabase path calls
 * the `schedule_hub_stats` RPC through the admin client. A missing
 * RPC (the migration not applied yet) returns zeros with
 * `migrationMissing: true` — the ADU migration-missing path — so
 * the hub renders zeros instead of failing; any other failure
 * fails loud with a 500.
 */
export interface ScheduleHubStats {
  totalPages: number;
  activePages: number;
  followersGained: number;
  totalFollowers: number;
}

export interface GetScheduleHubStatsInput {
  /** Verified session (null when there is no/invalid cookie). */
  session: SessionPayload | null;
  subdomain: string;
  /** Test double / SQL client; production passes none (Supabase admin). */
  dbClient?: DatabaseClient | SupabaseClient<Database> | undefined;
}

const EMPTY_SCHEDULE_HUB_STATS: ScheduleHubStats = {
  totalPages: 0,
  activePages: 0,
  followersGained: 0,
  totalFollowers: 0,
};

function toNonNegativeInt(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0;
}

function parseScheduleHubStatsRow(row: unknown): ScheduleHubStats {
  const record = (row ?? {}) as Record<string, unknown>;
  return {
    totalPages: toNonNegativeInt(record.total_pages),
    activePages: toNonNegativeInt(record.active_pages),
    followersGained: toNonNegativeInt(record.followers_gained),
    totalFollowers: toNonNegativeInt(record.total_followers),
  };
}

/** PostgREST "function does not exist" (ADU's aduRpcMissing, same codes). */
function scheduleHubStatsRpcMissing(
  error: { code?: string } | null | undefined
): boolean {
  return (
    error?.code === '42P01' ||
    error?.code === '42883' ||
    error?.code === 'PGRST202'
  );
}

export async function getScheduleHubStats(
  input: GetScheduleHubStatsInput
): Promise<{ stats: ScheduleHubStats; migrationMissing: boolean }> {
  const session = requireSession(input.session);
  const { subdomain } = input;
  const access = canAccessTenant(session, subdomain);
  if (!access.allowed) throw httpError(403, 'Forbidden');
  const workspaceId = await resolveWorkspaceIdFromSession(
    session,
    subdomain,
    input.dbClient,
    session.role
  );
  if (!workspaceId) throw httpError(404, 'Workspace not found');

  if (
    input.dbClient &&
    'query' in input.dbClient &&
    typeof input.dbClient.query === 'function'
  ) {
    const rows = await (input.dbClient as DatabaseClient).query<
      Record<string, unknown>
    >(
      `SELECT COUNT(*)::int AS total_pages,
        COUNT(*) FILTER (WHERE ((${DESTINATION_STATUS_TO_WIRE_SQL}) = 'active' OR ((${DESTINATION_STATUS_TO_WIRE_SQL}) IN ('fb_rate_limited', 'page_restricted', 'page_not_accessible') AND d.status = 'rate_limited' AND NOT (${PAGE_FRESH_RATE_LIMITED_SQL}))))::int AS active_pages,
        COALESCE(SUM(GREATEST(COALESCE((d.metadata->>'current_followers')::int, 0) - COALESCE((d.metadata->>'starting_followers')::int, 0), 0)), 0)::bigint AS followers_gained,
        COALESCE(SUM(COALESCE((d.metadata->>'current_followers')::int, 0)), 0)::bigint AS total_followers
      FROM destinations d
      WHERE d.workspace_id = $1 AND d.platform = 'facebook' AND d.section = 'schedule'
        AND (d.status != 'disconnected' OR d.metadata->>'fb_status' = 'paused')`,
      [workspaceId]
    );
    return {
      stats: parseScheduleHubStatsRow(rows[0]),
      migrationMissing: false,
    };
  }

  // Spec 321: bare SupabaseClient, the ADU hub-stats pattern
  // (adu.ts loadAduConfigCounts, auto-download-upload route.ts) —
  // the contracts Database.Functions type only declares three
  // functions, so a Database-typed client rejects this RPC's args
  // at compile time even though the function exists in the DB.
  const supabase = (
    input.dbClient && 'from' in input.dbClient
      ? input.dbClient
      : getSupabaseAdminClient()
  ) as SupabaseClient | null;
  if (!supabase) throw httpError(500, 'Database service unavailable');
  const { data, error } = await supabase.rpc('schedule_hub_stats', {
    p_workspace_id: workspaceId,
  });
  if (error) {
    if (scheduleHubStatsRpcMissing(error)) {
      return { stats: { ...EMPTY_SCHEDULE_HUB_STATS }, migrationMissing: true };
    }
    logServerError('[pages] Schedule hub stats failed', error, {
      source: 'pages-hub-stats',
    });
    throw httpError(500, 'Failed to load page stats.');
  }
  const rows = (Array.isArray(data) ? data : []) as unknown[];
  return { stats: parseScheduleHubStatsRow(rows[0]), migrationMissing: false };
}

export interface GetFacebookPageDetailInput {
  /** Verified session (null when there is no/invalid cookie). */
  session: SessionPayload | null;
  subdomain: string;
  pageId: string;
  /** Test double / SQL client; production passes none (Supabase admin). */
  dbClient?: DatabaseClient | SupabaseClient<Database> | undefined;
}

export async function getFacebookPageDetail(
  input: GetFacebookPageDetailInput
): Promise<PageDetailResponse> {
  const session = requireSession(input.session);
  const { subdomain, pageId } = input;
  // Same gate as the route's authenticateTenantRequest: the session's
  // own subdomain, or an admin session, may read the page.
  if (session.subdomain !== subdomain && session.role !== 'admin') {
    throw httpError(403, 'Forbidden');
  }
  const workspaceId = await resolveWorkspaceIdFromSession(
    session,
    subdomain,
    input.dbClient
  );
  if (!workspaceId) {
    throw httpError(404, 'Workspace not found');
  }
  const [page, queueCounts] = await Promise.all([
    fetchActivePageById(input.dbClient, pageId, workspaceId),
    fetchPageQueueCounts(input.dbClient, pageId),
  ]);
  if (!page) {
    throw httpError(404, 'Page not found');
  }
  // formatPageRow returns Dates (the contracts page schema coerces
  // createdAt/updatedAt with z.coerce.date()); the route answered
  // with NextResponse.json, which serializes them to ISO strings.
  // Normalize to that wire shape first, so the web schema below —
  // which requires string dates — validates exactly what the API
  // used to return.
  return PageDetailResponseSchema.parse(
    JSON.parse(JSON.stringify({ page, queueCounts }))
  );
}

/** Shared with the slots route's POST/PATCH handlers, which still live there. */
export const DEFAULT_ALLOWED_FORMATS = ['text', 'image', 'reel', 'video', 'story'];

/** Slot row as consumed here (spec 137 §3.7), in wire field names. */
interface SlotRow {
  id: string;
  fb_page_id: string;
  slot_time: string;
  is_active: boolean;
  allowed_formats?: string[] | null;
  created_at: string;
  updated_at: string;
}

/** Shared with the slots route's POST/PATCH handlers, which still live there. */
export async function fetchWorkspaceOwnerId(
  client: DatabaseClient | SupabaseClient,
  workspaceId: string
): Promise<string | null> {
  if ('query' in client && typeof (client as DatabaseClient).query === 'function') {
    const rows = (await (client as DatabaseClient).query(
      'SELECT owner_id FROM workspaces WHERE id = $1',
      [workspaceId]
    )) as Record<string, unknown>[];
    const owner = rows?.[0]?.owner_id;
    return typeof owner === 'string' ? owner : null;
  }
  const { data } = await (client as SupabaseClient)
    .from('workspaces')
    .select('owner_id')
    .eq('id', workspaceId)
    .maybeSingle();
  return data?.owner_id ?? null;
}

export interface ListQueueSlotsInput {
  /** Verified session (null when there is no/invalid cookie). */
  session: SessionPayload | null;
  subdomain: string;
  pageId: string;
  /** Test double / SQL client; production passes none (Supabase admin). */
  dbClient?: DatabaseClient | SupabaseClient<Database> | undefined;
}

export async function listQueueSlots(
  input: ListQueueSlotsInput
): Promise<ListQueueSlotsResponse> {
  const session = requireSession(input.session);
  const { subdomain, pageId } = input;

  // Tenant isolation check.
  const access = canAccessTenant(session, subdomain);
  if (!access.allowed) {
    throw httpError(403, 'Forbidden');
  }

  const workspaceId = await resolveWorkspaceIdFromSession(session, subdomain, input.dbClient, session.role);
  if (!workspaceId) {
    throw httpError(404, 'Workspace not found');
  }

  let slotRows: SlotRow[] = [];
  let pageTimezone = 'UTC';
  let ownerId: string | null = null;

  if (input.dbClient && 'query' in input.dbClient && typeof input.dbClient.query === 'function') {
    // 1. Verify page exists and belongs to the workspace
    const pageRows = (await input.dbClient.query(
      "SELECT id, timezone FROM destinations WHERE id = $1 AND workspace_id = $2 AND platform = 'facebook'",
      [pageId, workspaceId]
    )) as Record<string, unknown>[];

    if (!pageRows || pageRows.length === 0) {
      throw httpError(404, 'Page not found');
    }
    pageTimezone = String(pageRows[0].timezone || 'UTC');
    ownerId = await fetchWorkspaceOwnerId(input.dbClient, workspaceId);

    // 2. Fetch slots for this page
    slotRows = await input.dbClient.query<SlotRow>(
      `SELECT id, destination_id AS fb_page_id, time_of_day AS slot_time, is_active, kind AS allowed_formats, created_at, updated_at
       FROM posting_slots
       WHERE destination_id = $1
       ORDER BY time_of_day ASC`,
      [pageId]
    );
  } else {
    const supabase = (input.dbClient && 'from' in input.dbClient ? input.dbClient : getSupabaseAdminClient()) as SupabaseClient | null;
    if (!supabase) {
      throw httpError(500, 'Database service unavailable');
    }

    const { data: pageData, error: pageErr } = await supabase
      .from('destinations')
      .select('id, timezone')
      .eq('id', pageId)
      .eq('workspace_id', workspaceId)
      .eq('platform', 'facebook')
      .maybeSingle();

    if (pageErr || !pageData) {
      throw httpError(404, 'Page not found');
    }
    pageTimezone = String(pageData.timezone || 'UTC');
    ownerId = await fetchWorkspaceOwnerId(supabase, workspaceId);

    const { data: slotsData, error: slotsErr } = await supabase
      .from('posting_slots')
      .select('id, destination_id, time_of_day, is_active, kind, created_at, updated_at')
      .eq('destination_id', pageId)
      .order('time_of_day', { ascending: true });

    if (slotsErr) {
      throw httpError(500, slotsErr.message);
    }
    slotRows = (slotsData || []).map((s) => ({
      id: s.id,
      fb_page_id: s.destination_id,
      slot_time: typeof s.time_of_day === 'string' ? s.time_of_day : String(s.time_of_day),
      is_active: s.is_active,
      allowed_formats: s.kind,
      created_at: s.created_at,
      updated_at: s.updated_at,
    }));
  }

  const slots = slotRows.map((row) => ({
    id: row.id,
    userId: ownerId ?? session.userId,
    pageId: row.fb_page_id,
    slotTime: typeof row.slot_time === 'string' ? row.slot_time : String(row.slot_time),
    timezone: pageTimezone,
    isActive: Boolean(row.is_active),
    allowedFormats: Array.isArray(row.allowed_formats) ? row.allowed_formats : DEFAULT_ALLOWED_FORMATS,
    createdAt: new Date(row.created_at as string).toISOString(),
    updatedAt: new Date(row.updated_at as string).toISOString(),
  }));

  const responsePayload = ListQueueSlotsResponseSchema.parse({
    slots,
    total: slots.length,
  });

  // The route answered with NextResponse.json, which serializes Date
  // values to ISO strings; the data function returns that same wire
  // shape, so the page receives exactly what the API used to return.
  return JSON.parse(JSON.stringify(responsePayload)) as ListQueueSlotsResponse;
}
