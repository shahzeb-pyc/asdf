import { InternalError } from '@fbuploadpro/contracts';
import { captureWorkerError, type PostHogEnv } from './analytics.js';
import {
  enqueueClaimedRows,
  type ClaimerDbClient,
  type ClaimerQueues,
} from './claimer.js';

// ==========================================
// Slot-claim tick (publisher-driven posting times)
// ==========================================
//
// Queued Facebook posts store NO posting time. Once per tick, the
// batch RPC `claim_due_posting_slot_items` finds every posting time
// whose occurrence today (in the page timezone) falls inside the
// claim window and claims ONE post per due slot through the
// existing `claim_posting_slot_item` RPC: the first queued post
// fitting that slot's allowed formats, in queue order, skipping
// posts that do not fit. The RPCs are the safety net:
//
//   - One post per slot per day: the posting_slot_claims unique
//     constraint (destination, slot, claim date) makes a second
//     claim for the same slot+day insert nothing — retry-safe and
//     double-fire-proof even if ticks overlap.
//   - Missed is lost: slots whose occurrence is outside the window
//     claim nothing, so a tick that runs very late never catches up
//     beyond the window.
//   - Only active pages publish: the per-slot RPC verifies
//     destination status, account status, slot is_active, and
//     entitlement (paused pages are stored as disconnected +
//     marker, so they are excluded).
//
// Spec 353: this tick used to list every active slot globally
// (~9,986 rows, silently truncated by PostgREST's row cap) and then
// await one claim RPC per due slot sequentially, inside a 5-minute
// window — claim throughput of 1–2/min against ~10/min due, and
// unreached slots expiring silently. Now the due set is computed
// in SQL and claimed in batch rounds; no unbounded list crosses
// the wire and no per-slot round trips bound the rate.
//
// The tick ONLY claims and enqueues — it never publishes, exactly
// like the due-based claimer. Non-Facebook platforms keep the
// due-based claim path; their queued rows still carry stored times.

/**
 * Claim window in minutes: a slot occurrence this old (or newer) is
 * still claimable. Spec 353 widened it 5 -> 30: with batch claiming
 * the window is outage/jitter insurance, not the throughput
 * mechanism. 30 minutes absorbs a half-hour outage and the poll
 * gate's 240s idle cap with wide margin, while bounding lateness
 * (a post goes out at most 30 minutes after its time) and the
 * post-outage burst. Anything older is a missed time, lost by
 * design — but due-vs-claimed is logged every tick, so a tick that
 * cannot keep up is visible, never silent.
 */
export const SLOT_CLAIM_WINDOW_MINUTES = 30;

/**
 * Successful claims per batch RPC round. One slot per destination
 * per round (the RPC's exact-assignment rule); further due slots
 * of the same page claim on later rounds of the same tick.
 */
export const SLOT_CLAIM_BATCH_LIMIT = 1000;

/**
 * Batch rounds per tick: 10 x 1,000 = 10,000 claims/minute
 * ceiling, ~14x the ~700/minute sustained rate the owner's
 * 1M-posts/day requirement needs, while bounding one tick's work.
 * Exhausting the rounds while still claiming means a backlog the
 * tick cannot drain: that is raised as an error, never silently
 * dropped (remaining slots retry next tick while inside the
 * window, oldest occurrence first).
 */
export const SLOT_CLAIM_MAX_ROUNDS = 10;

/** A tick slower than this logs a warning (fail loud, not silent). */
export const SLOT_CLAIM_SLOW_TICK_MS = 30_000;

export interface SlotClaimTickDeps {
  db: ClaimerDbClient;
  queues: ClaimerQueues;
  env?: PostHogEnv;
  now?: Date;
  windowMinutes?: number;
  waitUntil?: ((promise: Promise<unknown>) => void) | undefined;
}

export interface SlotClaimTickResult {
  claimed: number;
  enqueuedFast: number;
  enqueuedHeavy: number;
  /** Due slots in the window at the first round's scan (0 if none claimed). */
  dueSlots: number;
  /** Batch RPC rounds this tick ran. */
  rounds: number;
}

