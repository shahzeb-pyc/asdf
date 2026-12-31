import {
  CAROUSEL_MAX_PHOTOS,
  CAROUSEL_MIN_PHOTOS,
  DatabaseDestinationRowSchema,
  DatabaseQueueItemMediaRowSchema,
  DatabaseSocialAccountRowSchema,
  DatabaseUnifiedQueueItemRowSchema,
  decryptToken,
  encryptToken,
  FB_RATE_LIMITED_COOLDOWN_MS,
  isFacebookCheckpointGraphError,
  fetchAllFacebookPages,
  InternalError,
  PublishContextSchema,
  SettlePublishOutcomeResultSchema,
  ValidationError,
  type DatabaseDestinationRow,
  type DatabaseQueueItemMediaRow,
  type DatabaseSocialAccountRow,
  type DatabaseUnifiedQueueItemRow,
  type Platform,
  type PublishContext,
  type PublishLane,
  type PublishOutcome,
  type PublisherRegistry,
  type SettleQueueItemOutcomeUnifiedArgs,
} from '@fbuploadpro/contracts';
import {
  captureWorkerError,
  captureWorkerEvent,
  type PostHogEnv,
} from './analytics.js';
import { recordHeartbeat } from './heartbeat.js';
import type { PublishQueueMessage } from './claimer.js';
import {
  INSIGHTS_CYCLE_DLQ_NAME,
  INSIGHTS_CYCLE_QUEUE_NAME,
  InsightsChunkMessageSchema,
  markInsightsChunkFailed,
  runInsightsFollowersChunk,
  type InsightsChunkMessage,
  type InsightsRunDb,
} from './insights-run-chunks.js';
import {
  InsightsAccountsRefreshMessageSchema,
  refreshFacebookAccounts,
  type InsightsAccountsRefreshMessage,
} from './insights-accounts-refresh.js';
import { withPostingDefaultsFromContext } from './posting-defaults.js';
import { probeSessionAfterCheckpoint } from './account-session-check.js';

// ==========================================
// Queue consumers (spec 121 Scope 5) + DLQ consumers (Scope 6)
// ==========================================
//
// Publish consumers run per queue message: load the CURRENT row state
// (a cancelled/edited/settled item is honoured, never published from a
// stale message), decrypt the stored tokens, call the registered
// platform `Publisher`, and settle through the unified
// `settle_queue_item_outcome` RPC — which writes a `publish_logs` row on
// every attempt.
//
// Consumers contain ZERO token-refresh calls (spec 121 D6): an
// auth-classified outcome settles `failed` with the account-expired
// cascade carried in the settle args; the separate token-refresh job is
// the sole owner of token rotation. The one exception is audit BG5's
// publish-time page-token re-discovery: a single re-fetch of a page
// token from the live user token on a 190, which spends no refresh
// grant and never rotates the user token.
//
// Error semantics: an unexpected throw (publisher bug, DB failure,
// decrypt failure, settle failure) is NOT caught-and-acked. The message
// stays un-acked, the batch handler rethrows, and Cloudflare Queues
// retries the message with backoff until it lands in the lane DLQ.
//
// Batch handling (spec 139 B12): messages within one batch are
// processed with bounded concurrency — cap equal to the batch size —
// because batch items are independent (each loads and settles its own
// queue row) and serial processing wasted the batch window on summed
// per-item Graph latency. See `mapWithBoundedConcurrency`.
//
// Spec 139 publish-safety defences layered on top of that contract:
//   - Idempotency: an item already carrying `external_post_id` is
//     settled `published` from the stored ids, never re-published.
//     Spec 354 adds durable attempt ownership (`begin_publish_attempt`)
//     so concurrent duplicates and unknown-outcome redeliveries can
//     never publish a second post at the raised heavy concurrency.
//   - Readiness: destination/account state is re-read before every
//     publish; a destination no longer claimable, or a non-active
//     account, defers the item back to `queued`.
//   - DLQ: only an item still in `publishing` is settled failed; every
//     other status is a no-op (the recovery sweep may have reclaimed
//     it, or another path already settled it).

export const PUBLISH_FAST_QUEUE_NAME = 'publish-fast';
export const PUBLISH_HEAVY_QUEUE_NAME = 'publish-heavy';
export const PUBLISH_FAST_DLQ_NAME = 'publish-fast-dlq';
export const PUBLISH_HEAVY_DLQ_NAME = 'publish-heavy-dlq';

/** Fallback backoff for a `retry` outcome with no publisher-supplied delay. */
export const DEFAULT_RETRY_DELAY_SECONDS = 300;

/** Error code settled onto items that exhaust queue retries into a DLQ. */
export const DLQ_ERROR_CODE = 'queue_dlq_exhausted';

/**
 * Spec 354: oldest-message age (ms) above which a publish batch is a
 * backlog, not normal flow. At the sized rate (700/min) a 60 s wait
 * means roughly 700+ items are queued ahead of this batch — the queue
 * is backing up beyond the sized rate and must be loud (console.error
 * + PostHog `publish_queue_backlog`), never silent.
 */
export const PUBLISH_BACKLOG_AGE_MS = 60_000;

/** PostHog event fired when a publish batch waited past the backlog age. */
export const PUBLISH_BACKLOG_EVENT = 'publish_queue_backlog';

/**
 * Deferral error codes (spec 139): a claimed item whose destination or
 * account is no longer publishable is settled back to `queued` instead
 * of being published. The codes land in the item's error fields and in
 * the publish-log row the settle RPC writes, so a deferral is auditable
 * rather than silent.
 */
export const DEFER_ACCOUNT_NOT_ACTIVE_CODE = 'account_not_active';
export const DEFER_DESTINATION_NOT_ACTIVE_CODE = 'destination_not_active';

export interface ConsumerDbClient {
  rpc(
    fn: string,
    args?: Record<string, unknown>
  ): Promise<{ data: unknown; error: unknown }>;
  from(table: string): RowQueryBuilder;
}

export interface RowQueryBuilder {
  select(columns: string): RowQueryBuilder;
  eq(column: string, value: unknown): RowQueryBuilder;
  maybeSingle(): Promise<{ data: unknown; error: unknown }>;
  // Spec 323: bounded ordered list reads (carousel media). The
  // real PostgrestFilterBuilder is thenable; awaiting the builder
  // resolves { data, error } with data as the row array.
  order(
    column: string,
    options?: { ascending?: boolean }
  ): RowQueryBuilder;
  limit(count: number): RowQueryBuilder;
  then<TResult1 = { data: unknown; error: unknown }, TResult2 = never>(
    onfulfilled?:
      | ((value: { data: unknown; error: unknown }) => TResult1 | PromiseLike<TResult1>)
      | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
  ): Promise<TResult1 | TResult2>;
  // Audit BG5: the stale page-token fallback persists a
  // re-discovered page token through the same supabase-style
  // chain the refresh job uses (update().eq() resolves to
  // { data, error }). Spec 174 3A: the fan-out needs more
  // than one filter, so the update builder is chainable
  // (eq/neq, awaitable) — exactly what the real
  // PostgrestFilterBuilder already supports.
  update(values: Record<string, unknown>): UpdateQueryBuilder;
}

export interface UpdateQueryBuilder {
  eq(column: string, value: unknown): UpdateQueryBuilder;
  neq(column: string, value: unknown): UpdateQueryBuilder;
  then<TResult1 = { data: unknown; error: unknown }, TResult2 = never>(
    onfulfilled?:
      | ((value: { data: unknown; error: unknown }) => TResult1 | PromiseLike<TResult1>)
      | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
  ): Promise<TResult1 | TResult2>;
}

export interface ConsumerDeps {
  db: ConsumerDbClient;
  registry: PublisherRegistry;
  masterKey?: string | undefined;
  env?: PostHogEnv;
  /** Test seam: fetch for the spec 361 session probe. */
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
}

/**
 * Spec 361 — a Facebook publish that failed checkpoint-class
 * triggers one immediate, throttled session probe. Facebook
 * auth/checkpoint answer → the settle carries
 * `targetAccountStatus: 'expired'` (Session expired; siblings'
 * queue held by claim exclusion). Alive/inconclusive/throttled →
 * outcome unchanged, only the page is marked as today. Page-gone,
 * restricted, rate-limit and all other classes never probe.
 */
