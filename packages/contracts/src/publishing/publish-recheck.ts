import { z } from 'zod';

/**
 * Spec 364: durable delayed-recheck marker for an outcome-unknown
 * Facebook publish (timeout / lost response / 5xx with no Graph code)
 * that immediate verification (spec 362, ~20s of reads) could not
 * find on Facebook. A long feed video may not be listed yet at that
 * point — Mysteries Mapped 2026-12-30 read absent, then duplicated
 * twice on blind retries hours later — so the retry must recheck on
 * Facebook after a real delay, immediately before republishing.
 *
 * The marker is persisted atomically with the retry settle
 * (`queue_items.publish_recheck` / `adu_posting_jobs.publish_recheck`
 * JSONB) so it survives worker restarts; a crash can never lose it
 * and fall back to a blind retry. It carries everything the delayed
 * recheck needs to match the possibly-live post: the listing kind,
 * the effective caption actually sent (posting-defaults transforms
 * may have prepended a caption start), the exact video_id when the
 * reel finish call knew it, and the attempt start that anchors the
 * match window. `notBefore` is the delay floor (attempt start +
 * 60 minutes, chosen in the publisher); `inconclusiveCount` bounds
 * deferred rechecks whose verification reads keep failing.
 */
export const PublishRecheckSchema = z.object({
  /** Which Facebook listing edges the recheck reads. */
  kind: z.enum(['reel', 'feed']),
  /** Effective caption sent on the timed-out attempt (match identity). */
  caption: z.string(),
  /** Exact video_id from the reel finish call, when known. */
  knownVideoId: z.string().nullable(),
  /** ISO timestamp the outcome-unknown attempt started (window anchor). */
  attemptStartedAt: z.string().datetime({ offset: true }),
  /** ISO timestamp before which no recheck/retry may run. */
  notBefore: z.string().datetime({ offset: true }),
  /** How many outcome-unknown attempts have armed a recheck for this item. */
  recheckCount: z.number().int().nonnegative(),
  /** Delayed rechecks whose verification reads were inconclusive. */
  inconclusiveCount: z.number().int().nonnegative(),
});

export type PublishRecheck = z.infer<typeof PublishRecheckSchema>;
