import type { SupabaseClient } from '@supabase/supabase-js';
import {
  decryptToken,
  evaluateFacebookSessionProbeError,
  InternalError,
  type FacebookSessionProbeVerdict,
} from '@fbuploadpro/contracts';
import {
  GRAPH_BASE_URL,
  INSIGHTS_GRAPH_TIMEOUT_MS,
} from './insights-followers-tick.js';

/**
 * Spec 361 — account session check. The Accounts section has only
 * two statuses (Connected / Session expired); Session expired
 * means the account session cannot publish anymore, for any
 * reason (dead token, identity checkpoint, suspension).
 *
 * Detection is direct from Facebook only: one probe,
 * `GET /me/accounts?fields=id&limit=1` with the account's user
 * token (the Add Page/discover call shape), error body parsed for
 * Graph code/subcode. Only an auth/checkpoint-class error (shared
 * contracts classifier) flips `social_accounts.status`
 * `active → expired`. Transient/5xx/rate-limit/network errors and
 * page/permission/app classes NEVER flip. Page errors alone never
 * flip the account.
 *
 * Triggers: the daily account refresh (spec 295), an immediate
 * throttled probe when a publish hits a checkpoint-class error,
 * and the one-off backfill over all active accounts. The token
 * travels only in the server-side probe URL, never to a log; flips
 * log Graph code/subcode/class + external account id.
 */

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

/** Accounts listed per scan page (PostgREST .range(), ordered by id). */
export const SESSION_CHECK_PAGE_SIZE = 500;

/** Simultaneous Graph probes (same budget as the daily refresh). */
export const SESSION_CHECK_CONCURRENCY = 5;

/**
 * Immediate publish-checkpoint probes are throttled to one per
 * account per 15 minutes per worker isolate, so a failure storm
 * across an account's pages cannot hammer Graph. The daily probe
 * is the backstop if an isolate restart resets the window.
 */
export const SESSION_CHECK_THROTTLE_MS = 15 * 60 * 1000;

export interface SessionCheckAccountRow {
  id: string;
  external_account_id: string;
  encrypted_access_token: string;
}

export interface FacebookSessionProbeResult {
  verdict: FacebookSessionProbeVerdict;
  httpStatus: number | null;
  code: number | null;
  subcode: number | null;
}

export interface SessionCheckDeps {
  fetchImpl?: FetchFn;
  now?: () => number;
}

function dbErrorDetail(error: unknown): string {
  const detail = error as { code?: unknown; message?: unknown };
  const code = typeof detail.code === 'string' ? detail.code : 'unknown';
  const message = typeof detail.message === 'string' ? detail.message : '';
  return `${code} ${message}`.trim();
}

/**
 * One session probe. Success (2xx) is `session_alive`. A non-2xx
 * body is parsed for `error.code` / `error.error_subcode` /
 * `error.message` and classified by the shared contracts rule;
 * network/timeout/malformed failures are `inconclusive` — they
 * must never flip an account.
 */
export async function probeFacebookSession(
  accessToken: string,
  fetchImpl: FetchFn = fetch,
  timeoutMs: number = INSIGHTS_GRAPH_TIMEOUT_MS
): Promise<FacebookSessionProbeResult> {
  const url =
    `${GRAPH_BASE_URL}/me/accounts` +
    `?fields=id&limit=1&access_token=${encodeURIComponent(accessToken)}`;
  let res: Response;
  try {
    res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    return { verdict: 'inconclusive', httpStatus: null, code: null, subcode: null };
  }
  if (res.ok) {
    return {
      verdict: 'session_alive',
      httpStatus: res.status,
      code: null,
      subcode: null,
    };
  }
  const body = (await res.json().catch(() => null)) as {
    error?: {
      code?: unknown;
      error_subcode?: unknown;
      message?: unknown;
    } | null;
  } | null;
  const code =
    typeof body?.error?.code === 'number' ? body.error.code : null;
  const subcode =
    typeof body?.error?.error_subcode === 'number'
      ? body.error.error_subcode
      : null;
  const message =
    typeof body?.error?.message === 'string' ? body.error.message : null;
  return {
    verdict: evaluateFacebookSessionProbeError({
      httpStatus: res.status,
      code,
      subcode,
      message,
    }),
    httpStatus: res.status,
    code,
    subcode,
  };
}

/**
 * Flips one account `active → expired`. Only an `active` row is
 * touched: a revoked/disconnected/error row keeps its meaning, and
 * a concurrent reconnect/flip wins or loses cleanly by row state.
 * Returns true when this call flipped the row. A DB error throws
 * (fail loud) — callers decide whether that fails their run.
 */
export async function flipAccountToSessionExpired(
  supabase: SupabaseClient,
  account: Pick<SessionCheckAccountRow, 'id' | 'external_account_id'>,
  probe: FacebookSessionProbeResult,
  source: string,
  nowIso: string
): Promise<boolean> {
  const { data, error } = await supabase
    .from('social_accounts')
    .update({ status: 'expired', updated_at: nowIso })
    .eq('id', account.id)
    .eq('platform', 'facebook')
    .eq('status', 'active')
    .select('id');
  if (error) {
    throw new InternalError(
      `Session-expired flip failed for account ${account.external_account_id}: ${dbErrorDetail(error)}`
    );
  }
  const flipped = Array.isArray(data) && data.length > 0;
  if (flipped) {
    console.error(
      `[account-session-check] account ${account.external_account_id} ` +
        `flipped to Session expired source=${source} ` +
        `http=${probe.httpStatus ?? 'none'} code=${probe.code ?? 'none'} ` +
        `subcode=${probe.subcode ?? 'none'}`
    );
  }
  return flipped;
}

