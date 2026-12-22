import {
  decryptToken,
  evaluateGraphApiError,
  FB_RATE_LIMITED_COOLDOWN_MS,
  fetchTikwmApiUserPosts,
  InternalError,
  isFacebookAccountRestricted,
  isPageGoneSignal,
  isTikwmReelItem,
  isTikwmWatermarkedOnlyItem,
  mirrorFbStatusFromPageStatus,
  MIRROR_FACEBOOK_RESTRICTED_MESSAGE,
  resolveTikwmVideo,
  selectNewReels,
  type MirrorFbStatus,
  type TikwmApiKeyPauseStore,
  type TikwmVideoItem,
} from '@fbuploadpro/contracts';
import type { SupabaseClient } from '@supabase/supabase-js';
import { FacebookGraphError, FacebookPublishClient } from './fb-client.js';
import { workspaceCanPublishForDestination } from './entitlement.js';
import { createProxyFetchFn } from './proxy-fetch.js';
import { captureWorkerError, type PostHogEnv } from './analytics.js';

// ==========================================
// TikTok mirror checks (scaled: dispatcher + database queue)
// ==========================================
//
// Every 10 minutes a tiny dispatcher cron hands out work: it
// scans mirrors due for their hourly check (next_check_at
// reached, NULL counts as due) in due order, in pages of 500,
// and inserts one job per mirror (at most 1,700 per run —
// 6 runs/hour = 10,200/hour capacity) into the mirror_check_jobs
// table, with available_at slots spacing jobs ~3/second so
// feed checks land at a steady ~180/minute instead of one
// 10,000-strong burst. The every-minute tick is the consumer:
// it atomically claims due jobs (single UPDATE ... FOR UPDATE
// SKIP LOCKED via the claim_mirror_check_jobs RPC, so two ticks
// can never grab the same job) and runs one mirror check per
// job, in parallel chunks. The check itself is unchanged: fetch
// the TikTok account's feed from the PAID tikwmapi endpoint (key
// rotation with DB-persisted 30-day pauses, see contracts
// tikwmapi), resolve each NEW reel via the FREE tikwm POST
// endpoint (no-watermark URL + verbatim title), and post it to
// the linked target — a Facebook page as a Facebook Reel —
// caption verbatim. Spec 237: Instagram and Threads targets were
// removed with those sections; mirrors are Facebook-only.
//
// One mirror's failure never blocks other mirrors: each job is
// independent, jobs in a tick run in parallel chunks, and a job
// whose transport/DB failures exhaust its 3 attempts is marked
// `exhausted` and its mirror stamped error — the database
// equivalent of a dead-letter queue. Per-mirror business
// failures (feed down, resolve failure, publish rejection)
// keep today's semantics — the mirror is marked error and
// the next hourly check retries it — and the job completes
// normally. A finished job row is DELETED (queue ack): at
// 10,000 mirrors/hour, keeping finished rows would grow the
// table by ~7M rows/month. A stale processing job (worker died
// mid-check) is reclaimed by a later tick while attempts
// remain, or exhausted when attempts are used up.
//
// Dedup (designed upfront, three layers):
//   1. Time: only items newer than last_posted_create_time.
//   2. Id: items already in mirror_posts are excluded.
//   3. Claim: the post row is inserted (status pending) BEFORE
//      calling Facebook; the unique (mirror_id, source_post_id)
//      constraint makes a second claim insert nothing, so
//      overlapping ticks can never double-post.
// Oldest-first posting keeps the Facebook page in TikTok order.
//
// Failure discipline (fail loud, self-healing — spec 254):
//   - A failed post is recorded as `failed` and NOTHING flips:
//     the mirror stays `active` and the target is untouched. Only
//     a CONFIRMED error flips the mirror to `error`: either a
//     definitive Facebook failure (one that maps to a mirror
//     fb_status marker, or no-token / target-gone) at once, or the
//     SAME failure 5 times in a row (consecutive-failure count +
//     stable signature on the mirrors row, surviving ticks and
//     restarts). A successful post resets the count; a different
//     signature restarts it at 1. The count never resets on
//     toggle OFF/ON. The failed post's own error stays on its
//     history row; an unconfirmed failure writes no mirror
//     last_error and shows no banner — the mirror's last_error is
//     written only on a confirmed flip, or cleared on a clean
//     check.
//   - A watermarked-only item gets a `skipped` row and is never
//     posted; a skip is a per-reel content issue, not a broken
//     mirror, so it never counts toward the failure streak.
//   - A tikwm feed failure counts toward the same streak (5
//     consecutive failed checks flip the mirror); a successful
//     check resets a feed-failure streak.
//   - A tick that completes without new errors clears the mirror
//     error back to `active` (the history rows keep the record).
//   - Paused mirrors are never fetched or posted.
//
// Catch-up (owner decision 2026-10-29: "just the latest"):
//   Normal active ticks post ALL newer reels, oldest-first. A
//   CATCH-UP tick posts ONLY the newest reel; every older missed
//   reel gets a `skipped` row (reason: superseded) so history is
//   honest and those reels are never posted later. A tick is a
//   catch-up tick when either (a) the mirror was resumed from
//   paused (the web resume path sets catch_up_pending, cleared
//   after the first tick that successfully checks the feed), or
//   (b) the gap since the last successful check (last_checked_at,
//   stamped by every tick that completes the feed fetch — setup
//   counts, since setup verifies the feed) exceeds 2 hours, i.e.
//   hourly checks were missed. A feed failure does NOT clear the
//   flag: no catch-up happened, so the next tick retries as
//   catch-up. A catch-up tick with nothing new still clears the
//   flag — there is nothing left to catch up on.

/** Dispatcher cron: every 10 minutes it hands out the due slice. */
export const MIRROR_DISPATCH_CRON = '*/10 * * * *';

/**
 * Due-scan page size. PostgREST silently truncates an unbounded
 * select at 1,000 rows, so the dispatcher NEVER fetches mirrors
 * without an explicit page bound — a single unbounded list would
 * silently skip every mirror past ~1,000.
 */
export const MIRROR_DISPATCH_BATCH_SIZE = 500;

/**
 * Max jobs enqueued per dispatcher run. 6 runs/hour × 1,700 =
 * 10,200/hour capacity, covering 10,000 mirrors; mirrors past
 * the cap stay due and are picked up by later runs (graceful
 * delay, never dropped).
 */
export const MIRROR_DISPATCH_PER_RUN_CAP = 1700;

/**
 * Dispatch pacing: jobs are inserted with available_at =
 * dispatch time + floor(index / 3) seconds, i.e. ~3 jobs/second,
 * a steady ~180 feed checks/minute at full load — inside the
 * tikwmapi per-minute caps of every paid plan (600/min and
 * up), instead of a 10,000-strong burst. The minute tick only
 * claims jobs whose slot has arrived.
 */
export const MIRROR_DISPATCH_JOBS_PER_SECOND = 3;

/** One feed fetch per check (bounded: a burst above this is not
 *  silently partial — items past the bound wait for next check,
 *  and the mirror's next_check_at still advances). */
export const MIRROR_FEED_COUNT = 30;

/** Max jobs one minute tick claims (steady drain ~200/minute,
 *  above the ~170/minute dispatch rate, so the queue drains
 *  instead of growing). */
export const MIRROR_JOB_CLAIM_PER_TICK = 200;

/** Jobs processed concurrently within one minute tick (chunked
 *  Promise.allSettled — no extra dependency). */
export const MIRROR_JOB_CONCURRENCY = 50;

/**
 * Spec 254: how many consecutive failures with the SAME stable
 * signature flip a mirror to error. A single failure of any kind
 * never flips it — only a definitive Facebook error (at once) or
 * this many identical failures in a row.
 */
export const MIRROR_CONFIRMED_FAILURE_THRESHOLD = 5;

/** Max attempts per job before exhaustion (the database
 *  equivalent of the old queue max_retries = 3). */
export const MIRROR_JOB_MAX_ATTEMPTS = 3;

/** A processing job unreported after this long is stale: the
 *  worker died mid-check, so a later tick reclaims it (while
 *  attempts remain) or exhausts it. Well above any legitimate
 *  single-mirror check, which is bounded by stop-on-first-failure. */
export const MIRROR_JOB_STALE_AFTER_SECONDS = 1800;

/** Retry backoff after attempt N: 60s, then 120s, then (on the
 *  third failure) exhaustion instead of a fourth attempt. */
export const MIRROR_JOB_BACKOFF_BASE_SECONDS = 60;

/** One row of the mirror_check_jobs database queue. */
export interface MirrorCheckJob {
  id: string;
  mirrorId: string;
  /** Claims so far, including the current one. */
  attempts: number;
}

