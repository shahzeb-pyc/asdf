# Spec 360 — Page-deactivated reclassification (190 "Page that is not accessible" is the page, not the account)

Owner order 2026-12-21 14:07 PKT (TEAM X chat); decisions settled
2026-12-22 10:44 PKT (WhatsApp). Backend/behaviour only — the
frontend does not change. No new label, no UI copy change, no mockup:
reuse the existing "Page not accessible" label.

## Evidence

Team X page 849 "Paisley's Forever", account profile 184: siblings
published 2026-12-20 15:11–15:13 PKT, then page 849's publish failed
Graph error 190 "This Page access token belongs to a Page that is not
accessible" — the page is deactivated/gone, the account is healthy.
Same second, the account flipped `expired` and all 5 pages went
error/`invalid_token`. One dead page took down the whole account.

## Root cause (verified in code)

- `packages/contracts/src/domain/facebook-health.ts`
  `evaluateGraphApiError`: the 190/102 branch recognises subcodes
  459/464 (checkpoint), 492 (missing page access), 2069031/2069032
  (developer app / app bug) and the account-death subcodes
  458/460/463 — but never reads the message. Every other 190 falls
  to expired account + `invalid_token` + reauth.
- `packages/contracts/src/domain/adu-health.ts`
  `evaluateAduPublishError`: same shape — 190 without a recognised
  subcode is `invalidToken()` (config + destination flip; account
  kept by spec 294, but the page is mislabelled and terminal).
- `isPageGoneSignal` → `page_not_accessible` only fires with no
  numeric code + "page not found"/"does not exist", or HTTP 404.
  The evidenced 190 message matches none of those.
- No deactivated/unpublished message variant exists anywhere in the
  codebase (grep-verified); the evidenced message is the only one
  covered. No invented Facebook strings.