export async function applyCheckpointSessionProbe(
  outcome: PublishOutcome,
  accountId: string,
  externalAccountId: string,
  accessToken: string,
  deps: Pick<ConsumerDeps, 'fetchImpl'> = {}
): Promise<PublishOutcome> {
  if (outcome.status !== 'failed' || !outcome.error) return outcome;
  const code = Number(outcome.error.code);
  const subcode =
    outcome.error.subcode !== undefined
      ? Number(outcome.error.subcode)
      : undefined;
  if (
    !Number.isInteger(code) ||
    !isFacebookCheckpointGraphError(code, subcode, outcome.error.message)
  ) {
    return outcome;
  }
  const probe = await probeSessionAfterCheckpoint(accountId, accessToken, {
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
  });
  if (!probe || probe.verdict !== 'session_dead') return outcome;
  console.error(
    `[account-session-check] account ${externalAccountId} flipped to ` +
      `Session expired source=publish-checkpoint ` +
      `http=${probe.httpStatus ?? 'none'} code=${probe.code ?? 'none'} ` +
      `subcode=${probe.subcode ?? 'none'}`
  );
  return { ...outcome, targetAccountStatus: 'expired' };
}

export interface DlqConsumerDeps {
  db: ConsumerDbClient;
  env?: PostHogEnv;
}

function isPublishQueueMessage(body: unknown): body is PublishQueueMessage {
  if (!body || typeof body !== 'object') return false;
  const candidate = body as Partial<PublishQueueMessage>;
  return (
    typeof candidate.itemId === 'string' &&
    typeof candidate.platform === 'string' &&
    typeof candidate.lane === 'string'
  );
}

async function loadRowById(
  db: ConsumerDbClient,
  table: string,
  id: string
): Promise<Record<string, unknown> | null> {
  const { data, error } = await db.from(table).select('*').eq('id', id).maybeSingle();
  if (error) {
    throw error instanceof Error ? error : new Error(String(error));
  }
  return (data as Record<string, unknown> | null) ?? null;
}

/** Mark an error as already captured so batch-level wrappers do not double-report it. */
function markCaptured(err: unknown): void {
  if (err && typeof err === 'object') {
    (err as { __workerCaptured?: boolean }).__workerCaptured = true;
  }
}

function isCaptured(err: unknown): boolean {
  return Boolean(
    err && typeof err === 'object' && (err as { __workerCaptured?: boolean }).__workerCaptured
  );
}

/** Structural shape of the contracts row schemas this module validates with. */
interface RowSchema<T> {
  safeParse(
    data: unknown
  ): { success: true; data: T } | { success: false; error: { issues: unknown } };
}

/**
 * Boundary validation (spec 139 B15): a row loaded from the database is
 * validated ONCE, at load, against its contracts schema. A malformed
 * row fails LOUDLY — PostHog capture plus a typed `ValidationError` —
 * and is never silently skipped or cast into shape: on the publish path
 * the message stays un-acked for queue retry, and on the DLQ path the
 * arrival stays loud (see `processDlqMessage`).
 */
function validateLoadedRow<T>(
  schema: RowSchema<T>,
  table: string,
  id: string,
  raw: Record<string, unknown>,
  env: PostHogEnv
): T {
  const result = schema.safeParse(raw);
  if (!result.success) {
    const validationError = new ValidationError(
      `Malformed ${table} row failed boundary validation (id=${id})`,
      { table, id, issues: result.error.issues }
    );
    captureWorkerError(env, validationError, {
      site: 'consumers',
      kind: 'row_validation_failed',
      table,
      rowId: id,
    });
    markCaptured(validationError);
    throw validationError;
  }
  return result.data;
}

async function loadQueueItemRow(
  db: ConsumerDbClient,
  id: string,
  env: PostHogEnv
): Promise<DatabaseUnifiedQueueItemRow | null> {
  const raw = await loadRowById(db, 'queue_items', id);
  return raw ? validateLoadedRow(DatabaseUnifiedQueueItemRowSchema, 'queue_items', id, raw, env) : null;
}

/**
 * Spec 355: loads the whole publish context in ONE round trip via
 * the `load_publish_context` RPC (queue item, destination, social
 * account, bounded carousel media, Facebook posting-defaults
 * inputs) instead of 5–6 sequential row loads. Rows travel raw in
 * the contracts envelope; each row is boundary-validated below in
 * the original order, so error precedence is unchanged. An RPC
 * failure or malformed envelope throws loud — the message stays
 * un-acked for queue retry, never a silent fallback to per-row
 * loads.
 */
export async function loadPublishContext(
  db: ConsumerDbClient,
  itemId: string,
  env: PostHogEnv
): Promise<PublishContext> {
  const { data, error } = await db.rpc('load_publish_context', {
    p_queue_item_id: itemId,
  });
  if (error) {
    throw error instanceof Error ? error : new Error(String(error));
  }
  const parsed = PublishContextSchema.safeParse(data);
  if (!parsed.success) {
    const validationError = new ValidationError(
      `Malformed publish context failed boundary validation (id=${itemId})`,
      { id: itemId, issues: parsed.error.issues }
    );
    captureWorkerError(env, validationError, {
      site: 'consumers',
      kind: 'publish_context_validation_failed',
      rowId: itemId,
    });
    markCaptured(validationError);
    throw validationError;
  }
  return parsed.data;
}

/**
 * Spec 323: validates a carousel item's ordered photo list (loaded
 * by `load_publish_context`, bounded at MAX+1 rows) and attaches it
 * as `carousel_media` — the list table is authoritative for what
 * publishes, every row is boundary-validated, and the shape is
 * checked exactly: 2–10 photos, positions 0..n-1 with no gaps, all
 * belonging to this item. Anything else throws loud (the message
 * stays un-acked for queue retry, then DLQ) — a carousel NEVER
 * silently degrades to the primary photo mirrored on the queue
 * row. Non-carousel items return untouched.
 */
export function attachCarouselMediaRows(
  item: DatabaseUnifiedQueueItemRow,
  rawRows: Array<Record<string, unknown>>,
  env: PostHogEnv
): DatabaseUnifiedQueueItemRow {
  if (item.kind !== 'carousel') return item;
  const rows: DatabaseQueueItemMediaRow[] = rawRows.map((raw) =>
    validateLoadedRow(
      DatabaseQueueItemMediaRowSchema,
      'queue_item_media',
      item.id,
      raw,
      env
    )
  );
  const fail = (reason: string): never => {
    const validationError = new ValidationError(
      `Carousel queue item ${item.id} media list is invalid: ${reason}`,
      { queueItemId: item.id, photoCount: rows.length }
    );
    captureWorkerError(env, validationError, {
      site: 'consumers',
      kind: 'carousel_media_invalid',
      queueItemId: item.id,
    });
    markCaptured(validationError);
    throw validationError;
  };
  if (rows.length < CAROUSEL_MIN_PHOTOS || rows.length > CAROUSEL_MAX_PHOTOS) {
    fail(
      `${rows.length} photos stored, expected ${CAROUSEL_MIN_PHOTOS}–${CAROUSEL_MAX_PHOTOS}`
    );
  }
  rows.forEach((row, index) => {
    if (row.queue_item_id !== item.id) {
      fail(`photo at position ${row.position} belongs to another item`);
    }
    if (row.position !== index) {
      fail(`positions must run 0..${rows.length - 1} with no gaps (found ${row.position} at index ${index})`);
    }
    if (!row.media_url) {
      fail(`photo at position ${row.position} has no media_url`);
    }
  });
  return { ...item, carousel_media: rows };
}