export interface MirrorTickMirror {
  id: string;
  workspaceId: string;
  sourcePlatform: string;
  sourceUsername: string;
  targetPlatform: string;
  targetExternalId: string;
  /** False when no destination row matches the target pair (the
   *  tick then errors loudly instead of posting). */
  targetFound: boolean;
  /** Resolved posting token, or null when the target row is gone
   *  or carries no token (the tick then errors loudly, never posts). */
  targetToken: string | null;
  status: string;
  /**
   * Spec 155: the mirror's own Facebook detail (`mirrors.fb_status`)
   * and its 3-day auto-resume anchor (`mirrors.fb_rate_limited_at`).
   * Null when there is no Facebook error.
   */
  fbStatus: string | null;
  fbRateLimitedAt: string | null;
  /**
   * Spec 254: the consecutive-failure streak (mirrors.
   * consecutive_failure_count / last_failure_signature). Optional
   * on purpose: rows read through a path that does not select the
   * columns (and older callers) carry no streak, which the tick
   * treats as 0 / null — exactly the pre-migration starting
   * point. The production fetchMirror always selects them.
   */
  consecutiveFailureCount?: number;
  lastFailureSignature?: string | null;
  /**
   * Spec 155: the target destination's status + rate-limit anchor
   * (destinations.status / metadata.rate_limited_at), for the
   * error-skip rule in processMirrorCheck. Null when the target row
   * is gone.
   */
  targetStatus: string | null;
  targetRateLimitedAt: string | null;
  /**
   * Spec 155 SEND BACK (PR #199, B4): the target destination row's
   * `updated_at`, the fallback anchor when `targetRateLimitedAt` is
   * missing or unparseable — the same COALESCE(rate_limited_at,
   * updated_at) rule `isRateLimitWindowElapsed` (consumers.ts) and
   * the Pages display rule use. The ADU tick flips destinations to
   * rate_limited with a bare `{ status }` update and no
   * metadata.rate_limited_at, so rate-limited targets without an
   * anchor are real; without this fallback they would never become
   * checkable again. Null when the target row is gone.
   */
  targetUpdatedAt: string | null;
  /** Last successful feed check (setup counts: setup verifies the
   *  feed). Null before any check; the gap rule then does not
   *  apply — only the resume flag can mark such a tick catch-up. */
  lastCheckedAt: string | null;
  /** Set on resume (paused -> active); cleared after the first
   *  tick that successfully checks the feed (see header). */
  catchUpPending: boolean;
  lastPostedSourceId: string | null;
  lastPostedCreateTime: number | null;
}

export interface MirrorTickPostInput {
  sourcePostId: string;
  caption: string;
  videoUrl: string | null;
  coverUrl: string | null;
  sourceCreatedAt: string | null;
  status: 'posted' | 'failed' | 'skipped' | 'pending';
  publishedPostId?: string | null;
  error?: string | null;
}

export interface MirrorTickDeps {
  listKnownSourceIds: (mirrorId: string) => Promise<ReadonlySet<string>>;
  /** Insert a pending/claimed row; returns the row id, or null when
   *  the unique constraint says another tick claimed it first. */
  claimPost: (mirrorId: string, post: MirrorTickPostInput) => Promise<string | null>;
  updatePost: (
    postId: string,
    patch: { status: string; publishedPostId?: string | null; error?: string | null }
  ) => Promise<void>;
  updateMirror: (
    mirrorId: string,
    patch: {
      status?: string;
      catchUpPending?: boolean;
      lastPostedSourceId?: string | null;
      lastPostedCreateTime?: number | null;
      lastCheckedAt?: string;
      nextCheckAt?: string;
      lastError?: string | null;
      /**
       * Spec 155: the Facebook detail for the mirror
       * (`mirrors.fb_status`) + its 3-day anchor
       * (`mirrors.fb_rate_limited_at`). Null clears the column;
       * undefined leaves it untouched.
       */
      fbStatus?: string | null;
      fbRateLimitedAt?: string | null;
      /**
       * Spec 254: the consecutive-failure streak
       * (`mirrors.consecutive_failure_count` /
       * `last_failure_signature`). The final stamp always writes
       * both together — the pair is only ever meaningful as one
       * value. Undefined leaves both untouched (early returns).
       */
      consecutiveFailureCount?: number;
      lastFailureSignature?: string | null;
    }
  ) => Promise<void>;
  fetchFeed: (username: string) => Promise<TikwmVideoItem[]>;
  /** Resolve one known video via the FREE tikwm POST endpoint to
   *  its no-watermark URL + verbatim title. Throws on failure. */
  resolveVideo: (params: {
    username: string;
    videoId: string;
  }) => Promise<{ playUrl: string; title: string }>;
  /**
   * Publish one reel to the mirror's target. `targetId`/`targetToken`
   * are a Facebook page id + page token. `targetPlatform` is kept
   * for the call shape; mirrors are Facebook-only (spec 237).
   */
  publishReel: (params: {
    targetId: string;
    targetToken: string;
    targetPlatform: string;
    videoUrl: string;
    caption: string;
    /**
     * The claimed mirror-post row id, when the caller knows it. Passed
     * through to the Facebook client so the [reel-publish] console
     * lines name the post that failed. Optional: callers that do not
     * know it yet log `item=unknown`.
     */
    itemId?: string | undefined;
  }) => Promise<string>;
  /**
   * Count-aware entitlement gate (audit fix 2026-11-01; S2), wired
   * by the consumer from the worker's Supabase client. When it
   * returns false, the check claims and publishes NOTHING — the
   * tick only advances nextCheckAt (never lastCheckedAt), so the
   * gap catch-up rule still fires on renewal and paused reels do
   * not flood. S2: this is the shared
   * workspaceCanPublishForDestination helper (one RPC call to
   * can_publish_for, the same check the ADU gate and the claim
   * RPCs use); the dep is REQUIRED — there is no ungated path,
   * and a due scheduled downgrade activates through the helper
   * and un-pauses the mirror, exactly like the ADU gate. The
   * platform and destination key are the mirror row's target
   * values, so an at-cap unregistered target pauses the check
   * while a registered one proceeds.
   */
  checkEntitlement: (
    workspaceId: string,
    platform: string,
    destinationKey: string,
  ) => Promise<boolean>;
  env?: PostHogEnv | undefined;
  now?: Date | undefined;
  waitUntil?: ((promise: Promise<unknown>) => void) | undefined;
}

