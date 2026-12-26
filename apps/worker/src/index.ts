import { createClient } from '@supabase/supabase-js';
import { InternalError, parseTikwmApiKeys, type PublisherRegistry } from '@fbuploadpro/contracts';
import {
  isRecoveryTick,
  runClaimTick,
  type ClaimerDbClient,
  type ClaimerQueues,
  type PublishQueueMessage,
} from './claimer.js';
import {
  decidePollTick,
  markPollFullTick,
  summariseTickActivity,
} from './poll-gate.js';
import { runSlotClaimTick } from './slot-claim.js';
import { runPublishNowClaimTick } from './publish-now-claim.js';
import {
  buildMirrorTickDeps,
  MIRROR_DISPATCH_CRON,
  runMirrorDispatch,
  runMirrorJobTick,
} from './mirror-tick.js';
import { runAduTick } from './adu-tick.js';
import { runDowngradeActivationTick } from './downgrade-tick.js';
import { handleQueueBatch, type ConsumerDbClient } from './consumers.js';
import {
  isTokenEncryptionKeyWellFormed,
  recordHeartbeat,
  WORKER_HEARTBEAT_NAME,
} from './heartbeat.js';
import { createWorkerPublisherRegistry } from './registry.js';
import {
  runRetentionCleanup,
  RETENTION_CRON,
  type RetentionDbClient,
} from './retention.js';
import { INSIGHTS_FOLLOWERS_CRON } from './insights-followers-tick.js';
import {
  InsightsChunkMessageSchema,
  markInsightsRunFailed,
  startInsightsRun,
  type InsightsChunkMessage,
} from './insights-run-chunks.js';
import {
  InsightsAccountsRefreshMessageSchema,
  type InsightsAccountsRefreshMessage,
} from './insights-accounts-refresh.js';
import {
  runRefreshCycle,
  TOKEN_REFRESH_CRON,
  type RefreshDbClient,
} from './refresh.js';
import {
  runSectionCheck,
  SECTION_CHECK_CRON,
  type SectionCheckDbClient,
} from './section-check.js';
import { captureWorkerError, captureWorkerEvent } from './analytics.js';
import { resolveWorkerMasterKey } from './master-key.js';
import { verifyBearerToken } from './manual-run-auth.js';
import { runFacebookSessionCheckBackfill } from './account-session-check.js';

/** Spec 361: one backfill run at a time per isolate. */
let sessionCheckBackfillInFlight = false;

/**
 * Derive a `waitUntil` callback from an ExecutionContext (spec 139).
 * Returns undefined when no usable ctx is present (tests, direct calls)
 * — `captureWorkerError` is a safe no-op without it, it just cannot
 * extend the isolate's lifetime.
 */
export function waitUntilFromCtx(
  ctx?: ExecutionContext | null
): ((promise: Promise<unknown>) => void) | undefined {
  if (!ctx || typeof ctx.waitUntil !== 'function') return undefined;
  return (promise: Promise<unknown>) => {
    ctx.waitUntil(promise);
  };
}

export { recordHeartbeat, WORKER_HEARTBEAT_NAME } from './heartbeat.js';
export {
  runClaimTick,
  runRecoverySweep,
  isRecoveryTick,
  CLAIM_ROUND_LIMIT,
  MAX_CLAIM_ROUNDS_PER_PLATFORM_LANE_PER_TICK,
} from './claimer.js';
export {
  handlePublishBatch,
  handleDlqBatch,
  handleQueueBatch,
  mapPublishOutcomeToSettleArgs,
  buildDlqSettleArgs,
} from './consumers.js';
export { createWorkerPublisherRegistry } from './registry.js';
export {
  runRefreshCycle,
  TOKEN_REFRESH_CRON,
  CLAIM_TICK_CRON,
  REFRESH_LEASE_TTL_MS,
  REFRESH_BACKLOG_EVENT,
} from './refresh.js';
export { runRetentionCleanup, RETENTION_CRON } from './retention.js';
export {
  runSectionCheck,
  SECTION_CHECK_CRON,
} from './section-check.js';
export type { SectionCheckDbClient, SectionCheckResult } from './section-check.js';
export { INSIGHTS_FOLLOWERS_CRON } from './insights-followers-tick.js';
export type { RetentionRunResult, RetentionDbClient } from './retention.js';
export type { RefreshCycleResult, RefreshDbClient } from './refresh.js';