/**
 * Audit BG5 — stale page-token re-discovery (publish-time fallback).
 *
 * A stored page token can go stale while the user token is still
 * alive (page re-auth, permission change), and today that surfaces
 * only as a failed post with a 190 that also flips the whole
 * account to expired — even though the account itself is fine.
 * On a 190 the consumer re-discovers the page list from the live
 * user token and, when the page is there with a fresh token,
 * retries the publish once with it. This is NOT a token refresh
 * (spec 121 D6): no refresh grant is spent, the user token is
 * never rotated, and the refresh job remains the sole owner of
 * rotation/lapse. It is a single re-fetch of a page token from
 * an already-valid user token.
 *
 * Returns null whenever re-discovery is impossible: Graph
 * failure, the page absent from the list (including a truncated
 * list — a partial list is never treated as "page gone"), or an
 * empty token. Null means the original 190 failure stands and
 * settles loudly; it is never swallowed into a retry or skip.
 */
export async function rediscoverFacebookPageToken(
  userToken: string,
  pageId: string,
  fetchFn: typeof fetch = globalThis.fetch
): Promise<string | null> {
  try {
    const { pages } = await fetchAllFacebookPages(
      userToken,
      'id,access_token',
      5,
      fetchFn
    );
    // Guarded: String(undefined) is the truthy string "undefined",
    // so a page without an id must never match by stringification.
    const match = pages.find((p) => {
      if (!p.id) return false;
      return String(p.id) === pageId;
    });
    const token = match?.access_token;
    return typeof token === 'string' && token.length > 0 ? token : null;
  } catch (err) {
    console.error(
      `[consumer] BG5 page-token re-discovery failed for page ${pageId}:`,
      err
    );
    return null;
  }
}

/** Counts-only heartbeat write; the consumer DB handle is the supabase client at runtime. */
async function writeHeartbeatCounts(
  db: ConsumerDbClient,
  record: { settled?: number; dlqFast?: number; dlqHeavy?: number }
): Promise<void> {
  await recordHeartbeat(db as never, { success: true, countsOnly: true, ...record });
}

/**
 * Settle args as sent by this consumer. The contracts
 * `SettleQueueItemOutcomeUnifiedArgs` does not carry `p_detail` yet (a
 * parallel spec 139 PR adds it to the contracts type and the settle RPC
 * together); until then the consumer threads a publisher's
 * `PublishOutcome.detail` through this narrowly-typed optional field.
 * It is only present when the publisher actually supplied `detail` —
 * no current publisher does — so the RPC payload is unchanged today
 * and activates with no further consumer change once the RPC accepts it.
 */
export type SettleArgsWithDetail = SettleQueueItemOutcomeUnifiedArgs & {
  p_detail?: Record<string, unknown> | null;
};

/**
 * Persists a published post's platform ids on the queue row the moment
 * the publish succeeds, BEFORE the settle RPC runs. The settle RPC is
 * the only other place the ids land, so a settle failure today leaves
 * a published post with no stored id — and the queue retry then
 * publishes it a second time, because the idempotency guard at the top
 * of processPublishMessage (which settles from the stored id instead
 * of re-publishing) has nothing to read. A persist failure is logged
 * loudly but never blocks the settle: the settle carries the same
 * ids, so a single failure still lands them; only a double failure
 * (persist + settle) re-opens the retry double-post window, and that
 * is loud in both places. This mirrors what the ADU publish loop
 * already does correctly with graph_post_id.
 */
export async function persistPublishedPostId(
  db: ConsumerDbClient,
  itemId: string,
  externalPostId: string,
  externalCommentId: string | null,
): Promise<void> {
  const { error } = await db
    .from('queue_items')
    .update({
      external_post_id: externalPostId,
      external_comment_id: externalCommentId,
    })
    .eq('id', itemId);
  if (error) {
    console.error(
      `[consumer] failed to persist published post id for item ${itemId}:`,
      error,
    );
  }
}

/**
 * Spec 355: settle + its best-effort followers in ONE round trip
 * via the `settle_publish_outcome` wrapper RPC. The wrapper runs
 * `settle_queue_item_outcome` verbatim (spec 354 marker clearing
 * untouched), then the unmatched-flag refresh (every settle
 * changes the destination's queued set) and, when the outcome
 * carries one, the spec 155 fb_status detail marker — each in its
 * own exception block inside the RPC, exactly as best-effort as
 * the separate calls were. Follower failures return in the
 * envelope and are logged loudly here; they never reopen the
 * settle. A settle failure itself (or a malformed envelope) throws:
 * the message stays un-acked for queue retry.
 */
async function callSettleRpc(
  db: ConsumerDbClient,
  args: SettleArgsWithDetail,
  fbStatusMarker?: string | null
): Promise<void> {
  const { data, error } = await db.rpc('settle_publish_outcome', {
    ...(args as unknown as Record<string, unknown>),
    p_apply_fb_status_marker: fbStatusMarker !== undefined,
    p_fb_status_marker: fbStatusMarker ?? null,
  });
  if (error) {
    throw error instanceof Error ? error : new Error(String(error));
  }
  const parsed = SettlePublishOutcomeResultSchema.safeParse(data);
  if (!parsed.success) {
    throw new InternalError(
      `settle_publish_outcome returned a malformed envelope for queue item ${args.p_queue_item_id}`
    );
  }
  if (parsed.data.refresh_error) {
    console.error(
      `[settle] unmatched-flag refresh failed for destination ${args.p_destination_id}:`,
      parsed.data.refresh_error
    );
  }
  if (parsed.data.marker_error) {
    console.error(
      `[consumer] failed to apply fb_status marker ${fbStatusMarker ?? '(clear)'} for destination ${args.p_destination_id}:`,
      parsed.data.marker_error
    );
  }
}

/**
 * Maps a publisher's unified `PublishOutcome` onto the 16-arg unified
 * `settle_queue_item_outcome` RPC (migration 20261022120000 §6b, TEXT
 * error codes):
 *   - `published` → outcome `published`; platform post/comment ids are
 *     passed in the RPC's id fields (they land on the queue item and in
 *     the `publish_logs` row the RPC writes).
 *   - `retry` → outcome `queued` with the publisher's retry delay
 *     (falling back to the error's backoff hint, then the default).
 *   - `deferred` → outcome `deferred` with the publisher's deferral
 *     delay; the stored retry count does NOT advance — deferrals
 *     (platform caps, platform-wide pauses) are not the item's fault.
 *   - `failed` → outcome `failed`; `p_target_account_status` is
 *     exactly what the publisher set (`null` when it set nothing) —
 *     there is deliberately NO kind-based fallback to `expired`.
 *     The publisher is the single decision point: every publisher
 *     sets `targetAccountStatus: 'expired'` explicitly whenever its
 *     classification says the account is dead (Instagram, Threads,
 *     TikTok, YouTube on `kind === 'auth'`; X on both auth outcomes;
 *     Facebook only when `evaluateGraphApiError` says `expired`). A
 *     kind-based fallback used to re-expire the account for Facebook
 *     190/459, 190/464, 190/492 and 190/2069032 — codes the classifier
 *     deliberately keeps active — because those outcomes used to
 *     arrive with `kind === 'auth'` (`FacebookGraphError.isAuthError`
 *     was true for ANY code 190). Since spec 155 item 5,
 *     `isAuthError` is exactly the classifier's `requiresReauth`, so
 *     those codes now arrive with `kind === 'permanent'` and no
 *     explicit account status, and the no-fallback rule is what keeps
 *     those accounts active. Settled by the RPC, never by a
 *     consumer-side refresh attempt.
 *
 * `p_retry_count` convention (matching the RPC, which derives the log's
 * attempt number as `p_retry_count + 1` and stores `p_retry_count` as
 * the item's new retry count on retry/failed outcomes): published
 * passes the item's current count so the logged attempt number is
 * exact; retry/failed pass the incremented count so the stored retry
 * count advances. Deferred passes the item's current count — and the
 * RPC's `deferred` branch ignores the value for the stored count
 * entirely (it never writes retry_count), so a deferral cannot consume
 * retry budget even if a future caller passes the wrong number.
 *
 * `detail` threading (spec 139): a publisher's `PublishOutcome.detail`
 * (platform session state for `publish_logs.detail`) is carried into
 * `p_detail` whenever the publisher supplied one — see
 * `SettleArgsWithDetail` for why the field is consumer-local for now.
 */
