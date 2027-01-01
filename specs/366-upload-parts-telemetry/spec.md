# Spec 366 — Smaller upload parts + upload telemetry

Approved by Shahzeb 2027-01-01. No auto-merge; merge tap is his.

## Bug

Media Library uploads (user2.sajidaliai.online) die mid-transfer:
zero 8 MiB parts landed in B2 (s3.eu-central-003.backblazeb2.com),
CORS proven fine, connection reset. Current design: 8 MiB parts,
3 concurrent files, parts sequential within a file, 5 network
retries, 60 s stall watchdog, in-session resume. On a fragile
mobile uplink the first checkpoint is 8 MiB away, three files
compete for the same uplink, and a part failure (browser → B2
direct) leaves no server trace — the failure is undiagnosable
after the fact.

## Provider minimum part size (verified first)

2–4 MiB parts are NOT possible. The write backend is Backblaze B2
through its S3-compatible API (multipart-lib.ts: "the transport is
built from the B2 backend"). S3 multipart requires every non-final
part to be at least 5 MiB, and B2's S3-compatible API enforces the
same 5 MB minimum (Backblaze's own browser-upload sample: parts
"between 5 MB and 5 GB"; Litestream/Cribl B2 docs: "minimum part
size of 5 MB" / "Minimum part size is 5 MB"). The existing code
already records this: media-types.ts "Parts are 8 MiB (above S3's
5 MiB minimum for non-final parts)". Violating it fails at
CompleteMultipartUpload with EntityTooSmall — after all bytes are
sent. So the floor is 5 MiB and the design goes to the floor.

## Part size / threshold / concurrency decision

- **Part size 8 MiB → 5 MiB** (the provider minimum). First
  checkpoint lands after 5 MiB instead of 8; a reset part re-sends
  at most 5 MiB. Cost: ~60% more part-url presigns (500 MB file:
  100 parts vs 63), each a tiny JSON call; throughput on fast
  connections is bandwidth-bound, not presign-bound. The part-url
  rate limit rises 300 → 600/min so a resumed limiter cannot
  throttle a fast uplink presigning 5 MiB parts.
- **Multipart threshold 8 MiB → 5 MiB** (= part size). Deliberately
  NOT raised: raising it would push 8–16 MiB files onto single PUT,
  where a drop restarts the whole file from zero — worse on the
  exact uplinks that are failing. Lowering it gives every file over
  5 MiB checkpoint/resume; files at or under 5 MiB are one part
  either way, so single PUT stays. A file just over 5 MiB splits
  5 MiB + remainder, and the first part exactly meets the minimum.
- **Concurrent files 3 → 2** (Media Library import). Parts stay
  sequential within a file, so at most 2 part PUTs are in flight
  instead of 3 — less contention/reset pressure on one uplink,
  still parallel enough that a fast connection is not crippled
  (two 5 MiB streams saturate typical uplinks; the queue drains
  two files at a time). Composer staged uploads already run one
  file at a time and keep doing so.
- No adaptive concurrency: `navigator.connection` signals are
  unreliable/absent on desktop Safari/Firefox, and a wrong guess
  reintroduces the contention. Fixed 2 is the justified tradeoff;
  telemetry (below) will show if it needs revisiting.
- Composer staged uploads duplicated the 8/8 constants; they now
  import the shared constants from media-types (one source, old
  duplicates deleted in this PR) so the two flows cannot drift.

Resume safety: completed-part state lives only in the page session,
which runs one code version; a deploy + reload clears the queue.
No stored part-size state exists to migrate.

## Telemetry

Server-visible record of initiate / part failure / complete /
abort, so the next failure is diagnosable without the user's
browser. Fields: stage, tenant subdomain, user id (workspace),
file size, part size, part number/count where known, error class
where failed, purpose (library/post-staging where known), and a
truncated SHA-256 of the upload id for correlation (the raw upload
id and the object key — which embeds the filename — are never
logged). No filenames, no PII, no secrets, no presigned URLs.

- initiate / complete / abort are already server routes: they log
  through one helper (`logUploadTelemetry` in multipart-lib) —
  structured `[upload-telemetry]` console line (visible in worker
  logs even with PostHog unconfigured) plus the PostHog taxonomy
  event `media_upload_telemetry` via `trackServerEvent`.
- Part failure happens browser → B2 direct; the server never sees
  it. New authenticated route `POST /media/multipart/telemetry`
  accepts a client-reported part failure: same session + tenant
  auth and key-ownership check as the sibling multipart routes,
  contracts-first schema (`MultipartTelemetryRequestSchema`) with
  bounded payload (enum error class, capped sizes/counts, bounded
  key/uploadId lengths), same IP rate-limit helper as siblings
  (limiter currently paused — the bound is the schema, not the
  limiter). The client reports fire-and-forget from both upload
  flows (library engine + composer staged); user aborts are not
  reported as failures.
- Telemetry never blocks or fails an upload: the helper cannot
  throw into a route (failures logged loud via console.error), and
  the client report is void + caught with a console.warn.

Error classes: `network` (transport reset/drop), `stall_timeout`
(60 s watchdog), `http` (+ status), `unknown`.

## Frontend behaviour change

No layout/design/copy change. Behaviour only: files over 5 MiB
(now including 5–8 MiB) upload in 5 MiB resumable parts; at most
2 library files upload at once instead of 3; part failures send a
small telemetry report. Progress, pause/resume, retry budgets and
error copy unchanged.

## Acceptance / tests

- Constants: part = threshold = 5 MiB, never below the 5 MiB
  provider minimum; concurrency = 2. Behavioural: a 12.6 MB file
  uploads as 3 parts (5+5+remainder); a 5–8 MiB file takes the
  multipart path; a ≤5 MiB file stays single-PUT.
- Telemetry emitted on initiate, complete, abort (route tests,
  console line asserted, no filename/key in it) and on client part
  failure (engine test: report posted with error class network;
  negative control: successful parts and user aborts report
  nothing).
- Telemetry route: unauthenticated → rejected; foreign key →
  403; oversized/invalid payload → 400; valid report → 200 + log.
- Telemetry failure never blocks: route still answers ok when
  logging throws (helper-level test); client upload completes when
  the telemetry post rejects.
- Existing multipart/engine/composer suites stay green.
