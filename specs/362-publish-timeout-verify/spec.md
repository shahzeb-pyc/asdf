# Spec 362 — Publish timeout: verify on Facebook before any retry

Owner approval: Shahzeb, WhatsApp 2026-12-27 ("yes" — timeout wali post ko
retry se pehle Facebook par check kiya jaye ke wo already lag to nahi gayi).
Backend-only. Frontend does not change.

## Bug (evidence)
Duplicate Schedule posts on Mysteries Mapped (workspace Noon1). Queue item
published once in system; publish_logs result='retry', response_code 23,
'The operation was aborted due to timeout' (2026-12-21, 2026-12-26), then
success on attempt 2. Facebook had accepted attempt 1; the blind queue
retry created the duplicate. The fb-client single-attempt policy comment
assumed Facebook duplicate detection (506) would answer the retry — it did
not.

## Sister paths (checked)
- Schedule: consumer -> FacebookPublisher -> FacebookPublishClient.
- ADU: adu-tick -> same FacebookPublisher -> same client. Same bug.
- Auto Repost (mirror): mirror-tick -> client.publishReel directly.
  Failed claim rows are never retried (source id stays known), so the
  symptom is a false 'failed' history row for a post that is actually
  live, not a duplicate. Same root cause, fixed by the same client change.
- Publish Now (web): idempotency-key claim; user-initiated deliberate
  retry. Out of scope.
- First comment: retries blind 3x; a timeout could duplicate a comment.
  Out of scope here, named follow-up.

## Fix (one implementation, in the worker Facebook client)
When a publish-mutating single-attempt Graph call ends outcome-unknown —
transport throw (timeout/abort/network), HTTP 5xx with no Graph error
code, or HTTP ok with no post id — verify on Facebook before the failure
is allowed to become a retry:
- Reel/video: GET /{page}/video_reels and /{page}/videos
  (id, description, created_time). Exact known video_id match wins;
  else normalized-exact caption match created inside the attempt window.
- Text/photo/carousel: GET /{page}/posts (id, message, created_time),
  caption match inside the window.
- Story: no caption/identity to match reliably -> inconclusive.
- Verification retries with backoff (0s/5s/15s) inside the attempt.
  Found -> return that post id as published; no second publish.
  Provably absent (every edge read succeeded, no match, after the full
  backoff) -> original error rethrows; retry proceeds as today.
  Inconclusive (reads keep failing, empty caption with no known id,
  story) -> FacebookPublishOutcomeUnknownError; publisher settles it
  failed loud (code publish_outcome_unknown), never retry. Losing the
  post loudly beats duplicating it (spec 354 philosophy).
- Graph-coded errors (190/368/506/...) are known outcomes: unchanged.

## Acceptance
- Timeout after Facebook accepts -> settle published with found id,
  exactly one publish call. (Schedule + ADU via publisher; mirror via
  client.)
- Timeout, Facebook did not accept -> verify absent -> retry publishes
  exactly once (existing retry behaviour).
- Verification reads fail -> no republish, loud failed outcome.
- Non-timeout failures unchanged.
- Behavioural tests with negative controls; local green; CI green;
  separate verification; merge on Shahzeb tap only.

## Reliability limits (stated plainly)
- Caption matching needs a non-empty caption; empty-caption feed/photo
  posts settle loud-failed on timeout instead of risking a duplicate.
- A post Facebook lists only after the ~20s verification window would
  read absent and retry could still duplicate — window is sized well
  past the 15s call timeout; residual risk named, not hidden.
- Same caption legitimately posted to the same page inside the attempt
  window could false-match; window starts at attempt start minus 120s
  clock skew, and reel/video exact video_id match is preferred.