export function mapPublishOutcomeToSettleArgs(
  item: DatabaseUnifiedQueueItemRow,
  outcome: PublishOutcome,
  durationMs?: number | null
): SettleArgsWithDetail {
  const base: SettleArgsWithDetail = {
    p_queue_item_id: item.id,
    p_workspace_id: item.workspace_id,
    p_destination_id: item.destination_id,
    p_outcome_status: 'failed',
    p_external_post_id: outcome.externalPostId ?? null,
    p_external_comment_id: outcome.externalCommentId ?? null,
    p_retry_count: item.retry_count,
    p_retry_delay_seconds: DEFAULT_RETRY_DELAY_SECONDS,
    p_error_code: outcome.error?.code ?? null,
    p_error_subcode: outcome.error?.subcode ?? null,
    p_error_message: outcome.error?.message ?? null,
    p_comment_warning: outcome.commentWarning ?? null,
    p_target_destination_status: outcome.targetDestinationStatus ?? null,
    p_target_account_status: outcome.targetAccountStatus ?? null,
    p_rate_usage_pct:
      outcome.rateUsagePct !== undefined ? Math.round(outcome.rateUsagePct) : null,
    // Spec 358: consumer-measured publish duration for
    // publish_logs.duration_ms. Null when the caller measured no
    // publish (stored-id guard) — honest unknown, never zero.
    p_duration_ms: durationMs ?? null,
    ...(outcome.detail !== undefined ? { p_detail: outcome.detail } : {}),
    // Spec 364: arm/preserve the durable delayed-recheck marker in
    // the same settle transaction. Only sent when present — omitted
    // defaults NULL in the RPC and clears any stored marker, so
    // normal settles never carry the argument (deploy-window safe).
    ...(outcome.publishRecheck
      ? { p_publish_recheck: outcome.publishRecheck }
      : {}),
  };

  if (outcome.status === 'published') {
    return { ...base, p_outcome_status: 'published' };
  }

  if (outcome.status === 'retry') {
    return {
      ...base,
      p_outcome_status: 'queued',
      p_retry_count: item.retry_count + 1,
      p_retry_delay_seconds:
        outcome.retryDelaySeconds ??
        outcome.error?.retryDelaySeconds ??
        DEFAULT_RETRY_DELAY_SECONDS,
    };
  }

  if (outcome.status === 'deferred') {
    return {
      ...base,
      p_outcome_status: 'deferred',
      p_retry_count: item.retry_count,
      p_retry_delay_seconds:
        outcome.retryDelaySeconds ??
        outcome.error?.retryDelaySeconds ??
        DEFAULT_RETRY_DELAY_SECONDS,
    };
  }

  // No kind-based fallback for the account status: the publisher is
  // the single decision point (see the doc comment above). The base
  // already carries `outcome.targetAccountStatus ?? null`, so a
  // classifier-keeps-active Facebook failure (190/459, 190/464,
  // 190/492, 190/2069032 — `kind === 'auth'` with no explicit account
  // status) settles `null` and the account stays active.
  return {
    ...base,
    p_outcome_status: 'failed',
    p_retry_count: item.retry_count + 1,
  };
}

/** Settle args for a DLQ arrival: `failed` with the DLQ reason. */
export function buildDlqSettleArgs(
  item: DatabaseUnifiedQueueItemRow,
  queueName: string,
  attempts: number
): SettleQueueItemOutcomeUnifiedArgs {
  return {
    p_queue_item_id: item.id,
    p_workspace_id: item.workspace_id,
    p_destination_id: item.destination_id,
    p_outcome_status: 'failed',
    p_external_post_id: null,
    p_external_comment_id: null,
    p_retry_count: item.retry_count + 1,
    p_retry_delay_seconds: DEFAULT_RETRY_DELAY_SECONDS,
    p_error_code: DLQ_ERROR_CODE,
    p_error_subcode: null,
    p_error_message:
      `Publish message exhausted queue retries (${attempts} attempt${attempts === 1 ? '' : 's'}) ` +
      `and was moved to ${queueName}; settled as failed.`,
    p_comment_warning: null,
    p_target_destination_status: null,
    p_target_account_status: null,
    p_rate_usage_pct: null,
    // Spec 358: no publish ran on a DLQ arrival — duration unknown.
    p_duration_ms: null,
  };
}

/** Why a claimed item must not be published right now (spec 139). */
export interface PublishDeferral {
  code: string;
  message: string;
  retryDelaySeconds: number;
}

/**
 * Re-checks destination/account state at publish time (spec 139),
 * mirroring the claim RPC's eligibility rules exactly: the claimer only
 * claims an item when its account is `active` and its destination is
 * claimable — `active`, or `rate_limited` once its 3-day window has
 * elapsed (see `isRateLimitWindowElapsed`). State can change between
 * claim and consume (a sibling publish trips a rate limit, the
 * destination is disconnected, the account expires), so the consumer
 * re-reads both rows and re-applies the same test before spending a
 * platform call.
 *
 * Returns the deferral to settle, or null when publishing may proceed.
 * Check order: account first (the most fundamental blocker), then
 * destination claimability.
 */
export function isRateLimitWindowElapsed(
  destination: DatabaseDestinationRow,
  now: Date = new Date()
): boolean {
  // The anchor is the settle-written `metadata.rate_limited_at`;
  // rows marked before the anchor existed fall back to `updated_at`
  // (legacy-only — the same fallback the web display rule uses). A
  // present-but-unparseable anchor fails closed: the destination is
  // not treated as expired.
  const metadata = (destination.metadata ?? {}) as Record<string, unknown>;
  const anchorRaw =
    typeof metadata.rate_limited_at === 'string' ? metadata.rate_limited_at : null;
  const anchor = anchorRaw ? new Date(anchorRaw) : new Date(destination.updated_at);
  if (Number.isNaN(anchor.getTime())) return false;
  return now.getTime() - anchor.getTime() >= FB_RATE_LIMITED_COOLDOWN_MS;
}

export function evaluatePublishReadiness(
  destination: DatabaseDestinationRow,
  account: DatabaseSocialAccountRow,
  now: Date = new Date()
): PublishDeferral | null {
  if (account.status !== 'active') {
    return {
      code: DEFER_ACCOUNT_NOT_ACTIVE_CODE,
      message:
        `Social account ${account.id} is "${account.status}", not active; ` +
        'deferred without publishing.',
      retryDelaySeconds: DEFAULT_RETRY_DELAY_SECONDS,
    };
  }

  // Audit BG4 remainder: a Facebook token whose expiry date has passed
  // is lapsed even if the refresh job has not flipped the status yet.
  // Defer (never claim-and-fail-terminally on a Graph 190) so the
  // item returns to the slot pool via the BG3 settle rule. Other
  // platforms keep the status-only rule (their tokens may be
  // refreshable), mirroring the claim RPC predicate.
  if (
    account.platform === 'facebook' &&
    account.token_expires_at !== null &&
    new Date(account.token_expires_at).getTime() <= now.getTime()
  ) {
    return {
      code: DEFER_ACCOUNT_NOT_ACTIVE_CODE,
      message:
        `Social account ${account.id} token expired at ` +
        `${account.token_expires_at}; deferred without publishing.`,
      retryDelaySeconds: DEFAULT_RETRY_DELAY_SECONDS,
    };
  }

  const claimable =
    destination.status === 'active' ||
    (destination.status === 'rate_limited' && isRateLimitWindowElapsed(destination, now));
  if (!claimable) {
    return {
      code: DEFER_DESTINATION_NOT_ACTIVE_CODE,
      message:
        `Destination ${destination.id} is "${destination.status}", not ` +
        'claimable; deferred without publishing.',
      retryDelaySeconds: DEFAULT_RETRY_DELAY_SECONDS,
    };
  }

  return null;
}

