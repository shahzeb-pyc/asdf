# Spec 356 — Page-restricted reclassification (368/1404112 is the page, not the account)

Owner approval: 2026-12-20 15:41 PKT, "Fix it properly + reactivate the mislabelled pages".
Approved copy is exact (below); no other copy changes.

## Diagnosis (proven, read-only)

Graph code 368 subcode 1404112 maps to `account_suspended` in both
classifiers (`packages/contracts/src/domain/adu-health.ts`,
`facebook-health.ts`), as does any 368 message containing
"suspended"/"disabled". The real recorded message (67 failures) is
"For security reasons, your account has limited access to the site
for a few days…" — publishing uses a page token, so the restricted
identity is the **page**, temporarily. The message-text branch never
fired in ADU (0/492 recorded 368 failures). 62 ADU configs + 1
Schedule destination carry the wrong label; sibling pages on the
same accounts published 1,044 posts in 7 days. `account_suspended`
is terminal (no auto-recovery), so pages sit paused long after the
"few days" restriction lifts.

## Decision: new status value `page_restricted`

Not a reuse of `fb_rate_limited`: the approved label/copy differ
("Page restricted" vs "Rate limited") and the two reasons must stay
distinguishable in filters, counts and logs. `page_restricted`
mirrors the `fb_rate_limited` mechanics exactly:

- Contracts first: `page_restricted` joins `FacebookPageStatus`,
  `AduConfigStatus`, `MirrorFbStatus`, destination fb_status
  markers, and the publish outcome's marker enum.
- Both mappers: 368 + subcode 1404112, or a 368 message naming
  suspension/disablement, classify as `page_restricted`
  (account stays active, no reauth, transient like rate-limited).
- Coarse destination status is `rate_limited` with marker
  `page_restricted` retained (the marker is what distinguishes it
  from a plain rate limit on read-back) and the settle-written
  `metadata.rate_limited_at` anchor. ADU config status is
  `page_restricted` with the config `rate_limited_at` anchor.
- Timed auto-recovery, same 3-day window as `fb_rate_limited`:
  ADU tick flips config back to `active` and clears the anchor;
  Schedule destinations become claimable again once the window
  elapses (existing rate-limited claim rule) and display flips
  back to active (`evaluatePageHealth`, mirror display rule).
  Re-probe is the next publish attempt after recovery — if the
  restriction still holds, the fresh 1404112 re-parks the page
  with a fresh anchor. No separate probe job.
- Needs-attention / error groups include `page_restricted` while
  fresh, exactly like a fresh rate limit (stale = recovered, not
  attention). ADU hub RPC error lists include it.

## Approved copy (exact)

- Title: "Facebook Page Restricted"
- Schedule/Pages/mirrors body: "Facebook has temporarily limited
  this page's access for security reasons. Posting resumes on its
  own once the restriction lifts, usually within a few days."
- ADU body swaps posting→automation: "Facebook has temporarily
  limited this page's access for security reasons. Automation
  resumes on its own once the restriction lifts, usually within a
  few days."
- Card/badge label: "Page restricted". Filter option:
  "Page Restricted" (replaces "Account Suspended").

## Legacy rows (63 live rows carry `account_suspended`)

`account_suspended` stays in every enum/constraint as a legacy
value — no producer writes it after this change, but rows carrying
it must render correctly between deploy and backfill. Everywhere it
renders, it now shows the new page-restricted copy/label (it always
meant this). It stays in error/needs-attention groups. The backfill
(separate step, immediately after merge+deploy) relabels/reactivates
those rows; only after that could the legacy value be removed, in a
later cleanup — not this PR, because removing it while rows carry
it would break reads.

Instagram/Threads ADU alert wording for `account_suspended` is
unchanged: those surfaces have their own suspension meaning and no
approved copy change.

## Migration

Forward + reverse, newest timestamp:
- `adu_configs_status_check` and `mirrors_fb_status_check` gain
  `page_restricted` (keep `account_suspended`).
- `apply_destination_fb_status_marker` allowlist gains
  `page_restricted`.
- `adu_hub_list` / `adu_hub_stats` error-status lists gain
  `page_restricted` (recreated from their latest definitions,
  grants re-issued verbatim).
Reverse restores the prior constraints/allowlist/lists; it fails
while `page_restricted` rows exist — resolve them first.

## Acceptance criteria

1. Real recorded 1404112 message classifies as `page_restricted`
   in both mappers (negative control: fails on old code); the
   invented "Account suspended." test message is replaced with the
   real recorded message.
2. Genuine account-level errors unchanged (190 family, checkpoints,
   permission family, rate-limit subcode 1390008).
3. Auto-recovery after the 3-day window (ADU tick, display rules,
   mirror display); fresh restriction is needs-attention, stale
   is not.
4. Card/detail/filter copy matches the approved text exactly;
   legacy `account_suspended` renders the same new copy.
5. No producer writes `account_suspended` for a Facebook publish
   error after this change (grep-verified); legacy value remains
   readable everywhere.
6. Local build/lint/typecheck/tests green for affected packages;
   CI green except named standing waivers.

## Backfill plan (after merge+deploy, separate step — not this PR)

Status flips only, counts verified before/after, no deletions:
1. Count live mislabelled rows fresh (expected ~62 ADU configs +
   1 Schedule destination; recount, do not assume).
2. ADU configs `account_suspended`: flip to `active` when the flip
   is past the 3-day window (re-probe = next publish; a still-live
   restriction re-parks as `page_restricted` with fresh anchor);
   rows inside the window become `page_restricted` with
   `rate_limited_at` = original flip time so recovery stays timed.
   Destination coarse status/marker aligned (`rate_limited` +
   marker `page_restricted`) for in-window rows.
3. Schedule destination with marker `account_suspended`: same
   rule — past window: destination `active`, marker cleared;
   in-window: destination `rate_limited`, marker
   `page_restricted`, anchor = original flip time.
4. Verify: zero `account_suspended` rows remain, counts match the
   before-count, no other rows changed, posting resumes on
   reactivated pages (watch first publishes / re-parks).
