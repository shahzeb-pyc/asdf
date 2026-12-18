# Spec 341 — Rate limiter: fail open for authenticated UI routes, log the Redis error, cut Redis volume

Approved by Shahzeb 2026-12-18 18:56 PKT. Backend-only; no frontend change.

## Incident

2026-12-18 ~18:33 PKT: Upstash Redis checks began intermittently throwing.
`apps/web/src/lib/rate-limiter.ts` is fail-closed, so every limited route
denied with "Too many requests. Please wait 60 seconds before trying
again." (hard-coded `retryAfterSeconds: 60`). Workspace switch (11
calls/3h vs 30/min limit) and harvest mint (994/1,415 denied in 30 min)
both 429'd. The underlying Redis error was not visible in Workers logs —
only our message plus a stack — so quota vs outage could not be told apart.

## Fix (exactly the approved scope)

1. **Log the underlying error.** The fail-closed/fail-open log line embeds
   the error name, message, and code/status when present, in the message
   string itself (Workers log serialization dropped the separate error
   argument's text) and in structured context.
2. **Fail open on Redis errors for an explicit allowlist** of
   session-authenticated, non-sensitive UI route prefixes. Default for
   anything unclassified stays fail-closed. Genuine over-limit (Redis
   healthy, limit exceeded) still denies on every route, allowlisted or
   not — fail-open applies only when the check itself throws.
3. **Cut Redis command volume:** `analytics: false` on the Upstash
   Ratelimit instances (analytics writes cost extra commands per check).

Out of scope: Cloudflare-native rate limiting, any limit/window change,
harvest batch-mint migration, Upstash plan changes. OTP lockout trio
unchanged (fail-closed; only its log line gains the error detail).

## Route classification (every limiter prefix in apps/web)

Policy is keyed by the bucket-key prefix (segment before the first `:`),
centralised as `FAIL_OPEN_RATE_LIMIT_PREFIXES` in `rate-limiter.ts`.
Call sites are unchanged.

### Fail OPEN on Redis error (allowlist)

| Prefix | Route | Why safe |
|---|---|---|
| `workspaces_switch` | POST /api/workspaces/switch | Session required immediately after; navigation only |
| `workspaces_update` | PATCH /api/workspaces | Session + owner-scoped rename |
| `tenant_accounts_list` | GET /api/tenant/[subdomain]/accounts | Session-authenticated list read |
| `tenant_social_list` | GET /api/tenant/[subdomain]/accounts/social | Session-authenticated list read |
| `tenant_social_detail` | GET /api/tenant/[subdomain]/accounts/social/[destinationId] | Session-authenticated read |
| `tenant_posting_save` | PUT /api/tenant/[subdomain]/settings/posting | Session + own-account settings save |

Note: on these routes the limiter runs before the session check, so
fail-open during a Redis outage also lets unauthenticated requests reach
the session check — which still rejects them (401). Only throttling is
lost, never authentication.

### Fail CLOSED (unchanged behaviour)

- Auth/OTP: `login`, `signup`, `verify_otp`, `resend`, `forgot`,
  `forgot_resend`, `reset_pwd`, `auth_facebook_initiate`,
  `auth_facebook_callback`, `auth_facebook_vinsmoke_callback`
- Connect: `connect_initiate`, `connect_platform_callback`,
  `connect_complete`
- Connect-link minting: `tenant_magic_link`, `tenant_magic_link_bulk`,
  `instagram_magic_link`
- Secrets: `tenant_byoc_reveal`, `tenant_byoc_save`,
  `tenant_platform_credentials_reveal`, `tenant_platform_credentials_save`
- Upload/mint: `tenant_upload_url`, `tenant_multipart_initiate`,
  `tenant_multipart_part`, `tenant_multipart_complete`,
  `tenant_multipart_abort`, `tenant_billing_screenshot_upload`
- Publishing/destructive/external-burn: `tenant_publish_now`,
  `tenant_destination_publish_now`, `tenant_destination_retry`,
  `tenant_destination_enqueue`, `tenant_bulk_delete`,
  `tenant_pages_import`, `tenant_account_discover`,
  `tenant_account_disconnect`
- Unauthenticated/other: `csp_report`, `referral-validate`,
  `workspaces_create` (workspace-spam surface; stays closed)

## Acceptance criteria

- Redis check throws + allowlisted prefix → request allowed
  (`allowed: true`), log line carries the underlying error message.
- Redis check throws + any other prefix → denied exactly as today
  (`allowed: false, retryAfterSeconds: 60`), log line carries the
  underlying error message. Old behaviour for fail-closed routes unchanged.
- Redis healthy + over limit → denied on both classes.
- `analytics: false` on Ratelimit instances.
- No limit values, windows, bucket keys, or call sites change.
- Behavioural tests prove the above; negative control: the fail-open and
  error-in-log tests fail against the pre-fix code.

## Scope change 2026-12-18 19:00 PKT — kill-switch (same PR)

Shahzeb: "remove upstash like pause it completely have a switch for
this", then "do it fast right now" (429s live, blocking him + harvest).

- **Kill-switch:** `RATE_LIMITER_PAUSED=true` (exact lowercase, same
  convention as `MAINTENANCE_MODE`) pauses the limiter completely:
  zero Redis calls, every check passes on every route including
  auth/OTP/mint, OTP lockout trio no-ops. Unset/other = active,
  behaviour exactly as before. Trade-off accepted: no brute-force
  throttling while paused.
- **Fast path checked and rejected:** emptying/removing the Upstash
  env vars does NOT pause cleanly — `getRedis()` throws on missing
  config and the catch fail-closes (denies everything), and
  `lib/env.ts` lists both vars as required. Prod env untouched.
- **Env path:** Doppler `prd` → GitHub secrets sync → deploy-web.yml
  optional-secret allowlist → Worker secret. Flipping = set
  `RATE_LIMITER_PAUSED` in Doppler prd + redeploy (env changes need a
  deploy). The GitHub secret is also set directly so the merge deploy
  itself lands paused; Doppler remains the durable source (a sync
  from Doppler without the value could overwrite the GitHub copy —
  set it in Doppler to make the pause durable, `false` there +
  redeploy to resume).
- Fail-open classification kept in this PR (already built + tested;
  protects navigation after unpause if Redis blips again).

Acceptance additions: paused → no Redis call, UI + abuse routes pass,
lockout no-ops; unpaused + Redis throws → fail-open proceeds,
fail-closed 429s; unpaused + genuine over-limit → denied.