export interface Env {
  ENVIRONMENT?: string;
  /**
   * Test-only seam: integration tests inject a mock DB handle here.
   * Never set in production. Never derived from request input.
   */
  __TEST_DB__?: unknown;
  POSTHOG_KEY?: string;
  POSTHOG_HOST?: string;
  /**
   * Paid tikwmapi keys for TikTok mirror feed discovery
   * (comma-separated list, plus singular fallback — see
   * contracts parseTikwmApiKeys). Worker secret, set via
   * wrangler secret; never committed. Empty = every mirror
   * feed fetch fails loudly as a per-mirror error.
   */
  TIKWMAPI_KEYS?: string;
  TIKWMAPI_KEY?: string;
  /**
   * DataImpulse rotating proxy URL for mirror resolve (spec 150).
   * Worker secret, set via GitHub Secrets. Unset = every mirror
   * resolve fails loudly; resolve never falls back to direct fetch.
   */
  DATAIMPULSE_PROXY?: string;
  /** Post for Me API key (specs 125/126) — provider-managed YouTube/TikTok. Worker env only, via GitHub Secrets. */
  POST_FOR_ME_API_KEY?: string;
  /** X global-app client ID (spec 127, D7) — GitHub Secrets → worker env only, never the database. */
  X_CLIENT_ID?: string;
  /** X global-app client secret (spec 127, D7) — GitHub Secrets → worker env only, never the database. */
  X_CLIENT_SECRET?: string;
  TOKEN_ENCRYPTION_KEY?: string;
  /**
   * Spec 163 — bearer token for the manual insights-followers run
   * (`POST /admin/insights-followers/run`). Worker secret, set via
   * GitHub Secrets (Doppler `prd` → sync); never committed. Unset =
   * the endpoint 401s every call (fail closed).
   */
  INSIGHTS_MANUAL_RUN_TOKEN?: string;
  /** Retention cleanup kill-switch (spec 139 residue): 'true'/'1' skips the daily run. Unset = enabled. */
  RETENTION_DISABLED?: string;
  /** Retention cleanup dry-run (spec 139 residue): 'true'/'1' counts what would be deleted, deletes nothing. */
  RETENTION_DRY_RUN?: string;
  SUPABASE_URL?: string;
  NEXT_PUBLIC_SUPABASE_URL?: string;
  SUPABASE_SERVICE_ROLE_KEY?: string;
  /** Producer binding for the publish-fast lane queue (spec 121). */
  PUBLISH_FAST_QUEUE?: Queue<PublishQueueMessage>;
  /** Producer binding for the publish-heavy lane queue (spec 121). */
  PUBLISH_HEAVY_QUEUE?: Queue<PublishQueueMessage>;
  /**
   * Producer binding for the insights-cycle queue (spec 240): one
   * message per 200-row offset page of the follower scan, plus one
   * accounts-refresh message per run (spec 295).
   */
  INSIGHTS_CYCLE_QUEUE?: Queue<InsightsChunkMessage | InsightsAccountsRefreshMessage>;
  /** Comma-separated extra origins allowed by CORS (see getAllowedOrigin). */
  CORS_ALLOWED_ORIGINS?: string;
}

export interface ScheduledOptions {
  db?: ClaimerDbClient & ConsumerDbClient;
  registry?: PublisherRegistry;
  queues?: ClaimerQueues;
  now?: Date;
  /** Test seam: overrides the waitUntil derived from the ExecutionContext. */
  waitUntil?: (promise: Promise<unknown>) => void;
}

export interface QueueOptions {
  db?: ConsumerDbClient & ClaimerDbClient;
  registry?: PublisherRegistry;
}

/**
 * Spec 246 — per-call timeout for every worker DB request. On
 * 2026-11-24 Supabase's Data API (PostgREST) hung on every table query
 * for 2+ hours while direct Postgres stayed healthy, and this client
 * had no timeout — so each per-minute tick hung on its first DB call
 * and died silently (the fail-open poll gate never triggers on a hang,
 * because a hang is not a failure). 15s is far above any healthy
 * PostgREST call (sub-second, occasionally a few seconds under load)
 * and far below the 60s tick cadence and the 5-hour cron window, so
 * a wedged API fails fast inside one tick instead of freezing it. A
 * timed-out call throws, which is exactly what the existing machinery
 * needs: the poll gate fails open, per-pair/per-sub-tick catches
 * capture loudly, and the heartbeat/state writes fail fast instead of
 * hanging.
 *
 * The timeout uses the PostgREST client's own supported `db.timeout`
 * option (supabase-js forwards it to PostgrestClient), NOT a
 * hand-rolled `global.fetch` wrapper — that matters: postgrest-js
 * 2.118 retries GETs on fetch rejection unless it can tell the failure
 * was an abort, and it only recognises `AbortError` (or `TimeoutError`
 * with `request.signal.aborted`). A hand-rolled `AbortSignal.timeout`
 * wrapper rejects with `TimeoutError` while postgrest-js never sets a
 * request signal, so the abort would be retried 3x with backoff
 * (~67s for a hung GET) instead of failing fast — proven by the
 * failing SELECT tests on the first implementation. The library's own
 * timeout aborts via AbortController, which rejects with `AbortError`,
 * so no retry happens.
 */
export const WORKER_DB_FETCH_TIMEOUT_MS = 15_000;

export function initWorkerDb(env: Env, optionsDb?: unknown): any {
  if (optionsDb) return optionsDb;
  const supabaseUrl = env.SUPABASE_URL || env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseKey = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !supabaseKey || env.ENVIRONMENT === 'test') {
    return null;
  }
  return createClient(supabaseUrl, supabaseKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    db: { timeout: WORKER_DB_FETCH_TIMEOUT_MS },
  }) as any;
}

function queuesFromEnv(env: Env, overrides?: ClaimerQueues): ClaimerQueues {
  return {
    fast: overrides?.fast ?? (env.PUBLISH_FAST_QUEUE as ClaimerQueues['fast']),
    heavy: overrides?.heavy ?? (env.PUBLISH_HEAVY_QUEUE as ClaimerQueues['heavy']),
  };
}

/**
 * Scheduled handler: heartbeat first on EVERY tick — including the
 * skip paths — then branch on `controller.cron`: the refresh cron runs
 * the token-refresh cycle (refresh.ts), anything else runs the claimer
 * (claim rounds that only claim and enqueue; the tick never publishes,
 * consumers do the publishing).
 */