Spec 356 (PR #467) fixed the sibling case — 368/1404112
page-restricted mislabelled as account suspended — with
reclassification at source, timed auto-recovery on the
`fb_rate_limited` parking shape (coarse destination `rate_limited`
+ detail marker + `rate_limited_at` anchor, 3-day window), and a
post-merge backfill. This spec follows that pattern.

## Decisions (owner, settled — do not re-ask)

1. Reuse `page_not_accessible` / "Page not accessible". No new
   status value, no copy change.
2. Timed re-probe of THAT PAGE ONLY, mirroring spec 356: park on
   the `fb_rate_limited` shape with the `page_not_accessible`
   marker and the same 3-day anchor. Interval: 3 days — the same
   window as `fb_rate_limited`/`page_restricted`, so one recovery
   mechanism serves all three and no new timer exists. If Facebook
   brings the page back, the next attempt after the window
   re-probes and success reactivates that page only; failure
   re-parks with a fresh anchor and the reason recorded. Siblings
   are never touched by one page's deactivation.
3. Post-merge backfill (separate step, Shahzeb's word): restore
   already wrongly flipped accounts/pages where the token proves
   valid; the dead page itself stays in error. This PR ships the
   script ready, dry-run by default; it is NOT run here.

## Design

Classification at the source, both classifiers:

- `evaluateGraphApiError`: inside 190, after the recognised-subcode
  branches (account-death subcodes 458/460/463 still win), the
  evidenced message → account `active`, page `page_not_accessible`,
  no reauth. `isTransient: false` — unlike 368/1404112 this is a
  definitive page state, not a throttle: the failed item fails, the
  page parks timed, and the next due attempt after the window is
  the re-probe. (Transient would also make the fb-client retry
  pre-publish calls against a deactivated page.)
- `evaluateAduPublishError`: same message → parked decision
  (config `page_not_accessible`, destination `rate_limited`,
  marker `page_not_accessible`, account untouched) — the
  `pageRestricted()` shape with the existing label.
- `isPageGoneSignal` gains the evidenced phrase so an uncoded
  arrival of the same message classifies the same way everywhere
  (publisher, mirror tick, ADU no-code branch).
- Message-less classifier callers that decide user-facing reasons
  (Facebook/Instagram Publish Now `friendlyReason`) pass the
  message, so the reason is the evidenced one, not "token invalid".

Parking / re-probe per section (all reuse the 3-day anchor):

- Schedule (queue settle): `mapDestinationStatus` parks
  `page_not_accessible` on coarse `rate_limited` + marker; the
  settle RPC stamps `metadata.rate_limited_at`. While fresh the
  destination is unclaimable (claim RPC + consumer readiness —
  parked page cannot be claimed or double-posted). After the
  window the claim RPC flips it back to `active` and clears the
  anchor; the next publish is the re-probe. Read-back: wire
  mapping (TS + SQL) shows `page_not_accessible` while fresh,
  `active` once stale (`evaluatePageHealth`), needs-attention and
  filters/stats treat it exactly like fresh `page_restricted`.
- ADU: config `page_not_accessible` + `rate_limited_at` anchor;
  destination `rate_limited` + marker. ADU tick recovery flips the
  config back to `active` after 3 days (same query as
  `fb_rate_limited`/`page_restricted`) and reactivates the
  destination (status `active`, marker + anchor cleared) so the
  card never shows a stale parked label; next job re-probes,
  failure re-parks. Hub display: rate-limited destination with the
  `page_not_accessible` marker reads "Page not accessible".
- Auto Repost (mirror tick): mapped `page_not_accessible` stamps
  the mirror's `fb_status` + `fb_rate_limited_at` anchor; the
  own-cooldown skip and stale display rule cover it like
  `page_restricted`; target checkability already keys off the
  destination's coarse `rate_limited` + anchor. Clean check after
  the window clears the detail; failure re-parks.
- Publish Now / retry guards and destination-enqueue readiness
  treat fresh `page_not_accessible` like fresh `page_restricted`
  (blocked with the existing label; stale reads active).

No migration: `page_not_accessible` already exists in every enum,
marker allowlist and CHECK constraint; coarse `rate_limited` and
the anchor already exist. Contracts first is satisfied by the
existing values; only classifier/read-mapping behaviour changes.

Reason recorded: the publish log / job `last_error` / mirror
`last_error` already store the raw Graph message and code 190;
the marker records the reason on the destination. No page enters
error without a recorded reason (standing rule) — the parked state
is needs-attention with the existing label while fresh.

## Backfill (script in this PR, NOT run)

`apps/web/scripts/backfill-page-deactivated-360.mjs`, dry-run by
default, `--apply` only on Shahzeb's word after merge+deploy:

- Find the mislabelled population from the recorded error itself:
  `publish_logs` rows with `error_code = 190` and the evidenced
  message (Schedule/Auto Repost settle path), ADU jobs with
  `last_error_code = '190'` + the message, mirrors with the message
  in `last_error`. The destination/account on those rows is the
  dead page; its account + sibling destinations/configs flipped
  `expired`/`invalid_token` at that second are the restore set.
- Prove token validity before restoring: decrypt the account token
  and read `/me/accounts` live (repair-308 pattern). Account token
  dead → nothing restored, reported. Page returned with a token →
  healthy; dead page not returned / no token → stays in error,
  relabelled to the parked `page_not_accessible` shape with the
  anchor at the original flip time (so re-probe timing is honest).
- Restore = status flips only: account `expired` → `active`;
  healthy sibling destinations error/`invalid_token` → `active`
  (marker + anchor cleared); ADU configs `invalid_token` →
  `active`; mirrors flipped by this error → detail cleared.
  Nothing deleted, no token rewrites, no follower/analytics touch.
- Counts before/after printed; idempotent (guarded updates,
  already-restored rows skipped); concurrent change reported, not
  clobbered. Dry-run writes nothing and still proves tokens
  (Graph reads only).
- Expected scope: evidenced minimum 1 account / 5 pages (Team X
  profile 184: 1 dead + 4 siblings). A live read-only count was
  not reachable from the builder environment (Supabase/Doppler
  connector 401); the dry-run prints the exact population before
  any write — recount there, do not assume.
- Load-mechanics fix (2026-12-22, post-merge dry-run): the real
  population is 285 accounts / 842 dead destinations. The merged
  script chunked IN lists by 500 IDs with no row pagination — one
  destinations load returned 1,535 rows into PostgREST's 1,000-row
  cap (silent truncation) and the 500-ID configs load died with
  `fetch failed` (URL length). Fix: 50-ID chunks and range
  pagination on every chunked load, failing loud before any write
  if a load cannot complete. Population, proof, flips, counts and
  idempotency unchanged; still dry-run by default, `--apply` only
  on Shahzeb's word.

## Acceptance criteria

1. Exact evidenced error (190 + message) classifies
   `page_not_accessible`, account active, no reauth — in
   `evaluateGraphApiError`, `evaluateAduPublishError`, the worker
   publisher outcome (Schedule), the ADU tick decision, and the
   mirror mapping (Auto Repost). Siblings untouched (no account
   flip anywhere on this path).
2. Genuine account-death 190s unchanged: subcodes 458/460/463 and
   generic token-invalid 190 still expire the account /
   `invalid_token`; checkpoint/missing-access/developer-app
   subcodes unchanged.
3. Parked page unclaimable while fresh (consumer readiness +
   claim shape); after 3 days it reads active and the next attempt
   re-probes; success reactivates that page only; failure re-parks
   with fresh anchor + recorded reason. ADU recovery and mirror
   cooldown/display covered by tests.
4. Existing label/copy everywhere; no frontend file changes except
   server read-mapping/guard logic (no component/copy change).
5. Negative control: classifier reverted ⇒ the new tests fail.
6. Backfill script dry-run default, guarded, idempotent, counts
   before/after; not run against live data in this PR.
7. Local build/lint/typecheck/tests green for affected packages;
   CI green except named standing waivers.
