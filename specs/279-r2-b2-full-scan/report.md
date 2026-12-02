# R2 → Backblaze B2 full-codebase scan — report

- **Base audited:** `origin/main` @ `7ddf37cc` (PR #370, spec 273, merged 2026-12-02 20:10 PKT)
- **Scan date:** 2026-12-02 ~20:30 PKT
- **Method:** read-only. Six scanner subagents (web routes/lib, web components/tests,
  worker + download workers, media-gateway + downloader + scraper, packages/contracts,
  workflows/wrangler/env) read current main via `git show origin/main:<path>` / `git grep`.
  No code changed, no live B2/R2 calls. Contested claims re-verified by the coordinator
  against the code before inclusion.
- **Context:** production writes flipped to B2 on 2026-12-02 01:35:51 PKT. B2 is the write
  backend. R2 fallback in the gateway and dual reads is INTENTIONAL until phase 2f
  removes R2 — intentional fallback is not flagged as a bug anywhere below.

## Count summary

| Severity | Count | Meaning |
|---|---:|---|
| **(A) Broken now, user-facing** | **2** | Both already being fixed by spec 278 (in build now). No *new* (A) proven. |
| **(B) Broken in an edge case, latent, or unproven-but-likely** | **25** | Includes one item (B1) that is likely broken now and needs a single live probe to confirm. |
| **(C) Cleanup / dead R2 references for phase 2f** | **11** | Naming, docs, and removal-blockers. No user impact today. |
| **Total** | **38** | |

## Already covered — not counted as new findings

- **Spec 273 (merged, PR #370):** media confirm HeadObject + multipart live S3 calls
  replaced with the signed-fetch transport
  (`apps/web/src/lib/storage-signed-fetch.ts`). Presigning stays on the SDK (crypto-only,
  works). The transport covers Head/Create/ListParts/Complete/Abort multipart only —
  it has **no** get/put/delete/list/copy operations; every other live S3 use is untouched.
- **Spec 278 (coordinator building now, separate worktree — do not touch its files):**
  the two billing R2-only spots, listed below as A1–A2 for completeness. Do not duplicate.

## Corrections to scanner claims (verified by coordinator)

1. **B2 CORS allowed-headers is NOT an open question.** The components scanner flagged
   it as unverifiable from the repo, but the exact rule was set and verified live
   2026-12-02 12:40 PKT: `allowedHeaders: content-type`, PUT preflight 200 for both
   `app.fbuploadpro.com` and `app.sajidaliai.online`, and PUTs proven landing in B2
   at 12:44 PKT. Only the error-copy sub-point survives (B25).
2. **The billing mint route is NOT a third spec-278 spot.** The workflows scanner
   listed `screenshot-upload/route.ts` as minting "a presigned R2 PUT URL", but the
   code mints via `getStorageService().getPresignedUploadUrl(...)` (route.ts:94),
   which delegates to the write backend (B2). Only its header comment says R2 (C10).
3. **The live VPS downloader's public URL is proven correct.** The gateway scanner
   could not verify the server `.env` value, but 74 ADU posts have published from
   B2-buffered reels since the flip, and the publisher fetches `media_url` verbatim —
   a wrong (media-host) value would 404 every one. B11 is a latent rebuild trap, not
   a live break.
4. **The contracts F4 pointer is resolved, not a bug.** Publish Now temp-media
   validation compares the URL against the shared public base (`R2_PUBLIC_URL` value,
   `media.vinsmokemedia.online`), not a literal R2 host. The real finding is B7
   (the check is gated on full R2 credentials being present).

---

## (A) Broken now, user-facing — 2, both already being fixed (spec 278)

### A1 — Billing payment submit verifies the screenshot against R2 only
- **File:** `apps/web/src/app/api/tenant/[subdomain]/billing/payments/route.ts:192-201`
- **Evidence:** `createR2S3Client(r2Config).send(new HeadObjectCommand({ Bucket: r2Config.bucketName, Key: screenshotStorageKey }))`
- **Why it breaks:** screenshots now upload to B2 (mint route → write backend), so the
  R2 HeadObject returns NoSuchKey → `SCREENSHOT_MISSING` (400). Every newly uploaded
  screenshot fails submit. This is the Samina Haider failure (2026-12-02 20:06 PKT).
- **Fix / belongs with:** spec 278 (in build). Verify via signed-fetch HEAD against the
  write backend, R2 fallback on 404.

### A2 — Admin screenshot read is R2-only
- **File:** `apps/web/src/app/api/admin/payments/[paymentId]/screenshot/route.ts:42,81,85`
- **Evidence:** `createR2S3Client(config)` + `new GetObjectCommand({ Bucket: config.bucketName, Key: key })`
- **Why it breaks:** a post-flip (B2) screenshot 404s for the admin at review time, so
  even a payment that got through cannot be approved with its screenshot in hand.
- **Fix / belongs with:** spec 278 (in build). Signed-fetch GET against the write
  backend, R2 fallback on 404.

---

## (B) Broken in an edge case, latent, or unproven-but-likely — 25

### B1 — Remaining live SDK S3 calls from the web worker are the same failure class as spec 273 — probe-or-fix — **PROBED 2026-12-02 ~21:00 PKT: all five operations PASS under workerd; B1 is CLOSED as unproven. See "B1 probe results" at the end of this report.**
- **Files:** `apps/web/src/lib/storage.ts:280-360` (`S3StorageProvider.putObject`,
  `deleteObject`, `copyObject`, `listObjects`, `readObject` — all via
  `this.client.send(...)`); callers: `media/[mediaId]/route.ts:193` (put, thumbnail),
  `:296,371,414,453` (delete), `media/batch/route.ts:138,255` (delete),
  `media/folders/[folderId]/route.ts:380,398` (delete),
  `publishing/publish-now/route.ts:744` (list),
  `instagram/publish-now/route.ts:646` (list),
  `publishing/destination-queue/route.ts:475` (list), `:615-640` (copy), `:736` (sweep list),
  `publishing/publish-now/copy-library-media/route.ts:89` (copy),
  `lib/publishing/post-owned-media.ts:86,121,143`,
  `lib/media-downloader/storage-upload.ts:332` (put)
- **Evidence:** `await this.client.send(new ListObjectsV2Command({ Bucket: this.bucketName, … }))`
  (same shape for Copy/Get/Put/Delete). `storage-signed-fetch.ts:15-28` states: "Only the
  upload paths use this transport … every other live S3 use is untouched by this change."
- **Why it likely breaks:** spec 273 proved the SDK's live-call XML parsing fails
  against B2 in this worker (`Unknown: UnknownError` through
  `S3RestXmlProtocol.deserializeResponse`, HeadObject 4/4 in the worker log, identical
  call fine from a normal server) while presigning (crypto-only) works. These calls
  use the same SDK client/transport. If List/Copy fail, Publish Now post-owned
  existence checks and queue-enqueue staged checks 500/400 and library copies fail
  (`MEDIA_COPY_FAILED`); if Delete fails, media deletes fail; if Put fails, thumbnail
  re-uploads fail. Put/Delete return (near-)empty bodies and are likelier unaffected
  than List/Copy/Get, which parse XML — but that is an inference, not proof.
- **Fix / belongs with:** Bundle W1 (web storage transport completion). Live-probe ONE
  ListObjectsV2, ONE CopyObject, ONE GetObject, ONE PutObject and ONE DeleteObject
  against B2 from the web worker; any UnknownError → extend `S3SignedFetchTransport`
  with list/copy/get/put/delete equivalents and route these ops through it.
  **This is the single highest-priority open item in this report.**

### B2 — Dual provider: one backend's failure fails the whole operation; copy fallback only on NotFound
- **File:** `apps/web/src/lib/storage.ts:418-430` (delete), `:431-445` (copy), `:455-470` (list)
- **Evidence:** list: `const [writeListed, readListed] = await Promise.all([this.write.listObjects(params), this.read.listObjects(params)]);` (no fallback); delete: `Promise.allSettled` then throws the first rejection; copy: `if (!isStorageNotFoundError(err)) { throw err; }` before the R2 Get→Put fallback.
- **Why it breaks:** a transient R2 list failure fails a B2 list (Publish Now existence
  check 500s though B2 holds the object) and vice versa; a delete that succeeded on B2
  but failed on R2 still throws (temp-media DELETE returns 500 `deleted:false` although
  the B2 object is gone); a copy whose write-backend attempt fails with a transport /
  parse error (e.g. B1's UnknownError) never reaches the R2 fallback.
- **Fix / belongs with:** Bundle W1. On list, fall back to the surviving backend's
  listing (log loudly); on delete, fail only when the write backend's delete failed
  (log read-backend failures); on copy, fall back to streamed Get→Put on transport /
  parse errors as well as NotFound.

### B3 — Internal health probe is R2-only; it no longer probes the write backend
- **File:** `apps/web/src/app/api/internal/health/route.ts:135-145`
- **Evidence:** `async function defaultCheckStorage(): Promise<boolean> { const config = getR2Config(); if (!config) return false; … await client.send(new HeadBucketCommand({ Bucket: config.bucketName }) …`
- **Why it breaks:** a B2 outage is invisible (health still reports storage ok), while an
  R2 outage flips `checks.storage` false and the endpoint to `unhealthy`/503 even
  though B2 writes/reads are healthy. At phase 2f, `getR2Config()` is always null, so
  internal health is permanently 503. (R2 HeadBucket itself works from the worker —
  R2 responses parse; the defect is the targeting, not the transport.)
- **Fix / belongs with:** Bundle W1. Probe `getWriteBackendConfig()`'s backend (HeadBucket
  or ListObjectsV2 maxKeys 1 via the signed-fetch transport). Update
  `docs/deployment-guide.md:321`, which still describes it as "an R2 `HeadBucket` probe".

### B4 — Public health reports config OK for B2 without the shared public base, while `getStorageService()` throws
- **File:** `apps/web/src/app/api/health/route.ts:91-104`
- **Evidence:** `storageOk = … ? getR2Config() !== null || getB2Config() !== null : …` —
  `getB2Config()` does not require `R2_PUBLIC_URL`; but `storage.ts:535-541` throws in
  production when B2 is configured without the public base.
- **Why it breaks:** a deploy with B2 vars but missing `R2_PUBLIC_URL` reports
  `config: true` on `/api/health` while every storage call throws. Monitoring blind spot.
- **Fix / belongs with:** Bundle W1. Mirror `getStorageService()`: B2 counts only with a
  valid public base (e.g. `getWriteBackendConfig() !== null || getR2Config() !== null`).
  Do NOT change the response shape.

### B5 — Partial B2 config silently falls back to R2 writes (code + deploy)
- **Files:** `apps/web/src/lib/storage.ts:78-95` (`getB2Config`), `:490-509`
  (`getWriteBackendConfig`), `:531-552` (`getStorageService`);
  `.github/workflows/deploy-web.yml:110-114,121,211-236`
- **Evidence:** `if (!applicationKeyId || !applicationKey || !bucketName || !region) { return null; }`
  then, with no log or throw, `const r2Config = getR2Config(); if (r2Config) return { kind: 'r2', … }`.
  Deploy side: the required-check loop includes all five R2 vars (`:121`) but no B2 var;
  each B2 var is added only `if [ -n "$B2_..." ]`, with `:218` `echo "B2 application key ID is not set yet; deploying without it (storage keeps serving from R2)."`.
- **Why it breaks:** a missing/typo'd `B2_REGION` (or a rotated key not yet set) in prod
  silently flips all writes back to R2 while health stays green. The opposite direction
  is loud (B2 without the public base throws in prod), so this asymmetry hides the
  regression; objects written to R2 after the flip would then be stranded by phase-2f
  removal. The deploy comment is now stale — post-flip, "keeps serving from R2" is a
  regression, not a safe default.
- **Fix / belongs with:** Bundle W2 (B2 config fail-loud). In production, if any B2 var
  is set but not all, throw / log loudly naming the missing vars instead of silently
  selecting R2; make all four B2 vars required in the deploy check (or fail the deploy
  when the set is partial); update the stale comments.

### B6 — Boot gate still requires R2 vars in production, so B2-only is impossible
- **Files:** `apps/web/src/lib/env.ts:32-36,42-54,78-81`;
  `apps/web/src/instrumentation.ts:24-25`; `.github/workflows/deploy-web.yml:110-114,121`
- **Evidence:** `REQUIRED_ENV_VARS` includes `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`,
  `R2_SECRET_ACCESS_KEY`, `R2_BUCKET_NAME`; B2 vars are only in `OPTIONAL_ENV_VARS`.
  The OPTIONAL comment says "B2-only once R2 is retired", but the REQUIRED list
  contradicts it. `R2_PUBLIC_URL` is *not* in `REQUIRED_ENV_VARS`, yet B2 writes need
  it — `getWriteBackendConfig()` returns null without the shared public base.
- **Why it breaks:** removing the R2 vars today would fail prod boot entirely, not just
  storage. Phase 2f cannot remove R2 without also editing `env.ts`.
- **Fix / belongs with:** Bundle W2 (and the phase-2f pass). Make the boot check
  either/or — R2 set, or B2 set plus a valid public base; add `R2_PUBLIC_URL` to the
  required set (or rename the shared base) before then. Until 2f, record that R2 vars
  must stay.

### B7 — Publish Now temp-media verification is gated on full R2 config (FB + IG)
- **Files:** `apps/web/src/app/api/tenant/[subdomain]/publishing/publish-now/route.ts:761-775`;
  `apps/web/src/app/api/tenant/[subdomain]/instagram/publish-now/route.ts:663-677`
- **Evidence (FB):** `const config = getR2Config(); … publicBase = stripped config.publicUrl` …
  `if (!publicBase || !keyMatchesUrl || …) return 400 'The uploaded media could not be verified. Please try again.'`
- **Why it breaks:** the public base is backend-agnostic (shared `R2_PUBLIC_URL`), but
  the code derives it only when **all** R2 credentials are present. Temp uploads already
  land in B2 (temp-media route mints via `getStorageService()` → B2 write). It works
  today only because R2 creds are still set; remove any one R2 var and every temp-media
  Publish Now (FB + IG) is rejected 400 even though the object exists in B2 and the URL
  is valid.
- **Fix / belongs with:** Bundle W3. Derive the base with `getPublicBaseUrl()`
  (`lib/storage.ts:193`) or compare against `storage.getPublicUrl(media.tempKey)`; drop
  the `getR2Config()` import from both routes. (At 2f this becomes A — see C3.)

### B8 — Download-worker still writes all Media Library downloads to R2, and has no deploy workflow
- **Files:** `apps/download-worker/src/index.ts:27,154,171`;
  `apps/download-worker/src/r2-sink.ts:55,97-205`;
  `apps/download-worker/wrangler.toml:25-27`; no `deploy-download-worker.yml` in
  `.github/workflows/`
- **Evidence:** `[[r2_buckets]] binding = "MEDIA_BUCKET", bucket_name = "fbuploadpro-media-prod"`;
  `r2-sink.ts:12-14`: "The R2 BINDING replaces the AWS SDK entirely: no S3 client, no presigner…"
- **Why it breaks:** the web's dual provider writes B2, but this worker was never flipped,
  so every download-job file and video thumbnail still lands **only in R2**. Today it
  still serves (gateway's intentional R2 fallback), so it is not user-visible breakage
  yet — but (a) it contradicts "B2 is the write backend", (b) at phase-2f R2 removal
  every file downloaded through this path 404s unless migrated, and (c) in-flight
  multipart checkpoints in `media_download_jobs.r2_upload_id` / `checkpoint_parts`
  (`apps/download-worker/src/store.ts:128,188-193`) hold R2 multipart upload IDs/ETags
  that cannot resume against B2.
- **Fix / belongs with:** Bundle W4. First confirm liveness: is the worker deployed and
  is `DOWNLOAD_CONSUMER_URL` set (the web enqueues to it via
  `apps/web/src/app/api/tenant/[subdomain]/downloader/route.ts:89`)? If live, port it to
  a B2-backed sink using the spec-273 signed-fetch transport (no live SDK in a Worker),
  keeping the identical key layout and shared public base; drain or drop in-flight
  checkpoints at the flip. Add a `deploy-download-worker.yml` mirroring
  `deploy-tiktok-downloader.yml`. If it was never deployed / is superseded, delete it
  instead — do not flip dead code.

### B9 — TikTok-downloader still writes the ADU buffer to R2 only (dormant re-enable trap)
- **Files:** `apps/tiktok-downloader/src/index.ts:21,32,50`;
  `apps/tiktok-downloader/src/pipeline.ts:285,329-333,601`;
  `apps/tiktok-downloader/wrangler.toml:23-25`;
  `.github/workflows/deploy-tiktok-downloader.yml:6,65-69`
- **Evidence:** `[[r2_buckets]] binding = "ADU_BUFFER", bucket_name = "fbuploadpro-adu-buffer"`;
  `pipeline.ts:6`: "bytes straight to the shared ADU R2 buffer".
- **Why it breaks:** dormant today (no `[triggers]` cron — "TikTok downloads moved to the
  VPS downloader… re-add `crons` to re-enable it"), and the live VPS downloader already
  has the B2 flip. But the Worker is still deployed on every push touching it, so
  re-adding the cron — or any rollback to it — silently splits the buffer across
  backends with identical keys: the gateway fallback masks it today, phase-2f removal
  orphans the R2 half.
- **Fix / belongs with:** Bundle W5. Before any re-enable, port it to the B2 S3 upload
  like the VPS downloader (same `adu-buffer/{configId}/{reelId}.mp4` layout, same public
  base) — or delete the Worker at 2f if the VPS is the permanent TikTok path.

### B10 — VPS downloader silently defaults to R2 when no B2 vars are set
- **Files:** `apps/adu-downloader/config.py:62,66-111`;
  `apps/adu-downloader/.env.example:7-8`;
  `apps/adu-downloader/tests/test_storage_backend.py` (`test_r2_default_when_no_b2_vars`)
- **Evidence:** `config.py:70-72` — "None of the four B2 vars set -> today's R2 behaviour exactly.";
  `config.py:98-104` — the fall-through returns `StorageBackend(backend="r2", endpoint_url=f"https://{env.get('R2_ACCOUNT_ID', '')}.r2.cloudflarestorage.com", …)`.
- **Why it breaks:** a server rebuild, `.env` regeneration from the template, or a lost var
  silently resumes writing buffer objects to R2. Reads still *appear* healthy because
  the gateway's B2-404 → R2 fallback masks it, but new objects land on the deprecated
  backend and phase-2f R2 removal would then 404 them. Related trap: the web app's
  `B2_BUCKET_NAME` is **never read** by the downloader (`_B2_SELECTOR_VARS =
  ("B2_APPLICATION_KEY_ID", "B2_APPLICATION_KEY", "B2_REGION")`, `:62`) — an operator
  who sets only the web-app B2 vars leaves the downloader on R2 with no warning.
- **Fix / belongs with:** Bundle D1. Post-flip, fail loud at import when no B2 vars are
  set (or require an explicit `ADU_STORAGE_BACKEND=r2` opt-in to stay on R2). Do **not**
  fix by aliasing `B2_BUCKET_NAME` — that is the media bucket, not the buffer bucket
  (`.env.example:10-11` correctly warns of this). Update `.env.example` and the
  `test_r2_default_when_no_b2_vars` test to match.

### B11 — VPS downloader's public URL is unvalidated, and repo docs point it at the wrong bucket host
- **Files:** `apps/adu-downloader/config.py:36-37,114-117`; `apps/adu-downloader/README.md:52,61`
- **Evidence:** `config.py:114-117` — `public_url_for_key` only checks non-empty:
  `if not R2_PUBLIC_URL: raise …; return f"{R2_PUBLIC_URL}/{key.lstrip('/')}"`.
  `config.py:36` / `README.md:61` — "Same value as the web app's R2_PUBLIC_URL."
  The web app's `R2_PUBLIC_URL` is `https://media.vinsmokemedia.online`, the **media**
  bucket host (`apps/web/src/lib/storage.ts:186-194`), while buffer keys need the adu
  host → `fbuploadpro-adu-buffer` (`apps/media-gateway/src/index.ts:152-155`). The
  correct value (`adu.vinsmokemedia.online`) appears **nowhere** in `apps/adu-downloader`
  or `apps/worker/src`.
- **Why it breaks:** following the repo's instructions produces
  `media_url = https://media.vinsmokemedia.online/adu-buffer/<config>/<reel>.mp4`, which
  404s on B2 (wrong bucket) and 404s again on the R2 media fallback — the reel is marked
  downloaded but unpublishable. The live server value is proven correct (74 ADU posts
  published from B2-buffered reels since the flip, publisher fetches `media_url`
  verbatim), so this is a latent rebuild trap, not a confirmed live break.
- **Fix / belongs with:** Bundle D1. Validate at import that `R2_PUBLIC_URL`'s host serves
  the buffer bucket (adu gateway host, or the B2 buffer friendly URL); rename the var
  to something like `ADU_PUBLIC_URL`; correct `README.md:52,61` and the `config.py:36`
  comment to name the adu host explicitly.

### B12 — `B2_REGION` is unvalidated in the VPS downloader
- **File:** `apps/adu-downloader/config.py:83-86`
- **Evidence:** `endpoint_url=f"https://s3.{b2_values['B2_REGION']}.backblazeb2.com"` — no
  format/region check; `get_s3_client` (`r2_upload.py:34-55`) only checks credentials.
- **Why it breaks:** an AWS-style value (`us-west-2`) or a region that doesn't match the
  bucket builds an invalid endpoint; the failure surfaces at the first `upload_fileobj`,
  the reel is marked failed and retried forever, instead of failing at import like a
  partial config does. Currently not present (live B2 uploads proven), so latent.
- **Fix / belongs with:** Bundle D1. Validate `B2_REGION` at import against the B2 shape
  (`^(us|eu)-[a-z]+-\d{3}$`, e.g. `eu-central-003` as used in `test_storage_backend.py`).

### B13 — Gateway caches B2 404/410 (and 5xx) subrequest responses for up to 3600s
- **Files:** `apps/media-gateway/src/index.ts:63,178-181`
- **Evidence:** `:63` — `const ORIGIN_CACHE_TTL_SECONDS = 3600;` — `:178-181` — one shared
  init for **both** origins: `const originInit: RequestInit = { method: request.method, cf: { cacheTtl: ORIGIN_CACHE_TTL_SECONDS, cacheEverything: true } };`
  reused for the B2 fetch (`:186`) and the R2 fallback fetch (`:255`). No `cacheTtlByStatus`.
- **Why it breaks:** `cacheTtl` forces Cloudflare to cache the response regardless of
  headers (Cloudflare's own default edge TTL for 404/410 is 3m; a flat `cacheTtl`
  overrides that upward). So a B2 404 for a key can be cached at the edge: an object
  uploaded to B2 **after** a miss keeps falling back to R2 (stale copy) or 404ing (no R2
  copy) until the cached miss expires — e.g. a publish-time fetch of a just-uploaded
  buffer object, or a backfilled object requested during the backfill window. A
  transient B2 500 cached under the B2 URL makes the retry loop re-read the cached 500
  three times, so 502s persist after B2 recovers. A B2 200 cached for 3600s means a
  same-key overwrite (the downloader re-uploads the deterministic key
  `adu-buffer/<config>/<reel>.mp4` on retry) serves stale bytes for up to an hour.
  (Already noted by the PR #350 verifier as "gateway edge-caches B2 404s up to 1h" —
  known, still unfixed.)
- **Fix / belongs with:** Bundle G1. Use `cacheTtlByStatus: { "200-299": 3600, "206": 3600,
  "404": 0, "410": 0, "500-599": 0 }` (or a separate no-store init for the miss path),
  and add a test asserting the `cf` options.

### B14 — Gateway R2 fallback is fetched once, with no retry
- **File:** `apps/media-gateway/src/index.ts:253-258`
- **Evidence:** `fallbackResponse = await fetch(fallbackUrl, originInit);` — no loop, no
  Retry-After handling — vs B2's 3-attempt loop with backoff (`:193-220`).
- **Why it breaks:** every pre-flip object depends on this path; a transient R2 blip
  (429/5xx) turns a servable old object into a 502, while the identical B2 blip is retried.
- **Fix / belongs with:** Bundle G1. Retry the fallback the same bounded way as B2
  (max ~3 attempts, honor Retry-After, cap delay), or at least one retry on 429/5xx.

### B15 — Gateway converts B2 416 (and other non-transient 4xx) to 502 instead of passing through
- **File:** `apps/media-gateway/src/index.ts:234-241`
- **Evidence:** `if (!FALLBACK_STATUSES.includes(b2Response.status)) { … return textResponse('Bad gateway', 502); }` — `FALLBACK_STATUSES = [404, 410]` (`:76`). Any other non-2xx — 400, 401, 403, **416** — becomes 502.
- **Why it breaks:** B2 returns 416 Range Not Satisfiable for an out-of-range byte-range
  request (e.g. a player seeking past EOF after a file was replaced/truncated). The
  client gets 502 Bad Gateway instead of the correct 416, which misleads players and
  debugging. (403-after-retries → 502 is acceptable fail-loud.)
- **Fix / belongs with:** Bundle G1. Pass through 416 (and consider 400) with the origin
  status; keep 502 for 5xx, exhausted retries, and fetch throws. Add a test (existing
  tests cover 403 → 502, but no 416/400 case).

### B16 — Backfill script is R2-only (wrong results if run now)
- **File:** `apps/web/scripts/backfill-post-owned-media.mjs:54-55,134-150,261-266,298`
- **Evidence:** env list is `R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY,
  R2_BUCKET_NAME, R2_PUBLIC_URL`; `endpoint: \`https://${accountId}.r2.cloudflarestorage.com\``;
  `new CopyObjectCommand({ Bucket: bucket, CopySource: \`${bucket}/${encodedSource}\`, … })` (R2→R2 only).
- **Why it breaks:** library files uploaded after the flip live only in B2, so their
  CopyObject hits NoSuchKey and the row is misreported as "source bytes already gone
  from storage" (unrecoverable) when the bytes exist in B2; copies it does make land in
  R2, not the write backend. The script is shipped unapplied / owner-tap only and
  failures leave rows untouched, so this is not live user-facing breakage — but running
  it as-is now produces wrong results.
- **Fix / belongs with:** Bundle M1. Resolve the active backend (B2 vars when present),
  copy B2→B2, or R2→B2 via Get→Put like `DualStorageProvider.copyObject`; accept `B2_*` env.

### B17 — Multipart public URLs are built without per-segment encoding
- **File:** `apps/web/src/app/api/tenant/[subdomain]/media/multipart/multipart-lib.ts:111-116`
- **Evidence:** `export function getMultipartPublicUrl(config: SingleBackendConfig, key: string): string { const trimmedBase = trimTrailingSlashes(config.publicUrl); const trimmedKey = key.replace(/^\/+/, ''); return \`${trimmedBase}/${trimmedKey}\`; }` — no `encodeStorageKey`, unlike `storage.ts:338-342` `getPublicUrl()` and the confirm verifier (`media/confirm/route.ts:64-66`), both of which encode. The function's own comment ("same construction as the storage providers") is false.
- **Why it breaks:** a multipart upload whose filename contains spaces/non-ASCII gets an
  unencoded `publicMediaUrl`/`publicThumbnailUrl` from initiate. The composer takes it
  verbatim into the post payload (`composer-staged-upload.tsx:317,373`) with no confirm
  step to heal it, while the same file via single-PUT gets an encoded one — the exact
  spec-257 failure mode (Meta's fetcher can't fetch the unencoded URL), reintroduced on
  the multipart path only. Filenames are sanitised (spaces → `_`) but non-ASCII letters
  (`\p{L}`) survive. Library multipart is saved because confirm recomputes an encoded URL.
- **Fix / belongs with:** Bundle U1. Use `encodeStorageKey(trimmedKey)` here, or reuse the
  storage provider's `getPublicUrl` (one-line, server-side).

### B18 — Composer thumbnail PUT ignores HTTP errors and reports success
- **File:** `apps/web/src/components/pages/dedicated/create-posts/composer-staged-upload.tsx:214-219`
- **Evidence:** `await fetch(thumbnailUploadUrl, { method: 'PUT', headers: { 'Content-Type': 'image/webp' }, body: frame.blob, }); return true;` — no `response.ok` check.
- **Why it breaks:** any HTTP error (e.g. B2 403 `SignatureDoesNotMatch`) still returns
  `true`, so the caller stores `publicThumbnailUrl` (`:362-364`) for a thumbnail that
  does not exist. The library engine's equivalent *does* check
  (`media-import-upload-engine.ts:701` — `return thumbRes.ok ? presigned.publicThumbnailUrl : null;`).
  A B2-specific thumbnail failure becomes a silently broken thumbnail on the staged post
  instead of the intended no-thumbnail fallback.
- **Fix / belongs with:** Bundle U1. Mirror the engine: `const res = await fetch(...); return res.ok;` (keep the existing `catch → false` for CORS/network throws).

### B19 — Screenshot PUT misclassifies any storage 4xx as "wrong file format"
- **File:** `apps/web/src/lib/billing/screenshot-upload.ts:98-111`
- **Evidence:** `if (response.status >= 500) { … 'network' … } throw new ScreenshotUploadError('rejected', 'The screenshot was rejected. Try a PNG, JPG, WebP, or GIF image under 10 MB.', response.status);`
- **Why it breaks:** a presigned storage PUT performs no format validation — the mint route
  already validated the MIME type. A B2 403 (signature mismatch, expired URL, bucket
  policy) or 400 therefore cannot mean "wrong format", yet the user is told exactly
  that and will re-pick the same valid file in a loop that can never fix a backend
  failure. This is user-facing checkout copy, surfaced in `purchase-view.tsx:669-681`
  via `mapUploadError`. Locked in by test: `apps/web/tests/lib/billing-screenshot-upload.test.ts:110-117` asserts a 400 PUT maps to kind `'rejected'`.
- **Fix / belongs with:** Bundle U1. Map storage-PUT 4xx (at minimum 400/403) to
  `'network'`/`'unknown'` with a "could not be saved, try again / contact support"
  message; reserve `'rejected'` for a validation the storage PUT can actually perform
  (none exists today). Update the test at `:110-117` accordingly.

### B20 — Multipart part PUT sends a `Content-Type` the presigned URL was never signed with (needs a live >8 MiB test)
- **Files:** `apps/web/src/components/media/media-import-upload-engine.ts:523-524`;
  `apps/web/src/components/pages/dedicated/create-posts/composer-staged-upload.tsx:98-99`;
  `apps/web/src/app/api/tenant/[subdomain]/media/multipart/part-url/route.ts:57-61`
- **Evidence:** client: `xhr.open('PUT', uploadUrl, true); xhr.setRequestHeader('Content-Type', mimeType);` — server: `new UploadPartCommand({ Bucket, Key, UploadId, PartNumber })`, **no `ContentType`**. Single-PUT and thumbnail PUTs are consistent — `PutObjectCommand` is signed *with* `ContentType` and the client sends exactly that value — part PUTs are the only flow where the client adds a header the signature never covered. This worked against R2; B2's S3 implementation may treat an unsigned `Content-Type` on a presigned `UploadPart` differently, and the repo cannot settle it.
- **Why it breaks:** only files over the 8 MiB threshold (`MULTIPART_THRESHOLD_BYTES` /
  `MULTIPART_PART_SIZE_BYTES` = 8 MiB; 8 MiB parts are above B2's 5 MiB non-final-part
  minimum, so part sizing itself is fine). A failure here breaks exactly large video uploads.
- **Fix / belongs with:** Bundle U1. Live-test one >8 MiB library upload and one >8 MiB
  composer upload against B2. If B2 rejects it, either sign `ContentType` in the
  `UploadPartCommand` (and keep the client header identical) or drop the client
  `Content-Type` header on part PUTs.

### B21 — No B2 incomplete-multipart lifecycle rule exists in the repo (cost leak)
- **Files:** `apps/web/src/components/media/media-import-upload-engine.ts:585-586`;
  `apps/web/src/app/api/tenant/[subdomain]/media/multipart/abort/route.ts:14-15`;
  `apps/web/src/components/pages/dedicated/create-posts/composer-staged-upload.tsx:385-386`
- **Evidence:** "Best effort only — R2 aborts incomplete multipart uploads on its own lifecycle…"
  / "(R2 also aborts incomplete multipart uploads on its own lifecycle.)" Abort is
  best-effort and failures are swallowed (`console.warn` only). No lifecycle rule, sweep,
  or cron for incomplete multipart uploads exists anywhere in `apps/web/src`.
- **Why it breaks:** if B2 has no equivalent auto-abort lifecycle rule configured in the
  console, every failed abort — and every tab closed mid-multipart — leaves uploaded
  parts in the B2 bucket indefinitely, charged as storage, with no code path that ever
  cleans them.
- **Fix / belongs with:** Bundle U1 (console step, not code). Verify in the B2 console
  whether an incomplete-multipart lifecycle rule exists for the media bucket; if not,
  add one (and/or a server-side sweep of stale `uploadId`s). Rename the R2 comments
  regardless (see C9).

### B22 — X publisher assumes media URLs report Content-Length, citing R2
- **File:** `apps/worker/src/x-client.ts:24-25,298,319-322`
- **Evidence:** "R2 public URLs report a length, so the streaming path is the production path" …
  `const sourceRes = await this.fetchFn(input.sourceUrl)` … "No Content-Length: the initialize call needs the total up front… `// Documented fallback only — R2 URLs report a length.` `const segments: Uint8Array[] = []`".
- **Why it could break:** if the gateway serving B2 objects ever returns a chunked /
  no-`Content-Length` response, X media upload falls back to buffering the **entire file
  in Worker memory** before uploading — the streaming path is lost, and a large video
  risks Worker memory limits. Not verified (no live calls in this audit), and B2 S3
  `GetObject` itself returns Content-Length, so this is a verify-first item, not
  confirmed breakage. Contrast: Facebook's streaming fallback
  (`apps/worker/src/fb-client.ts:1071`) has no Content-Length dependency.
- **Fix / belongs with:** Bundle X1. Confirm the media gateway preserves `Content-Length`
  for B2-served objects (one header check); if it doesn't, treat the no-length path as
  a real code path — add a size cap / test for it rather than relying on the comment.

### B23 — Composer and Publish-Now PUTs have no timeout/watchdog (pre-existing, low priority)
- **Files:** `apps/web/src/components/pages/dedicated/create-posts/composer-staged-upload.tsx:90-121`;
  `apps/web/src/components/pages/publish-now/publish-now-page.tsx:866-872`;
  `apps/web/src/components/instagram/publish-now/instagram-publish-now-page.tsx:530-536`
- **Evidence:** `putWithProgress` — XHR with progress/cancel but no timeout and no
  inactivity watchdog; temp-media `fetch(upload.uploadUrl, { method: 'PUT', … })` with no
  `AbortSignal`/timeout. Contrast: the library engine has a 60 s inactivity watchdog
  (`UPLOAD_INACTIVITY_TIMEOUT_MS`, `:60-62`, `:263-268`) and the screenshot flow has a
  120 s `AbortSignal.timeout` (`screenshot-upload.ts:36,76-82`). In the composer, a hung
  PUT also stalls the sequential queue (`runningRef`/`runQueue`, `:425-444`) so later
  files never start.
- **Why it matters:** not B2-caused, but a B2 stall/slow-part now hangs the UI with no
  error path instead of failing into retry/cancel.
- **Fix / belongs with:** Bundle U1 (low priority). Give `putWithProgress` the engine's
  inactivity watchdog and the temp-media `fetch` an `AbortSignal.timeout`.

### B24 — Docs and env blueprints are R2-only (three files, one bundle)
- **(a) Deployment guide:** `docs/deployment-guide.md:135-173,249-254,308,320-321` — zero B2
  hits. "Phase 3: Setting Up Cloudflare (Workers & R2 Storage)" / "Cloudflare R2:
  High-throughput S3-compatible media storage"; `:249-254` `gh secret set R2_ACCOUNT_ID /
  R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY / R2_BUCKET_NAME / R2_PUBLIC_URL # e.g.
  "https://media.fbuploadpro.com"` (stale — the real public base is
  `https://media.vinsmokemedia.online`); `:308` "Confirm that the file is stored in
  Cloudflare R2"; `:320` health checks "R2 configured".
- **(b) Secrets checklist:** `docs/secrets-checklist.md:10-23,93-108` — zero B2 hits. Table
  rows `:19-23` list only the five R2 vars; Category D `:93-108` is R2-only; `:105-108`
  says `R2_PUBLIC_URL` is "Configured via Cloudflare R2 Bucket → Settings → Custom
  Domains" with example `https://media.fbuploadpro.com` (stale); `:98-100` says R2 keys
  are "used to generate presigned browser-to-bucket direct upload URLs" (now B2 presigns).
  The table also marks R2_* "GitHub Actions Secrets ❌" although `deploy-web.yml:111-114,271-275`
  reads them from GitHub secrets — wrong even pre-B2. The table still has a "Vercel /
  Web Host" column though Vercel was deleted.
- **(c) Prod env example:** `.env.production.example:5,58-65` — zero B2 vars in file. Section
  5 "CLOUDFLARE R2 OBJECT STORAGE (Dedicated Media Library)",
  `R2_PUBLIC_URL="https://media.fbuploadpro.com"`; header `:5` still names Vercel as a
  deployment platform.
- **Why it breaks:** an operator following the guide provisions R2 as the write path and
  never provisions B2; a fresh/manual/recovery deploy built from these blueprints writes
  to R2 (via the B5 silent-fallback mechanism). The automated path
  (Doppler→GitHub→deploy-web.yml) is unaffected, so this bites manual/recovery/fresh-operator flows.
- **Fix / belongs with:** Bundle D2. Add a B2 section (scoped application key, bucket
  `fbuploadpro-media-prod`, region `eu-central-003`, the four vars); correct the
  `R2_PUBLIC_URL` value and note it is the shared public base served by the gateway;
  correct `:308` to B2; add B2 rows to the checklist (GitHub Secrets ✅, Worker
  secret ✅); correct the R2 rows' purpose/value/placement; drop or fix the Vercel column.

### B25 — Config/CORS failures are misreported as "check your connection" (error copy only)
- **Files:** `apps/web/src/components/media/media-import-upload-engine.ts:87-95,261-262,519-520`;
  `apps/web/src/lib/billing/screenshot-upload.ts:91-97`
- **Evidence:** XHR `onerror` → `NETWORK_MESSAGE` ("Network error during upload…");
  `isNetworkUploadError` grants the 5-retry budget, so a deterministic failure burns
  ~31 s of backoff and then reports "check your connection" when the user's connection
  is fine. (The B2 CORS rule itself is verified — allowedHeaders `content-type`, PUT
  preflight 200 for both app origins, PUTs proven landing in B2 2026-12-02 12:44 PKT —
  so this is a copy/robustness item, not a CORS gap.)
- **Why it matters:** any future deterministic storage failure (expired presigned URL,
  bucket policy, CORS regression) is misdiagnosed to the user and wastes retries.
- **Fix / belongs with:** Bundle U1 (low priority). Distinguish status-0/CORS failures
  from transport drops so they are not auto-retried as network errors.

---

## (C) Cleanup / dead R2 references for phase 2f — 11

### C1 — Gateway never validates required B2 env vars
- **File:** `apps/media-gateway/src/index.ts:48-56,186`
- **Evidence:** `B2_FRIENDLY_HOST: string; B2_MEDIA_BUCKET: string; …` with no presence
  check; `:186` builds `` `https://${env.B2_FRIENDLY_HOST}/file/${route.bucket}${keyPath}` `` directly.
- **Why:** a deploy missing those vars produces `https://undefined/file/undefined/...` →
  DNS/fetch throw → 3 wasted retries → 502, with a misleading "fetch failed" log
  instead of "missing env". `wrangler.toml` does declare them, so prod is fine today.
- **Fix / belongs with:** Bundle G1 / phase 2f. Fail loud at the top of `handleFetch`
  (or a deploy-time check) when `B2_FRIENDLY_HOST`/bucket is empty.

### C2 — Gateway `workers.dev` disabled state is not codified in config
- **File:** `apps/media-gateway/wrangler.toml` (no `workers_dev` key);
  `.github/workflows/deploy-media-gateway.yml:115-120`
- **Evidence:** `git grep workers_dev` across `apps/` + `.github/` returns zero hits. The
  disabled state exists only as Cloudflare dashboard/API state plus the workflow comment:
  "this worker's workers.dev subdomain is disabled (Cloudflare API: enabled: false)…
  workers.dev stays disabled; never re-enable it to fix the smoke check."
- **Why:** if the worker is ever recreated, `workers.dev` defaults back on; the state
  should live in config, not only in dashboard state + a comment.
- **Fix / belongs with:** Bundle G1 / phase 2f. Add `workers_dev = false` to
  `apps/media-gateway/wrangler.toml`.

### C3 — Publish Now temp path must use `getPublicBaseUrl()` at 2f (follows B7)
- **Files:** `apps/web/src/app/api/tenant/[subdomain]/publishing/publish-now/route.ts:761`;
  `apps/web/src/app/api/tenant/[subdomain]/instagram/publish-now/route.ts:663`
- **Evidence:** the temp-media verification derives the public base from `getR2Config()`
  (see B7). It works today only because R2 vars are set.
- **Why:** at phase 2f, when R2 vars are removed, B7 becomes (A) — every temp-media
  Publish Now is rejected 400. Fixing B7 with `getPublicBaseUrl()` now removes this
  2f blocker.
- **Fix / belongs with:** Bundle W3 (fold into the B7 fix, not a separate change).

### C4 — The shared public base is an R2-named var, and the R2 read fallback is gated on it
- **File:** `apps/web/src/lib/storage.ts:35-56` (`getR2Config()` requires `publicUrl`),
  `:193-198` (`getPublicBaseUrl()` reads `R2_PUBLIC_URL`), `:532-545` (Dual only when
  `getR2Config()` is non-null)
- **Why:** removing just `R2_PUBLIC_URL` (or it failing URL validation) kills the R2 read
  fallback even though R2 credentials remain — old R2 objects become invisible to
  list/copy existence checks while their public URLs still resolve via the gateway.
  Conversely B2 writes throw in prod without this R2-named var. The name says R2 but
  the value is the shared base. Do NOT rename the var casually: it is the shared public
  base used by web, both workers, and GitHub secrets/deploy workflows; renaming it is a
  coordinated secrets + code change.
- **Fix / belongs with:** Bundle Z-2f. Rename to a backend-neutral name (e.g.
  `MEDIA_PUBLIC_URL`) with `R2_PUBLIC_URL` as a deprecated alias, and gate the R2 read
  fallback on account/keys/bucket only, not on the public URL.

### C5 — Prompt Library builds public URLs directly from `R2_PUBLIC_URL`, bypassing the shared builder, with no encoding
- **File:** `apps/web/src/lib/server/prompt-library.ts:134-135,145-152`
- **Evidence:** `getPromptPublicUrl()` reads `process.env.R2_PUBLIC_URL` directly;
  `mediaUrls`: `` `${base}/${row.storage_key}` `` — no `encodeStorageKey`.
- **Why:** works today because the var is the shared public base, and prompt media under
  `prompts/` still lives in R2 (gateway fallback is intentional there). It breaks if the
  var is renamed in phase 2f, and it skips the per-segment encoding every other path applies.
- **Fix / belongs with:** Bundle Z-2f. Use `getPublicBaseUrl()` + `encodeStorageKey`, or
  `storage.getPublicUrl`.

### C6 — Contracts R2 naming (5 spots, behaviour is provider-agnostic)
- **Files:** `packages/contracts/src/domain/prompt-library.ts:204-209,227,245-247`
  (`PROMPT_LIBRARY_R2_PREFIX = 'prompts/'`, "Storage key must live under the prompts/
  prefix in R2"); `packages/contracts/src/domain/subscription.ts:480,514` (billing
  screenshot comments "straight to R2"); `packages/contracts/src/domain/download-jobs.ts:33-34`
  ("R2 multipart part size for the Cloudflare consumer (8 MB)" — value valid under B2:
  above the 5 MB non-final-part minimum, 10,000-part cap matches);
  `packages/contracts/src/publishing/publish-now.ts:28-31,205` (temp-media "uploaded to a
  temporary R2 prefix"); `packages/contracts/src/domain/adu.ts:22-25` ("yt-dlp + aria2 +
  R2 buffer").
- **Why:** no schema validates or constructs an R2-specific value (all generic
  `z.string().url()` / key strings); `promptPreviewUrl` has zero callers repo-wide.
  Naming only — but it will mislead the next reader after R2 is removed.
- **Fix / belongs with:** Bundle Z-2f. Rename to `PROMPT_LIBRARY_STORAGE_PREFIX` (update
  `packages/contracts/tests/prompt-library-contracts.test.ts:273` and
  `apps/web/tests/lib/prompt-library-server.test.ts:34-35`), reword comments to
  "object storage". Note: `prompt-library.ts:36-37` in the web app ("lives in R2 under
  prompts/") is the same stale comment (see C9).

### C7 — Specs document R2 only; the B2 move is undocumented anywhere in `specs/`
- **Evidence:** `specs/004-media-library/` — `contracts/storage.md:1` ("Contract: Cloudflare
  R2 Storage & Quota Accounting"), `plan.md:15`, `research.md:177` (endpoint
  `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`), `quickstart.md:13-17`
  (`R2_BUCKET_NAME="fbuploadpro-media"`, `R2_PUBLIC_URL="https://media.fbuploadpro.com"`),
  `data-model.md:76` ("Cloudflare R2 object key"). Totals: **203 R2 lines across 61 files
  in 17 historical spec dirs** (004, 005, 010, 029–031, 038, 040–043, 045, 046, 067–069,
  072). **Zero** spec dirs numbered 2xx/27x/28x mention R2, and **zero** specs anywhere
  mention Backblaze/B2.
- **Why:** specs are frozen historical records. The gap is a record-keeping one, not a
  runtime one — but the next engineer has no in-repo record of the move (write backend,
  bucket, public host, intentional R2 fallback until 2f).
- **Fix / belongs with:** Bundle D2 (docs). Add a short migration note/spec recording the
  B2 move rather than rewriting history. Owner's call.

### C8 — Downloader/worker R2 naming, including a DB failure reason
- **Files:** `apps/adu-downloader/r2_upload.py` (module name; `get_s3_client`, `:34`);
  `apps/adu-downloader/config.py` (`ADU_R2_UPLOAD_CHUNK_BYTES`);
  `apps/adu-downloader/worker.py:151,271,281`;
  `apps/adu-downloader/README.md:3,23,52,146`; `apps/adu-downloader/.env.example:34`;
  `apps/download-worker/src/r2-sink.ts` (`R2StorageService`, `R2MultipartSink`, `r2PublicUrl`);
  `apps/download-worker/src/store.ts:128,188-193` (`r2_upload_id` — DB column; rename is a
  migration, cosmetic only); `apps/tiktok-downloader/src/pipeline.ts:138,158-159,208`,
  `src/fixed-length-stream-shim.ts:5-6`, `src/tikwm.ts:89,194`
- **Evidence:** `worker.py:271` — `DownloadFailure("stream_upload", "r2_put_error", …)` is
  stored in the DB via `record_download_failure`, so B2 upload failures are now
  mislabelled `r2_put_error` in diagnostics; `worker.py:281` — "The bytes are already
  in R2 under a deterministic key"; `README.md:3` — "uploads it to the Cloudflare R2 buffer".
- **Why:** naming only, except the `r2_put_error` reason, which mislabels live B2
  failures in diagnostics.
- **Fix / belongs with:** Bundle Z-2f (D1 for the README). Rename module/var to
  storage-neutral names, change the failure reason to `storage_put_error` (or
  `b2_put_error`), rewrite the README setup/troubleshooting sections for B2.

### C9 — Client upload code R2 naming + R2-only test fixtures
- **Files:** `apps/web/src/components/media/media-import-upload-engine.ts` (`putFileToR2`
  `:275`, `putPartToR2` `:493`, `R2PutContext` / `settleR2Put` / `reportR2Progress`
  `:227-268`, "request the presigned R2 URLs" `:331`, "Direct R2 upload" `:923`,
  "lingers in R2" `:571`, "the connection to R2 died" `:84-86`);
  `media-types.ts:63` ("R2's S3-compatible multipart API"); `media-import-modal.tsx:293`;
  `screenshot-upload.ts:3-4,34,114` ("straight to R2", "PUT the file to R2");
  `purchase-view.tsx:304-305,685`; `temp-media/route.ts:22` ("presigned R2 upload URL");
  `prompt-detail-section.tsx:41` ("cross-origin R2 public URLs");
  `apps/web/src/lib/server/prompt-library.ts:36-37` ("lives in R2 under prompts/");
  `apps/web/src/lib/billing/storage-quota.ts:42` ("Sizes are stored at confirm time from
  R2 HeadObject" — now signed-fetch HEAD vs B2);
  `media/multipart/initiate/route.ts` ("appears in R2 only when…");
  `media/[mediaId]/route.ts` ("old R2 thumbnail cleanup fails").
  Tests: `media-import-upload-engine.test.tsx:127,235,245-246,264`
  (`https://r2.invalid/part-N`); `tests/lib/billing-screenshot-upload.test.ts:21-24`
  (`https://r2.example.com/…`); `tests/api/billing-screenshot-upload.test.ts:39,80`;
  `tests/api/instagram-publish-now.test.ts:41,54,255…`; `tests/helpers/mock-storage.ts`
  (`https://mock-r2.fbuploadpro.com`); `tests/api/billing-pending-payment.test.ts:242-246`
  and `tests/api/billing-admin-screenshot.test.ts:61-68` mock `getR2Config` /
  `createR2S3Client` for the two spec-278 routes (spec 278 must update these mocks);
  `tests/api/media-multipart-*.test.ts` set only R2 env vars and mock `createR2S3Client`,
  so they exercise the R2 path only — no B2-path coverage for multipart/confirm;
  `tests/api/health.test.ts:168` ("flips to unhealthy when R2 is not configured" — passes
  only because that fixture has no B2 vars).
- **Why:** no functional effect — all flows go through the backend-agnostic presigned URL
  or the dual provider — but the names and fixtures will mislead the next reader after
  R2 is removed, and the multipart/confirm tests never exercise the B2 path.
- **Fix / belongs with:** Bundle Z-2f. Mechanical rename to "storage" in the phase-2f
  removal PR; add a client test with a `s3.<region>.backblazeb2.com` presigned URL
  asserting part-PUT headers, and a composer test asserting a 403 thumbnail PUT yields
  no thumbnail URL; add B2-path coverage for multipart/confirm tests.

### C10 — `apps/web/.env.example` is R2-only, no B2 vars
- **File:** `apps/web/.env.example:23-27`
- **Evidence:** commented R2 block only (`R2_ACCOUNT_ID / R2_ACCESS_KEY_ID /
  R2_SECRET_ACCESS_KEY / R2_BUCKET_NAME / R2_PUBLIC_URL`); no B2 lines. The PostHog
  comment also still mentions "synced to Vercel Production".
- **Why:** dev-only; the mock provider is used when vars are omitted, so nothing breaks.
  A dev wanting B2 locally has no documented vars.
- **Fix / belongs with:** Bundle D2. Add a commented B2 block (noting a partial set
  silently falls back to R2 in the web app, unlike the VPS downloader's fail-loud);
  remove the Vercel mention. The billing mint-route header comment ("presigned R2
  upload URL", `billing/payments/screenshot-upload/route.ts:11`) belongs in the same
  wording sweep — the route itself is correct (see Corrections §2).

### C11 — Gateway env validation + misc R2 wording (fold into G1/Z-2f)
- Covered by C1 (gateway env validation) and C2 (workers_dev). No separate item.

---

## Fix bundles (grouped by files touched)

| Bundle | Findings | Files | Notes |
|---|---|---|---|
| **S-278 (in build now)** | A1, A2 | 2 billing routes + tests | Do not duplicate. |
| **W1 — Web storage transport completion** | B1, B2, B3, B4 | `lib/storage.ts`, `lib/storage-signed-fetch.ts`, `api/health/route.ts`, `api/internal/health/route.ts` | B1 first: one live probe decides (A) vs fine. |
| **W2 — B2 config fail-loud** | B5, B6 | `lib/storage.ts`, `lib/env.ts`, `.github/workflows/deploy-web.yml` | Before any R2 var is touched. |
| **W3 — Publish Now temp verification** | B7 (+C3) | 2 publish-now routes | One-line-class fix; fold C3 in. |
| **W4 — Download-worker B2 flip** | B8 | `apps/download-worker/*` + new `deploy-download-worker.yml` | Liveness check first; delete instead if superseded. |
| **W5 — TikTok-downloader B2 flip or delete** | B9 | `apps/tiktok-downloader/*` | Before any cron re-enable. |
| **D1 — VPS downloader hardening** | B10, B11, B12 | `apps/adu-downloader/config.py`, `.env.example`, `README.md` | Fail-loud + validation, no behaviour change while vars are set. |
| **G1 — Gateway correctness** | B13, B14, B15 (+C1, C2) | `apps/media-gateway/src/index.ts` + tests, `wrangler.toml` | Cache TTL + fallback retry + 416 passthrough. |
| **U1 — Client upload fixes** | B17, B18, B19, B20, B21, B23, B25 | `composer-staged-upload.tsx`, `screenshot-upload.ts`, `multipart-lib.ts`, `media-import-upload-engine.ts`, publish-now pages | B20 + B21 need live/console checks first. |
| **M1 — Backfill script B2** | B16 | `apps/web/scripts/backfill-post-owned-media.mjs` | Before the script is ever run. |
| **X1 — X publisher Content-Length** | B22 | `apps/worker/src/x-client.ts` | Verify gateway header first. |
| **D2 — Docs + env blueprints** | B24, C7, C10 | `docs/deployment-guide.md`, `docs/secrets-checklist.md`, `.env.production.example`, `apps/web/.env.example` | Manual/recovery flows only; automated path unaffected. |
| **Z-2f — Phase-2f cleanup** | C4, C5, C6, C8, C9 | contracts, prompt-library, download-worker/tiktok-downloader naming, tests | Runs with the R2 removal; nothing here is user-facing. |

Suggested order: **B1 probe first** (decides whether Publish Now / queue enqueue / library copy are already broken) → W3 + W1 (small, targeted) → W2 (before any R2 var is touched) → D1 + G1 → U1 (B20 live test, B21 console check) → W4/W5 liveness decisions → M1 before the backfill is ever run → D2 docs → Z-2f with the removal.

## Live checks still owed (code alone cannot settle these)

1. **B1 probe (highest priority):** one ListObjectsV2, one CopyObject, one GetObject, one
   PutObject and one DeleteObject against B2 from the web worker. Any UnknownError
   confirms (A) for that operation.
2. **B20 live test:** one >8 MiB library upload and one >8 MiB composer upload against B2
   (part PUT sends an unsigned `Content-Type`).
3. **B8 liveness:** is the download-worker deployed, and is `DOWNLOAD_CONSUMER_URL` set?
   Decides flip-vs-delete.
4. **B21 console check:** does the B2 media bucket have an incomplete-multipart lifecycle
   rule? If not, add one.
5. **B22 header check:** does the media gateway preserve `Content-Length` for B2-served objects?
6. **B11 server check:** confirm the live VPS downloader `.env` has `R2_PUBLIC_URL` =
   the adu host and all four B2 vars set (publishing evidence strongly implies yes).

## Verified clean / intentional (not findings)

- **Gateway fallback discipline:** B2 first, R2 only on 404/410, never on 5xx; 429/5xx
  retried up to 3× with bounded backoff honouring Retry-After; plain `fetch` only, no
  AWS SDK in the gateway (no spec-273-class risk); Range/206 passthrough, HEAD supported.
- **Dual provider:** write B2, read fallback R2, deletes to both, listings unioned
  (write wins on collision); `getPublicUrl` is a pure string from the shared public base.
- **Presigned flow:** presigned PUT only, everywhere; **zero** presigned POST in the repo
  (B2 does not support it). Presigning is crypto-only and works in the worker.
- **Contracts:** `packages/contracts` is fully provider-agnostic — no endpoint, bucket,
  host, or allowlist anywhere; multipart caps (10,000 parts, 8 MiB parts) are valid
  under B2 S3 limits. `packages/downloader-engine` has no storage code at all.
- **Worker:** `apps/worker` has no storage backend — media handling is URL-agnostic
  passthrough (DB `media_url` → platform). Facebook streaming fallback has no
  Content-Length dependency.
- **Scraper:** `apps/adu-scraper` has no storage/download path; discovery only.
- **Shared public base:** `R2_PUBLIC_URL` (`https://media.vinsmokemedia.online`) names the
  public base, NOT the backend — the same base serves objects from either backend, and
  no stored URL ever changes.
- **Health (public):** `/api/health` accepts B2-or-R2 config (presence only — see B4).
- **Downloader B2 selection:** when all four B2 vars are present, selection is correct
  with fail-loud partial config; `boto3.upload_fileobj` multipart with 8 MiB chunks
  (≥ B2's 5 MiB minimum); deterministic key `adu-buffer/<config>/<reel>.mp4` unchanged.
- **No hardcoded storage hosts in client code:** no `r2.dev`, `cloudflarestorage.com`, or
  `backblazeb2.com` literals outside server-side factories and comments; every client
  flow uses server-returned URLs.
- **No silent B2→R2 fallback in the workers:** download-worker and tiktok-downloader fail
  loud on missing bindings/vars; the gap is absence of B2 vars, not a silent fallback
  (the web app and VPS downloader are the silent-fallback cases — B5, B10).
- **No `new S3Client` outside `lib/storage.ts` factories and the backfill script.**

## Scanner coverage (per area)

- **Web routes/lib:** `lib/storage.ts`, `lib/storage-signed-fetch.ts`, `lib/env.ts`,
  `lib/server/prompt-library.ts`, all `media/**`, `billing/**`, both publish-now routes,
  both health routes, `scripts/backfill-post-owned-media.mjs`, `next.config.ts`, `.env.example`.
- **Web components/tests:** media import engine, composer staged upload, purchase view,
  screenshot-upload lib, both publish-now pages, prompt detail, all upload/billing/media
  tests.
- **Worker + download workers:** all of `apps/worker/src` (30 non-test files),
  `apps/download-worker/src` + `wrangler.toml`, `apps/tiktok-downloader/src` + `wrangler.toml`.
- **Gateway + downloader + scraper:** all of `apps/media-gateway/src` + `wrangler.toml` +
  tests; all of `apps/adu-downloader` (config, worker, r2_upload, db, tests, README, env);
  all of `apps/adu-scraper` (tree-wide grep; no storage references).
- **Contracts + root:** all of `packages/contracts/src` + tests, all of
  `packages/downloader-engine/src`, root `package.json` / `pnpm-workspace.yaml` /
  `turbo.json` / `tsconfig.base.json`, plus full-repo greps across `packages/` and `specs/`.
- **Workflows/wrangler/env/docs:** all `.github/workflows/*.yml`, all `apps/*/wrangler.toml`
  + `wrangler.jsonc`, `.env.production.example`, `apps/web/.env.example`,
  `apps/adu-downloader/.env.example`, `docs/deployment-guide.md`, `docs/secrets-checklist.md`.

## B1 probe results (2026-12-02 ~21:00 PKT)

**Verdict: all five operations PASS under a real Workers runtime. B1 is CLOSED —
the spec 273 HeadObject failure does NOT generalize to put/delete/copy/list/read.
Bundle W1's B1 work (extend the signed-fetch transport to these five operations)
is NOT needed. B2, B3 and B4 stand on their own merits and are unaffected.**

### Per-operation results

Same bundle, same scoped B2 credentials, same bucket (`fbuploadpro-media-prod`),
same throwaway prefix (`probe-b1/20261202-2047/`), run under workerd and under
plain Node as the control. `readCopy` re-reads the copied object; `listAfterDelete`
confirms the prefix is empty again.

| Operation | workerd | plain Node control |
|---|---|---|
| `putObject` | PASS, 310 ms | PASS, 304 ms |
| `listObjects` (prefix, 1 object) | PASS, 80 ms | PASS, 80 ms |
| `readObject` (8 bytes, `b1-probe`, `text/plain`) | PASS, 71 ms | PASS, 74 ms |
| `copyObject` | PASS, 88 ms | PASS, 142 ms |
| `readCopy` (8 bytes, `b1-probe`) | PASS, 66 ms | PASS, 65 ms |
| `deleteObject` (both keys) | PASS, 125 ms | PASS, 166 ms |
| `listAfterDelete` (0 objects) | PASS, 61 ms | PASS, 64 ms |

Cleanup verified twice: each run's own `listAfterDelete` returned 0, and an
independent `rclone ls` of the probe prefix on server 2 afterwards returned
empty. No probe object remains in B2.

### Method

- **Code under test:** the repo's real `S3StorageProvider` / `B2StorageProvider`
  (`apps/web/src/lib/storage.ts`) via `createB2S3Client`, from a worktree at
  `origin/main` `46fba44a`. `storage.ts` was verified unchanged between the scan
  base (`7ddf37cc`) and `46fba44a` (empty diff), so the scan's line numbers hold.
- **Harness:** the provider code bundled with esbuild (`platform=node`,
  `format=esm`, target es2022) plus a load-time-only `createRequire` shim: the
  AWS SDK does a runtime `require('node:https')` at load, and workerd ESM
  modules have no global `require` even with `nodejs_compat`. The shim defines
  it via `node:module` `createRequire` before any bundled code runs; it does
  not touch the SDK's HTTP transport or any operation. A CJS bundle of the same
  entry was used for the Node control (the ESM bundle's require-shim throws
  under plain Node's ESM loader, which has no `require` either).
- **Workers runtime:** `wrangler dev --local` (wrangler 4.165.0, workerd
  1.20261118.1, compatibility date 2026-11-25 — the newest the bundled workerd
  supports — `nodejs_compat` flag), run on current server 2 (89.45.45.234).
  **Why server 2, not this sandbox:** this VM's egress proxy forces all
  outbound TCP 443 through it, and anything that does not speak HTTP CONNECT
  first fails TLS (Node `https` ignores the proxy env; local workerd fetch
  failed the same way — `TLS handshake failed: received corrupt message of
  type InvalidContentType`). Server 2 has direct egress. The runtime is the
  same workerd build either way; only the host differs.
- **Control:** the identical CJS bundle under plain Node 22.23.4 on server 2.
- **Credentials:** the scoped B2 application key from Doppler `prd`, read
  in-process only, passed to the harness via files that were deleted after the
  runs (server 2 already holds the same scoped key in its rclone config). Only
  backend/endpoint/region/bucket/operation/result were logged — no secret
  values.
- **Production touch:** none. No deploy, no preview deployment, no code change
  to `main`, no browser session, no file in any user workspace or Media
  Library. The probe branch is `audit/279-b1-probe` (worktree
  `~/workspace/wt-279-b1-probe`); the only commit is this report update.
  Wrangler 4.165.0 was installed globally on server 2 for the run and left in
  place (a dev tool, not a service change); all probe files were removed from
  server 2.

### Interpretation

- The spec 273 failure was HeadObject-specific: the SDK's HeadObject response
  deserialization fails against B2 in the worker. Put and Delete (near-empty
  bodies) pass, and List, Copy and Get (XML-parsing responses) pass — so there
  is no general SDK-transport failure against B2 in the worker. The
  near-empty-body inference in B1's original write-up is disproven in the
  safe direction: empty-body responses parse fine here.
- **Consequence for the fix bundles:** W1 loses its B1 item — do not extend
  `S3SignedFetchTransport` with put/delete/copy/list/get equivalents. The
  remaining W1 items (B2 dual-provider failure handling, B3 internal-health
  targeting, B4 public-health B2-without-public-base) are independent defects
  and still stand. Publish Now post-owned checks, queue-enqueue staged checks,
  library copies, media deletes and thumbnail re-uploads all use operations
  proven working here.
- **Fidelity limits:** compat date 2026-11-25 (bundled workerd's max) vs
  production's; workerd ran on server 2 rather than Cloudflare's edge (same
  workerd build, direct egress instead of the edge network); the require shim
  is load-time only. HeadObject itself was NOT re-probed — it is already proven
  failing in production and covered by spec 273, not by B1.