export async function handleScheduled(
  controller: ScheduledController,
  env: Env,
  ctx?: ExecutionContext,
  options?: ScheduledOptions
): Promise<void> {
  const waitUntil = options?.waitUntil ?? waitUntilFromCtx(ctx);
  const db = initWorkerDb(env, options?.db);
  const masterKey = env.TOKEN_ENCRYPTION_KEY;

  if (!masterKey) {
    console.warn('[Scheduled] TOKEN_ENCRYPTION_KEY is not configured; skipping cycle');
    await recordHeartbeat(db, {
      success: false,
      skipReason: 'missing_token_encryption_key',
    });
    return;
  }

  if (!db) {
    console.warn('[Scheduled] Database client is not configured; skipping cycle');
    await recordHeartbeat(null, { success: false, skipReason: 'db_unconfigured' });
    return;
  }

  const registry = options?.registry ?? createWorkerPublisherRegistry(env);

  // Cron routing (spec 121 Scope 9): the refresh cron runs ONLY the
  // token-refresh cycle; every other cron (the `* * * * *` claim tick)
  // runs the claimer exactly as before. The refresh cycle deliberately
  // writes no heartbeat row: the heartbeat is claimer-owned and a full
  // write from here would zero the claimer's claimed/settled counters
  // and stamp a false claim success. Refresh reports through its own
  // structured counter log line + PostHog captures (see refresh.ts);
  // the shared skip-path heartbeats above still fire for both crons.
  if (controller.cron === TOKEN_REFRESH_CRON) {
    try {
      await runRefreshCycle(
        db as unknown as RefreshDbClient,
        registry,
        env,
        options?.now ?? new Date(controller.scheduledTime)
      );
    } catch (err) {
      console.error('[Scheduled] token refresh cycle failed:', err);
      captureWorkerError(
        env,
        err,
        { site: 'handleScheduled', kind: 'refresh_cycle_failed' },
        waitUntil
      );
      throw err;
    }
    return;
  }

  // Retention cron (spec 139 residue): the daily 30-day history cleanup
  // runs ONLY the retention job (retention.ts). Like the refresh cycle
  // it writes no heartbeat row of its own — the heartbeat is
  // claimer-owned — and reports through its structured counter log line
  // + PostHog captures.
  if (controller.cron === RETENTION_CRON) {
    try {
      await runRetentionCleanup(
        db as unknown as RetentionDbClient,
        env,
        options?.now ?? new Date(controller.scheduledTime)
      );
    } catch (err) {
      console.error('[Scheduled] retention cleanup failed:', err);
      captureWorkerError(
        env,
        err,
        { site: 'handleScheduled', kind: 'retention_cleanup_failed' },
        waitUntil
      );
      throw err;
    }
    return;
  }

  // Insights-followers cron (spec 162, spec 240): the daily follower
  // refresh (03:00 PKT) enqueues the cycle as chunked queue messages
  // and returns — the cycle itself runs as one consumer invocation
  // per 200-row offset page, so the cron window never
  // bounds the full scan. The run record is the in-flight guard
  // (shared with the manual endpoint, on every isolate): a cron
  // firing while a run is live skips with a log line. An enqueue
  // failure marks the run failed and is captured + rethrown like
  // the other dedicated crons, so a broken start never reports a
  // silent skip.
  if (controller.cron === INSIGHTS_FOLLOWERS_CRON) {
    const cronNow = options?.now ?? new Date(controller.scheduledTime);
    let runId: string | null = null;
    try {
      const started = await startInsightsRun(
        db as unknown as Parameters<typeof startInsightsRun>[0],
        'cron',
        cronNow
      );
      if (!started) {
        console.warn(
          '[Scheduled] insights followers run already in flight; skipping scheduled run'
        );
        return;
      }
      runId = started.runId;
      if (started.chunks.length > 0) {
        const queue = env.INSIGHTS_CYCLE_QUEUE;
        if (!queue) {
          throw new InternalError('INSIGHTS_CYCLE_QUEUE binding is not configured');
        }
        // Spec 295: the accounts-refresh message rides the same
        // batch as the chunks — one per run, never a chunk, never
        // part of run finishing.
        const messages = [
          ...started.chunks.map((chunk) => InsightsChunkMessageSchema.parse(chunk)),
          InsightsAccountsRefreshMessageSchema.parse({ runId: started.runId }),
        ];
        await queue.sendBatch(messages.map((body) => ({ body })));
      }
    } catch (err) {
      if (runId) {
        try {
          await markInsightsRunFailed(
            db as unknown as Parameters<typeof markInsightsRunFailed>[0],
            runId,
            cronNow
          );
        } catch (markErr) {
          console.error(
            '[Scheduled] insights followers run mark-failed failed after enqueue error:',
            markErr
          );
        }
      }
      console.error('[Scheduled] insights followers cycle failed:', err);
      captureWorkerError(
        env,
        err,
        { site: 'handleScheduled', kind: 'insights_followers_cycle_failed' },
        waitUntil
      );
      throw err;
    }
    return;
  }

  // Mirror dispatcher cron (TikTok mirrors, scaled): every 10
  // minutes the dispatcher runs ONLY the dispatch job (same
  // pattern as retention) — it scans due mirrors and inserts
  // one mirror-check job per mirror into the mirror_check_jobs
  // database queue. The actual checks run in the every-minute
  // tick below (the queue consumer), never in the cron itself,
  // so one slow mirror cannot hold up the others. A
  // dispatch-level failure (scan query, enqueue RPC) is
  // captured here and rethrown like the refresh cycle;
  // per-mirror failures live in the job consumer.
  if (controller.cron === MIRROR_DISPATCH_CRON) {
    try {
      const tickDeps = buildMirrorTickDeps(db, masterKey, {
        now: options?.now ?? new Date(controller.scheduledTime),
        env,
        waitUntil,
        tikwmApiKeys: parseTikwmApiKeys(env.TIKWMAPI_KEYS, env.TIKWMAPI_KEY),
        resolveProxyUrl: env.DATAIMPULSE_PROXY,
      });
      await runMirrorDispatch({
        listDueMirrorIds: tickDeps.listDueMirrorIds,
        enqueueMirrorCheckJobs: tickDeps.enqueueMirrorCheckJobs,
        advanceMirrorCheck: (mirrorId, nextCheckAt) =>
          tickDeps.updateMirror(mirrorId, { nextCheckAt }),
        now: options?.now ?? new Date(controller.scheduledTime),
      });
    } catch (err) {
      console.error('[Scheduled] mirror dispatch failed:', err);
      captureWorkerError(
        env,
        err,
        { site: 'handleScheduled', kind: 'mirror_dispatch_failed' },
        waitUntil
      );
      throw err;
    }
    return;
  }

  // Daily section check (spec 174 Phase 3B): the read-only audit
  // that flags destination rows with no section label and children
  // sitting on the wrong section's row. It runs ONLY this job and
  // writes no heartbeat row of its own — like retention and
  // insights it reports through its structured counter log line.
  // A dirty result is NOT a failure: the run succeeded, the data
  // is dirty, so it logs loudly + captures an operational event
  // (the alert channel the worker already uses) and returns
  // normally. A clean run logs one line and stays silent. A
  // query failure IS a failure: captured and rethrown like the
  // other dedicated crons, so a broken check never reports a
  // silent clean. No auto-repair — the check reports; a human
  // fixes (Phase 4 backfills the stragglers).
  if (controller.cron === SECTION_CHECK_CRON) {
    try {
      const result = await runSectionCheck(
        db as unknown as SectionCheckDbClient,
        options?.now ?? new Date(controller.scheduledTime)
      );
      console.info(
        `[Scheduled] section check: dirty=${result.dirty} ` +
          `unsectioned=${result.unsectionedDestinations} ` +
          `slots=${result.slotsOnWrongSection} ` +
          `queueItems=${result.queueItemsOnWrongSection} ` +
          `aduConfigs=${result.aduConfigsOnWrongSection} ` +
          `slotClaims=${result.slotClaimsOnWrongSection}`
      );
      if (result.dirty) {
        console.error(
          '[Scheduled] section check DIRTY: unlabelled destinations or children on the wrong section exist — see counts above'
        );
        captureWorkerEvent(
          env,
          'section_check_dirty',
          {
            unsectionedDestinations: result.unsectionedDestinations,
            slotsOnWrongSection: result.slotsOnWrongSection,
            queueItemsOnWrongSection: result.queueItemsOnWrongSection,
            aduConfigsOnWrongSection: result.aduConfigsOnWrongSection,
            slotClaimsOnWrongSection: result.slotClaimsOnWrongSection,
          },
          waitUntil
        );
      }
    } catch (err) {
      console.error('[Scheduled] section check failed:', err);
      captureWorkerError(
        env,
        err,
        { site: 'handleScheduled', kind: 'section_check_failed' },
        waitUntil
      );
      throw err;
    }
    return;
  }

  // Spec 212 — idle backoff gate: the per-minute cron still fires
  // every minute, but while the system is idle the expensive sub-tick
  // block below runs only when the backoff interval has elapsed (60s →
  // 120s → 240s hard cap), on recovery minutes, or when no gate state
  // exists yet. A skipped tick still writes the per-minute heartbeat
  // (the health tier flags a worker dead after 180s without one), and
  // a gate read failure runs the full tick — fail-open, never silent.
  const gateNow = options?.now ?? new Date(controller.scheduledTime);
  const pollGate = await decidePollTick(db, gateNow, isRecoveryTick(gateNow));
  if (!pollGate.run) {
    console.info(
      `[poll-gate] idle skip reason=${pollGate.reason} nextFullTickInSeconds=${pollGate.nextFullTickInSeconds}`
    );
    await recordHeartbeat(db, {
      success: true,
      claimed: 0,
      enqueuedFast: 0,
      enqueuedHeavy: 0,
    });
    return;
  }

  // First sub-tick failure across the downgrade-activation,
  // publish-now, slot, mirror-job, and ADU ticks below. It never
  // fails the tick itself, but it DOES fail the tick's heartbeat
  // (see the heartbeat write at the end).
  let firstSubTickFailure:
    | 'downgrade_tick_failed'
    | 'publish_now_claim_tick_failed'
    | 'slot_claim_tick_failed'
    | 'mirror_job_tick_failed'
    | 'adu_tick_failed'
    | null = null;

  // Spec 212 — per-sub-tick results, captured for the poll-gate
  // activity signal (whether this full tick found work). Null when the
  // sub-tick failed before returning.
  let downgradeResult: Awaited<
    ReturnType<typeof runDowngradeActivationTick>
  > | null = null;
  let publishNowResult: Awaited<
    ReturnType<typeof runPublishNowClaimTick>
  > | null = null;
  let slotResult: Awaited<ReturnType<typeof runSlotClaimTick>> | null = null;
  let mirrorJobResult: Awaited<ReturnType<typeof runMirrorJobTick>> | null =
    null;
  let aduResult: Awaited<ReturnType<typeof runAduTick>> | null = null;

  try {
    const result = await runClaimTick({
      db,
      registry,
      queues: queuesFromEnv(env, options?.queues),
      env,
      now: options?.now ?? new Date(controller.scheduledTime),
      waitUntil,
    });

    // Scheduled-downgrade activation (plan-check C3): due
    // schedules activate here, on the every-minute tick, so a
    // publishing plan no longer waits for a read or an ADU job
    // for its owner. First among the sub-ticks, immediately after
    // the claim tick, so the ADU and mirror-job gates in this
    // same invocation see a just-activated period at once.
    // Isolated like the rest: a scan failure never fails the tick
    // itself — due schedules simply retry next minute — but it
    // DOES fail the tick's heartbeat (below).
    try {
      downgradeResult = await runDowngradeActivationTick({
        db: db as unknown as Parameters<typeof runDowngradeActivationTick>[0]['db'],
        now: options?.now ?? new Date(controller.scheduledTime),
      });
    } catch (downgradeErr) {
      captureWorkerError(
        env,
        downgradeErr,
        { site: 'handleScheduled', kind: 'downgrade_tick_failed' },
        waitUntil
      );
      console.error('[handleScheduled] downgrade activation tick failed; continuing:', downgradeErr);
      firstSubTickFailure ??= 'downgrade_tick_failed';
    }

    // Publish-now immediate claims (Facebook): marked rows go out
    // extra, on top of scheduled posts — claimed here, BEFORE the
    // slot tick below, so a marked row is already publishing by the
    // time slots are considered (and the slot claim excludes marked
    // rows outright). Isolated like the slot claim: a failure here
    // never fails the tick itself — marked rows simply wait for the
    // next minute. It DOES fail the tick's heartbeat (below).
    try {
      publishNowResult = await runPublishNowClaimTick({
        db,
        queues: queuesFromEnv(env, options?.queues),
        env,
        waitUntil,
      });
    } catch (publishNowErr) {
      captureWorkerError(
        env,
        publishNowErr,
        { site: 'handleScheduled', kind: 'publish_now_claim_tick_failed' },
        waitUntil
      );
      console.error('[handleScheduled] publish-now claim tick failed; continuing:', publishNowErr);
      firstSubTickFailure ??= 'publish_now_claim_tick_failed';
    }

    // Publisher-driven posting times (Facebook): due-slot claims run
    // on the same tick, isolated from the due-based claim above.
    // Per-slot failures are captured inside runSlotClaimTick; a
    // tick-level failure (list RPC, missing queue binding) is
    // captured here and must not fail the tick — slot claims simply
    // retry next tick (a slot whose window has passed by then is
    // lost, exactly like a publisher outage). It DOES fail the
    // tick's heartbeat (see firstSubTickFailure below): a tick whose
    // slot claim failed is not a successful tick, and the health
    // tier must not report it as one.
    try {
      slotResult = await runSlotClaimTick({
        db,
        queues: queuesFromEnv(env, options?.queues),
        env,
        now: options?.now ?? new Date(controller.scheduledTime),
        waitUntil,
      });
    } catch (slotErr) {
      captureWorkerError(
        env,
        slotErr,
        { site: 'handleScheduled', kind: 'slot_claim_tick_failed' },
        waitUntil
      );
      console.error('[handleScheduled] slot claim tick failed; continuing:', slotErr);
      firstSubTickFailure ??= 'slot_claim_tick_failed';
    }

    // Mirror-check jobs (TikTok mirrors, database queue): the
    // every-minute tick is the consumer — it claims due jobs
    // from mirror_check_jobs and runs one mirror check per job.
    // Isolated like the slot claim: a failure here never breaks
    // the claimer, the slot claim, or the tick itself —
    // unclaimed jobs simply wait for the next minute, and the
    // job tick itself never throws (see runMirrorJobTick). A
    // failure here DOES fail the tick's heartbeat (below).
    try {
      const tickDeps = buildMirrorTickDeps(db, masterKey, {
        env,
        waitUntil,
        tikwmApiKeys: parseTikwmApiKeys(env.TIKWMAPI_KEYS, env.TIKWMAPI_KEY),
        resolveProxyUrl: env.DATAIMPULSE_PROXY,
      });
      mirrorJobResult = await runMirrorJobTick({
        check: tickDeps,
        claimJobs: tickDeps.claimMirrorCheckJobs,
        fetchMirror: tickDeps.fetchMirror,
        completeJob: tickDeps.completeMirrorCheckJob,
        failJob: tickDeps.failMirrorCheckJob,
        now: options?.now ?? new Date(controller.scheduledTime),
      });
    } catch (jobErr) {
      captureWorkerError(
        env,
        jobErr,
        { site: 'handleScheduled', kind: 'mirror_job_tick_failed' },
        waitUntil
      );
      console.error('[handleScheduled] mirror job tick failed; continuing:', jobErr);
      firstSubTickFailure ??= 'mirror_job_tick_failed';
    }

    // ADU tick: schedule intake + reel publish, isolated like slot
    // claims. A missing ADU migration returns skipped (never throws),
    // and any other failure is captured and never fails the claim
    // tick itself — ADU jobs simply retry next minute. A failure
    // here DOES fail the tick's heartbeat (below).
    try {
      aduResult = await runAduTick({
        db: db as unknown as Parameters<typeof runAduTick>[0]['db'],
        registry,
        masterKey,
        now: options?.now ?? new Date(controller.scheduledTime),
      });
    } catch (aduErr) {
      captureWorkerError(
        env,
        aduErr,
        { site: 'handleScheduled', kind: 'adu_tick_failed' },
        waitUntil
      );
      console.error('[handleScheduled] ADU tick failed; continuing:', aduErr);
      firstSubTickFailure ??= 'adu_tick_failed';
    }

    // Spec 212: record the full tick in the poll-gate state. Work
    // resets the interval to per-minute; an idle tick lets it grow. A
    // sub-tick failure also counts as activity, so a broken sub-tick
    // keeps retrying every minute exactly as before. A failed state
    // write never fails the tick — the next tick re-derives from the
    // old state. Marked BEFORE the heartbeat write so the heartbeat
    // stays the last upsert the tick performs, as the existing tests
    // observe.
    const hadActivity =
      firstSubTickFailure !== null ||
      summariseTickActivity({
        claim: result,
        downgrade: downgradeResult ?? { activated: 0, failed: 0 },
        publishNow: publishNowResult ?? { claimed: 0 },
        slot: slotResult ?? { claimed: 0 },
        mirrorJob: mirrorJobResult ?? { claimed: 0, completed: 0 },
        adu: aduResult ?? {
          intakeJobsCreated: 0,
          published: 0,
          retried: 0,
          failed: 0,
        },
      });
    await markPollFullTick(db, {
      now: gateNow,
      hadActivity,
      lastActivityAt: pollGate.lastActivityAt,
      currentIntervalSeconds: pollGate.currentIntervalSeconds,
    });

    // Sub-tick failures fail the heartbeat, not the tick: the tick
    // completed and every subsystem retries next minute, but
    // reporting success:true here would keep last_success_at fresh
    // while a pipeline is broken — exactly the health theatre this
    // heartbeat exists to prevent. skipReason carries the first
    // failure in downgrade → publish-now → slot → mirror → ADU
    // order; every failure is also in the structured error log above.
    await recordHeartbeat(db, {
      success: firstSubTickFailure === null,
      skipReason: firstSubTickFailure,
      claimed: result.claimed,
      enqueuedFast: result.enqueuedFast,
      enqueuedHeavy: result.enqueuedHeavy,
    });
  } catch (err) {
    captureWorkerError(
      env,
      err,
      { site: 'handleScheduled', kind: 'claim_error' },
      waitUntil
    );
    await recordHeartbeat(db, { success: false, skipReason: 'claim_error' });
    throw err;
  }
}

