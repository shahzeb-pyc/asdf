# Spec 367 — Date-triggered test fixtures

Approved by Shahzeb 2027-01-01 ("Merge #479 and fix the date fixtures
too"). No auto-merge; merge tap is his.

## Bug

CI went red at 2027-01-01 00:00 UTC with no code change: 14 worker
publish-consumer tests and 16 e2e schedule/add-page timeouts. Fixtures
hardcoded `token_expires_at` / `periodEndsAt` / `ends_at` =
`2027-01-01T00:00:00Z` intending "future"; at midnight they became
"expired", so publish readiness deferred every fixture account and
e2e tenants rendered as expired-plan.

## Fix

Test/fixture code only, no production change. Every future-intended
hardcoded expiry that is compared against the real clock becomes
relative: `new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString()`
(30 days, matching a paid period / token lifetime scale). The SQL
migration test seed uses `now() + interval '30 days'`. Paid-plan
entitlement mocks whose period end was already in the past
(2026-11-30 / 2026-12-07) get the same relative end; expired-plan
mocks keep past dates deliberately.

## Deliberately left fixed (sweep result)

- Explicit/injected `now`: consumers-readiness (now=2026-10-30),
  insights-followers-tick (now=2027-01-01), refresh.test (fake timers
  at 2026-10-22, incl. its 2027-10-22), billing-entitlement /
  entitlement / downgrade / mirror suites (now passed in), x-publisher
  (NOW constant), youtube-api (pure function of its argument),
  calendar-utils (2028 leap-day expectation),
  facebook-reconnect-matching (expiry passed as an argument).
- Past dates that mean "expired": instagram-accounts 2026-10-01,
  instagram-account-card, accounts-cards-size, billing-purchase
  expiredEntitlement, prefetch parity, boundary-validation.
- Far-future `2099-01-01` fixtures: semantics are "never expires";
  not imminent, left as the existing house convention.
- Historical/created_at/display dates: never compared to now.

## Acceptance

- Affected worker suites and web unit suites pass now, and the
  relative computation cannot rot at a calendar boundary.
- e2e tenant fixture no longer expires; e2e specs using it pass.
- Local green for affected packages; CI green except the
  pre-existing Dependency Audit red (zero dependency changes).

## Addendum (CI on this PR)

Build/Test had one remaining failure, not date-related:
media-import-modal.test.tsx still expected 3 concurrent uploads;
spec 366 (merged in #479) set MAX_CONCURRENT_UPLOADS = 2. The stale
test is updated to 2 in flight / three queued. A stale
"3-concurrency engine" comment remains in media-import-modal.tsx
(production file, left untouched to keep this PR test-only).