/**
 * Lists every active Facebook account, paged in 500-row bounds
 * ordered by id (PostgREST silently truncates at 1,000 rows; the
 * live active count is over that). A scan-level DB error throws.
 */
export async function listActiveFacebookAccounts(
  supabase: SupabaseClient
): Promise<SessionCheckAccountRow[]> {
  const rows: SessionCheckAccountRow[] = [];
  let offset = 0;
  for (;;) {
    const { data, error } = await supabase
      .from('social_accounts')
      .select('id, external_account_id, encrypted_access_token')
      .eq('platform', 'facebook')
      .eq('status', 'active')
      .order('id', { ascending: true })
      .range(offset, offset + SESSION_CHECK_PAGE_SIZE - 1);
    if (error) {
      throw new InternalError(
        `Account session check list failed: ${dbErrorDetail(error)}`
      );
    }
    const page = data as SessionCheckAccountRow[];
    rows.push(...page);
    if (page.length < SESSION_CHECK_PAGE_SIZE) break;
    offset += SESSION_CHECK_PAGE_SIZE;
  }
  return rows;
}

const lastImmediateProbeAt = new Map<string, number>();

/** Test seam: clear the immediate-probe throttle window. */
export function resetSessionCheckThrottleForTests(): void {
  lastImmediateProbeAt.clear();
}

/**
 * Immediate probe after a publish checkpoint error, throttled to
 * one per account per SESSION_CHECK_THROTTLE_MS per isolate.
 * Returns the verdict, or null when throttled (no probe ran — the
 * caller leaves the outcome unchanged). Does NOT flip the row:
 * the publish settle carries `targetAccountStatus: 'expired'` so
 * the flip lands in the same transaction as the settle.
 */
export async function probeSessionAfterCheckpoint(
  accountId: string,
  accessToken: string,
  deps: SessionCheckDeps = {}
): Promise<FacebookSessionProbeResult | null> {
  const now = (deps.now ?? Date.now)();
  const last = lastImmediateProbeAt.get(accountId);
  if (last !== undefined && now - last < SESSION_CHECK_THROTTLE_MS) {
    return null;
  }
  lastImmediateProbeAt.set(accountId, now);
  return probeFacebookSession(accessToken, deps.fetchImpl ?? fetch);
}

export interface SessionCheckBackfillResult {
  dryRun: boolean;
  /** Active Facebook accounts listed. */
  checked: number;
  /** Accounts flipped to Session expired (would flip, on dry run). */
  flipped: number;
  /** Accounts whose probe answered alive. */
  stayed: number;
  /** Accounts whose probe was inconclusive (transient/page/app class). */
  inconclusive: number;
  /** Accounts that could not be checked (decrypt/write error). */
  failed: number;
}

/**
 * Backfill: probe every active Facebook account once at bounded
 * concurrency, flip auth/checkpoint failures to Session expired.
 * Dry run probes and counts but writes nothing. Idempotent and
 * safely re-runnable: only `active` rows are listed, and the flip
 * itself is guarded on `status = 'active'`. Logs exactly one
 * finished line; per-flip lines carry code/subcode, never tokens.
 */
export async function runFacebookSessionCheckBackfill(
  supabase: SupabaseClient,
  masterKey: string,
  options: { dryRun: boolean; runId: string },
  deps: SessionCheckDeps = {}
): Promise<SessionCheckBackfillResult> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const nowIso = new Date((deps.now ?? Date.now)()).toISOString();
  const accounts = await listActiveFacebookAccounts(supabase);
  const result: SessionCheckBackfillResult = {
    dryRun: options.dryRun,
    checked: accounts.length,
    flipped: 0,
    stayed: 0,
    inconclusive: 0,
    failed: 0,
  };
  for (let i = 0; i < accounts.length; i += SESSION_CHECK_CONCURRENCY) {
    const batch = accounts.slice(i, i + SESSION_CHECK_CONCURRENCY);
    const outcomes = await Promise.all(
      batch.map(async (account): Promise<keyof Omit<SessionCheckBackfillResult, 'dryRun' | 'checked'>> => {
        let accessToken: string;
        try {
          accessToken = await decryptToken(
            account.encrypted_access_token,
            masterKey
          );
        } catch (err) {
          console.error(
            `[account-session-check] backfill account ${account.external_account_id} token decrypt failed; leaving untouched:`,
            err instanceof Error ? err.message : err
          );
          return 'failed';
        }
        const probe = await probeFacebookSession(accessToken, fetchImpl);
        if (probe.verdict === 'session_alive') return 'stayed';
        if (probe.verdict === 'inconclusive') return 'inconclusive';
        if (options.dryRun) {
          console.error(
            `[account-session-check] backfill dry-run account ${account.external_account_id} ` +
              `would flip to Session expired http=${probe.httpStatus ?? 'none'} ` +
              `code=${probe.code ?? 'none'} subcode=${probe.subcode ?? 'none'}`
          );
          return 'flipped';
        }
        try {
          const flipped = await flipAccountToSessionExpired(
            supabase,
            account,
            probe,
            'backfill',
            nowIso
          );
          return flipped ? 'flipped' : 'stayed';
        } catch (err) {
          console.error(
            `[account-session-check] backfill account ${account.external_account_id} flip failed:`,
            err instanceof Error ? err.message : err
          );
          return 'failed';
        }
      })
    );
    for (const outcome of outcomes) result[outcome] += 1;
  }
  const line =
    `[account-session-check] backfill finished runId=${options.runId} ` +
    `dryRun=${result.dryRun} checked=${result.checked} ` +
    `flipped=${result.flipped} stayed=${result.stayed} ` +
    `inconclusive=${result.inconclusive} failed=${result.failed}`;
  if (result.failed > 0) console.error(line);
  else console.info(line);
  return result;
}