/**
 * Queue handler (spec 121 consumers): dispatches by queue name to the
 * publish consumers or the DLQ consumers. See consumers.ts for the
 * ack/retry semantics. (Mirror checks no longer use Cloudflare
 * Queues — they run on the mirror_check_jobs database queue,
 * consumed by the every-minute tick in handleScheduled.)
 */
export async function handleQueue(
  batch: MessageBatch<
    PublishQueueMessage | InsightsChunkMessage | InsightsAccountsRefreshMessage
  >,
  env: Env,
  _ctx?: ExecutionContext,
  options?: QueueOptions
): Promise<void> {
  const db = initWorkerDb(env, options?.db);
  if (!db) {
    throw new InternalError('Database client is not configured; cannot consume queue batch');
  }
  const registry = options?.registry ?? createWorkerPublisherRegistry(env);
  await handleQueueBatch(batch, {
    db,
    registry,
    // Audit S3: production fail-closed key rules, same as web —
    // a production dev-fallback key throws instead of decrypting.
    masterKey: resolveWorkerMasterKey(env),
    env,
  });
}

export interface WorkerHealthPayload {
  status: 'ok' | 'unhealthy';
  timestamp: string;
  worker: 'fbuploadpro-worker';
  checks: {
    database: boolean;
    config: boolean;
    heartbeat: boolean;
  };
}

