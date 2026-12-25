import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import {
  decryptToken,
  facebookAvatarFromPicture,
  InternalError,
  type FacebookAvatar,
} from '@fbuploadpro/contracts';
import {
  GRAPH_BASE_URL,
  INSIGHTS_GRAPH_TIMEOUT_MS,
  InsightsGraphError,
  withGraphBackoff,
} from './insights-followers-tick.js';
import {
  flipAccountToSessionExpired,
  probeFacebookSession,
} from './account-session-check.js';

// Re-exported so tests (and consumers) name the error from this module.
export { InsightsGraphError };

/**
 * Spec 295 — refresh the connected Facebook accounts' names and
 * profile pictures on the daily run, alongside the pages.
 *
 * One queue message per run on the existing `insights-cycle`
 * queue (see consumers.ts dispatch): this module lists the active
 * Facebook `social_accounts`, fetches
 * `/me?fields=id,name,picture{url,is_silhouette}`
 * once per account with the account's decrypted token, and updates
 * `display_name` / `avatar_url` by row id. Spec 361: before the
 * identity fetch, the session probe (`/me/accounts`, see
 * account-session-check.ts) checks the session itself — an
 * auth/checkpoint-class answer flips the account to Session
 * expired and skips the identity write; alive/transient answers
 * refresh identity exactly as before. Tokens and expiry columns
 * are never touched.
 *
 * The message deliberately does NOT participate in run finishing:
 * it touches only `social_accounts`, logs its own finished line,
 * and a permanent failure lands in the DLQ (loud log, acked, never
 * marking chunks failed). Ordering against the chunks is
 * irrelevant — the consumer runs one message at a time
 * (`max_concurrency = 1`) and the rows never overlap.
 *
 * Identity is parsed leniently, like the page identity (spec 295
 * D1): a missing/empty name or a missing/non-https picture URL
 * yields null for that field — the field's write is skipped, a
 * warning is logged, and the other field still updates. A missing
 * picture is absence of data, not a deletion. Spec 339 adds the one
 * exception: `is_silhouette` is Facebook stating the account has no
 * profile photo, so avatar_url is written null (clearing any stored
 * photo/silhouette) and cards render initials.
 */

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

/** Accounts listed per scan page (PostgREST .range(), ordered by id). */
export const INSIGHTS_ACCOUNTS_PAGE_SIZE = 500;

/** Simultaneous Graph calls (paced for Facebook rate limits — same budget as the page calls). */
export const INSIGHTS_ACCOUNTS_CONCURRENCY = 5;

/** The slice of the Supabase client the accounts refresh uses. */
export interface InsightsAccountsDb {
  from: SupabaseClient['from'];
}

/** Accounts-refresh message: one per run, validated at enqueue and at consume. */
export const InsightsAccountsRefreshMessageSchema = z
  .object({
    runId: z.string().uuid(),
  })
  .strict();

export type InsightsAccountsRefreshMessage = z.infer<
  typeof InsightsAccountsRefreshMessageSchema
>;

export interface InsightsAccountsRefreshResult {
  /** Active Facebook accounts listed. */
  scanned: number;
  /** Accounts whose display_name and/or avatar_url were written. */
  updated: number;
  /** Accounts with no usable fresh name AND no usable fresh picture. */
  skipped: number;
  /** Accounts whose check failed (decrypt / Graph / write error) — left untouched. */
  failed: number;
  /** Spec 361: accounts flipped to Session expired by the session probe. */
  expired: number;
}

/** One account's fresh identity from Graph. */
export interface AccountIdentity {
  /** null = Facebook returned no usable name (missing, empty, non-string). */
  name: string | null;
  /**
   * Spec 339 tri-state: `url` writes the photo, `silhouette` writes
   * null (no profile photo), `missing` skips the write entirely.
   */
  picture: FacebookAvatar;
}

interface AccountRow {
  id: string;
  external_account_id: string;
  encrypted_access_token: string;
}

export interface InsightsAccountsRefreshDeps {
  /** Test seam: fetch implementation (defaults to the global fetch). */
  fetchImpl?: FetchFn;
  /** Test seam: delay (429 backoff). Defaults to setTimeout. */
  sleep?: (ms: number) => Promise<void>;
}