/**
 * Settle args for a readiness deferral: back to `queued` via the
 * settle RPC's `deferred` outcome (spec 139 defer outcome), so the
 * claimer re-claims the item once it is due AND eligible again (the
 * claim RPC re-applies the same eligibility test, so a still-ineligible
 * item is never hot-looped). Audit BG3 (owner decision 2026-10-30):
 * for platform `facebook` the settle RPC resets `scheduled_time` to
 * NULL on defer/retry, so the row returns to the slot pool and is
 * picked up only by `claim_posting_slot_item` at a later posting slot
 * — never by the due claimer at an unscheduled time. Deliberate differences from a `retry`
 * settle:
 *   - the RPC's deferred branch does NOT write `retry_count` — no
 *     publish attempt was made, so no retry budget is consumed (the
 *     stored count is unchanged whatever is passed here; claim-time
 *     D5 deferral likewise reschedules without touching the count).
 *   - the delay is the deferral's own (the default retry delay for a
 *     not-active destination or account); the item becomes due again
 *     once the destination is eligible, and the claim RPC re-applies
 *     the same eligibility test.
 */
export function buildDeferSettleArgs(
  item: DatabaseUnifiedQueueItemRow,
  deferral: PublishDeferral
): SettleArgsWithDetail {
  return {
    p_queue_item_id: item.id,
    p_workspace_id: item.workspace_id,
    p_destination_id: item.destination_id,
    p_outcome_status: 'deferred',
    p_external_post_id: null,
    p_external_comment_id: null,
    p_retry_count: item.retry_count,
    p_retry_delay_seconds: deferral.retryDelaySeconds,
    p_error_code: deferral.code,
    p_error_subcode: null,
    p_error_message: deferral.message,
    p_comment_warning: null,
    p_target_destination_status: null,
    p_target_account_status: null,
    p_rate_usage_pct: null,
    // Spec 358: no publish ran on a deferral — duration unknown.
    p_duration_ms: null,
    // Spec 364: a readiness deferral must preserve a stored delayed-
    // recheck marker — omitting it would clear the marker in the RPC
    // and the next attempt would republish blind.
    ...(item.publish_recheck
      ? { p_publish_recheck: item.publish_recheck }
      : {}),
  };
}

/**
 * Maps `items` through `task` with at most `concurrency` tasks in
 * flight at once, resolving with one settled result per item IN INPUT
 * ORDER — `Promise.allSettled` semantics: a rejecting task is captured
 * in its own result slot and never aborts, skips, or delays the tasks
 * beside it. Implemented as a small worker pool over a shared index,
 * so there are no chunk barriers: a slow item occupies only its own
 * slot, never the whole batch.
 */
export async function mapWithBoundedConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  task: (item: T) => Promise<R>
): Promise<PromiseSettledResult<R>[]> {
  const results = new Array<PromiseSettledResult<R>>(items.length);
  if (items.length === 0) {
    return results;
  }
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let nextIndex = 0;
  const runners = Array.from({ length: limit }, async () => {
    for (;;) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;
      const item = items[index];
      if (item === undefined) return;
      try {
        const value = await task(item);
        results[index] = { status: 'fulfilled', value };
      } catch (reason) {
        results[index] = { status: 'rejected', reason };
      }
    }
  });
  await Promise.allSettled(runners);
  return results;
}

type ProcessResult = 'settled' | 'skipped';

/** Result of the spec 354 `begin_publish_attempt` RPC. */
export type BeginPublishAttemptResult =
  | 'acquired'
  | 'attempt_unknown'
  | 'already_published'
  | 'not_publishing';

/**
 * Spec 354 — durable publish-attempt ownership, acquired immediately
 * before the platform publish call. The pre-354 guards were sequential
 * only (status check, stored external_post_id, conditional settle):
 * two consumers delivered the same item concurrently could both load
 * `publishing` with no post id and both publish, and a consumer dying
 * after Graph success but before persist/settle left an unknown
 * outcome that recovery blindly requeued. At the spec 354 heavy
 * concurrency (40 invocations) both windows are materially more
 * likely, so ownership is now a row-locked RPC stamp
 * (`publish_attempt_id` / `publish_attempt_started_at`):
 *   - `acquired`: this consumer owns the attempt; publish.
 *   - `attempt_unknown`: another attempt already started and may have
 *     reached the platform — NEVER republish. The item stays
 *     `publishing`; recovery terminally fails it loud
 *     (`publish_outcome_unknown`) or the DLQ settles it. Exactly one
 *     post, or a loud recoverable failure — never two posts. (Graph
 *     offers no idempotency key; a consumer dying after acquire but
 *     before Graph loses that post to the loud failure instead of
 *     risking a duplicate.)
 *   - `already_published` / `not_publishing`: a concurrent winner
 *     settled or is settling; skip.
 * Settle clears the marker in every outcome, so classified
 * retry/deferred outcomes re-claim and publish normally. An RPC error
 * throws: the message stays un-acked for queue retry (fail loud).
 */
export async function beginPublishAttempt(
  db: ConsumerDbClient,
  item: DatabaseUnifiedQueueItemRow,
  attemptId: string = crypto.randomUUID()
): Promise<BeginPublishAttemptResult> {
  const { data, error } = await db.rpc('begin_publish_attempt', {
    p_queue_item_id: item.id,
    p_workspace_id: item.workspace_id,
    p_attempt_id: attemptId,
  });
  if (error) {
    throw error instanceof Error ? error : new Error(String(error));
  }
  if (
    data === 'acquired' ||
    data === 'attempt_unknown' ||
    data === 'already_published' ||
    data === 'not_publishing'
  ) {
    return data;
  }
  throw new InternalError(
    `begin_publish_attempt returned an unexpected result for queue item ${item.id}: ${String(data)}`
  );
}

/**
 * Spec 354/355: true when the loaded row carries a live attempt
 * marker — present, stamped, and not older than the current claim
 * (same definition `begin_publish_attempt` uses). A marker from
 * before the latest re-claim is stale and does not count.
 */
function hasLivePublishAttempt(item: DatabaseUnifiedQueueItemRow): boolean {
  if (!item.publish_attempt_id || !item.publish_attempt_started_at) {
    return false;
  }
  if (!item.claimed_at) return true;
  return (
    new Date(item.claimed_at).getTime() <=
    new Date(item.publish_attempt_started_at).getTime()
  );
}