const WORKER_HEALTH_TIMEOUT_MS = 2000;

/** Mirrors the web tier's rule (spec 116/139): stale when last successful tick > 180s ago. */
export const WORKER_HEARTBEAT_STALE_SECONDS = 180;

interface WorkerProbeDb {
  from: (table: string) => {
    select: (
      columns: string,
      options: { head: boolean; count: string }
    ) => Promise<{ error: unknown }>;
  };
}

async function probeWorkerDatabase(
  db: WorkerProbeDb | null,
  timeoutMs: number
): Promise<boolean> {
  if (!db || typeof db.from !== 'function') return false;
  let timerId: ReturnType<typeof setTimeout> | undefined;
  try {
    const probePromise = db
      .from('workspaces')
      .select('id', { head: true, count: 'exact' });
    const timeoutPromise = new Promise<never>((_, reject) => {
      timerId = setTimeout(
        () => reject(new Error('Health probe timeout exceeded budget')),
        timeoutMs
      );
    });
    const { error } = await Promise.race([probePromise, timeoutPromise]);
    if (error) throw error;
    return true;
  } catch (err) {
    console.error(
      '[health] worker database probe failed:',
      err instanceof Error ? err.message : err
    );
    return false;
  } finally {
    if (timerId) clearTimeout(timerId);
  }
}

