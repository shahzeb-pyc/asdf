# Spec 364 — Delayed recheck before retrying a timed-out publish

Owner approval: Shahzeb, WhatsApp 2026-12-31 18:07 PKT ("Fix it — recheck
on Facebook after a delay before any retry"). Backend-only. Frontend does
not change.

## Bug (evidence, verified live)
Mysteries Mapped (Noon1), Schedule feed video "The 361-Foot Submarine With
Battleship Guns That Vanished Off Panama", queued once. Publish timed out
2026-12-30 02:01 PKT (publish_logs retry, code 23), retry timed out
06:01 PKT, third attempt succeeded 2026-12-31 02:01 PKT. Facebook had
accepted the timed-out attempts — the page duplicated. Spec 362's
verify-before-retry ran only inside the attempt (~20s of reads); a long
feed video was not listed yet, read provably absent, and the retry hours
later republished blind — no recheck ran at retry time. Spec 362's named
residual risk materialised twice on one post.

## Fix design (durable delayed recheck, no long in-attempt sleep)
1. Immediate verification (spec 362) stays: found inside the attempt
   settles published, one publish call.
2. Outcome-unknown + NOT found immediately (provably absent after the
   ~20s window, or reads inconclusive) no longer becomes a plain retry
   or an immediate loud failure. The client throws
   `FacebookPublishRecheckRequiredError` carrying the match identity
   (kind reel/feed, effective caption, known video_id, attempt start).
   Unverifiable shapes (story, empty caption with no known id) keep
   spec 362's loud `publish_outcome_unknown` failure — a delay cannot
   make them matchable.
3. The publisher settles a retry (retry budget consumed, as today) with
   a durable recheck marker: `publish_recheck` JSONB on `queue_items`
   (Schedule) and `adu_posting_jobs` (ADU), written atomically by the
   settle RPC (`p_publish_recheck`) / ADU job update. Marker: kind,
   caption, knownVideoId, attemptStartedAt, notBefore, recheckCount,
   inconclusiveCount. Contracts schema first (`PublishRecheckSchema`);
   malformed marker at publish time fails loud, never blind-publishes.
4. Delay: notBefore = attempt start + 60 minutes. Rationale: listing
   lag is proven >20s for a long feed video (ingest + processing +
   listing); attempts here were 4h/20h apart and still duplicated
   because no recheck ran at retry time — the recheck immediately
   before the retry publish is the load-bearing half, the 60-minute
   floor (180x the spec 362 window) covers processing/listing lag when
   the next posting slot is sooner. Posting slots are typically
   hourly/daily, so the floor rarely delays a post beyond its next
   slot. Residual: a post first listed >60min after the attempt, with
   the retry then succeeding normally, can still duplicate — named,
   not hidden; a second timeout re-arms another delayed recheck.
5. Before any retry publish, the publisher rechecks on Facebook
   (same matching: exact video_id, else normalized-exact caption in
   the attempt window; listing limit raised 25 -> 100 so hours of
   newer posts cannot push the match out):
   - Marker not yet due -> `deferred` outcome (retry budget untouched,
     marker preserved). ADU's scan also skips not-due jobs so its
     per-minute tick does not churn; Schedule's slot claim may still
     claim and defer — slot consumption matches today's retry.
   - Found -> settle published with the found id, no republish; the
     normal success tail (first comment, AI label) completes, since
     the timed-out attempt never reached it.
   - Provably absent (final verification round read every edge
     completely — spec 362 SEND BACK rule) -> retry publish proceeds;
     marker cleared by that settle unless a new one is armed.
   - Inconclusive -> deferred again with backoff (15m doubling, cap
     60m), bounded: max 5 inconclusive rechecks or 24h from the
     attempt, then failed loud `publish_outcome_unknown`. Never a
     blind republish, never an infinite defer.
   - Retry budget exhausted on a fresh outcome-unknown -> failed loud
     `publish_outcome_unknown` (post may be live), no marker.
6. Attempt ownership (spec 354) is untouched: the recheck runs inside
   the claimed attempt, settle clears the attempt marker in every
   outcome, and the recheck marker is written in the same settle
   transaction — no crash window can lose it and blind-retry.
   Readiness deferrals preserve an existing marker.

## Sister paths
- Schedule: consumer -> FacebookPublisher -> client. Covered.
- ADU: adu-tick -> same publisher -> same client; marker persisted on
  the ADU job and passed into the synthetic item; scan skips not-due.
  Covered.
- Auto Repost (mirror): client.publishReel direct; failed claims are
  never retried, so no duplicate path exists. A recheck-required
  outcome still settles the claim failed (false-failed history if the
  post later lists) — unchanged symptom, stated plainly; correcting
  mirror history via delayed recheck is a separate feature.
- Publish Now: out of scope, as spec 362. First-comment blind retry:
  named follow-up, unchanged.

## Migration
`publish_recheck` JSONB column on queue_items + adu_posting_jobs;
settle_queue_item_outcome / settle_publish_outcome gain trailing
`p_publish_recheck JSONB DEFAULT NULL` (retry/deferred write it,
published/failed clear it; bodies otherwise verbatim). Reverse
restores pre-364 signatures and drops the columns. Deploy window: a
new worker settling a recheck outcome before the migration lands gets
a loud PostgREST rejection (un-acked, queue retry, attempt-marker
recovery) — normal settles omit the argument and are unaffected; an
old worker after the migration omits it and clears markers on retry
(blind retry only inside the deploy window, as spec 358).

## Acceptance
- Timeout accepted but listed only after the delay -> delayed recheck
  finds it, settles published, exactly one publish call.
- Timeout truly absent after the delay -> recheck absent, retry
  publishes exactly once.
- Recheck inconclusive -> deferred bounded, then loud unknown; no
  republish at any point.
- Marker not due -> no publish, no retry budget consumed.
- Defer/marker durable across worker restarts (DB column, atomic
  settle); negative control: immediate-only check fails the
  delayed-listing test.
- Spec 362 tests preserved/updated honestly (absent/inconclusive now
  arm a recheck instead of plain retry / immediate loud failure).
- Behavioural tests; local green; CI green; separate verification;
  merge on Shahzeb tap only.