export interface MirrorCheckResult {
  posted: number;
  skipped: number;
  failed: number;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Spec 155: is the Facebook target well enough to check? A target
 * is checkable when it is `active`, or when it is `rate_limited`
 * with a stale 3-day anchor (the cooldown has ended — the mirror
 * resumes and clears its own detail on a clean check). Every other
 * state (error, disconnected, gone) is not checkable.
 *
 * SEND BACK B4: the anchor falls back to the destination row's
 * `updated_at` when `targetRateLimitedAt` is missing or
 * unparseable — COALESCE(rate_limited_at, updated_at), the same
 * rule `isRateLimitWindowElapsed` (consumers.ts) uses. A
 * rate-limited target with neither a usable anchor nor an
 * updated_at stays uncheckable (fail closed).
 */
function isFacebookTargetCheckable(mirror: MirrorTickMirror, now: Date): boolean {
  if (mirror.targetStatus === 'active') return true;
  if (mirror.targetStatus === 'rate_limited') {
    const anchorRaw = mirror.targetRateLimitedAt || mirror.targetUpdatedAt;
    const anchor = anchorRaw ? Date.parse(anchorRaw) : Number.NaN;
    return (
      !Number.isNaN(anchor) && now.getTime() - anchor >= FB_RATE_LIMITED_COOLDOWN_MS
    );
  }
  return false;
}

/**
 * Spec 155 SEND BACK (PR #199, B3): is the mirror's OWN rate-limit
 * cooldown still running? The mirror's own `fb_status` +
 * `fbRateLimitedAt` are the stamp of its last rate-limited publish
 * failure. While that anchor is fresh the mirror must not publish,
 * even when the target reads active — the target can recover (or
 * have no anchor of its own) while the mirror's cooldown is still
 * running. A missing/unparseable own anchor never blocks: it means
 * no cooldown is in force.
 */
function isOwnRateLimitCooldownActive(mirror: MirrorTickMirror, now: Date): boolean {
  if (
    mirror.fbStatus !== 'fb_rate_limited' &&
    mirror.fbStatus !== 'page_restricted' &&
    mirror.fbStatus !== 'page_not_accessible'
  )
    return false;
  const anchor = mirror.fbRateLimitedAt ? Date.parse(mirror.fbRateLimitedAt) : Number.NaN;
  return !Number.isNaN(anchor) && now.getTime() - anchor < FB_RATE_LIMITED_COOLDOWN_MS;
}

/**
 * Spec 155: reads the Graph facts out of any thrown publish error,
 * defensively — a FacebookGraphError carries them, a plain object
 * (e.g. a FacebookReelError wrapper) may carry numeric
 * code/subcode/httpStatus, anything else yields no code.
 */
function extractGraphFacts(err: unknown): {
  code: number | undefined;
  subcode: number | undefined;
  message: string;
  httpStatus: number | undefined;
} {
  const message = errorMessage(err);
  if (err instanceof FacebookGraphError) {
    return {
      code: err.code,
      subcode: err.errorSubcode,
      message,
      httpStatus: err.diagnostic?.httpStatus,
    };
  }
  const record = (err ?? {}) as Record<string, unknown>;
  const numeric = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isFinite(value) ? value : undefined;
  return {
    code: numeric(record.code),
    subcode:
      numeric(record.error_subcode) ??
      numeric(record.errorSubcode) ??
      numeric(record.subcode),
    message,
    httpStatus: numeric(record.httpStatus),
  };
}

/**
 * Spec 155: maps a Facebook publish failure to the mirror's
 * Facebook detail, or null when the failure says nothing about
 * the target's state (transient / unmapped) — the caller clears
 * the stored detail then, so a stale status never outlives the
 * failure that produced it.
 */
function mapMirrorPublishErrorToFbStatus(err: unknown): MirrorFbStatus | null {
  const facts = extractGraphFacts(err);
  const evaluation =
    facts.code !== undefined
      ? evaluateGraphApiError(facts.code, facts.subcode, facts.message)
      : null;
  if (evaluation !== null) {
    return mirrorFbStatusFromPageStatus(evaluation.pageStatus);
  }
  if (isPageGoneSignal(facts.message, facts.httpStatus)) {
    return 'page_not_accessible';
  }
  return null;
}

/**
 * Spec 254: the stable signature of an UNMAPPED publish failure,
 * for the consecutive-failure count. Two failures count as "the
 * same" only when their signatures are equal — and sameness is
 * never guessed from free-form error text:
 * - Graph errors use their (code, subcode) pair, e.g.
 *   `graph:2` or `graph:1:2424009`. A mapped error never reaches
 *   here (it flips at once as definitive), so every signature
 *   this produces is a failure the mirror cannot classify.
 * - Anything without Graph facts (plain errors, network failures)
 *   is the single `transient` key: the tick cannot tell two such
 *   failures apart, so they count as the same streak — failing
 *   five checks in a row for any unclassified reason is itself
 *   the confirmation that something is persistently wrong.
 * The fixed keys for non-publish failures (`resolve_failed`,
 * `feed_fetch_failed`, `no_token`, `target_gone`) are used at
 * their call sites, not here.
 */
function failureSignatureForPublishError(err: unknown): string {
  const facts = extractGraphFacts(err);
  if (facts.code !== undefined) {
    return facts.subcode !== undefined
      ? `graph:${facts.code}:${facts.subcode}`
      : `graph:${facts.code}`;
  }
  return 'transient';
}

function toIso(createTime: number | undefined): string | null {
  return typeof createTime === 'number' ? new Date(createTime * 1000).toISOString() : null;
}

/**
 * Process ONE mirror's hourly check (the job consumer's unit
 * of work). This is the old runMirrorTick loop body with the
 * loop removed: every semantic is unchanged — catch-up rule,
 * watermark skips, resolve-then-claim, claim-then-publish,
 * stop-on-first-failure, and the final stamp (status, error,
 * last_checked_at, catch_up_pending, next_check_at = check
 * time + 1h). It never throws for per-mirror business
 * failures (spec 254: they are recorded on the post row and
 * counted toward the confirmed-error streak; only a confirmed
 * error stamps the mirror itself); only a failure of the final
 * stamp's own error capture is logged, exactly as before.
 * Transport/DB failures raised by fetchMirror (consumer side,
 * before this runs) still propagate to the job retry path
 * (see runMirrorJobTick).
 */
export async function processMirrorCheck(
  deps: MirrorTickDeps,
  mirror: MirrorTickMirror
): Promise<MirrorCheckResult> {
  const now = deps.now ?? new Date();
  const nextCheckAt = new Date(now.getTime() + 60 * 60 * 1000).toISOString();
  const result: MirrorCheckResult = { posted: 0, skipped: 0, failed: 0 };

  // Entitlement pause (audit fix 2026-11-01): when the owning
  // workspace has no active paid period, this check claims and
  // publishes nothing. Only nextCheckAt advances — lastCheckedAt
  // stays frozen, so on renewal the >2h gap catch-up rule fires
  // and paused reels post latest-only instead of flooding. A
  // failed entitlement lookup fails closed (paused this tick).
  // C4: the gate is unconditional — there is no ungated path.
  {
    let entitled = false;
    try {
      entitled = await deps.checkEntitlement(
        mirror.workspaceId,
        mirror.targetPlatform,
        mirror.targetExternalId
      );
    } catch (err) {
      console.error(
        `[mirror-tick] mirror=${mirror.id} entitlement check failed; pausing this tick:`,
        err
      );
      entitled = false;
    }
    if (!entitled) {
      console.error(
        `[mirror-tick] mirror=${mirror.id} paused: owning workspace has no active paid period; nothing claimed or published this tick`
      );
      try {
        await deps.updateMirror(mirror.id, { nextCheckAt });
      } catch (err) {
        console.error(`[mirror-tick] mirror=${mirror.id} pause stamp failed:`, err);
      }
      console.info(
        `[mirror-tick] mirror=${mirror.id} posted=0 skipped=0 failed=0 (entitlement-paused)`
      );
      return result;
    }
  }

  // Spec 155: a mirror in error whose target is not
  // checkable skips the check entirely — no feed fetch, no publish
  // attempts, no failed rows. Only nextCheckAt advances, so the
  // mirror is re-evaluated next hour; when the target is active
  // again (or its rate-limit anchor goes stale) the next check
  // proceeds and clears the error. SEND BACK B3: the skip also fires
  // while the mirror's OWN rate-limit anchor is fresh, whatever
  // the mirror's status — the target can read active while the
  // mirror's own cooldown is still running, and resuming a
  // rate-limited mirror (B2) must not publish through it. Once
  // the own anchor goes stale the check proceeds and a clean
  // check clears the detail.
  const ownRateLimitCooldown = isOwnRateLimitCooldownActive(mirror, now);
  if (
    ownRateLimitCooldown ||
    (mirror.status === 'error' && !isFacebookTargetCheckable(mirror, now))
  ) {
    try {
      await deps.updateMirror(mirror.id, { nextCheckAt });
    } catch (err) {
      console.error(`[mirror-tick] mirror=${mirror.id} error-skip stamp failed:`, err);
    }
    console.info(
      `[mirror-tick] mirror=${mirror.id} skipped: ${ownRateLimitCooldown ? 'own rate-limit cooldown still fresh' : `Facebook target not checkable (targetStatus=${mirror.targetStatus ?? 'gone'})`}; posted=0 skipped=0 failed=0`
    );
    return result;
  }

  {
    let mirrorError: string | null = null;
    let feedFetched = false;
    let isCatchUp = false;
    // Spec 155: the Facebook detail for the final stamp, decided by
    // a publish failure below (or by a clean check, which clears
    // it). Undefined = leave the stored detail untouched (a
    // non-publish failure says nothing about the target).
    let fbStatusPatch:
      | { fbStatus: MirrorFbStatus | null; fbRateLimitedAt: string | null }
      | undefined;
    // Spec 254: the consecutive-failure streak, working copy of the
    // stored pair (mirrors.consecutive_failure_count /
    // last_failure_signature). `confirmedError` turns true only on
    // a definitive failure or on the 5th consecutive same failure
    // — nothing else flips the mirror. `mirrorError` still records
    // the latest failure message, but the final stamp writes it to
    // last_error ONLY when confirmed (or clears it on a clean
    // check): an unconfirmed failure must show no banner/detail,
    // and the detail header renders last_error whenever it is set.
    let failureCount = mirror.consecutiveFailureCount ?? 0;
    let failureSignature = mirror.lastFailureSignature ?? null;
    let confirmedError = false;
    const recordRepetition = (signature: string): void => {
      if (failureSignature === signature) {
        failureCount += 1;
      } else {
        // A different signature restarts the streak at 1 for the
        // new failure — the old streak is no longer consecutive.
        failureCount = 1;
        failureSignature = signature;
      }
      if (failureCount >= MIRROR_CONFIRMED_FAILURE_THRESHOLD) {
        // The streak itself is the confirmation. The count is
        // deliberately NOT reset here: only a successful post (or
        // a successful check, for a feed streak) or a different
        // signature resets it, so a healed mirror that fails
        // again with the same signature re-confirms at once —
        // the underlying problem never proved fixed.
        confirmedError = true;
      }
    };
    try {
      const feed = await deps.fetchFeed(mirror.sourceUsername);
      const knownSourceIds = await deps.listKnownSourceIds(mirror.id);
      const newReels = selectNewReels(feed, {
        lastPostedSourceId: mirror.lastPostedSourceId,
        lastPostedCreateTime: mirror.lastPostedCreateTime,
        knownSourceIds,
      });
      // The feed was fetched: this is a successful check, whatever
      // happens to individual posts below. Spec 254: a successful
      // check resets a FEED-failure streak — a feed_fetch_failed
      // streak is about consecutive failed checks, and this check
      // did not fail. A publish-failure streak is NOT reset here:
      // only a successful post resets that (below).
      feedFetched = true;
      if (failureSignature === 'feed_fetch_failed') {
        failureCount = 0;
        failureSignature = null;
      }
      // Catch-up detection (owner rule): resumed mirrors, or a gap
      // since the last successful check over the 2-hour bound.
      // An unparseable stamp never triggers gap catch-up (fail
      // toward the normal tick, which posts rather than skips).
      const lastCheckedMs = mirror.lastCheckedAt
        ? Date.parse(mirror.lastCheckedAt)
        : Number.NaN;
      const gapCatchUp =
        !Number.isNaN(lastCheckedMs) &&
        now.getTime() - lastCheckedMs > 2 * 60 * 60 * 1000;
      isCatchUp = mirror.catchUpPending || gapCatchUp;

      // Watermarked-only items newer than the last post: record a
      // skipped row (claim-guarded) + mirror error note, never post.
      for (const item of feed) {
        if (!isTikwmWatermarkedOnlyItem(item)) continue;
        if (knownSourceIds.has(item.video_id)) continue;
        if (
          mirror.lastPostedCreateTime !== null &&
          typeof item.create_time === 'number' &&
          item.create_time <= mirror.lastPostedCreateTime
        ) {
          continue;
        }
        const claimedId = await deps.claimPost(mirror.id, {
          sourcePostId: item.video_id,
          caption: item.title ?? '',
          videoUrl: null,
          coverUrl: item.cover ?? null,
          sourceCreatedAt: toIso(item.create_time),
          status: 'skipped',
          error: 'Only a watermarked version is available for this reel, so it was not posted.',
        });
        if (claimedId) {
          result.skipped += 1;
          // Spec 254: a skip is a per-reel content issue, not a
          // broken mirror — it sets no mirrorError and never
          // counts toward the failure streak.
        }
      }

      // Catch-up: post ONLY the newest reel. Every older missed
      // reel gets a `skipped` row (reason: superseded) so history
      // is honest and those reels are never posted later. The
      // claim guard keeps overlapping ticks from double-skipping.
      let reelsToPost = newReels;
      if (isCatchUp && newReels.length > 1) {
        const older = newReels.slice(0, -1);
        const newest = newReels[newReels.length - 1]!;
        for (const superseded of older) {
          if (!isTikwmReelItem(superseded) || !superseded.play) continue;
          const skippedId = await deps.claimPost(mirror.id, {
            sourcePostId: superseded.video_id,
            caption: superseded.title ?? '',
            videoUrl: superseded.play,
            coverUrl: superseded.cover ?? null,
            sourceCreatedAt: toIso(superseded.create_time),
            status: 'skipped',
            error:
              'Superseded by a newer reel during catch-up: after a pause or missed checks, only the latest reel is posted.',
          });
          if (skippedId) result.skipped += 1;
        }
        reelsToPost = [newest];
      }

      // Post new reels oldest-first (a catch-up tick posts only
      // the newest, above). Each reel is resolved via the FREE
      // tikwm POST endpoint (no-watermark URL + verbatim title)
      // before claiming; a resolve failure falls back to the
      // no-watermark play URL the paid feed already gave us for
      // this reel (mirror E02: the free resolver refuses some
      // accounts' videos outright) and posts with it — only a
      // reel with no feed play URL at all claims a failed row
      // with the error (mirror error, stop this mirror), never
      // silently skipped, and the resolved URL is what posts.
      for (const reel of reelsToPost) {
        if (!isTikwmReelItem(reel) || !reel.play) continue;
        let resolved: { playUrl: string; title: string };
        try {
          resolved = await deps.resolveVideo({
            username: mirror.sourceUsername,
            videoId: reel.video_id,
          });
        } catch (err) {
          // Resolve-first fallback (mirror E02): the free resolver
          // refused this video, but the paid feed already handed us
          // a live no-watermark play URL for it — use it instead of
          // failing the post. Only fail when the feed item carries
          // no play URL at all (unreachable past the loop guard
          // above — kept as the fail-loud contract).
          if (reel.play) {
            console.info(
              `[mirror-tick] mirror=${mirror.id} resolve failed for ${reel.video_id}; using feed play URL`
            );
            resolved = { playUrl: reel.play, title: reel.title ?? '' };
          } else {
            const message = errorMessage(err);
            const failedId = await deps.claimPost(mirror.id, {
              sourcePostId: reel.video_id,
              caption: reel.title ?? '',
              videoUrl: null,
              coverUrl: reel.cover ?? null,
              sourceCreatedAt: toIso(reel.create_time),
              status: 'failed',
              error: message,
            });
            if (failedId) {
              // Spec 254: a resolve failure is repetition-class —
              // it flips only as the 5th consecutive same failure.
              // (Unreachable past the loop guard above — a reel
              // without a feed play URL never reaches resolve —
              // kept as the fail-loud contract.)
              recordRepetition('resolve_failed');
              mirrorError = message;
              result.failed += 1;
            }
            break;
          }
        }
        const caption = resolved.title || reel.title || '';
        const claimedId = await deps.claimPost(mirror.id, {
          sourcePostId: reel.video_id,
          caption,
          videoUrl: resolved.playUrl,
          coverUrl: reel.cover ?? null,
          sourceCreatedAt: toIso(reel.create_time),
          status: 'pending',
        });
        if (!claimedId) continue; // Overlapping tick claimed it first.
        if (!mirror.targetToken) {
          const message = mirror.targetFound
            ? 'This target has no posting token. Reconnect the target and try again.'
            : 'This target is no longer connected. Reconnect it and try again.';
          await deps.updatePost(claimedId, {
            status: 'failed',
            error: message,
          });
          // Spec 254: no-token / target-gone is definitive — the
          // target cannot post — so it flips at once, as before.
          // The Facebook detail is left untouched, as before: no
          // marker is stamped for these cases.
          confirmedError = true;
          mirrorError = message;
          result.failed += 1;
          break;
        }
        try {
          const postId = await deps.publishReel({
            targetId: mirror.targetExternalId,
            targetToken: mirror.targetToken,
            targetPlatform: mirror.targetPlatform,
            videoUrl: resolved.playUrl,
            caption,
            // Claimed mirror-post row id, so the [reel-publish] console
            // lines name the post that failed.
            itemId: claimedId,
          });
          await deps.updatePost(claimedId, {
            status: 'posted',
            publishedPostId: postId,
            error: null,
          });
          await deps.updateMirror(mirror.id, {
            lastPostedSourceId: reel.video_id,
            lastPostedCreateTime: typeof reel.create_time === 'number' ? reel.create_time : null,
          });
          // Spec 254: a successful post resets the streak — any
          // failure after this starts a fresh count.
          failureCount = 0;
          failureSignature = null;
          result.posted += 1;
        } catch (err) {
          const rawMessage = errorMessage(err);
          // Same rule as the setup path: a Facebook account restriction
          // shows the approved plain-language message, never Facebook's
          // raw text. The raw detail stays in worker logs for debugging.
          const message = isFacebookAccountRestricted(err)
            ? MIRROR_FACEBOOK_RESTRICTED_MESSAGE
            : rawMessage;
          if (message !== rawMessage) {
            console.error(
              `[mirror-tick] mirror=${mirror.id} publish restricted by Facebook; raw: ${rawMessage}`
            );
          }
          await deps.updatePost(claimedId, { status: 'failed', error: message });
          mirrorError = message;
          result.failed += 1;
          // Spec 254: classify the publish failure. A failure that
          // maps to a mirror fb_status marker is definitive — it
          // flips at once, as before. Anything else is
          // repetition-class: it flips only as the 5th consecutive
          // failure with the same stable signature. The mapping
          // reads the RAW error, not the rewritten restriction
          // message above.
          const mapped = mapMirrorPublishErrorToFbStatus(err);
          if (mapped !== null) {
            confirmedError = true;
            fbStatusPatch = {
              fbStatus: mapped,
              fbRateLimitedAt:
                mapped === 'fb_rate_limited' ||
                mapped === 'page_restricted' ||
                mapped === 'page_not_accessible'
                  ? now.toISOString()
                  : null,
            };
          } else {
            recordRepetition(failureSignatureForPublishError(err));
            // Unchanged (spec 155): an unmapped failure clears a
            // stale stored detail, so it never outlives the
            // failure that produced it.
            fbStatusPatch = {
              fbStatus: null,
              fbRateLimitedAt: null,
            };
          }
          // Stop this mirror's loop: later reels stay unclaimed for
          // the next tick instead of stacking failures.
          break;
        }
      }
    } catch (err) {
      const message = errorMessage(err);
      mirrorError = message;
      // Spec 254: a failure before the feed was fetched is a
      // feed-fetch failure (the check never got to look at reels);
      // anything later in the check is an unclassified infra
      // failure. Both are repetition-class — neither flips the
      // mirror on its own.
      recordRepetition(feedFetched ? 'transient' : 'feed_fetch_failed');
      captureWorkerError(
        deps.env ?? {},
        err instanceof Error ? err : new Error(message),
        { site: 'processMirrorCheck', kind: 'mirror_tick_failed', mirrorId: mirror.id },
        deps.waitUntil
      );
      console.error(
        `[mirror-tick] mirror=${mirror.id} (@${mirror.sourceUsername}) failed; continuing:`,
        err
      );
    }
    try {
      await deps.updateMirror(mirror.id, {
        // Spec 254: only a confirmed error flips the mirror to
        // error. An unconfirmed failure leaves the stored status
        // exactly as it was (active stays active; an error mirror
        // stays error until a clean check clears it). A clean
        // check flips to active.
        status: confirmedError ? 'error' : mirrorError ? mirror.status : 'active',
        // last_error is written only on a confirmed flip (the
        // failure message) or a clean check (null, clearing it).
        // An unconfirmed failure leaves it untouched: the detail
        // header renders last_error whenever it is set, so writing
        // it here would show an error banner on an active mirror.
        // The failed post's own error stays on its history row.
        ...(confirmedError || !mirrorError ? { lastError: mirrorError } : {}),
        // Spec 254: the streak rides the final stamp, always
        // written as a pair (see the updateMirror contract).
        consecutiveFailureCount: failureCount,
        lastFailureSignature: failureSignature,
        // last_checked_at means the last SUCCESSFUL check: a tick
        // whose feed fetch failed does not advance it, so the gap
        // rule above keeps seeing the missed checks. next_check_at
        // still advances every tick — the next check is scheduled
        // regardless. The resume flag clears only after a tick that
        // actually checked the feed; a feed failure leaves it for
        // the next tick.
        ...(feedFetched ? { lastCheckedAt: now.toISOString() } : {}),
        ...(isCatchUp && feedFetched ? { catchUpPending: false } : {}),
        // Spec 155: the Facebook detail rides the final stamp. A
        // publish failure sets it (or clears it when unmapped); a
        // clean check clears it; any other failure leaves the
        // stored detail untouched.
        ...(mirror.targetPlatform === 'facebook'
          ? fbStatusPatch !== undefined
            ? fbStatusPatch
            : !mirrorError
              ? { fbStatus: null, fbRateLimitedAt: null }
              : {}
          : {}),
        nextCheckAt,
      });
    } catch (err) {
      captureWorkerError(
        deps.env ?? {},
        err instanceof Error ? err : new Error(String(err)),
        { site: 'processMirrorCheck', kind: 'mirror_stamp_failed', mirrorId: mirror.id },
        deps.waitUntil
      );
      console.error(`[mirror-tick] mirror=${mirror.id} stamp failed:`, err);
    }
  }

  console.info(
    `[mirror-tick] mirror=${mirror.id} posted=${result.posted} skipped=${result.skipped} failed=${result.failed}`
  );
  return result;
}

/**
 * Pause store over the tikwmapi_key_pauses table for the worker's
 * Supabase client. Lookup/insert failures throw; the rotation
 * logs them loudly and continues with rotation unpersisted —
 * a missing table never crashes the feed call on its own.
 */
export function buildWorkerTikwmPauseStore(db: SupabaseLike): TikwmApiKeyPauseStore {
  return {
    getPausedUntil: async (fingerprint: string) => {
      const { data, error } = await db
        .from('tikwmapi_key_pauses')
        .select('paused_until')
        .eq('key_fingerprint', fingerprint)
        .maybeSingle();
      if (error) throw new InternalError(`Failed to read key pause: ${error.message}`);
      const value = (data as { paused_until?: unknown } | null)?.paused_until;
      if (typeof value !== 'string') return null;
      const date = new Date(value);
      return Number.isNaN(date.getTime()) ? null : date;
    },
    setPaused: async (fingerprint: string, pausedUntil: Date, reason: string) => {
      const { error } = await (
        db as unknown as {
          from: (table: string) => {
            upsert: (
              values: Record<string, unknown>,
              opts: { onConflict: string }
            ) => Promise<{ error: { message: string } | null }>;
          };
        }
      )
        .from('tikwmapi_key_pauses')
        .upsert(
          {
            key_fingerprint: fingerprint,
            paused_until: pausedUntil.toISOString(),
            reason,
            updated_at: new Date().toISOString(),
          },
          { onConflict: 'key_fingerprint' }
        );
      if (error) throw new InternalError(`Failed to persist key pause: ${error.message}`);
    },
  };
}

type SupabaseLike = {
  from: (table: string) => {
    select: (columns: string) => SupabaseQuery;
  };
};

type SupabaseQuery = {
  eq: (column: string, value: unknown) => SupabaseQuery;
  in: (column: string, values: unknown[]) => SupabaseQuery;
  order: (
    column: string,
    options?: { ascending?: boolean; nullsFirst?: boolean }
  ) => SupabaseQuery;
  limit: (count: number) => SupabaseQuery;
  range: (from: number, to: number) => SupabaseQuery;
  single: () => Promise<{ data: unknown; error: { message: string; code?: string } | null }>;
  maybeSingle: () => Promise<{ data: unknown; error: { message: string; code?: string } | null }>;
  then: <T>(
    onFulfilled: (value: { data: unknown; error: { message: string; code?: string } | null }) => T
  ) => Promise<T>;
} & Promise<{ data: unknown; error: { message: string; code?: string } | null }>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * Build function deps over a Supabase client (the worker's db) +
 * the token master key. The FB client is the worker's own
 * FacebookPublishClient (3-phase video_reels upload, bytes
 * streamed from the resolved no-watermark URL). Feed discovery
 * uses the PAID tikwmapi endpoint with the given keys (rotation
 * + DB-persisted pauses); an empty key list fails every feed
 * fetch loudly as a per-mirror error, never silently.
 */
/**
 * Full worker deps: per-mirror check deps (MirrorTickDeps) plus
 * the dispatcher/consumer deps. The old whole-list
 * `listMirrors` is gone on purpose: an unbounded select is
 * silently truncated at 1,000 rows, and a batch destinations
 * lookup over 10,000 mirrors would blow up the .in() lists —
 * both are replaced by paged due scans + single-mirror fetches.
 * The job transport is the mirror_check_jobs table: enqueue
 * via the enqueue_mirror_check_jobs RPC (idempotent — one live
 * job per mirror), claim via the claim_mirror_check_jobs RPC
 * (atomic, SKIP LOCKED). Both RPCs live in migration
 * 20261029230000_mirror_check_jobs.sql, which must be applied
 * before a worker build that consumes this queue deploys —
 * without the table and functions, mirror checks cannot run.
 */
export interface MirrorWorkerDeps extends MirrorTickDeps {
  /**
   * Due-mirror ids in due order (next_check_at ASC NULLS FIRST,
   * id ASC), paged MIRROR_DISPATCH_BATCH_SIZE at a time, stopping
   * at the first not-yet-due row or at `cap`. NULL next_check_at
   * counts as due (never checked); an unparseable stamp also
   * counts as due (fail toward checking). Nothing is mutated
   * during the scan, so offset paging cannot skip rows.
   */
  listDueMirrorIds: (now: Date, cap: number) => Promise<string[]>;
  /** Single mirror + its resolved target (first active row wins;
   *  targetFound false when the target row is gone, so the
   *  consumer errors loudly instead of silently skipping it).
   *  Null when the mirror row itself is gone (deleted). */
  fetchMirror: (mirrorId: string) => Promise<MirrorTickMirror | null>;
  /**
   * Insert jobs idempotently (one live job per mirror; a
   * re-dispatch inserts nothing for mirrors already queued).
   * Returns the number of newly inserted jobs. Throws on
   * transport/DB failure — the dispatcher leaves that chunk
   * due for the next run.
   */
  enqueueMirrorCheckJobs: (
    jobs: Array<{ mirrorId: string; availableAt: string }>
  ) => Promise<number>;
  /**
   * Atomically claim up to `limit` due jobs (available_at
   * reached, or stale processing jobs with attempts left).
   * Throws on transport/DB failure — the tick retries next
   * minute and no job is lost.
   */
  claimMirrorCheckJobs: (now: Date, limit: number) => Promise<MirrorCheckJob[]>;
  /** Delete a finished job (queue ack). Throws on failure —
   *  the job stays processing and is reclaimed when stale. */
  completeMirrorCheckJob: (jobId: string) => Promise<void>;
  /**
   * Record a job failure. Returns 'retried' (job back to
   * pending with backoff) or 'exhausted' (attempts used up:
   * job marked exhausted AND its mirror stamped error — the
   * database equivalent of the dead-letter queue). The mirror
   * stamp is best-effort: if it fails, the exhausted job row
   * itself still records the failure and the tick logs loudly.
   */
  failMirrorCheckJob: (
    job: MirrorCheckJob,
    error: string,
    now: Date
  ) => Promise<'retried' | 'exhausted'>;
}

export function buildMirrorTickDeps(
  db: SupabaseLike,
  masterKey: string,
  options?: {
    now?: Date;
    env?: PostHogEnv;
    waitUntil?: MirrorTickDeps['waitUntil'];
    tikwmApiKeys?: string[];
    /**
     * DataImpulse rotating proxy URL (Worker secret DATAIMPULSE_PROXY,
     * spec 150). Mirror resolve (free tikwm + Countik fallback) goes
     * through it, link only. Unset = resolveVideo throws loudly and
     * refuses to resolve direct — never a silent direct fallback.
     */
    resolveProxyUrl?: string | undefined;
  }
): MirrorWorkerDeps {
  const fbClient = new FacebookPublishClient();
  const tikwmPauseStore = buildWorkerTikwmPauseStore(db);
  const updateMirrorRow = async (
    mirrorId: string,
    patch: {
      status?: string;
      catchUpPending?: boolean;
      lastPostedSourceId?: string | null;
      lastPostedCreateTime?: number | null;
      lastCheckedAt?: string;
      nextCheckAt?: string;
      lastError?: string | null;
      fbStatus?: string | null;
      fbRateLimitedAt?: string | null;
      consecutiveFailureCount?: number;
      lastFailureSignature?: string | null;
    }
  ): Promise<void> => {
    const values: Record<string, unknown> = {};
    if (patch.status !== undefined) values.status = patch.status;
    if (patch.catchUpPending !== undefined) values.catch_up_pending = patch.catchUpPending;
    if (patch.lastPostedSourceId !== undefined) {
      values.last_posted_source_id = patch.lastPostedSourceId;
    }
    if (patch.lastPostedCreateTime !== undefined) {
      values.last_posted_create_time = patch.lastPostedCreateTime;
    }
    if (patch.lastCheckedAt !== undefined) values.last_checked_at = patch.lastCheckedAt;
    if (patch.nextCheckAt !== undefined) values.next_check_at = patch.nextCheckAt;
    if (patch.lastError !== undefined) values.last_error = patch.lastError;
    // Spec 155: the Facebook detail + its 3-day anchor. Null clears
    // the column; undefined leaves it untouched.
    if (patch.fbStatus !== undefined) values.fb_status = patch.fbStatus;
    if (patch.fbRateLimitedAt !== undefined) {
      values.fb_rate_limited_at = patch.fbRateLimitedAt;
    }
    // Spec 254: the consecutive-failure streak. The final stamp
    // always writes both together; undefined leaves both untouched.
    if (patch.consecutiveFailureCount !== undefined) {
      values.consecutive_failure_count = patch.consecutiveFailureCount;
    }
    if (patch.lastFailureSignature !== undefined) {
      values.last_failure_signature = patch.lastFailureSignature;
    }
    const { error } = await (db as unknown as {
      from: (table: string) => {
        update: (values: Record<string, unknown>) => {
          eq: (column: string, value: unknown) => Promise<{
            error: { message: string } | null;
          }>;
        };
      };
    })
      .from('mirrors')
      .update(values)
      .eq('id', mirrorId);
    if (error) throw new InternalError(`Failed to update mirror: ${error.message}`);
  };
  return {
    env: options?.env,
    now: options?.now,
    waitUntil: options?.waitUntil,
    // Entitlement gate (audit fix 2026-11-01; S2): the shared
    // workspaceCanPublishForDestination helper — one RPC call to
    // the can_publish_for function, the same check the ADU gate
    // and the claim RPCs use. A due scheduled downgrade activates
    // through the helper and un-pauses the mirror. Any lookup
    // failure fails closed (false). Called as a method on the
    // client object, never detached (supabase-js rpc reads
    // `this.rest` — see the enqueue RPC below).
    checkEntitlement: async (workspaceId: string, platform: string, destinationKey: string) =>
      workspaceCanPublishForDestination(
        db as unknown as SupabaseClient,
        workspaceId,
        platform,
        destinationKey,
        options?.now ?? new Date(),
        'mirror'
      ),
    listDueMirrorIds: async (now: Date, cap: number) => {
      const nowMs = now.getTime();
      const ids: string[] = [];
      let offset = 0;
      while (ids.length < cap) {
        const { data, error } = await db
          .from('mirrors')
          .select('id, next_check_at')
          .in('status', ['active', 'error'])
          .order('next_check_at', { ascending: true, nullsFirst: true })
          .order('id', { ascending: true })
          .range(offset, offset + MIRROR_DISPATCH_BATCH_SIZE - 1);
        if (error) throw new InternalError(`Failed to list due mirrors: ${error.message}`);
        const rows = ((data ?? []) as unknown[]).filter(isRecord) as Record<
          string,
          unknown
        >[];
        if (rows.length === 0) break;
        let stopped = false;
        for (const row of rows) {
          const stamp = row.next_check_at;
          // A stamp in the future ends the due prefix; NULL and
          // unparseable stamps count as due (see interface doc).
          if (typeof stamp === 'string' && !Number.isNaN(Date.parse(stamp))) {
            if (Date.parse(stamp) > nowMs) {
              stopped = true;
              break;
            }
          }
          if (typeof row.id === 'string') ids.push(row.id);
          if (ids.length >= cap) break;
        }
        if (stopped || rows.length < MIRROR_DISPATCH_BATCH_SIZE) break;
        offset += MIRROR_DISPATCH_BATCH_SIZE;
      }
      return ids;
    },
    fetchMirror: async (mirrorId: string) => {
      const { data, error } = await db
        .from('mirrors')
        .select(
          'id, workspace_id, source_platform, source_username, target_platform, target_external_id, status, catch_up_pending, last_checked_at, last_posted_source_id, last_posted_create_time, fb_status, fb_rate_limited_at, consecutive_failure_count, last_failure_signature'
        )
        .eq('id', mirrorId)
        .maybeSingle();
      if (error) throw new InternalError(`Failed to fetch mirror: ${error.message}`);
      if (!isRecord(data)) return null;
      const row = data as Record<string, unknown>;
      if (
        typeof row.id !== 'string' ||
        typeof row.workspace_id !== 'string' ||
        typeof row.source_platform !== 'string' ||
        typeof row.source_username !== 'string' ||
        typeof row.target_platform !== 'string' ||
        typeof row.target_external_id !== 'string'
      ) {
        return null;
      }
      // Mirrors carry no destination foreign key: resolve the
      // target at check time by (workspace, target platform,
      // target external id). First active row wins. Spec 174 3A:
      // the mirror section's copy only — a Schedule or Auto
      // Download row for the same page must never be the target.
      // A mirror with no mirror-section copy resolves to no
      // target (fail closed) instead of borrowing another
      // section's row.
      const { data: destData, error: destError } = await db
        .from('destinations')
        .select('encrypted_destination_token, status, metadata, updated_at')
        .eq('workspace_id', row.workspace_id)
        .eq('platform', row.target_platform)
        .eq('external_destination_id', row.target_external_id)
        .eq('section', 'mirror')
        .limit(10);
      if (destError) throw new InternalError(`Failed to list destinations: ${destError.message}`);
      const destRows = ((destData ?? []) as unknown[]).filter(isRecord) as Record<
        string,
        unknown
      >[];
      const dest =
        destRows.find((d) => d.status === 'active') ??
        (destRows.length > 0 ? destRows[0] : undefined);
      const token = dest?.encrypted_destination_token;
      // A missing Facebook page token stays missing, so its error
      // path is identical to before. Spec 237: the Instagram
      // account-token fallback was deleted with the Instagram
      // Auto Repost section.
      return {
        id: row.id,
        workspaceId: row.workspace_id,
        sourcePlatform: row.source_platform,
        sourceUsername: row.source_username,
        targetPlatform: row.target_platform,
        targetExternalId: row.target_external_id,
        targetFound: dest !== undefined,
        targetToken:
          typeof token === 'string' ? await decryptToken(token, masterKey) : null,
        status: typeof row.status === 'string' ? row.status : 'active',
        // Spec 155: the mirror's own Facebook detail + anchor, and
        // the target's status + rate-limit anchor (from its
        // metadata) for the error-skip rule. The mirrors columns
        // are required post-migration: the selects above list them
        // explicitly and fail loudly if the migration has not
        // landed — a missing column is an error, never a silent
        // null. A missing key on a returned row (a row read
        // through a path that does not select the columns) still
        // defaults to null below; no value is ever invented.
        fbStatus: typeof row.fb_status === 'string' ? row.fb_status : null,
        fbRateLimitedAt:
          typeof row.fb_rate_limited_at === 'string' ? row.fb_rate_limited_at : null,
        // Spec 254: the consecutive-failure streak. A missing key
        // (a row read through a path that does not select the
        // columns) defaults to no streak, exactly like fb_status
        // above; no value is ever invented.
        consecutiveFailureCount:
          typeof row.consecutive_failure_count === 'number'
            ? row.consecutive_failure_count
            : 0,
        lastFailureSignature:
          typeof row.last_failure_signature === 'string'
            ? row.last_failure_signature
            : null,
        targetStatus: dest !== undefined && typeof dest.status === 'string' ? dest.status : null,
        targetRateLimitedAt:
          dest !== undefined &&
          typeof dest.metadata === 'object' &&
          dest.metadata !== null &&
          typeof (dest.metadata as Record<string, unknown>).rate_limited_at === 'string'
            ? ((dest.metadata as Record<string, unknown>).rate_limited_at as string)
            : null,
        // SEND BACK B4: the target row's updated_at, the fallback
        // anchor for the error-skip rule when rate_limited_at is
        // missing or unparseable (see isFacebookTargetCheckable).
        targetUpdatedAt:
          dest !== undefined && typeof dest.updated_at === 'string' ? dest.updated_at : null,
        lastCheckedAt:
          typeof row.last_checked_at === 'string' ? row.last_checked_at : null,
        catchUpPending: row.catch_up_pending === true,
        lastPostedSourceId:
          typeof row.last_posted_source_id === 'string' ? row.last_posted_source_id : null,
        lastPostedCreateTime:
          typeof row.last_posted_create_time === 'number' ? row.last_posted_create_time : null,
      };
    },
    enqueueMirrorCheckJobs: async (jobs) => {
      // Call rpc as a method ON the client object, never detached:
      // supabase-js SupabaseClient.rpc reads `this.rest`, so a detached
      // call (`const rpc = db.rpc; rpc(...)`) throws `TypeError: Cannot
      // read properties of undefined (reading 'rest')` in production
      // while arrow-function mocks in tests keep passing. That exact
      // bug froze every mirror check (dispatch found the mirror due,
      // enqueue always threw, no job was ever created).
      const client = db as unknown as {
        rpc?: (
          fn: string,
          args: Record<string, unknown>
        ) => Promise<{
          data: unknown;
          error: { message: string } | null;
        }>;
      };
      if (typeof client.rpc !== 'function') {
        throw new InternalError('Mirror check job enqueue RPC is not configured');
      }
      const { data, error } = await client.rpc('enqueue_mirror_check_jobs', {
        p_jobs: jobs.map((job) => ({
          mirror_id: job.mirrorId,
          available_at: job.availableAt,
        })),
      });
      if (error) {
        throw new InternalError(`Failed to enqueue mirror check jobs: ${error.message}`);
      }
      if (typeof data !== 'number') {
        throw new InternalError(
          'enqueue_mirror_check_jobs returned a non-number payload'
        );
      }
      return data;
    },
    claimMirrorCheckJobs: async (now, limit) => {
      // Bound call, same trap as enqueue above: a detached rpc throws
      // `TypeError: Cannot read properties of undefined (reading
      // 'rest')` against the real supabase-js client.
      const client = db as unknown as {
        rpc?: (
          fn: string,
          args: Record<string, unknown>
        ) => Promise<{
          data: unknown;
          error: { message: string } | null;
        }>;
      };
      if (typeof client.rpc !== 'function') {
        throw new InternalError('Mirror check job claim RPC is not configured');
      }
      const { data, error } = await client.rpc('claim_mirror_check_jobs', {
        p_limit: limit,
        p_now: now.toISOString(),
        p_stale_after_seconds: MIRROR_JOB_STALE_AFTER_SECONDS,
      });
      if (error) {
        throw new InternalError(`Failed to claim mirror check jobs: ${error.message}`);
      }
      if (!Array.isArray(data)) {
        throw new InternalError('claim_mirror_check_jobs returned a non-array payload');
      }
      const jobs: MirrorCheckJob[] = [];
      for (const row of data) {
        if (
          isRecord(row) &&
          typeof row.id === 'string' &&
          typeof row.mirror_id === 'string' &&
          typeof row.attempts === 'number'
        ) {
          jobs.push({ id: row.id, mirrorId: row.mirror_id, attempts: row.attempts });
        }
      }
      return jobs;
    },
    completeMirrorCheckJob: async (jobId) => {
      const { error } = await (db as unknown as {
        from: (table: string) => {
          delete: () => {
            eq: (column: string, value: unknown) => Promise<{
              error: { message: string } | null;
            }>;
          };
        };
      })
        .from('mirror_check_jobs')
        .delete()
        .eq('id', jobId);
      if (error) {
        throw new InternalError(`Failed to complete mirror check job: ${error.message}`);
      }
    },
    failMirrorCheckJob: async (job, errorMessage, now) => {
      if (job.attempts >= MIRROR_JOB_MAX_ATTEMPTS) {
        const { error } = await (db as unknown as {
          from: (table: string) => {
            update: (values: Record<string, unknown>) => {
              eq: (column: string, value: unknown) => Promise<{
                error: { message: string } | null;
              }>;
            };
          };
        })
          .from('mirror_check_jobs')
          .update({ status: 'exhausted', error: errorMessage, updated_at: now.toISOString() })
          .eq('id', job.id);
        if (error) {
          throw new InternalError(`Failed to exhaust mirror check job: ${error.message}`);
        }
        // Best-effort mirror stamp: the exhausted row itself
        // records the failure even if this stamp fails.
        try {
          await updateMirrorRow(job.mirrorId, {
            status: 'error',
            lastError: errorMessage,
          });
        } catch (err) {
          console.error(
            `[mirror-job-tick] job=${job.id} mirror=${job.mirrorId} error stamp failed after exhaustion:`,
            err
          );
        }
        return 'exhausted';
      }
      const backoffSeconds =
        MIRROR_JOB_BACKOFF_BASE_SECONDS * 2 ** (job.attempts - 1);
      const availableAt = new Date(
        now.getTime() + backoffSeconds * 1000
      ).toISOString();
      const { error } = await (db as unknown as {
        from: (table: string) => {
          update: (values: Record<string, unknown>) => {
            eq: (column: string, value: unknown) => Promise<{
              error: { message: string } | null;
            }>;
          };
        };
      })
        .from('mirror_check_jobs')
        .update({
          status: 'pending',
          available_at: availableAt,
          error: errorMessage,
          updated_at: now.toISOString(),
        })
        .eq('id', job.id);
      if (error) {
        throw new InternalError(`Failed to retry mirror check job: ${error.message}`);
      }
      return 'retried';
    },
    listKnownSourceIds: async (mirrorId: string) => {
      const { data, error } = await db
        .from('mirror_posts')
        .select('source_post_id')
        .eq('mirror_id', mirrorId)
        .order('created_at', { ascending: false })
        .limit(200);
      if (error) throw new InternalError(`Failed to list known source posts: ${error.message}`);
      const ids = new Set<string>();
      for (const row of (data ?? []) as unknown[]) {
        if (isRecord(row) && typeof row.source_post_id === 'string') {
          ids.add(row.source_post_id);
        }
      }
      return ids;
    },
    claimPost: async (mirrorId: string, post: MirrorTickPostInput) => {
      const { data, error } = await (db as unknown as {
        from: (table: string) => {
          insert: (values: Record<string, unknown>) => {
            select: (columns: string) => {
              single: () => Promise<{
                data: unknown;
                error: { message: string; code?: string } | null;
              }>;
            };
          };
        };
      })
        .from('mirror_posts')
        .insert({
          mirror_id: mirrorId,
          source_post_id: post.sourcePostId,
          caption: post.caption,
          video_url: post.videoUrl,
          cover_url: post.coverUrl,
          source_created_at: post.sourceCreatedAt,
          status: post.status,
          published_post_id: post.publishedPostId ?? null,
          error: post.error ?? null,
        })
        .select('id')
        .single();
      if (error) {
        if (error.code === '23505') return null; // Claimed by an overlapping tick.
        throw new InternalError(`Failed to claim mirror post: ${error.message}`);
      }
      const id = (data as Record<string, unknown> | null)?.id;
      return typeof id === 'string' ? id : null;
    },
    updatePost: async (postId, patch) => {
      const { error } = await (db as unknown as {
        from: (table: string) => {
          update: (values: Record<string, unknown>) => {
            eq: (column: string, value: unknown) => Promise<{
              error: { message: string } | null;
            }>;
          };
        };
      })
        .from('mirror_posts')
        .update({
          status: patch.status,
          published_post_id: patch.publishedPostId ?? null,
          error: patch.error ?? null,
        })
        .eq('id', postId);
      if (error) throw new InternalError(`Failed to update mirror post: ${error.message}`);
    },
    updateMirror: updateMirrorRow,
    fetchFeed: (username: string) =>
      fetchTikwmApiUserPosts(username, {
        count: MIRROR_FEED_COUNT,
        apiKeys: options?.tikwmApiKeys ?? [],
        pauseStore: tikwmPauseStore,
      }),
    resolveVideo: async ({ username, videoId }) => {
      // Spec 150: resolve goes through the rotating proxy, link only.
      // Unset proxy = loud failure, never silent direct resolve (the
      // direct path is the exact throttle failure this proxy fixes).
      const proxyUrl = options?.resolveProxyUrl?.trim();
      if (!proxyUrl) {
        throw new InternalError(
          'Mirror resolve proxy is not configured (DATAIMPULSE_PROXY is unset); refusing to resolve directly.',
        );
      }
      return resolveTikwmVideo(`https://www.tiktok.com/@${username}/video/${videoId}`, {
        fetchFn: createProxyFetchFn({ proxyUrl }),
      });
    },
    publishReel: async (params) => {
      // Spec 237: mirrors are Facebook-only — the Instagram and
      // Threads publish branches were deleted with those sections.
      const result = await fbClient.publishReel({
        pageId: params.targetId,
        accessToken: params.targetToken,
        videoUrl: params.videoUrl,
        caption: params.caption,
        itemId: params.itemId,
      });
      return result.postId;
    },
  };
}

export interface MirrorDispatchDeps {
  listDueMirrorIds: (now: Date, cap: number) => Promise<string[]>;
  /**
   * Insert jobs idempotently; returns the newly inserted count.
   * A mirror already holding a live job is skipped, not
   * duplicated — so advancing every mirror in a successfully
   * inserted chunk is correct even when some were already queued.
   */
  enqueueMirrorCheckJobs: (
    jobs: Array<{ mirrorId: string; availableAt: string }>
  ) => Promise<number>;
  /** Advance a dispatched mirror's next check (dispatch time + 1h). */
  advanceMirrorCheck: (mirrorId: string, nextCheckAt: string) => Promise<void>;
  now?: Date;
}

export interface MirrorDispatchResult {
  /** Jobs inserted or already queued (their next check was advanced). */
  dispatched: number;
  /** Mirrors whose chunk insert failed (left due for the next run). */
  failed: number;
  /** Due mirrors found by the scan (capped at the per-run cap). */
  due: number;
}

/**
 * Dispatcher (MIRROR_DISPATCH_CRON, every 10 minutes): the ONLY
 * thing the cron does. It scans due mirrors, inserts one job
 * per mirror into the mirror_check_jobs table with a pacing
 * slot (available_at = dispatch time + index / 3 seconds, ~3
 * jobs/second), and advances each mirror's next_check_at to
 * dispatch time + 1h so it is not re-dispatched until its next
 * hourly slot. Jobs are inserted in 500-row chunks: a failed
 * chunk leaves its mirrors due (no advance, retried next run);
 * a failed advance after a successful insert is logged loudly
 * but the job still runs — the next run's re-insert is a
 * no-op for that mirror (one live job per mirror) and the
 * advance is retried then. Mirrors past the per-run cap simply
 * stay due for later runs.
 */
export async function runMirrorDispatch(
  deps: MirrorDispatchDeps
): Promise<MirrorDispatchResult> {
  const now = deps.now ?? new Date();
  const scanned = await deps.listDueMirrorIds(now, MIRROR_DISPATCH_PER_RUN_CAP);
  // Defense in depth: the per-run cap is a dispatcher invariant,
  // enforced here even if a scan implementation over-returns.
  const ids = scanned.slice(0, MIRROR_DISPATCH_PER_RUN_CAP);
  const nextCheckAt = new Date(now.getTime() + 60 * 60 * 1000).toISOString();
  let dispatched = 0;
  let failed = 0;
  for (let start = 0; start < ids.length; start += MIRROR_DISPATCH_BATCH_SIZE) {
    const chunk = ids.slice(start, start + MIRROR_DISPATCH_BATCH_SIZE);
    const jobs = chunk.map((mirrorId, j) => ({
      mirrorId,
      availableAt: new Date(
        now.getTime() +
          Math.floor((start + j) / MIRROR_DISPATCH_JOBS_PER_SECOND) * 1000
      ).toISOString(),
    }));
    let inserted: number;
    try {
      inserted = await deps.enqueueMirrorCheckJobs(jobs);
    } catch (err) {
      failed += chunk.length;
      console.error(
        `[mirror-dispatch] chunk of ${chunk.length} jobs failed to enqueue; leaving due:`,
        err
      );
      continue;
    }
    for (const job of jobs) {
      try {
        await deps.advanceMirrorCheck(job.mirrorId, nextCheckAt);
      } catch (err) {
        // The job is already queued: log loudly, do not fail
        // the run — the job still runs, and its final stamp
        // sets the next check. A later re-dispatch (next_check_at
        // unadvanced) inserts nothing new for this mirror and
        // retries the advance.
        console.error(
          `[mirror-dispatch] mirror=${job.mirrorId} next_check_at advance failed after enqueue:`,
          err
        );
      }
      dispatched += 1;
    }
    console.info(
      `[mirror-dispatch] chunk inserted=${inserted} of ${jobs.length}`
    );
  }
  console.info(
    `[mirror-dispatch] due=${scanned.length} dispatched=${dispatched} failed=${failed}`
  );
  return { dispatched, failed, due: scanned.length };
}

export interface MirrorJobTickDeps {
  check: MirrorTickDeps;
  /** Atomically claimed jobs for this tick (see claim RPC). */
  claimJobs: (now: Date, limit: number) => Promise<MirrorCheckJob[]>;
  /** Fresh single-mirror fetch; throws on transport/DB failure
   *  so the job retries with backoff (see failJob). */
  fetchMirror: (mirrorId: string) => Promise<MirrorTickMirror | null>;
  /** Delete a finished job (queue ack). */
  completeJob: (jobId: string) => Promise<void>;
  /** Retry with backoff, or exhaust + stamp the mirror error. */
  failJob: (
    job: MirrorCheckJob,
    error: string,
    now: Date
  ) => Promise<'retried' | 'exhausted'>;
  now?: Date;
}

export interface MirrorJobTickResult {
  claimed: number;
  completed: number;
  retried: number;
  exhausted: number;
  /** Jobs left processing because their completion write failed
   *  (reclaimed when stale — never lost, never double-run). */
  stuck: number;
}

type MirrorJobOutcome = 'completed' | 'retried' | 'exhausted' | 'stuck';

/**
 * Minute-tick job consumer: the database queue's consumer.
 * Claims up to MIRROR_JOB_CLAIM_PER_TICK due jobs and runs one
 * mirror check per job, in MIRROR_JOB_CONCURRENCY-sized chunks
 * (Promise.allSettled per chunk — a failure in one job never
 * blocks the others in its chunk). A mirror deleted since
 * dispatch, or paused since dispatch, completes its job
 * without work. A fetchMirror failure retries the job with
 * backoff (or exhausts it, stamping the mirror error, when
 * attempts are used up). Per-mirror business failures are
 * stamped inside processMirrorCheck and complete the job
 * normally. A completion-write failure leaves the job
 * processing — it is reclaimed when stale, never lost and
 * never double-run (the claim guard dedupes any overlap).
 * A claim failure aborts the tick with zeros: nothing is
 * lost, the next minute retries.
 */
export async function runMirrorJobTick(
  deps: MirrorJobTickDeps
): Promise<MirrorJobTickResult> {
  const now = deps.now ?? new Date();
  let claimed: MirrorCheckJob[];
  try {
    claimed = await deps.claimJobs(now, MIRROR_JOB_CLAIM_PER_TICK);
  } catch (err) {
    console.error('[mirror-job-tick] claim failed; retrying next minute:', err);
    return { claimed: 0, completed: 0, retried: 0, exhausted: 0, stuck: 0 };
  }
  const result: MirrorJobTickResult = {
    claimed: claimed.length,
    completed: 0,
    retried: 0,
    exhausted: 0,
    stuck: 0,
  };
  const processJob = async (job: MirrorCheckJob): Promise<MirrorJobOutcome> => {
    let mirror: MirrorTickMirror | null;
    try {
      mirror = await deps.fetchMirror(job.mirrorId);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      try {
        return await deps.failJob(job, message, now);
      } catch (failErr) {
        console.error(
          `[mirror-job-tick] job=${job.id} fail write failed; leaving processing for stale reclaim:`,
          failErr
        );
        return 'stuck';
      }
    }
    if (!mirror) {
      // Deleted since dispatch: complete, nothing to do.
      return complete(job);
    }
    if (mirror.status !== 'active' && mirror.status !== 'error') {
      // Paused (or otherwise held) since dispatch: complete, skip.
      return complete(job);
    }
    await processMirrorCheck(deps.check, mirror);
    return complete(job);
  };
  const complete = async (job: MirrorCheckJob): Promise<MirrorJobOutcome> => {
    try {
      await deps.completeJob(job.id);
      return 'completed';
    } catch (err) {
      console.error(
        `[mirror-job-tick] job=${job.id} completion write failed; leaving processing for stale reclaim:`,
        err
      );
      return 'stuck';
    }
  };
  for (let start = 0; start < claimed.length; start += MIRROR_JOB_CONCURRENCY) {
    const chunk = claimed.slice(start, start + MIRROR_JOB_CONCURRENCY);
    const outcomes = await Promise.allSettled(chunk.map(processJob));
    for (const outcome of outcomes) {
      // processJob never rejects (every await is guarded), but
      // count a rejection as stuck rather than crashing the tick.
      const value: MirrorJobOutcome =
        outcome.status === 'fulfilled' ? outcome.value : 'stuck';
      result[value] += 1;
    }
  }
  console.info(
    `[mirror-job-tick] claimed=${result.claimed} completed=${result.completed} retried=${result.retried} exhausted=${result.exhausted} stuck=${result.stuck}`
  );
  return result;
}