/**
 * Heartbeat-freshness check (spec 139): reads `worker_heartbeats` and
 * mirrors the web internal tier's semantics — stale when the last
 * successful tick is more than 180s old. Degrades gracefully on cold
 * start: no row yet, or a row with no `last_success_at` yet, counts as
 * healthy (the claimer has simply not completed a tick yet). A missing
 * DB is NOT graceful (the database check fails alongside it), and a
 * query error / timeout is reported unhealthy and logged server-side.
 */
export async function probeWorkerHeartbeat(
  db: unknown,
  timeoutMs = WORKER_HEALTH_TIMEOUT_MS,
  now: Date = new Date()
): Promise<boolean> {
  if (!db || typeof (db as { from?: unknown }).from !== 'function') return false;
  let timerId: ReturnType<typeof setTimeout> | undefined;
  try {
    const resolve = async (): Promise<unknown> => {
      const client = db as {
        from: (table: string) => Record<string, unknown>;
      };
      const table = client.from('worker_heartbeats');
      if (typeof table.select !== 'function') return { __noProbe: true };
      let query: unknown = (table.select as (cols: string) => unknown).call(
        table,
        'last_success_at'
      );
      if (query && typeof (query as { eq?: unknown }).eq === 'function') {
        query = (
          query as { eq: (col: string, val: unknown) => unknown }
        ).eq('worker_name', WORKER_HEARTBEAT_NAME);
      }
      if (query && typeof (query as { maybeSingle?: unknown }).maybeSingle === 'function') {
        return await (query as { maybeSingle: () => Promise<unknown> }).maybeSingle();
      }
      if (
        query &&
        (typeof query === 'object' || typeof query === 'function') &&
        typeof (query as { then?: unknown }).then === 'function'
      ) {
        return await (query as PromiseLike<unknown>);
      }
      // Unrecognised query shape (e.g. a minimal test double): cannot
      // probe — degrade gracefully rather than false-alarm.
      return { __noProbe: true };
    };
    const timeoutPromise = new Promise<never>((_, reject) => {
      timerId = setTimeout(
        () => reject(new Error('Heartbeat probe timeout exceeded budget')),
        timeoutMs
      );
    });
    const result = (await Promise.race([resolve(), timeoutPromise])) as {
      data?: unknown;
      error?: unknown;
      __noProbe?: boolean;
    } | null;
    if (!result || result.__noProbe) return true;
    if (result.error) throw result.error;
    const row = Array.isArray(result.data) ? result.data[0] : result.data;
    if (!row || typeof row !== 'object') return true; // cold start: no rows yet
    const lastSuccessAt = (row as { last_success_at?: unknown }).last_success_at;
    if (!lastSuccessAt || typeof lastSuccessAt !== 'string') return true;
    const parsed = new Date(lastSuccessAt).getTime();
    if (Number.isNaN(parsed)) return true;
    const ageSeconds = Math.max(0, Math.floor((now.getTime() - parsed) / 1000));
    return ageSeconds <= WORKER_HEARTBEAT_STALE_SECONDS;
  } catch (err) {
    console.error(
      '[health] worker heartbeat probe failed:',
      err instanceof Error ? err.message : err
    );
    return false;
  } finally {
    if (timerId) clearTimeout(timerId);
  }
}