async function processPublishMessage(
  message: Message<PublishQueueMessage>,
  deps: ConsumerDeps
): Promise<ProcessResult> {
  const body = message.body;
  if (!isPublishQueueMessage(body)) {
    throw new ValidationError('Malformed publish queue message body');
  }

  // Spec 355: one context round trip for every row this publish
  // needs; rows validate below in the original order.
  const context = await loadPublishContext(deps.db, body.itemId, deps.env ?? {});
  const item = context.item
    ? validateLoadedRow(
        DatabaseUnifiedQueueItemRowSchema,
        'queue_items',
        body.itemId,
        context.item,
        deps.env ?? {}
      )
    : null;
  if (!item) {
    console.warn(`[consumer] queue item ${body.itemId} no longer exists; skipping`);
    return 'skipped';
  }

  // Current state is honoured: anything no longer in `publishing`
  // (cancelled, edited back to queued, already settled) is skipped.
  if (item.status !== 'publishing') {
    return 'skipped';
  }

  // Idempotency guard (spec 139): a previous attempt already published
  // this item — its platform post id is on the row — but its settle
  // failed, leaving the item in `publishing`; this redelivery must NOT
  // publish again. Settle `published` from the stored ids instead.
  // The guard runs before destination/account loading on purpose: the
  // post exists even if its destination has since been removed, and
  // settling it must not depend on rows the publish no longer needs.
  const existingPostId = item.external_post_id;
  if (existingPostId) {
    await callSettleRpc(
      deps.db,
      mapPublishOutcomeToSettleArgs(item, {
        status: 'published',
        externalPostId: existingPostId,
        externalCommentId: item.external_comment_id,
      })
    );
    return 'settled';
  }

  const destination = context.destination
    ? validateLoadedRow(
        DatabaseDestinationRowSchema,
        'destinations',
        item.destination_id,
        context.destination,
        deps.env ?? {}
      )
    : null;
  if (!destination) {
    throw new InternalError(`Destination ${item.destination_id} for queue item ${item.id} not found`);
  }

  const account = context.account
    ? validateLoadedRow(
        DatabaseSocialAccountRowSchema,
        'social_accounts',
        destination.account_id,
        context.account,
        deps.env ?? {}
      )
    : null;
  if (!account) {
    throw new InternalError(`Social account ${destination.account_id} for queue item ${item.id} not found`);
  }

  // State re-check (spec 139): destination/account state may have
  // changed since the claim. Publishing into that state would burn a
  // platform call against a destination that cannot accept it, so
  // defer the item back to `queued` and settle — the caller acks any
  // 'settled' result, so the message is never hot-retried; the item
  // becomes claimable again only when it is due and eligible.
  const deferral = evaluatePublishReadiness(destination, account);
  if (deferral) {
    // Spec 354 follow-up (folded into 355, same file): a duplicate
    // delivery that finds the destination newly non-claimable while
    // the owner attempt is live must NOT defer-settle — the settle
    // would clear the owner's marker and requeue the item under it,
    // and a re-claim could then publish alongside the owner. Skip
    // loud instead; the owner settles, or recovery fails the item
    // loud as publish_outcome_unknown. A stale marker (item
    // re-claimed since the attempt started) defer-settles normally.
    if (hasLivePublishAttempt(item)) {
      console.error(
        `[consumer] queue item ${item.id} destination became non-claimable ` +
          'while a publish attempt is live; skipping instead of ' +
          'defer-settling under the attempt owner'
      );
      return 'skipped';
    }
    await callSettleRpc(deps.db, buildDeferSettleArgs(item, deferral));
    return 'settled';
  }

  const publisher = deps.registry.get(item.platform);
  if (!publisher) {
    throw new InternalError(`No publisher registered for platform "${item.platform}"`);
  }

  if (!deps.masterKey) {
    throw new InternalError('TOKEN_ENCRYPTION_KEY is not configured');
  }
  const masterKey = deps.masterKey;

  // Fail loud (spec 248): a disconnected row carries a NULL access
  // token, but the deferral above already returns for any non-active
  // account — reaching this point with no token means the row is
  // corrupt, not disconnected. The message stays un-acked for queue
  // retry, like every other unexpected throw on this path.
  if (account.encrypted_access_token === null) {
    throw new InternalError(`Social account ${account.id} has no access token`);
  }

  const tokens = {
    accessToken: await decryptToken(account.encrypted_access_token, masterKey),
    refreshToken: account.encrypted_refresh_token
      ? await decryptToken(account.encrypted_refresh_token, masterKey)
      : null,
    destinationToken: destination.encrypted_destination_token
      ? await decryptToken(destination.encrypted_destination_token, masterKey)
      : null,
    tokenExpiresAt: account.token_expires_at ?? null,
  };

  // Spec 357: per-workspace posting defaults (caption start + first
  // comment with image pool) apply at publish time, so posts already queued pick
  // up a setting changed after queueing. Facebook only; other
  // platforms publish their stored item unchanged. The transform runs
  // once, on the stored item, before the first publish call — the BG5
  // retry below re-publishes this same effective item, never a second
  // transform. A settings-read failure never blocks the post (the
  // loader logs loudly and returns the stored item).
  // Spec 323: a carousel's photo list loads here (claim RPCs
  // return ids only) and rides the item into the publisher; the
  // BG5 retry below re-publishes this same effective item.
  let publishItem = attachCarouselMediaRows(
    item,
    context.carousel_media,
    deps.env ?? {}
  );
  if (item.platform === 'facebook') {
    publishItem = withPostingDefaultsFromContext(
      publishItem,
      context,
      destination.workspace_id
    );
  }

  // Spec 354: acquire durable attempt ownership immediately before the
  // platform call — after every readiness/token/media/defaults step,
  // so a pre-publish throw never burns an attempt, and no concurrent
  // duplicate or unknown-outcome redelivery can publish a second post
  // (see beginPublishAttempt). The BG5 retry below stays inside this
  // same attempt: it only runs after a classified 190 failure.
  const attempt = await beginPublishAttempt(deps.db, item);
  if (attempt !== 'acquired') {
    if (attempt === 'attempt_unknown') {
      const unknownError = new InternalError(
        `Publish attempt for queue item ${item.id} has an unknown outcome ` +
          '(a previous attempt may have reached the platform); refusing to ' +
          'republish — recovery will fail it loud as publish_outcome_unknown'
      );
      captureWorkerError(deps.env ?? {}, unknownError, {
        site: 'processPublishMessage',
        kind: 'publish_attempt_unknown',
        queueItemId: item.id,
        platform: item.platform,
      });
      console.error(`[consumer] ${unknownError.message}`);
    } else {
      console.warn(
        `[consumer] queue item ${item.id} publish attempt not acquired (${attempt}); skipping`
      );
    }
    return 'skipped';
  }

  // Spec 358: publish duration for publish_logs.duration_ms,
  // measured from attempt ownership to the settled outcome (BG5
  // retry included). This is the live per-type service time the
  // 1M/day sizing arithmetic needs; it was hardcoded NULL before.
  const publishStartedAt = Date.now();
  let outcome = await publisher.publish(publishItem, destination, tokens);

  // Audit BG5: a 190 against the stored page token is retried
  // ONCE with a token re-discovered from the live user token.
  // Only a 190, only Facebook, only one attempt. When
  // re-discovery fails the original failure settles unchanged
  // (fail loud, including its account-expired cascade); when it
  // succeeds the fresh token is persisted best-effort so the
  // next publish does not repeat the dance, and the retry's
  // outcome — published or failed — is what settles. A persist
  // failure never blocks the retry: the in-memory fresh token
  // still saves this post.
  if (
    item.platform === 'facebook' &&
    outcome.status === 'failed' &&
    outcome.error?.code === '190' &&
    tokens.accessToken
  ) {
    const freshToken = await rediscoverFacebookPageToken(
      tokens.accessToken,
      destination.external_destination_id
    );
    if (freshToken) {
      try {
        const encrypted = await encryptToken(freshToken, masterKey);
        // Spec 174 3A: the re-discovered token is the PAGE's token,
        // so it fans out to every section copy of the page — not
        // just the row being published. Disconnected copies are
        // excluded: a removed page must never regain a token (the
        // disconnect strip owns that). A missing external id falls
        // back to the single-row write.
        let fanout = deps.db
          .from('destinations')
          .update({ encrypted_destination_token: encrypted });
        if (
          typeof destination.external_destination_id === 'string' &&
          destination.external_destination_id.length > 0
        ) {
          fanout = fanout
            .eq('account_id', destination.account_id)
            .eq('external_destination_id', destination.external_destination_id)
            .neq('status', 'disconnected');
        } else {
          fanout = fanout.eq('id', destination.id);
        }
        const { error: updateError } = await fanout;
        if (updateError) {
          console.error(
            `[consumer] BG5 failed to persist re-discovered page token for destination ${destination.id}:`,
            updateError
          );
        }
      } catch (err) {
        console.error(
          `[consumer] BG5 failed to persist re-discovered page token for destination ${destination.id}:`,
          err
        );
      }
      outcome = await publisher.publish(publishItem, destination, {
        ...tokens,
        destinationToken: freshToken,
      });
    }
  }

  // Spec 361: checkpoint-class failure → immediate session probe.
  if (item.platform === 'facebook') {
    outcome = await applyCheckpointSessionProbe(
      outcome,
      account.id,
      account.external_account_id,
      tokens.accessToken,
      deps
    );
  }

  // Spec 358: outcome is final (BG5 included); the persist + settle
  // round trips below are consumer bookkeeping, not publish service
  // time, so the clock stops here.
  const publishDurationMs = Date.now() - publishStartedAt;

  if (outcome.status === 'published' && outcome.externalPostId) {
    await persistPublishedPostId(
      deps.db,
      item.id,
      outcome.externalPostId,
      outcome.externalCommentId ?? null,
    );
  }
  // Spec 155/355: the outcome's Facebook detail marker (when the
  // publisher supplied one — `undefined` means no marker
  // instruction, `null` clears) rides the settle wrapper call and
  // lands after the settle inside the RPC, best-effort.
  await callSettleRpc(
    deps.db,
    mapPublishOutcomeToSettleArgs(item, outcome, publishDurationMs),
    outcome.targetDestinationFbStatus
  );
  return 'settled';
}