function dbErrorDetail(error: unknown): string {
  const detail = error as { code?: unknown; message?: unknown };
  const code = typeof detail?.code === 'string' ? detail.code : 'unknown';
  const message = typeof detail?.message === 'string' ? detail.message : '';
  return `${code} ${message}`.trim();
}

/**
 * One Graph read: the account node's name and profile picture.
 * `/me` needs no user id (the token identifies the account) and
 * returns `id,name,picture` under `public_profile`, which every
 * connect already grants — no new scope, no new permission. The
 * token travels only in this server-side URL, never to a log.
 * A non-2xx response (including 429) throws with its status; a
 * malformed body throws without one.
 */
export async function fetchAccountIdentityFromGraph(
  externalAccountId: string,
  accessToken: string,
  fetchImpl: FetchFn = fetch,
  timeoutMs: number = INSIGHTS_GRAPH_TIMEOUT_MS
): Promise<AccountIdentity> {
  const url =
    `${GRAPH_BASE_URL}/me` +
    `?fields=id,name,picture{url,is_silhouette}&access_token=${encodeURIComponent(accessToken)}`;
  let res: Response;
  try {
    res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    throw new InsightsGraphError(
      `Graph account fetch failed for account ${externalAccountId}: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (!res.ok) {
    throw new InsightsGraphError(
      `Graph account fetch failed for account ${externalAccountId}: HTTP ${res.status}`,
      res.status
    );
  }
  const body = (await res.json().catch(() => null)) as {
    name?: unknown;
    picture?: {
      data?: { url?: unknown; is_silhouette?: unknown } | null;
    } | null;
  } | null;
  const rawName = body?.name;
  const name =
    typeof rawName === 'string' && rawName.trim().length > 0 ? rawName : null;
  // Spec 339: same shared rule as the connect callback. A silhouette
  // is a definite "no profile photo", not missing data, so it does
  // not join the incomplete-identity warning.
  const picture = facebookAvatarFromPicture(body?.picture);
  const missing: string[] = [];
  if (name === null) missing.push('name');
  if (picture.kind === 'missing') missing.push('picture');
  if (missing.length > 0) {
    console.warn(
      `[insights-accounts-refresh] account ${externalAccountId} identity incomplete (missing: ${missing.join(', ')}); keeping stored values for those fields`
    );
  }
  return { name, picture };
}

/**
 * Lists every active Facebook account, paged in 500-row bounds
 * ordered by id. The list is paged, not a single select: the live
 * count is 1,195 active accounts (2026-12-08), over PostgREST's
 * 1,000-row silent truncation — one unbounded select would quietly
 * skip ~195 accounts. A scan-level DB error throws (fail loud —
 * the queue redelivers it, tomorrow retries).
 */
export async function listFacebookAccounts(
  supabase: SupabaseClient
): Promise<AccountRow[]> {
  const rows: AccountRow[] = [];
  let offset = 0;
  for (;;) {
    const { data, error } = await supabase
      .from('social_accounts')
      .select('id, external_account_id, encrypted_access_token')
      .eq('platform', 'facebook')
      .eq('status', 'active')
      .order('id', { ascending: true })
      .range(offset, offset + INSIGHTS_ACCOUNTS_PAGE_SIZE - 1);
    if (error) {
      throw new InternalError(
        `Insights accounts refresh list failed: ${dbErrorDetail(error)}`
      );
    }
    const page = (data ?? []) as AccountRow[];
    rows.push(...page);
    if (page.length < INSIGHTS_ACCOUNTS_PAGE_SIZE) break;
    offset += INSIGHTS_ACCOUNTS_PAGE_SIZE;
  }
  return rows;
}

async function refreshOneAccount(
  supabase: SupabaseClient,
  account: AccountRow,
  masterKey: string,
  nowIso: string,
  fetchImpl: FetchFn,
  sleep: (ms: number) => Promise<void>
): Promise<'updated' | 'skipped' | 'failed' | 'expired'> {
  let accessToken: string;
  try {
    accessToken = await decryptToken(account.encrypted_access_token, masterKey);
  } catch (err) {
    console.error(
      `[insights-accounts-refresh] account ${account.external_account_id} token decrypt failed; leaving stored values untouched:`,
      err instanceof Error ? err.message : err
    );
    return 'failed';
  }
  // Spec 361: session probe first. Only an auth/checkpoint-class
  // answer flips the account; alive/inconclusive refresh identity.
  const probe = await probeFacebookSession(accessToken, fetchImpl);
  if (probe.verdict === 'session_dead') {
    try {
      await flipAccountToSessionExpired(
        supabase,
        account,
        probe,
        'daily-refresh',
        nowIso
      );
      return 'expired';
    } catch (err) {
      console.error(
        `[insights-accounts-refresh] account ${account.external_account_id} session-expired flip failed:`,
        err instanceof Error ? err.message : err
      );
      return 'failed';
    }
  }
  let identity: AccountIdentity;
  try {
    identity = await withGraphBackoff(
      () =>
        fetchAccountIdentityFromGraph(
          account.external_account_id,
          accessToken,
          fetchImpl
        ),
      sleep,
      `account identity ${account.external_account_id}`
    );
  } catch (err) {
    console.error(
      `[insights-accounts-refresh] account ${account.external_account_id} live check failed; leaving stored values untouched:`,
      err instanceof Error ? err.message : err
    );
    return 'failed';
  }
  const patch: Record<string, unknown> = { updated_at: nowIso };
  if (identity.name !== null) patch.display_name = identity.name;
  // Spec 339: a real photo writes its URL, a silhouette writes null
  // (the account has no profile photo — cards render initials), and
  // missing picture data skips the write, keeping the stored value.
  if (identity.picture.kind === 'url') {
    patch.avatar_url = identity.picture.url;
  } else if (identity.picture.kind === 'silhouette') {
    patch.avatar_url = null;
  }
  if (Object.keys(patch).length === 1) {
    // No usable fresh value for either field — nothing to write.
    return 'skipped';
  }
  try {
    const { error } = await supabase
      .from('social_accounts')
      .update(patch)
      .eq('id', account.id);
    if (error) {
      throw new InternalError(
        `social_accounts update failed: ${dbErrorDetail(error)}`
      );
    }
    return 'updated';
  } catch (err) {
    console.error(
      `[insights-accounts-refresh] account ${account.external_account_id} write failed after a successful live check:`,
      err instanceof Error ? err.message : err
    );
    return 'failed';
  }
}

/**
 * Refreshes every active Facebook account once: one `/me` call
 * per account at concurrency 5, each row updated by id with the
 * fresh values (omit-if-absent per field). Expired / revoked /
 * error rows are never listed, so they get no Graph call; a dead
 * token on an active row leaves that row untouched and counts as
 * failed, and the run continues. Reprocessing is safe
 * (idempotent): a redelivery rewrites the same fresh values.
 * Logs exactly one finished line per invocation.
 */
export async function refreshFacebookAccounts(
  db: InsightsAccountsDb,
  masterKey: string,
  runId: string,
  now: Date = new Date(),
  deps: InsightsAccountsRefreshDeps = {}
): Promise<InsightsAccountsRefreshResult> {
  const supabase = db as unknown as SupabaseClient;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const sleep =
    deps.sleep ??
    ((ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms)));
  const nowIso = now.toISOString();
  const accounts = await listFacebookAccounts(supabase);
  const result: InsightsAccountsRefreshResult = {
    scanned: accounts.length,
    updated: 0,
    skipped: 0,
    failed: 0,
    expired: 0,
  };
  for (let i = 0; i < accounts.length; i += INSIGHTS_ACCOUNTS_CONCURRENCY) {
    const batch = accounts.slice(i, i + INSIGHTS_ACCOUNTS_CONCURRENCY);
    const outcomes = await Promise.all(
      batch.map((account) =>
        refreshOneAccount(supabase, account, masterKey, nowIso, fetchImpl, sleep)
      )
    );
    for (const outcome of outcomes) result[outcome] += 1;
  }
  const line =
    `[insights-accounts-refresh] run finished runId=${runId} ` +
    `scanned=${result.scanned} updated=${result.updated} ` +
    `skipped=${result.skipped} failed=${result.failed} expired=${result.expired}`;
  // A refresh finishing with failed accounts is loud (error, not
  // info) — the refresh finished, but not cleanly, and the log
  // must say so.
  if (result.failed > 0) console.error(line);
  else console.info(line);
  return result;
}