/**
 * Worker health probe (spec 116, extended spec 139): mirrors the web DB
 * probe (workspaces head query, 2s budget) plus env-presence booleans
 * and the heartbeat-freshness check above. Sanitized — booleans only,
 * never hosts, values, or error detail (logged server-side only).
 */
export async function probeWorkerHealth(
  env: Env,
  injectedDb?: unknown,
  timeoutMs = WORKER_HEALTH_TIMEOUT_MS,
  now: Date = new Date()
): Promise<{ statusCode: number; payload: WorkerHealthPayload }> {
  const timestamp = now.toISOString();
  const supabaseUrl = env.SUPABASE_URL || env.NEXT_PUBLIC_SUPABASE_URL;
  // Audit S3: the config check also refuses a production
  // dev-fallback key (resolve throws for it); the shape check
  // is kept so a missing key still reports unhealthy in
  // non-production, where the resolver would fall back.
  let keyUsable = false;
  try {
    resolveWorkerMasterKey(env);
    keyUsable = isTokenEncryptionKeyWellFormed(env.TOKEN_ENCRYPTION_KEY);
  } catch {
    keyUsable = false;
  }
  const config = Boolean(
    supabaseUrl && env.SUPABASE_SERVICE_ROLE_KEY && keyUsable
  );

  const testDb =
    env.ENVIRONMENT === 'production'
      ? null
      : ((env as unknown as { __TEST_DB__?: unknown }).__TEST_DB__ ?? null);
  const db = (initWorkerDb(env, injectedDb) ?? testDb) as WorkerProbeDb | null;
  const database = await probeWorkerDatabase(db, timeoutMs);
  const heartbeat = await probeWorkerHeartbeat(db, timeoutMs, now);

  const ok = database && config && heartbeat;
  return {
    statusCode: ok ? 200 : 503,
    payload: {
      status: ok ? 'ok' : 'unhealthy',
      timestamp,
      worker: 'fbuploadpro-worker',
      checks: { database, config, heartbeat },
    },
  };
}

/**
 * Returns the request origin if it is allowed to call this worker, else null.
 * The worker serves the FBUploadPro web app, so only its domains (apex,
 * www, *.fbuploadpro.com tenant subdomains, app.vinsmokemedia.online) plus
 * localhost in non-production are accepted. Extra origins can be added via
 * the CORS_ALLOWED_ORIGINS env var (comma-separated). Never '*': these
 * endpoints authenticate via Bearer tokens.
 */