function dueSlotCount(rows: unknown[]): number {
  for (const row of rows) {
    if (typeof row === 'object' && row !== null) {
      const value = (row as Record<string, unknown>).due_slot_count;
      if (typeof value === 'number' && Number.isFinite(value)) return value;
    }
  }
  return 0;
}

export async function runSlotClaimTick(
  deps: SlotClaimTickDeps
): Promise<SlotClaimTickResult> {
  const now = deps.now ?? new Date();
  const windowMinutes = deps.windowMinutes ?? SLOT_CLAIM_WINDOW_MINUTES;
  const result: SlotClaimTickResult = {
    claimed: 0,
    enqueuedFast: 0,
    enqueuedHeavy: 0,
    dueSlots: 0,
    rounds: 0,
  };
  const startedAt = Date.now();

  for (let round = 0; round < SLOT_CLAIM_MAX_ROUNDS; round++) {
    // Spec 174 3A: section-scoped — the Schedule tick claims
    // schedule-section slots only, so an Auto Download or mirror
    // copy of the same page can never be slot-claimed here.
    const { data, error } = await deps.db.rpc(
      'claim_due_posting_slot_items',
      {
        p_now: now.toISOString(),
        p_window_minutes: windowMinutes,
        p_section: 'schedule',
        p_limit: SLOT_CLAIM_BATCH_LIMIT,
      }
    );
    if (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      captureWorkerError(
        deps.env ?? {},
        err,
        { site: 'runSlotClaimTick', kind: 'slot_batch_claim_rpc_error', round },
        deps.waitUntil
      );
      throw err;
    }
    if (!Array.isArray(data)) {
      const err = new InternalError(
        'claim_due_posting_slot_items returned a non-array payload'
      );
      captureWorkerError(
        deps.env ?? {},
        err,
        { site: 'runSlotClaimTick', kind: 'slot_batch_claim_non_array', round },
        deps.waitUntil
      );
      throw err;
    }
    result.rounds += 1;
    if (round === 0) result.dueSlots = dueSlotCount(data);

    // Enqueue this round before claiming the next: if the worker
    // dies mid-tick, the claimed-but-not-enqueued set is bounded to
    // one round (the claim rows already exist, so no slot can
    // double-fire; stuck-publishing recovery covers the rows).
    const enqueued = await enqueueClaimedRows(data, 'facebook', deps.queues);
    result.claimed += enqueued.claimed;
    result.enqueuedFast += enqueued.enqueuedFast;
    result.enqueuedHeavy += enqueued.enqueuedHeavy;

    // A round claiming nothing means no due slot can claim right
    // now (unclaimable slots are skipped inside the RPC and do not
    // fill the limit): tick done. A claiming round may leave
    // further due slots of the same pages, so keep rounding while
    // claims land. Count RPC rows, not enqueued rows: a malformed
    // row was still a successful claim in the database.
    if (data.length === 0) break;

    if (round === SLOT_CLAIM_MAX_ROUNDS - 1) {
      // Still claiming on the final round: more due slots may
      // remain than this tick can drain. Loud, never silent — they
      // retry next tick while inside the window, oldest first.
      const err = new InternalError(
        `slot claim backlog: ${result.claimed} claimed in ${result.rounds} rounds ` +
          `(due at first scan: ${result.dueSlots}); remaining due slots retry next tick`
      );
      captureWorkerError(
        deps.env ?? {},
        err,
        {
          site: 'runSlotClaimTick',
          kind: 'slot_claim_backlog',
          claimed: result.claimed,
          dueSlots: result.dueSlots,
          rounds: result.rounds,
        },
        deps.waitUntil
      );
      console.error(`[slot-claim] ${err.message}`);
    }
  }

  const durationMs = Date.now() - startedAt;
  console.info(
    `[slot-claim] tick due=${result.dueSlots} claimed=${result.claimed} ` +
      `enqueuedFast=${result.enqueuedFast} enqueuedHeavy=${result.enqueuedHeavy} ` +
      `rounds=${result.rounds} windowMinutes=${windowMinutes} durationMs=${durationMs}`
  );
  if (durationMs > SLOT_CLAIM_SLOW_TICK_MS) {
    console.warn(
      `[slot-claim] slow tick durationMs=${durationMs} due=${result.dueSlots} claimed=${result.claimed}`
    );
  }
  return result;
}