/**
 * Handles one publish-lane batch (publish-fast / publish-heavy).
 * Messages that settle or are legitimately skipped are acked; a message
 * whose processing throws stays un-acked and the handler rethrows after
 * the batch so Cloudflare Queues retries it with backoff.
 *
 * Intra-batch concurrency (spec 139 B12): messages are processed
 * CONCURRENTLY with the cap set to the batch size — every message in
 * the batch may be in flight at once, and the batch itself is the
 * bound (Cloudflare caps the batch via `max_batch_size` in
 * wrangler.toml — 10 publish-fast, 5 publish-heavy — which is
 * unchanged). Per-item semantics are identical to the previous serial
 * loop: each item's error is captured and logged in its own handler,
 * the settled count is aggregated once at the end, and the first
 * failure IN BATCH ORDER is rethrown only after every message has
 * finished processing — one item's failure never aborts, skips, or
 * delays the settlement of the others.
 */
export async function handlePublishBatch(
  batch: MessageBatch<PublishQueueMessage>,
  deps: ConsumerDeps
): Promise<void> {
  const batchStartedAt = Date.now();
  const results = await mapWithBoundedConcurrency(
    batch.messages,
    batch.messages.length,
    async (
      message
    ): Promise<{ settled: boolean; failed: boolean; error?: unknown }> => {
      try {
        const result = await processPublishMessage(message, deps);
        message.ack();
        return { settled: result === 'settled', failed: false };
      } catch (err) {
        if (!isCaptured(err)) {
          captureWorkerError(deps.env ?? {}, err, {
            site: 'handlePublishBatch',
            kind: 'publish_message_failed',
            queue: batch.queue,
            messageId: message.id,
          });
        }
        console.error(
          `[consumer] publish message ${message.id} failed; leaving un-acked for queue retry:`,
          err
        );
        return { settled: false, failed: true, error: err };
      }
    }
  );

  let settled = 0;
  let skipped = 0;
  const failures: unknown[] = [];
  for (const result of results) {
    if (result.status === 'fulfilled') {
      if (result.value.settled) settled++;
      else if (!result.value.failed) skipped++;
      if (result.value.failed) failures.push(result.value.error);
    } else {
      // Defensive: the per-message task above captures its own errors,
      // so a rejected slot should be unreachable — but never let one
      // vanish: it counts as a failure and is rethrown below.
      failures.push(result.reason);
    }
  }

  // Spec 354 backlog visibility: every batch logs its shape and the
  // oldest message's queue wait (Cloudflare stamps `message.timestamp`
  // at enqueue). A wait past PUBLISH_BACKLOG_AGE_MS means the queue is
  // backing up beyond the sized rate — loud log + PostHog event, never
  // silent. Messages without a usable timestamp (test doubles) report
  // age -1 and cannot fire the signal.
  const durationMs = Date.now() - batchStartedAt;
  let oldestAgeMs = -1;
  for (const message of batch.messages) {
    const ts = message.timestamp;
    if (ts instanceof Date && !Number.isNaN(ts.getTime())) {
      oldestAgeMs = Math.max(oldestAgeMs, batchStartedAt - ts.getTime());
    }
  }
  console.info(
    `[consumer] publish batch queue=${batch.queue} size=${batch.messages.length} ` +
      `settled=${settled} skipped=${skipped} failed=${failures.length} ` +
      `durationMs=${durationMs} oldestAgeMs=${oldestAgeMs}`
  );
  if (oldestAgeMs > PUBLISH_BACKLOG_AGE_MS) {
    console.error(
      `[consumer] publish queue backlog queue=${batch.queue} oldestAgeMs=${oldestAgeMs} ` +
        `size=${batch.messages.length} settled=${settled} failed=${failures.length} ` +
        `durationMs=${durationMs} — queue is backing up beyond the sized rate`
    );
    captureWorkerEvent(deps.env ?? {}, PUBLISH_BACKLOG_EVENT, {
      queue: batch.queue,
      oldestAgeMs,
      batchSize: batch.messages.length,
      settled,
      skipped,
      failed: failures.length,
      durationMs,
    });
  }

  if (settled > 0) {
    await writeHeartbeatCounts(deps.db, { settled });
  }

  if (failures.length > 0) {
    throw failures[0];
  }
}

/**
 * Processes one DLQ message. Returns whether the item was actually
 * settled — the caller counts only real settlements toward the
 * heartbeat DLQ counters (spec 139).
 */
async function processDlqMessage(
  message: Message<PublishQueueMessage>,
  queueName: string,
  deps: DlqConsumerDeps
): Promise<boolean> {
  const env = deps.env ?? {};
  const body = message.body as Partial<PublishQueueMessage> | undefined;
  if (!body || typeof body.itemId !== 'string') {
    captureWorkerError(env, new Error('DLQ message with malformed body'), {
      site: 'handleDlqBatch',
      kind: 'malformed_dlq_message',
      queue: queueName,
    });
    console.error(`[dlq] malformed message ${message.id} on ${queueName}; acking`);
    return false;
  }

  let item: DatabaseUnifiedQueueItemRow;
  try {
    const loaded = await loadQueueItemRow(deps.db, body.itemId, env);
    if (!loaded) {
      captureWorkerError(
        env,
        new Error(`DLQ message references missing queue item ${body.itemId}`),
        { site: 'handleDlqBatch', kind: 'dlq_item_missing', queue: queueName }
      );
      console.error(`[dlq] queue item ${body.itemId} not found (${queueName}); acking`);
      return false;
    }
    item = loaded;
  } catch (err) {
    // A boundary-validation failure was already captured at the load
    // site with the row context; other load failures capture here.
    if (!isCaptured(err)) {
      captureWorkerError(env, err, {
        site: 'handleDlqBatch',
        kind: 'dlq_item_load_failed',
        queue: queueName,
      });
    }
    console.error(`[dlq] failed to load queue item ${body.itemId} (${queueName}):`, err);
    return false;
  }

  // Every DLQ arrival is loud: a PostHog exception, whether the item
  // still needs settlement or already reached a terminal state.
  captureWorkerError(
    env,
    new Error(
      `Publish message for queue item ${item.id} landed in ${queueName} after exhausting retries`
    ),
    {
      site: 'handleDlqBatch',
      kind: 'dlq_arrival',
      queue: queueName,
      queueItemId: item.id,
      platform: item.platform satisfies Platform,
      attempts: message.attempts,
    }
  );

  // Race guard (spec 139): settle ONLY an item still in `publishing`.
  // Anything else has already been dealt with — `queued` means the
  // stuck-publishing recovery sweep reclaimed it (or it was edited
  // back and will be claimed afresh), and `published` / `failed` /
  // `cancelled` are terminal. Settling those here would fail a live
  // item or write a second publish log for an already-settled one.
  if (item.status !== 'publishing') {
    return false;
  }

  try {
    await callSettleRpc(
      deps.db,
      buildDlqSettleArgs(item, queueName, message.attempts)
    );
    return true;
  } catch (err) {
    // Loud, but acked anyway (handled by the caller): a DLQ message must
    // not loop forever. The stuck-`publishing` recovery sweep remains
    // the backstop for the item itself.
    captureWorkerError(env, err, {
      site: 'handleDlqBatch',
      kind: 'dlq_settlement_failed',
      queue: queueName,
      queueItemId: item.id,
    });
    console.error(`[dlq] settlement failed for queue item ${item.id} (${queueName}):`, err);
    return false;
  }
}

/**
 * Handles one DLQ batch (publish-fast-dlq / publish-heavy-dlq): settles
 * each item still in `publishing` `failed` with the DLQ reason, raises
 * a PostHog exception per arrival, counts only actual settlements
 * toward the heartbeat DLQ counters, and acks every message after its
 * settlement attempt.
 */
