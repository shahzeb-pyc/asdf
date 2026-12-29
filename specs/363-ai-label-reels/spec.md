# Spec 363 — AI label for reels (finish-phase disclosure)

Owner approval: Shahzeb, WhatsApp 2026-12-29 15:27 PKT: "Fix the AI label for reels".
Backend-only. Frontend unchanged.

## Evidence
In-App Schedule Facebook AI label: images 3,392 labelled 0 failures; carousels
6,806 0 failures; feed video 22, 1 failure; reels 303 published labelled, ALL
303 label failures, publish_logs detail.aiLabel applied=false, error
"(#12) singular statuses API is deprecated for versions v2.4 and higher",
latest 2026-12-29 02:30 UTC. 49 labelled reels still queued.

Root cause: spec 293 applied the label as a post-publish edit
POST v27 /{post-id} {is_ai_generated:true}. That works for photo/carousel
page-post ids. A reel publish returns a video_id, not an editable page-post
id, so the edit is rejected (#12) every time.

## Correct Graph API (research 2026-12-29)
- Reels: `is_ai_generated` is a documented parameter of the reel finish call:
  POST /{page-id}/video_reels with upload_phase=finish, video_state=PUBLISHED,
  is_ai_generated=true. Defaults false when absent. (Meta Reels publishing
  guide / Page video_reels reference, via multiple Dec 2026 write-ups of
  Meta's docs; Meta docs site itself returned 403 to the fetcher.)
- Page feed videos (POST /{page-id}/videos): no is_ai_generated on create.
  v27 added it to POST /{post-id} post edit only. Our feed-video edit path
  works (21/22), keep it.
- Photo/carousel: existing v27 post edit works (0 failures), keep it.

## Fix
- `publishReel` gains `isAiGenerated?: boolean`. When true, the finish call
  goes to Graph v27 (field documented there; v26 might silently ignore it)
  and carries `is_ai_generated: true`. When absent/false, finish call is
  byte-identical to today (v26, no field).
- Publisher passes the queue item's label flag into reel dispatch (reel
  format, and video format's publishReel fallback) and skips the post-publish
  edit when the label was applied at finish. Image/carousel/feed-video keep
  the edit path and its published-with-warning failure semantics.
- Label-at-finish failure = finish failure = existing publish failure path
  (spec 362 verify-before-retry covers timeout/unknown). No new double-post
  window; no silent unlabelled success path added.

## Sister paths (checked)
- ADU: mints queue items with platform_options {} — no AI-label feature.
  Nothing to fix; reels it publishes are unlabelled by design today.
- Auto Repost (mirror): publishReel direct, no label option — same.
- Publish Now: contracts + UI restrict label to image/carousel; reel/video
  label is a missing feature needing a frontend change — out of scope here,
  named follow-up for Shahzeb's call.
- TikTok: own is_ai_generated, untouched.

## Retroactive (303 published unlabelled reels)
Stored external id is the video_id; post-edit on it fails (#12, proven
303/303). Labelling them needs resolving video_id -> page-post-id (e.g.
GET /{page}/video_reels fields) then v27 edit — unproven. Pilot on ONE reel
with Shahzeb's word before any mass apply. Destination tokens are stored
(encrypted) where accounts remain active.

## Tests
- Reel finish with label: exact v27 URL + is_ai_generated:true in body.
- Reel finish without label: v26 URL, no field (unchanged).
- Publisher: labelled reel does NOT call setAiGenerated; labelled image
  still does; label edit failure still settles published-with-warning.
- Negative control: reverting finish body/URL fails the new tests.