function getAllowedOrigin(request: Request, env: Env): string | null {
  const origin = request.headers.get('Origin');
  if (!origin) return null;
  let hostname: string;
  try {
    hostname = new URL(origin).hostname.toLowerCase();
  } catch {
    return null;
  }
  const extra = (env.CORS_ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const allowedHosts = new Set([
    'fbuploadpro.com',
    'www.fbuploadpro.com',
    'app.vinsmokemedia.online',
    ...extra,
  ]);
  const isTenantSubdomain =
    hostname.endsWith('.fbuploadpro.com') || hostname.endsWith('.vinsmokemedia.online');
  const isLocalhost =
    env.ENVIRONMENT !== 'production' &&
    (hostname === 'localhost' || hostname === '127.0.0.1');
  if (allowedHosts.has(hostname) || isTenantSubdomain || isLocalhost) {
    return origin;
  }
  return null;
}

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const allowedOrigin = getAllowedOrigin(request, env);

    // 1. CORS Preflight
    if (request.method === 'OPTIONS') {
      const preflightHeaders: Record<string, string> = {
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      };
      if (allowedOrigin) {
        preflightHeaders['Access-Control-Allow-Origin'] = allowedOrigin;
        preflightHeaders['Vary'] = 'Origin';
      }
      return new Response(null, { status: 204, headers: preflightHeaders });
    }

    const corsHeaders: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (allowedOrigin) {
      corsHeaders['Access-Control-Allow-Origin'] = allowedOrigin;
      corsHeaders['Vary'] = 'Origin';
    }

    // 2. Healthcheck (spec 116: real DB probe + env-presence booleans)
    if (request.method === 'GET' && url.pathname === '/health') {
      const result = await probeWorkerHealth(env);
      return new Response(JSON.stringify(result.payload), {
        status: result.statusCode,
        headers: { ...corsHeaders, 'Cache-Control': 'no-store' },
      });
    }

    // 3. Manual insights-followers run (spec 163, spec 240): runs the
    // EXACT same daily cycle as the 03:00 PKT cron, on demand — but
    // in the background. The cycle takes ~4.5+ minutes at current
    // page counts, far longer than one HTTP request can stay open
    // (proven 2026-11-23: a synchronous run died at ~271s after
    // 970 rows), so the handler answers 202 immediately after
    // enqueueing the cycle as chunked queue messages — one message
    // per 200-row offset page — plus one accounts-refresh message
    // per run (spec 295), and the queue consumers run one chunk
    // each. Bearer token only — no token, wrong token, or
    // unconfigured secret 401s before any work happens. The token
    // value never appears in a response or a log line. The 202
    // carries the runId for log correlation; the cycle summary
    // stays in the worker log (the finisher logs one finished line
    // with the run totals), since the cycle hasn't run yet.
    if (request.method === 'POST' && url.pathname === '/admin/insights-followers/run') {
      const authorized = await verifyBearerToken(
        request.headers.get('Authorization'),
        env.INSIGHTS_MANUAL_RUN_TOKEN
      );
      if (!authorized) {
        return new Response(JSON.stringify({ error: 'unauthorized' }), {
          status: 401,
          headers: corsHeaders,
        });
      }
      const manualDb = initWorkerDb(env, env.__TEST_DB__);
      const manualMasterKey = env.TOKEN_ENCRYPTION_KEY;
      if (!manualDb || !manualMasterKey) {
        console.warn(
          '[Manual] insights followers run unavailable: db or master key unconfigured'
        );
        return new Response(
          JSON.stringify({ error: 'insights_followers_unavailable' }),
          { status: 503, headers: corsHeaders }
        );
      }
      let started: Awaited<ReturnType<typeof startInsightsRun>>;
      try {
        started = await startInsightsRun(
          manualDb as unknown as Parameters<typeof startInsightsRun>[0],
          'manual',
          new Date()
        );
      } catch (err) {
        console.error('[Manual] insights followers run start failed:', err);
        return new Response(
          JSON.stringify({ error: 'insights_followers_unavailable' }),
          { status: 503, headers: corsHeaders }
        );
      }
      if (started === null) {
        // A run is already live — the run record is the guard.
        return new Response(
          JSON.stringify({ error: 'insights_followers_cycle_in_flight' }),
          { status: 409, headers: corsHeaders }
        );
      }
      if (started.chunks.length > 0) {
        const queue = env.INSIGHTS_CYCLE_QUEUE;
        if (!queue) {
          console.error(
            '[Manual] insights followers run enqueue failed: INSIGHTS_CYCLE_QUEUE binding is not configured'
          );
          await markInsightsRunFailed(
            manualDb as unknown as Parameters<typeof markInsightsRunFailed>[0],
            started.runId,
            new Date()
          ).catch((markErr: unknown) => {
            console.error(
              '[Manual] insights followers run mark-failed failed after enqueue error:',
              markErr
            );
          });
          return new Response(
            JSON.stringify({ error: 'insights_followers_enqueue_failed' }),
            { status: 500, headers: corsHeaders }
          );
        }
        try {
          // Spec 295: the accounts-refresh message rides the same
          // batch as the chunks — one per run, never a chunk, never
          // part of run finishing.
          const messages = [
            ...started.chunks.map((chunk) =>
              InsightsChunkMessageSchema.parse(chunk)
            ),
            InsightsAccountsRefreshMessageSchema.parse({ runId: started.runId }),
          ];
          await queue.sendBatch(messages.map((body) => ({ body })));
        } catch (err) {
          console.error('[Manual] insights followers run enqueue failed:', err);
          await markInsightsRunFailed(
            manualDb as unknown as Parameters<typeof markInsightsRunFailed>[0],
            started.runId,
            new Date()
          ).catch((markErr: unknown) => {
            console.error(
              '[Manual] insights followers run mark-failed failed after enqueue error:',
              markErr
            );
          });
          return new Response(
            JSON.stringify({ error: 'insights_followers_enqueue_failed' }),
            { status: 500, headers: corsHeaders }
          );
        }
      }
      return new Response(
        JSON.stringify({
          status: 'accepted',
          message: 'Insights followers run started in the background.',
          runId: started.runId,
        }),
        { status: 202, headers: corsHeaders }
      );
    }

    // 4. Manual Facebook session-check backfill (spec 361): probe
    // every active Facebook account once, flip auth/checkpoint
    // failures to Session expired. Same bearer secret as the manual
    // insights run; ?dry_run=true probes and counts, writes
    // nothing. Runs in the background (waitUntil) — ~1,200 probes
    // outlive one HTTP request; the finished line in the worker log
    // carries checked/flipped/stayed/inconclusive/failed counts.
    if (
      request.method === 'POST' &&
      url.pathname === '/admin/facebook-session-check/run'
    ) {
      const authorized = await verifyBearerToken(
        request.headers.get('Authorization'),
        env.INSIGHTS_MANUAL_RUN_TOKEN
      );
      if (!authorized) {
        return new Response(JSON.stringify({ error: 'unauthorized' }), {
          status: 401,
          headers: corsHeaders,
        });
      }
      const manualDb = initWorkerDb(env, env.__TEST_DB__);
      const manualMasterKey = env.TOKEN_ENCRYPTION_KEY;
      if (!manualDb || !manualMasterKey) {
        console.warn(
          '[Manual] facebook session check unavailable: db or master key unconfigured'
        );
        return new Response(
          JSON.stringify({ error: 'facebook_session_check_unavailable' }),
          { status: 503, headers: corsHeaders }
        );
      }
      if (sessionCheckBackfillInFlight) {
        return new Response(
          JSON.stringify({ error: 'facebook_session_check_in_flight' }),
          { status: 409, headers: corsHeaders }
        );
      }
      const dryRun =
        url.searchParams.get('dry_run') === 'true' ||
        url.searchParams.get('dry_run') === '1';
      const runId = crypto.randomUUID();
      sessionCheckBackfillInFlight = true;
      const run = runFacebookSessionCheckBackfill(
        manualDb,
        manualMasterKey,
        { dryRun, runId }
      )
        .catch((err: unknown) => {
          console.error(
            `[Manual] facebook session check backfill failed runId=${runId}:`,
            err
          );
        })
        .finally(() => {
          sessionCheckBackfillInFlight = false;
        });
      const waitUntil = waitUntilFromCtx(_ctx);
      if (waitUntil) waitUntil(run);
      else void run;
      return new Response(
        JSON.stringify({
          status: 'accepted',
          message: 'Facebook session check backfill started in the background.',
          runId,
          dryRun,
        }),
        { status: 202, headers: corsHeaders }
      );
    }

    return new Response(
      JSON.stringify({
        error: 'Not Found',
      }),
      {
        status: 404,
        headers: corsHeaders,
      }
    );
  },

  async scheduled(
    controller: ScheduledController,
    env: Env,
    ctx: ExecutionContext
  ): Promise<void> {
    await handleScheduled(controller, env, ctx);
  },

  async queue(
    batch: MessageBatch<PublishQueueMessage | InsightsChunkMessage>,
    env: Env,
    ctx: ExecutionContext
  ): Promise<void> {
    await handleQueue(batch, env, ctx);
  },
};