export async function handleDlqBatch(
  batch: MessageBatch<PublishQueueMessage>,
  deps: DlqConsumerDeps
): Promise<void> {
  const queueName = batch.queue;
  const lane: PublishLane =
    queueName === PUBLISH_HEAVY_DLQ_NAME ? 'publish-heavy' : 'publish-fast';

  // Same intra-batch concurrency as the publish lanes (spec 139 B12):
  // cap = batch size, per-item semantics unchanged — each message is
  // acked after its own settlement attempt, whatever its outcome.
  const results = await mapWithBoundedConcurrency(
    batch.messages,
    batch.messages.length,
    async (message): Promise<boolean> => {
      try {
        return await processDlqMessage(message, queueName, deps);
      } catch (err) {
        if (!isCaptured(err)) {
          captureWorkerError(deps.env ?? {}, err, {
            site: 'handleDlqBatch',
            kind: 'unexpected',
            queue: queueName,
          });
        }
        console.error(`[dlq] unexpected error processing message ${message.id}:`, err);
        return false;
      } finally {
        message.ack();
      }
    }
  );
  const settledCount = results.reduce(
    (count, result) => count + (result.status === 'fulfilled' && result.value ? 1 : 0),
    0
  );

  // Heartbeat DLQ counters count actual settlements only (spec 139):
  // a batch of stale arrivals that settled nothing must not inflate
  // the DLQ counts the health tier watches.
  if (settledCount > 0) {
    await writeHeartbeatCounts(
      deps.db,
      lane === 'publish-fast' ? { dlqFast: settledCount } : { dlqHeavy: settledCount }
    );
  }
}

/**
 * Handles one insights-cycle batch (spec 240): one chunk message per
 * invocation (max_batch_size = 1). A malformed message throws a
 * ValidationError — the message stays un-acked for queue retry and
 * lands in the DLQ after 3 attempts, exactly like a malformed
 * publish message. A chunk whose processing throws is likewise
 * left un-acked (the queue redelivers it); a chunk for a run that
 * is no longer live, or already done/failed, is a no-op that acks.
 *
 * Spec 295: the batch may also carry the accounts-refresh message
 * (one per run). It is dispatched by schema — chunk schema first,
 * then accounts schema — and runs the accounts refresh (its own
 * finished log line, no run-row participation). A body matching
 * neither schema is malformed, as before.
 */
async function handleInsightsCycleBatch(
  batch: MessageBatch<InsightsChunkMessage | InsightsAccountsRefreshMessage>,
  deps: ConsumerDeps
): Promise<void> {
  const now = new Date();
  let firstFailure: unknown = null;
  for (const message of batch.messages) {
    try {
      const chunkParsed = InsightsChunkMessageSchema.safeParse(message.body);
      const accountsParsed = chunkParsed.success
        ? null
        : InsightsAccountsRefreshMessageSchema.safeParse(message.body);
      if (!chunkParsed.success && !accountsParsed?.success) {
        throw new ValidationError('Malformed insights chunk message body', {
          issues: chunkParsed.error.issues,
        });
      }
      if (!deps.masterKey) {
        throw new InternalError('TOKEN_ENCRYPTION_KEY is not configured');
      }
      if (chunkParsed.success) {
        await runInsightsFollowersChunk(
          // The runtime db IS the full Supabase client (index.ts passes
          // initWorkerDb through untouched); ConsumerDbClient is only
          // the publish path's narrow view of it.
          deps.db as unknown as InsightsRunDb,
          deps.masterKey,
          chunkParsed.data.runId,
          chunkParsed.data.chunkIndex,
          chunkParsed.data.offset,
          chunkParsed.data.limit,
          now
        );
      } else if (accountsParsed?.success) {
        await refreshFacebookAccounts(
          deps.db as unknown as Parameters<typeof refreshFacebookAccounts>[0],
          deps.masterKey,
          accountsParsed.data.runId,
          now
        );
      } else {
        throw new ValidationError('Malformed insights chunk message body', {
          issues: chunkParsed.error.issues,
        });
      }
      message.ack();
    } catch (err) {
      if (!isCaptured(err)) {
        captureWorkerError(deps.env ?? {}, err, {
          site: 'handleInsightsCycleBatch',
          kind: 'insights_chunk_failed',
          queue: batch.queue,
          messageId: message.id,
        });
      }
      console.error(
        `[consumer] insights cycle message ${message.id} failed; leaving un-acked for queue retry:`,
        err
      );
      if (firstFailure === null) firstFailure = err;
    }
  }
  if (firstFailure !== null) throw firstFailure;
}

/**
 * Handles one insights-cycle DLQ batch (spec 240): marks each chunk
 * failed in the run record so the run can still finish — with
 * chunks_failed > 0, logged loudly. A malformed message cannot name
 * a chunk, so it is captured loudly and acked (it must not loop).
 * Every message is acked after its attempt, like the publish DLQs.
 *
 * Spec 295: an accounts-refresh message that exhausted queue
 * retries is logged loudly and acked — it never marks a chunk
 * failed (the refresh does not participate in run finishing), and
 * the run is never stranded by it.
 */
async function handleInsightsCycleDlqBatch(
  batch: MessageBatch<InsightsChunkMessage | InsightsAccountsRefreshMessage>,
  deps: DlqConsumerDeps
): Promise<void> {
  const now = new Date();
  for (const message of batch.messages) {
    try {
      const chunkParsed = InsightsChunkMessageSchema.safeParse(message.body);
      const accountsParsed = chunkParsed.success
        ? null
        : InsightsAccountsRefreshMessageSchema.safeParse(message.body);
      if (!chunkParsed.success && !accountsParsed?.success) {
        captureWorkerError(deps.env ?? {}, new Error('DLQ message with malformed body'), {
          site: 'handleInsightsCycleDlqBatch',
          kind: 'malformed_dlq_message',
          queue: batch.queue,
        });
        console.error(`[dlq] malformed message ${message.id} on ${batch.queue}; acking`);
      } else if (accountsParsed?.success) {
        captureWorkerError(
          deps.env ?? {},
          new Error(
            `Accounts refresh for run ${accountsParsed.data.runId} exhausted queue retries`
          ),
          {
            site: 'handleInsightsCycleDlqBatch',
            kind: 'accounts_refresh_dlq',
            queue: batch.queue,
          }
        );
        console.error(
          `[dlq] accounts refresh message ${message.id} for run ${accountsParsed.data.runId} on ${batch.queue} exhausted retries; acking without touching the run`
        );
      } else if (chunkParsed.success) {
        // Exhaustive after the two guards above: a message that
        // parsed as neither is handled by the malformed branch, and
        // an accounts message by the branch before this one.
        await markInsightsChunkFailed(
          deps.db as unknown as InsightsRunDb,
          chunkParsed.data.runId,
          chunkParsed.data.chunkIndex,
          now
        );
      }
    } catch (err) {
      if (!isCaptured(err)) {
        captureWorkerError(deps.env ?? {}, err, {
          site: 'handleInsightsCycleDlqBatch',
          kind: 'unexpected',
          queue: batch.queue,
        });
      }
      console.error(`[dlq] unexpected error processing message ${message.id}:`, err);
    } finally {
      message.ack();
    }
  }
}

/** Dispatches a queue batch by queue name (the worker's `queue()` handler). */
export async function handleQueueBatch(
  batch: MessageBatch<PublishQueueMessage | InsightsChunkMessage | InsightsAccountsRefreshMessage>,
  deps: ConsumerDeps & DlqConsumerDeps
): Promise<void> {
  switch (batch.queue) {
    case PUBLISH_FAST_QUEUE_NAME:
    case PUBLISH_HEAVY_QUEUE_NAME:
      return handlePublishBatch(batch as MessageBatch<PublishQueueMessage>, deps);
    case PUBLISH_FAST_DLQ_NAME:
    case PUBLISH_HEAVY_DLQ_NAME:
      return handleDlqBatch(batch as MessageBatch<PublishQueueMessage>, deps);
    case INSIGHTS_CYCLE_QUEUE_NAME:
      return handleInsightsCycleBatch(
        batch as MessageBatch<InsightsChunkMessage | InsightsAccountsRefreshMessage>,
        deps
      );
    case INSIGHTS_CYCLE_DLQ_NAME:
      return handleInsightsCycleDlqBatch(
        batch as MessageBatch<InsightsChunkMessage | InsightsAccountsRefreshMessage>,
        deps
      );
    default:
      console.error(`[consumer] unknown queue "${batch.queue}"; leaving batch un-acked`);
      throw new InternalError(`Unknown queue: ${batch.queue}`);
  }
}
