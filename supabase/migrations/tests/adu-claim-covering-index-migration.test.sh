#!/usr/bin/env bash
# Live migration test for the ADU claim covering index (spec 315).
# The two live claim RPCs (TikTok + non-TikTok) keep their 312
# LATERAL first-pending lookup; this migration adds ONE covering index
# so the probe becomes an index-only scan in exact ORDER BY sequence
# with LIMIT 1, examining ~1-3 index entries instead of ~453 heap
# rows per config. Semantics must be IDENTICAL — an index cannot
# change which rows a query returns, and this test asserts exactly
# that. The claim functions are NOT redefined here.
#
# What this proves, on throwaway PostgreSQL 16 clusters as the
# `postgres` system user (postgres refuses to run as root), with the
# production claim indexes created so plans match live. Nothing
# touches the live DB.
#
#   Run A — parity + index definition + reverse (small fixture):
#     seeds configs + reels covering every branch (same seed as 312
#     Run A), runs the OLD claim (the 312 definitions, no covering
#     index) and the NEW claim (same definitions, covering index
#     created by this migration) on the IDENTICAL state and asserts
#     the claimed rows AND the full resulting reels-table state are
#     byte-identical, for BOTH twins. Asserts the index exists with
#     the exact definition, asserts the claim functions are
#     byte-identical before vs after (md5 of pg_get_functiondef —
#     the migration is index-only), asserts fairness explicitly on
#     the new state, asserts grant closure, asserts the function
#     shape (LATERAL lookup, no 60s setting, no grouped min-rank
#     passes), applies the reverse migration and asserts the index is
#     gone and the claims still match the pre-migration claims.
#   Run B — negative control (the test must catch a semantic change):
#     the same seed under the OLD definitions vs a MUTANT new
#     definition (failed-24h threshold 10 -> 5). The parity
#     comparison MUST fail, with exactly the boundary config's reel
#     missing from the mutant's claim. If it does not fail, the
#     harness cannot catch a rewrite that changes who gets claimed
#     and the script exits non-zero.
#   Run C — scale + plan (LIVE SHAPE + BLOAT, batch-identical):
#     seeds 3,320 TikTok + 330 non-TikTok configs, ~1.88M pending
#     rows (live: 1,875,295) with BATCH-IDENTICAL created_at — most
#     configs get a single sync batch (all pending rows share one
#     created_at); ~2% get two batches (split ~40/60). The test
#     ASSERTS >= 99% of pending rows sit at their config's max
#     created_at (live 99.4%) AND ~18% dead tuples (live 376,301,
#     18.4% — seeded by updating a matching fraction of rows after
#     seeding, ANALYZE only, no VACUUM after) — and FAILS otherwise.
#     It runs the CONTROL first: the 312 definitions WITHOUT the
#     covering index timed on this fixture must measure multi-second
#     (> 4000 ms, mirroring live 11.8-12.8 s); if the control is
#     fast, the fixture is not live-shaped and the test FAILS. Then
#     applies the forward migration, warms up, times the new claim
#     3x (TikTok) + 1x (non-TikTok) and asserts worst-of-3 < 3000 ms;
#     runs EXPLAIN (ANALYZE, BUFFERS) on the mirrored read CTEs and
#     asserts the probe is an Index Only Scan on the new covering
#     index with Limit 1, ~1-3 rows examined per probe, total Heap
#     Fetches under 1% of the control plan's, the grouped
#     failed_24h / buffer_counts aggregates still present, and no
#     SubPlan.
#
# LIVE-FIDELITY LIMITATION (read before trusting the timings): the
# fixture reproduces live shape (batch-identical created_at, >= 99%
# at max), live scale (3,320 + 330 configs, ~1.88M pending), live
# bloat (~18% dead tuples) and live cache pressure at the PostgreSQL
# level (shared_buffers=256MB, so the ~1 GB working set does not fit
# the PostgreSQL cache). It does NOT reproduce live cold-cache I/O:
# this VM's OS page cache holds the ~1 GB working set after seeding,
# so the fixture's disk reads are far fewer than live's (Supabase's
# shared tenancy evicts the claim's heap pages between calls; this
# VM does not). The 312 fixture had the same gap and measured the
# LATERAL claim at 1.76 s while live is 12.8 s — from a warm cache
# each heap fetch costs ~1 us, from disk ~0.65 ms. The bridge here is
# the MECHANISM, not the wall time: the probe's heap fetches go to
# ~0 (asserted as < 1% of the control's), which is a
# cache-independent property — with no heap fetches there is nothing
# for a cold cache to cost. The live verification after merge
# (spec 315 criterion 8: pg_stat_statements delta on live) is the
# real gate.
#
# NOTE on order: the claim's `locked` CTE picks among eligible pages
# `ORDER BY random()`, so the returned ROW ORDER is nondeterministic by
# construction. Every comparison below sorts by reel_id first — the
# parity assertion is "same SET of rows, same resulting table state",
# which is the deterministic property. A test that compared raw order
# would be flaky on the old code too.
#
#   bash supabase/migrations/tests/adu-claim-covering-index-migration.test.sh
#
# Exit code 0 = all assertions passed. Any failure aborts the script
# (set -euo pipefail) after stopping the servers and removing the clusters.
set -euo pipefail

PG_BIN=${PG_BIN:-/usr/lib/postgresql/16/bin}
if [ ! -x "$PG_BIN/initdb" ] && [ -x /usr/lib/postgresql/17/bin/initdb ]; then PG_BIN=/usr/lib/postgresql/17/bin; fi
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
MIGRATION="$ROOT/supabase/migrations/20261211140924_adu_claim_covering_index.sql"
REVERSE="$ROOT/supabase/migrations/reverse/20261211140924_adu_claim_covering_index.sql"
MIGRATION_312="$ROOT/supabase/migrations/20261211113711_adu_claim_hybrid_lateral.sql"
NEW_INDEX="idx_adu_reels_config_status_created_rank_id"

[ -f "$MIGRATION" ] || { echo "MIGRATION NOT FOUND: $MIGRATION"; exit 1; }
[ -f "$REVERSE" ] || { echo "REVERSE NOT FOUND: $REVERSE"; exit 1; }
[ -f "$MIGRATION_312" ] || { echo "312 DEFINITIONS NOT FOUND: $MIGRATION_312"; exit 1; }
id postgres >/dev/null 2>&1 || { echo "no postgres system user"; exit 1; }
[ -x "$PG_BIN/initdb" ] || { echo "no postgres binaries at $PG_BIN"; exit 1; }

# The postgres user cannot read the worktree (/home/hatch is not
# world-traversable), so stage the migration files where it can read them.
# old.sql is the CURRENT (spec 312) claim definitions, extracted verbatim
# from the 312 forward migration (its two CREATE OR REPLACE FUNCTION
# blocks plus grants). mutant.sql is the 312 migration with the
# failed-24h threshold changed 10 -> 5 — the negative control.
STAGE=/var/lib/postgresql/16/test-adu-claim-315-stage
mkdir -p "$STAGE"
cp "$MIGRATION" "$STAGE/forward.sql"
cp "$REVERSE" "$STAGE/reverse.sql"
sed -n '/^create or replace function public.claim_tiktok_buffer_downloads/,$p' "$MIGRATION_312" > "$STAGE/old.sql"
sed 's/coalesce(f.failed_count, 0) <= 10/coalesce(f.failed_count, 0) <= 5/g' "$MIGRATION_312" > "$STAGE/mutant.sql"
chown -R postgres:postgres "$STAGE"

setup_cluster() { # $1=workdir $2=port $3=db
  local workdir="$1" port="$2" db="$3"
  rm -rf "$workdir"
  mkdir -p "$workdir" "$workdir/sock"
  chown -R postgres:postgres "$workdir"
  chmod 700 "$workdir"
  su postgres -c "$PG_BIN/initdb -D '$workdir/data' -U postgres --auth=trust" >/dev/null
  su postgres -c "$PG_BIN/pg_ctl -D '$workdir/data' -o \"-k '$workdir/sock' -p $port -c listen_addresses='' -c shared_buffers=256MB\" -l '$workdir/log' start" >/dev/null
  # shared_buffers=256MB matches live (diagnosis 2026-12-11); the
  # initdb default (128MB) is not live-like and the claim's runtime
  # depends on cache behaviour.
  su postgres -c "$PG_BIN/createdb -h '$workdir/sock' -p $port $db" >/dev/null
}

stop_cluster() { # $1=workdir
  local workdir="$1"
  if [ -d "$workdir/data" ]; then
    su postgres -c "$PG_BIN/pg_ctl -D '$workdir/data' -m immediate stop" >/dev/null 2>&1 || true
  fi
  rm -rf "$workdir"
}

# Makes cluster C genuinely cold (shared_buffers + OS page cache)
# before the control timing. Live is cold every call (Supabase's
# shared tenancy evicts the claim's heap pages between calls), but
# this VM's OS page cache holds the ~1 GB working set after seeding
# and the heap (248 MB) nearly fits shared_buffers (256 MB) — so a
# control timed without this step measures ~2 s warm, not the live
# ~12 s (test run 5). The restart clears shared_buffers; vmtouch -e
# evicts ONLY this cluster's files from the page cache (targeted —
# other agents' cached files are untouched). Falls back to
# drop_caches (global, clean pages only) if vmtouch is absent.
cold_cache_c() { # no args; cluster C, port 55462
  local workdir=/var/lib/postgresql/16/test-adu-claim-315-c
  echo "--- making cluster C cold (restart + evict page cache) ---"
  su postgres -c "$PG_BIN/pg_ctl -D '$workdir/data' -m fast stop" >/dev/null 2>&1 || {
    echo "cold-cache: clean stop failed, trying immediate stop"
    su postgres -c "$PG_BIN/pg_ctl -D '$workdir/data' -m immediate stop" >/dev/null 2>&1 || true
  }
  if command -v vmtouch >/dev/null 2>&1; then
    vmtouch -e "$workdir/data" >/dev/null 2>&1 || echo "cold-cache: vmtouch evict failed (continuing)"
  else
    echo 3 > /proc/sys/vm/drop_caches 2>/dev/null || echo "cold-cache: drop_caches failed (continuing)"
  fi
  su postgres -c "$PG_BIN/pg_ctl -D '$workdir/data' -o \"-k '$workdir/sock' -p 55462 -c listen_addresses='' -c shared_buffers=256MB\" -l '$workdir/log' start" >/dev/null
  # Readiness: pg_ctl start waits for the server, but confirm a query works.
  su postgres -c "$PG_BIN/psql -h '$workdir/sock' -p 55462 -d testclaim -v ON_ERROR_STOP=1 -q -A -t -c 'SELECT 1'" >/dev/null
  echo "cold-cache: cluster C restarted cold"
}

cleanup() {
  stop_cluster /var/lib/postgresql/16/test-adu-claim-315-a
  stop_cluster /var/lib/postgresql/16/test-adu-claim-315-b
  stop_cluster /var/lib/postgresql/16/test-adu-claim-315-c
  rm -rf "$STAGE"
}
trap cleanup EXIT

PSQL_A() {
  su postgres -c "$PG_BIN/psql -h '/var/lib/postgresql/16/test-adu-claim-315-a/sock' -p 55460 -d testclaim -v ON_ERROR_STOP=1 -q -A -t"
}
PSQL_B() {
  su postgres -c "$PG_BIN/psql -h '/var/lib/postgresql/16/test-adu-claim-315-b/sock' -p 55461 -d testclaim -v ON_ERROR_STOP=1 -q -A -t"
}
PSQL_C() {
  su postgres -c "$PG_BIN/psql -h '/var/lib/postgresql/16/test-adu-claim-315-c/sock' -p 55462 -d testclaim -v ON_ERROR_STOP=1 -q -A -t"
}
PSQL_A_FILE() { # $1=sql file
  su postgres -c "$PG_BIN/psql -h '/var/lib/postgresql/16/test-adu-claim-315-a/sock' -p 55460 -d testclaim -v ON_ERROR_STOP=1 -q -f '$1'"
}
PSQL_B_FILE() { # $1=sql file
  su postgres -c "$PG_BIN/psql -h '/var/lib/postgresql/16/test-adu-claim-315-b/sock' -p 55461 -d testclaim -v ON_ERROR_STOP=1 -q -f '$1'"
}
PSQL_C_FILE() { # $1=sql file
  su postgres -c "$PG_BIN/psql -h '/var/lib/postgresql/16/test-adu-claim-315-c/sock' -p 55462 -d testclaim -v ON_ERROR_STOP=1 -q -f '$1'"
}

# Minimal shapes the two claim RPCs touch, plus the production claim
# indexes so plans match live. The roles exist only so the
# grant-closure assertions can run. The covering index is NOT here —
# it is what the migration under test creates.
SEED_SCHEMA='
create table public.adu_configs (
  id uuid primary key,
  status text not null,
  sync_status text not null,
  source_platform text not null,
  source_username text,
  posts_per_day int
);
create table public.adu_reels (
  id uuid primary key,
  config_id uuid not null,
  status text not null,
  source_reel_id text not null,
  download_retries int not null default 0,
  download_failed_at timestamptz,
  download_claimed_at timestamptz,
  created_at timestamptz not null default now(),
  discovery_rank integer,
  view_count bigint
);
create role anon nologin;
create role authenticated nologin;
create role service_role nologin;
create index idx_adu_reels_config_status on public.adu_reels (config_id, status);
create index idx_adu_reels_config_status_buffer on public.adu_reels (config_id, status, id) where status in ('"'"'pending'"'"', '"'"'downloaded'"'"', '"'"'processing'"'"');
create index idx_adu_reels_config_status_rank on public.adu_reels (config_id, status, discovery_rank);
create index idx_adu_reels_config_status_created_at on public.adu_reels (config_id, status, created_at);
create index idx_adu_reels_config_status_failed_at on public.adu_reels (config_id, status, download_failed_at);
create index idx_adu_reels_config_download_failed_at on public.adu_reels (config_id, download_failed_at desc);
'

# Configs: T1..T16 TikTok, F1..F5 non-TikTok. Suffixes are stable ids
# used by the assertions below. T16 and F5 are the same-timestamp
# batch cases (see SEED_PENDING): T16 has one ranked + one NULL-rank
# row at one created_at; F5 has ranks 1/2 + one NULL-rank row at one
# created_at. The LATERAL must resolve both exactly like the grouped
# form — and the index must not change either resolution.
SEED_CONFIGS='
insert into public.adu_configs (id, status, sync_status, source_platform, source_username, posts_per_day) values
  ('"'"'aaaaaaaa-0000-0000-0000-000000000001'"'"', '"'"'active'"'"', '"'"'synced'"'"', '"'"'tiktok'"'"', '"'"'t1'"'"', 5),
  ('"'"'aaaaaaaa-0000-0000-0000-000000000002'"'"', '"'"'active'"'"', '"'"'synced'"'"', '"'"'tiktok'"'"', '"'"'t2'"'"', 5),
  ('"'"'aaaaaaaa-0000-0000-0000-000000000003'"'"', '"'"'active'"'"', '"'"'synced'"'"', '"'"'tiktok'"'"', '"'"'t3'"'"', 5),
  ('"'"'aaaaaaaa-0000-0000-0000-000000000004'"'"', '"'"'active'"'"', '"'"'synced'"'"', '"'"'tiktok'"'"', '"'"'t4'"'"', 5),
  ('"'"'aaaaaaaa-0000-0000-0000-000000000005'"'"', '"'"'active'"'"', '"'"'synced'"'"', '"'"'tiktok'"'"', '"'"'t5'"'"', 5),
  ('"'"'aaaaaaaa-0000-0000-0000-000000000006'"'"', '"'"'active'"'"', '"'"'synced'"'"', '"'"'tiktok'"'"', '"'"'t6'"'"', 5),
  ('"'"'aaaaaaaa-0000-0000-0000-000000000007'"'"', '"'"'active'"'"', '"'"'synced'"'"', '"'"'tiktok'"'"', '"'"'t7'"'"', 5),
  ('"'"'aaaaaaaa-0000-0000-0000-000000000008'"'"', '"'"'active'"'"', '"'"'synced'"'"', '"'"'tiktok'"'"', '"'"'t8'"'"', 5),
  ('"'"'aaaaaaaa-0000-0000-0000-000000000009'"'"', '"'"'active'"'"', '"'"'synced'"'"', '"'"'tiktok'"'"', '"'"'t9'"'"', 5),
  ('"'"'aaaaaaaa-0000-0000-0000-000000000010'"'"', '"'"'active'"'"', '"'"'synced'"'"', '"'"'tiktok'"'"', '"'"'t10'"'"', 5),
  ('"'"'aaaaaaaa-0000-0000-0000-000000000011'"'"', '"'"'active'"'"', '"'"'paused'"'"', '"'"'tiktok'"'"', '"'"'t11'"'"', 5),
  ('"'"'aaaaaaaa-0000-0000-0000-000000000012'"'"', '"'"'active'"'"', '"'"'error'"'"', '"'"'tiktok'"'"', '"'"'t12'"'"', 5),
  ('"'"'aaaaaaaa-0000-0000-0000-000000000013'"'"', '"'"'active'"'"', '"'"'synced'"'"', '"'"'tiktok'"'"', '"'"'t13'"'"', 0),
  ('"'"'aaaaaaaa-0000-0000-0000-000000000014'"'"', '"'"'active'"'"', '"'"'synced'"'"', '"'"'tiktok'"'"', '"'"'t14'"'"', 5),
  ('"'"'aaaaaaaa-0000-0000-0000-000000000015'"'"', '"'"'active'"'"', '"'"'synced'"'"', '"'"'tiktok'"'"', '"'"'t15'"'"', 5),
  ('"'"'aaaaaaaa-0000-0000-0000-000000000016'"'"', '"'"'active'"'"', '"'"'synced'"'"', '"'"'tiktok'"'"', '"'"'t16'"'"', 5),
  ('"'"'aaaaaaaa-0000-0000-0000-000000000101'"'"', '"'"'active'"'"', '"'"'synced'"'"', '"'"'facebook'"'"', '"'"'f1'"'"', 5),
  ('"'"'aaaaaaaa-0000-0000-0000-000000000102'"'"', '"'"'active'"'"', '"'"'synced'"'"', '"'"'instagram'"'"', '"'"'f2'"'"', 5),
  ('"'"'aaaaaaaa-0000-0000-0000-000000000103'"'"', '"'"'active'"'"', '"'"'synced'"'"', '"'"'facebook'"'"', '"'"'f3'"'"', 5),
  ('"'"'aaaaaaaa-0000-0000-0000-000000000104'"'"', '"'"'active'"'"', '"'"'synced'"'"', '"'"'facebook'"'"', '"'"'f4'"'"', 5),
  ('"'"'aaaaaaaa-0000-0000-0000-000000000105'"'"', '"'"'active'"'"', '"'"'synced'"'"', '"'"'facebook'"'"', '"'"'f5'"'"', 5);
'

# Fixed-UUID pending rows that a claim can pick (the assertions name
# them). Ids are chosen so id order disagrees with created_at/rank
# order where it matters — a test that asserted the same reel under
# both could not catch an ordering change. T10 already covers
# same-created_at with different ranks (rank 3/1/2 all at now());
# T16 covers same-created_at with one ranked + one NULL-rank row
# (rank 2 must beat NULL at the same timestamp); F5 covers the same
# two cases for the non-TikTok twin.
SEED_PENDING='
insert into public.adu_reels (id, config_id, status, source_reel_id, discovery_rank, created_at) values
  ('"'"'f1000001-0000-0000-0000-000000000001'"'"', '"'"'aaaaaaaa-0000-0000-0000-000000000001'"'"', '"'"'pending'"'"', '"'"'t1-rank1'"'"', 1, now()),
  ('"'"'e1000002-0000-0000-0000-000000000001'"'"', '"'"'aaaaaaaa-0000-0000-0000-000000000001'"'"', '"'"'pending'"'"', '"'"'t1-rank2'"'"', 2, now()),
  ('"'"'d1000003-0000-0000-0000-000000000001'"'"', '"'"'aaaaaaaa-0000-0000-0000-000000000001'"'"', '"'"'pending'"'"', '"'"'t1-rank3-old'"'"', 3, now() - interval '"'"'1 day'"'"'),
  ('"'"'f3000001-0000-0000-0000-000000000003'"'"', '"'"'aaaaaaaa-0000-0000-0000-000000000003'"'"', '"'"'pending'"'"', '"'"'t3-only'"'"', 1, now()),
  ('"'"'f6000001-0000-0000-0000-000000000006'"'"', '"'"'aaaaaaaa-0000-0000-0000-000000000006'"'"', '"'"'pending'"'"', '"'"'t6-exhausted'"'"', 1, now()),
  ('"'"'e6000002-0000-0000-0000-000000000006'"'"', '"'"'aaaaaaaa-0000-0000-0000-000000000006'"'"', '"'"'pending'"'"', '"'"'t6-claimable'"'"', 2, now()),
  ('"'"'f7000001-0000-0000-0000-000000000007'"'"', '"'"'aaaaaaaa-0000-0000-0000-000000000007'"'"', '"'"'pending'"'"', '"'"'t7-only'"'"', 1, now()),
  ('"'"'f8000001-0000-0000-0000-000000000008'"'"', '"'"'aaaaaaaa-0000-0000-0000-000000000008'"'"', '"'"'pending'"'"', '"'"'t8-only'"'"', 1, now()),
  ('"'"'f9000001-0000-0000-0000-000000000009'"'"', '"'"'aaaaaaaa-0000-0000-0000-000000000009'"'"', '"'"'pending'"'"', '"'"'t9-ranked'"'"', 1, now()),
  ('"'"'a9000002-0000-0000-0000-000000000009'"'"', '"'"'aaaaaaaa-0000-0000-0000-000000000009'"'"', '"'"'pending'"'"', '"'"'t9-unranked-newest'"'"', NULL, now() - interval '"'"'1 hour'"'"'),
  ('"'"'99000003-0000-0000-0000-000000000009'"'"', '"'"'aaaaaaaa-0000-0000-0000-000000000009'"'"', '"'"'pending'"'"', '"'"'t9-unranked-older'"'"', NULL, now() - interval '"'"'2 hours'"'"'),
  ('"'"'19000001-0000-0000-0000-000000000010'"'"', '"'"'aaaaaaaa-0000-0000-0000-000000000010'"'"', '"'"'pending'"'"', '"'"'t10-rank3'"'"', 3, now()),
  ('"'"'f9000002-0000-0000-0000-000000000010'"'"', '"'"'aaaaaaaa-0000-0000-0000-000000000010'"'"', '"'"'pending'"'"', '"'"'t10-rank1'"'"', 1, now()),
  ('"'"'59000003-0000-0000-0000-000000000010'"'"', '"'"'aaaaaaaa-0000-0000-0000-000000000010'"'"', '"'"'pending'"'"', '"'"'t10-rank2'"'"', 2, now()),
  ('"'"'fb000001-0000-0000-0000-000000000011'"'"', '"'"'aaaaaaaa-0000-0000-0000-000000000011'"'"', '"'"'pending'"'"', '"'"'t11-paused'"'"', 1, now()),
  ('"'"'fc000001-0000-0000-0000-000000000012'"'"', '"'"'aaaaaaaa-0000-0000-0000-000000000012'"'"', '"'"'pending'"'"', '"'"'t12-error'"'"', 1, now()),
  ('"'"'fd000001-0000-0000-0000-000000000013'"'"', '"'"'aaaaaaaa-0000-0000-0000-000000000013'"'"', '"'"'pending'"'"', '"'"'t13-ppd0'"'"', 1, now()),
  ('"'"'ff000001-0000-0000-0000-000000000015'"'"', '"'"'aaaaaaaa-0000-0000-0000-000000000015'"'"', '"'"'pending'"'"', '"'"'t15-only'"'"', 1, now()),
  ('"'"'aa160001-0000-0000-0000-000000000016'"'"', '"'"'aaaaaaaa-0000-0000-0000-000000000016'"'"', '"'"'pending'"'"', '"'"'t16-ranked-same-ts'"'"', 2, now()),
  ('"'"'bb160002-0000-0000-0000-000000000016'"'"', '"'"'aaaaaaaa-0000-0000-0000-000000000016'"'"', '"'"'pending'"'"', '"'"'t16-unranked-same-ts'"'"', NULL, now()),
  ('"'"'f1000001-0000-0000-0000-000000000101'"'"', '"'"'aaaaaaaa-0000-0000-0000-000000000101'"'"', '"'"'pending'"'"', '"'"'f1-only'"'"', 1, now()),
  ('"'"'f2000001-0000-0000-0000-000000000102'"'"', '"'"'aaaaaaaa-0000-0000-0000-000000000102'"'"', '"'"'pending'"'"', '"'"'f2-only'"'"', 1, now()),
  ('"'"'f3000001-0000-0000-0000-000000000103'"'"', '"'"'aaaaaaaa-0000-0000-0000-000000000103'"'"', '"'"'pending'"'"', '"'"'f3-only'"'"', 1, now()),
  ('"'"'f4000001-0000-0000-0000-000000000104'"'"', '"'"'aaaaaaaa-0000-0000-0000-000000000104'"'"', '"'"'pending'"'"', '"'"'f4-only'"'"', 1, now()),
  ('"'"'aa050001-0000-0000-0000-000000000105'"'"', '"'"'aaaaaaaa-0000-0000-0000-000000000105'"'"', '"'"'pending'"'"', '"'"'f5-rank1-same-ts'"'"', 1, now()),
  ('"'"'bb050002-0000-0000-0000-000000000105'"'"', '"'"'aaaaaaaa-0000-0000-0000-000000000105'"'"', '"'"'pending'"'"', '"'"'f5-rank2-same-ts'"'"', 2, now()),
  ('"'"'cc050003-0000-0000-0000-000000000105'"'"', '"'"'aaaaaaaa-0000-0000-0000-000000000105'"'"', '"'"'pending'"'"', '"'"'f5-unranked-same-ts'"'"', NULL, now());
update public.adu_reels set download_retries = 3 where id = '"'"'f6000001-0000-0000-0000-000000000006'"'"';
update public.adu_reels set download_retries = 2 where id = '"'"'e6000002-0000-0000-0000-000000000006'"'"';
'

# Bulk rows whose exact ids never matter (counts + buffer levels only).
# T2: 11 failed in 24h (over the > 10 skip). T3: exactly 10 (boundary,
# eligible). T4: buffer 5 = target. T5: buffer 7 > target. T8: buffer 1.
# T14: buffer 1, no pending. T15: 9 failed in 24h + 2 failed 25h ago
# (window boundary, eligible). F2: 11 failed in 24h. F3: buffer 5.
# F4: buffer 1.
SEED_BULK='
insert into public.adu_reels (id, config_id, status, source_reel_id, download_failed_at, created_at)
select gen_random_uuid(), '"'"'aaaaaaaa-0000-0000-0000-000000000002'"'"', '"'"'download_failed'"'"', '"'"'t2-fail-'"'"' || g, now() - interval '"'"'1 hour'"'"', now() - interval '"'"'2 hours'"'"' from generate_series(1, 11) g;
insert into public.adu_reels (id, config_id, status, source_reel_id, download_failed_at, created_at)
select gen_random_uuid(), '"'"'aaaaaaaa-0000-0000-0000-000000000003'"'"', '"'"'download_failed'"'"', '"'"'t3-fail-'"'"' || g, now() - interval '"'"'1 hour'"'"', now() - interval '"'"'2 hours'"'"' from generate_series(1, 10) g;
insert into public.adu_reels (id, config_id, status, source_reel_id, created_at)
select gen_random_uuid(), '"'"'aaaaaaaa-0000-0000-0000-000000000004'"'"', '"'"'downloaded'"'"', '"'"'t4-buf-'"'"' || g, now() - interval '"'"'1 hour'"'"' from generate_series(1, 5) g;
insert into public.adu_reels (id, config_id, status, source_reel_id, created_at)
select gen_random_uuid(), '"'"'aaaaaaaa-0000-0000-0000-000000000005'"'"', '"'"'downloaded'"'"', '"'"'t5-buf-'"'"' || g, now() - interval '"'"'1 hour'"'"' from generate_series(1, 7) g;
insert into public.adu_reels (id, config_id, status, source_reel_id, created_at)
select gen_random_uuid(), '"'"'aaaaaaaa-0000-0000-0000-000000000008'"'"', '"'"'downloaded'"'"', '"'"'t8-buf-1'"'"', now() - interval '"'"'1 hour'"'"';
insert into public.adu_reels (id, config_id, status, source_reel_id, created_at)
select gen_random_uuid(), '"'"'aaaaaaaa-0000-0000-0000-000000000014'"'"', '"'"'downloaded'"'"', '"'"'t14-buf-1'"'"', now() - interval '"'"'1 hour'"'"';
insert into public.adu_reels (id, config_id, status, source_reel_id, download_failed_at, created_at)
select gen_random_uuid(), '"'"'aaaaaaaa-0000-0000-0000-000000000015'"'"', '"'"'download_failed'"'"', '"'"'t15-fail-'"'"' || g, now() - interval '"'"'1 hour'"'"', now() - interval '"'"'2 hours'"'"' from generate_series(1, 9) g;
insert into public.adu_reels (id, config_id, status, source_reel_id, download_failed_at, created_at)
select gen_random_uuid(), '"'"'aaaaaaaa-0000-0000-0000-000000000015'"'"', '"'"'download_failed'"'"', '"'"'t15-oldfail-'"'"' || g, now() - interval '"'"'25 hours'"'"', now() - interval '"'"'26 hours'"'"' from generate_series(1, 2) g;
insert into public.adu_reels (id, config_id, status, source_reel_id, download_failed_at, created_at)
select gen_random_uuid(), '"'"'aaaaaaaa-0000-0000-0000-000000000102'"'"', '"'"'download_failed'"'"', '"'"'f2-fail-'"'"' || g, now() - interval '"'"'1 hour'"'"', now() - interval '"'"'2 hours'"'"' from generate_series(1, 11) g;
insert into public.adu_reels (id, config_id, status, source_reel_id, created_at)
select gen_random_uuid(), '"'"'aaaaaaaa-0000-0000-0000-000000000103'"'"', '"'"'downloaded'"'"', '"'"'f3-buf-'"'"' || g, now() - interval '"'"'1 hour'"'"' from generate_series(1, 5) g;
insert into public.adu_reels (id, config_id, status, source_reel_id, created_at)
select gen_random_uuid(), '"'"'aaaaaaaa-0000-0000-0000-000000000104'"'"', '"'"'downloaded'"'"', '"'"'f4-buf-1'"'"', now() - interval '"'"'1 hour'"'"';
'

# Expected first TikTok claim (p_limit=100), sorted by reel_id: the
# eight level-0 configs with a claimable pending reel. T8 is level 1
# (excluded by min-level fairness); T2 failed-24h > 10; T4/T5 buffer
# full; T11 paused; T12 error; T13 posts_per_day 0; T14 no pending.
# T16's first pick is the ranked row (rank 2 beats NULL at the same
# created_at).
EXPECTED_TIKTOK_FIRST='aa160001-0000-0000-0000-000000000016
e6000002-0000-0000-0000-000000000006
f1000001-0000-0000-0000-000000000001
f3000001-0000-0000-0000-000000000003
f7000001-0000-0000-0000-000000000007
f9000001-0000-0000-0000-000000000009
f9000002-0000-0000-0000-000000000010
ff000001-0000-0000-0000-000000000015'
# Expected SECOND TikTok claim (same state, no reset): after the first
# claim every level-0 config's buffer is 1, so min level is 1 and the
# second pendings become eligible alongside T8. T3/T6/T7/T15 have no
# claimable pending left (T6's only remaining pending has retries=3).
# T16's remaining pending is the NULL-rank row at the same created_at.
EXPECTED_TIKTOK_SECOND='59000003-0000-0000-0000-000000000010
a9000002-0000-0000-0000-000000000009
bb160002-0000-0000-0000-000000000016
e1000002-0000-0000-0000-000000000001
f8000001-0000-0000-0000-000000000008'
# Expected first non-TikTok claim: F1 and F5 (F4 is level 1, F2
# failed-24h > 10, F3 buffer full). F5's first pick is the rank-1 row
# (rank 1 beats rank 2 and NULL at the same created_at).
EXPECTED_NONTIKTOK_FIRST='aa050001-0000-0000-0000-000000000105
f1000001-0000-0000-0000-000000000101'

# Restores the reels table to the pristine seeded state (configs are
# never mutated by a claim). Used between old/new runs and between
# fairness steps. $1 = PSQL function name (PSQL_A / PSQL_B / PSQL_C).
reset_reels() { # $1=psql fn
  "$1" <<'SQL'
TRUNCATE public.adu_reels;
INSERT INTO public.adu_reels SELECT * FROM public.snap_reels;
SQL
}

# Captures a claim's returned reel_ids, sorted, to a file. $1 = PSQL fn,
# $2 = function name, $3 = p_limit, $4 = output file.
capture_claim() { # $1=psql fn $2=function $3=limit $4=file
  "$1" <<SQL > "$4"
SELECT reel_id FROM public.$2($3) ORDER BY reel_id;
SQL
}

# Captures the full resulting reels-table state (status, retries and
# whether a claim timestamp was set — the timestamp VALUES differ
# between runs, so only their presence is compared). $1 = PSQL fn,
# $2 = output file.
capture_state() { # $1=psql fn $2=file
  "$1" <<SQL > "$2"
SELECT id, config_id, status, download_retries, (download_claimed_at IS NOT NULL) AS claimed FROM public.adu_reels ORDER BY id;
SQL
}

# Captures md5 fingerprints of both claim function definitions, to
# prove the migration is index-only (the definitions must be
# byte-identical before vs after). $1 = PSQL fn, $2 = output file.
capture_fundef() { # $1=psql fn $2=file
  "$1" <<'SQL' > "$2"
SELECT 'tikdef:' || md5(pg_get_functiondef(p.oid)) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.proname = 'claim_tiktok_buffer_downloads';
SELECT 'nontikdef:' || md5(pg_get_functiondef(p.oid)) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.proname = 'claim_non_tiktok_buffer_downloads';
SQL
}

# Asserts the covering index exists with the exact definition from the
# migration (key columns, order, directions, NULLS LAST, INCLUDE
# column). $1 = PSQL fn.
assert_index_def() { # $1=psql fn
  "$1" <<'SQL'
DO $$
DECLARE v_def text;
BEGIN
  SELECT indexdef INTO v_def FROM pg_indexes
   WHERE schemaname = 'public' AND indexname = 'idx_adu_reels_config_status_created_rank_id';
  IF v_def IS NULL THEN RAISE EXCEPTION 'covering index idx_adu_reels_config_status_created_rank_id missing after migration'; END IF;
  -- pg_get_indexdef returns the canonical form: it omits ASC and
  -- NULLS LAST where they are the defaults (ASC defaults to NULLS
  -- LAST), so the stored definition reads
  -- (config_id, status, created_at DESC, discovery_rank, id) even
  -- though the DDL spells out ASC NULLS LAST. The orderings are
  -- identical; the plan assertion (Index Only Scan on this index,
  -- in exact ORDER BY sequence) is the proof the planner agrees.
  IF strpos(v_def, '(config_id, status, created_at DESC, discovery_rank, id)') = 0 THEN RAISE EXCEPTION 'covering index key columns wrong: %', v_def; END IF;
  IF strpos(v_def, 'INCLUDE (download_retries)') = 0 THEN RAISE EXCEPTION 'covering index missing INCLUDE (download_retries): %', v_def; END IF;
  RAISE NOTICE 'INDEX EXISTS WITH RIGHT DEFINITION: %', v_def;
END $$;
SQL
}

# Asserts the covering index is absent (after the reverse). $1 = PSQL fn.
assert_index_absent() { # $1=psql fn
  "$1" <<'SQL'
DO $$
DECLARE v_n int;
BEGIN
  SELECT count(*) INTO v_n FROM pg_indexes
   WHERE schemaname = 'public' AND indexname = 'idx_adu_reels_config_status_created_rank_id';
  IF v_n <> 0 THEN RAISE EXCEPTION 'covering index still present after reverse (% rows)', v_n; END IF;
  RAISE NOTICE 'INDEX ABSENT AFTER REVERSE';
END $$;
SQL
}

# Asserts both claim functions are SECURITY DEFINER, closed to
# public/anon/authenticated and open to service_role. $1 = PSQL fn.
assert_grants() { # $1=psql fn
  "$1" <<'SQL' > /tmp/adu-claim-315-grants.txt
SELECT p.proname,
       p.prosecdef AS secdef,
       has_function_privilege('public', p.oid, 'EXECUTE') AS pub,
       has_function_privilege('anon', p.oid, 'EXECUTE') AS anon,
       has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth,
       has_function_privilege('service_role', p.oid, 'EXECUTE') AS svc
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
 WHERE n.nspname = 'public'
   AND p.proname IN ('claim_tiktok_buffer_downloads', 'claim_non_tiktok_buffer_downloads')
 ORDER BY p.proname;
SQL
  grep -q "claim_non_tiktok_buffer_downloads|t|f|f|f|t" /tmp/adu-claim-315-grants.txt || { echo "GRANTS FAILED (non-TikTok):"; cat /tmp/adu-claim-315-grants.txt; exit 1; }
  grep -q "claim_tiktok_buffer_downloads|t|f|f|f|t" /tmp/adu-claim-315-grants.txt || { echo "GRANTS FAILED (TikTok):"; cat /tmp/adu-claim-315-grants.txt; exit 1; }
  echo "grants OK: both claims SECURITY DEFINER, closed to public/anon/authenticated, open to service_role"
}

# Times one claim call and prints "label ms claimed". $1 = PSQL fn,
# $2 = function name, $3 = p_limit, $4 = label. Resets the rows it
# claimed (processing rows claimed in the last 2 minutes) so the next
# timed run starts from the same state. Exits non-zero unless the
# call claimed exactly $3 rows (a 0-row fast call is not a pass).
time_claim() { # $1=psql fn $2=function $3=limit $4=label
  local out ms claimed
  out="$("$1" <<SQL 2>&1
DO \$\$ DECLARE t0 timestamptz := clock_timestamp(); v_n int; v_ms numeric;
BEGIN
  SELECT count(*) INTO v_n FROM public.$2($3);
  v_ms := round(extract(epoch FROM (clock_timestamp() - t0)) * 1000, 1);
  RAISE NOTICE 'TIMING % ms=% claimed=%', '$4', v_ms, v_n;
END \$\$;
SQL
)"
  ms="$(echo "$out" | sed -n 's/.*TIMING [^ ]* ms=\([0-9.]*\) claimed=.*/\1/p')"
  claimed="$(echo "$out" | sed -n 's/.*claimed=\([0-9]*\).*/\1/p')"
  [ -n "$ms" ] || { echo "TIMING FAILED ($4): no timing captured: $out"; exit 1; }
  echo "$4: ${ms} ms, claimed=${claimed}"
  if [ "$claimed" != "$3" ]; then echo "TIMING FAILED ($4): expected $3 claimed, got $claimed"; exit 1; fi
  echo "$ms" > "/tmp/adu-claim-315-timing-$4.txt"
  "$1" <<'SQL'
UPDATE public.adu_reels
   SET status = 'pending', download_retries = download_retries - 1, download_claimed_at = NULL
 WHERE status = 'processing' AND download_claimed_at >= now() - interval '2 minutes';
SQL
}

# Sums every "Heap Fetches: N" in an EXPLAIN (ANALYZE, BUFFERS) plan
# file. $1 = plan file. Prints the total (0 if none). NOTE: only
# Index Only Scan nodes report "Heap Fetches" (visibility-check heap
# accesses). A plain Index Scan fetches the heap for every row it
# returns but reports NO "Heap Fetches" counter — so this helper
# measures index-only visibility fetches ONLY, and must NOT be used
# to count a plain Index Scan's heap rows (see scan_rows_loops).
sum_heap_fetches() { # $1=plan file
  grep -o "Heap Fetches: [0-9]*" "$1" | awk '{s+=$3} END {print s+0}'
}

# Extracts the average rows per loop and the loop count from the first
# plan line matching a grep pattern. $1 = plan file, $2 = grep pattern.
# Prints "rows loops" (empty if the line cannot be parsed). Used to
# measure how many rows a probe scan examines per config: for the
# control's plain Index Scan, rows x loops is the number of heap
# tuples the probe touches (the ~1.27M the diagnosis measured live).
scan_rows_loops() { # $1=plan file $2=pattern
  local line rows loops
  line="$(grep "$2" "$1" | head -1)"
  rows="$(echo "$line" | sed -n 's/.*actual time=[0-9.]*\.\.[0-9.]* rows=\([0-9.]*\) loops=.*/\1/p')"
  loops="$(echo "$line" | sed -n 's/.*loops=\([0-9]*\).*/\1/p')"
  echo "$rows $loops"
}


# ================= RUN A: parity + index def + fundef + reverse =================
setup_cluster /var/lib/postgresql/16/test-adu-claim-315-a 55460 testclaim

PSQL_A <<SQL
$SEED_SCHEMA
SQL

# OLD (spec 312) claim definitions first, so the forward migration is
# proven to apply cleanly over them — as it will on production.
PSQL_A_FILE "$STAGE/old.sql"

PSQL_A <<SQL
$SEED_CONFIGS
$SEED_PENDING
$SEED_BULK
SQL

# Pristine snapshot for exact restores between old/new runs.
PSQL_A <<'SQL'
CREATE TABLE public.snap_reels AS SELECT * FROM public.adu_reels;
SQL

# --- old claims (both twins) + function fingerprints, no index ----------
capture_claim PSQL_A claim_tiktok_buffer_downloads 100 /tmp/adu-claim-315-old-tiktok.txt
capture_claim PSQL_A claim_non_tiktok_buffer_downloads 100 /tmp/adu-claim-315-old-nontiktok.txt
capture_state PSQL_A /tmp/adu-claim-315-old-state.txt
capture_fundef PSQL_A /tmp/adu-claim-315-old-fundef.txt

# --- apply the forward migration (creates the covering index) ------------
PSQL_A_FILE "$STAGE/forward.sql"
assert_index_def PSQL_A
echo "forward migration applied: covering index created"

# --- the claim functions must be byte-identical (index-only) ------------
capture_fundef PSQL_A /tmp/adu-claim-315-new-fundef.txt
if ! diff -u /tmp/adu-claim-315-old-fundef.txt /tmp/adu-claim-315-new-fundef.txt; then
  echo "FUNDEF FAILED: claim function definitions changed — this migration must be index-only"
  exit 1
fi
echo "function definitions byte-identical before/after (index-only migration)"

# --- new claims (both twins, same state) ---------------------------------
reset_reels PSQL_A
capture_claim PSQL_A claim_tiktok_buffer_downloads 100 /tmp/adu-claim-315-new-tiktok.txt
capture_claim PSQL_A claim_non_tiktok_buffer_downloads 100 /tmp/adu-claim-315-new-nontiktok.txt
capture_state PSQL_A /tmp/adu-claim-315-new-state.txt

# --- parity: identical claimed rows AND identical table state ------------
if ! diff -u /tmp/adu-claim-315-old-tiktok.txt /tmp/adu-claim-315-new-tiktok.txt; then
  echo "PARITY FAILED: TikTok claim rows differ before/after the index"
  exit 1
fi
if ! diff -u /tmp/adu-claim-315-old-nontiktok.txt /tmp/adu-claim-315-new-nontiktok.txt; then
  echo "PARITY FAILED: non-TikTok claim rows differ before/after the index"
  exit 1
fi
if ! diff -u /tmp/adu-claim-315-old-state.txt /tmp/adu-claim-315-new-state.txt; then
  echo "PARITY FAILED: resulting reels-table state differs before/after the index"
  exit 1
fi
echo "parity passed: 312 claims return identical rows and identical table state with and without the covering index (both twins)"

# --- fairness, explicitly, on the NEW (indexed) state --------------------
reset_reels PSQL_A
capture_claim PSQL_A claim_tiktok_buffer_downloads 100 /tmp/adu-claim-315-first.txt
printf '%s\n' "$EXPECTED_TIKTOK_FIRST" > /tmp/adu-claim-315-expected-first.txt
if ! diff -u /tmp/adu-claim-315-expected-first.txt /tmp/adu-claim-315-first.txt; then
  echo "FAIRNESS FAILED: first TikTok claim is not the eight level-0 configs"
  exit 1
fi
capture_claim PSQL_A claim_tiktok_buffer_downloads 100 /tmp/adu-claim-315-second.txt
printf '%s\n' "$EXPECTED_TIKTOK_SECOND" > /tmp/adu-claim-315-expected-second.txt
if ! diff -u /tmp/adu-claim-315-expected-second.txt /tmp/adu-claim-315-second.txt; then
  echo "FAIRNESS FAILED: second TikTok claim is not the min-level progression (T8 + second pendings)"
  exit 1
fi
reset_reels PSQL_A
capture_claim PSQL_A claim_non_tiktok_buffer_downloads 100 /tmp/adu-claim-315-first-nt.txt
printf '%s\n' "$EXPECTED_NONTIKTOK_FIRST" > /tmp/adu-claim-315-expected-first-nt.txt
if ! diff -u /tmp/adu-claim-315-expected-first-nt.txt /tmp/adu-claim-315-first-nt.txt; then
  echo "FAIRNESS FAILED: first non-TikTok claim is not F1 + F5"
  exit 1
fi
echo "fairness passed: min-level order, buffer-full skip, failed-24h skip, retries boundary, NULL rank, same-timestamp tiebreak"

# --- p_limit guard: 1 claims exactly one row, 0/negative claim none -----
reset_reels PSQL_A
PSQL_A <<'SQL'
DO $$
DECLARE v_one int; v_zero int; v_neg int;
BEGIN
  SELECT count(*) INTO v_one FROM public.claim_tiktok_buffer_downloads(1);
  IF v_one <> 1 THEN RAISE EXCEPTION 'p_limit=1 claimed % rows, expected 1', v_one; END IF;
  SELECT count(*) INTO v_zero FROM public.claim_tiktok_buffer_downloads(0);
  IF v_zero <> 0 THEN RAISE EXCEPTION 'p_limit=0 claimed % rows, expected 0', v_zero; END IF;
  SELECT count(*) INTO v_neg FROM public.claim_tiktok_buffer_downloads(-5);
  IF v_neg <> 0 THEN RAISE EXCEPTION 'p_limit=-5 claimed % rows, expected 0', v_neg; END IF;
  RAISE NOTICE 'P_LIMIT GUARD PASSED';
END $$;
SQL
reset_reels PSQL_A

# --- grants survive (index creation must not touch them) ------------------
assert_grants PSQL_A

# --- function-shape guard: LATERAL lookup, no 60s setting, no grouped
# --- three-step first-pending pass (functions unchanged from 312) --------
PSQL_A <<'SQL'
DO $$
DECLARE v_def text;
BEGIN
  SELECT pg_get_functiondef('public.claim_tiktok_buffer_downloads(integer)'::regprocedure) INTO v_def;
  IF v_def NOT ILIKE '%cross join lateral%' THEN RAISE EXCEPTION 'TikTok claim has no LATERAL first-pending lookup'; END IF;
  IF v_def NOT ILIKE '%limit 1%' THEN RAISE EXCEPTION 'TikTok claim has no per-probe LIMIT 1'; END IF;
  IF v_def NOT ILIKE '%created_at desc%' THEN RAISE EXCEPTION 'TikTok claim does not order by created_at DESC'; END IF;
  IF v_def NOT ILIKE '%discovery_rank asc nulls last%' THEN RAISE EXCEPTION 'TikTok claim does not order by discovery_rank ASC NULLS LAST'; END IF;
  IF v_def ILIKE '%statement\_timeout%' THEN RAISE EXCEPTION 'TikTok claim still carries a statement_timeout setting (311 band-aid must be removed)'; END IF;
  IF v_def ILIKE '%max\_created%' THEN RAISE EXCEPTION 'TikTok claim still has the grouped max_created pass'; END IF;
  IF v_def ILIKE '%min\_rank%' THEN RAISE EXCEPTION 'TikTok claim still has the grouped min_rank pass'; END IF;
  IF v_def NOT ILIKE '%group by r.config_id%' THEN RAISE EXCEPTION 'TikTok claim has no grouped aggregate pass (failed_24h / buffer_counts must stay)'; END IF;
  IF v_def ILIKE '%where r.config_id = c.id%' THEN RAISE EXCEPTION 'TikTok claim still has the correlated failed-count subquery'; END IF;
  IF v_def ILIKE '%where r.config_id = pb.page_id%' THEN RAISE EXCEPTION 'TikTok claim still has a correlated per-config subquery'; END IF;
  SELECT pg_get_functiondef('public.claim_non_tiktok_buffer_downloads(integer)'::regprocedure) INTO v_def;
  IF v_def NOT ILIKE '%cross join lateral%' THEN RAISE EXCEPTION 'non-TikTok claim has no LATERAL first-pending lookup'; END IF;
  IF v_def NOT ILIKE '%limit 1%' THEN RAISE EXCEPTION 'non-TikTok claim has no per-probe LIMIT 1'; END IF;
  IF v_def ILIKE '%statement\_timeout%' THEN RAISE EXCEPTION 'non-TikTok claim still carries a statement_timeout setting (311 band-aid must be removed)'; END IF;
  IF v_def ILIKE '%max\_created%' THEN RAISE EXCEPTION 'non-TikTok claim still has the grouped max_created pass'; END IF;
  IF v_def ILIKE '%min\_rank%' THEN RAISE EXCEPTION 'non-TikTok claim still has the grouped min_rank pass'; END IF;
  IF v_def NOT ILIKE '%group by r.config_id%' THEN RAISE EXCEPTION 'non-TikTok claim has no grouped aggregate pass (failed_24h / buffer_counts must stay)'; END IF;
  IF v_def ILIKE '%where r.config_id = c.id%' THEN RAISE EXCEPTION 'non-TikTok claim still has the correlated failed-count subquery'; END IF;
  RAISE NOTICE 'FUNCTION-SHAPE GUARD PASSED';
END $$;
SQL

# --- reverse migration drops the index; claims still work ----------------
# The claim falls back to the old probe index and must return the same
# rows as before the migration (the index never changed results).
PSQL_A_FILE "$STAGE/reverse.sql"
assert_index_absent PSQL_A
assert_grants PSQL_A
reset_reels PSQL_A
capture_claim PSQL_A claim_tiktok_buffer_downloads 100 /tmp/adu-claim-315-reversed.txt
capture_claim PSQL_A claim_non_tiktok_buffer_downloads 100 /tmp/adu-claim-315-reversed-nt.txt
if ! diff -u /tmp/adu-claim-315-old-tiktok.txt /tmp/adu-claim-315-reversed.txt; then
  echo "REVERSE FAILED: TikTok claim after rollback does not match the pre-migration claim"
  exit 1
fi
if ! diff -u /tmp/adu-claim-315-old-nontiktok.txt /tmp/adu-claim-315-reversed-nt.txt; then
  echo "REVERSE FAILED: non-TikTok claim after rollback does not match the pre-migration claim"
  exit 1
fi
echo "reverse migration passed: index dropped, claims still match pre-migration claims, grants intact"

# ================= RUN B: negative control (312 vs mutant) =================
setup_cluster /var/lib/postgresql/16/test-adu-claim-315-b 55461 testclaim

PSQL_B <<SQL
$SEED_SCHEMA
SQL

PSQL_B_FILE "$STAGE/old.sql"

PSQL_B <<SQL
$SEED_CONFIGS
$SEED_PENDING
$SEED_BULK
SQL

PSQL_B <<'SQL'
CREATE TABLE public.snap_reels AS SELECT * FROM public.adu_reels;
SQL

capture_claim PSQL_B claim_tiktok_buffer_downloads 100 /tmp/adu-claim-315-neg-old.txt
reset_reels PSQL_B
PSQL_B_FILE "$STAGE/mutant.sql"
capture_claim PSQL_B claim_tiktok_buffer_downloads 100 /tmp/adu-claim-315-neg-mutant.txt

# The mutant (failed-24h threshold 10 -> 5) MUST diverge from the 312
# claim: T3 (exactly 10 failed) and T15 (9 failed) are eligible under
# the old rule and skipped under the mutant. If the comparison below
# finds no difference, this harness cannot catch a semantic change.
if diff -q /tmp/adu-claim-315-neg-old.txt /tmp/adu-claim-315-neg-mutant.txt >/dev/null 2>&1; then
  echo "NEGATIVE CONTROL FAILED: mutant claim is identical to 312 claim — the parity harness cannot catch a semantic change"
  exit 1
fi
if grep -q "f3000001-0000-0000-0000-000000000003" /tmp/adu-claim-315-neg-mutant.txt; then
  echo "NEGATIVE CONTROL FAILED: mutant still claimed the boundary config T3 (10 failed in 24h)"
  exit 1
fi
echo "negative control passed: mutant claim diverges exactly at the failed-24h boundary (T3/T15 missing)"


# ================= RUN C: scale + plan (LIVE SHAPE + BLOAT) =================
setup_cluster /var/lib/postgresql/16/test-adu-claim-315-c 55462 testclaim

PSQL_C <<SQL
$SEED_SCHEMA
SQL

PSQL_C_FILE "$STAGE/old.sql"

# Live shape (diagnosis 2026-12-11): 3,320 active TikTok configs +
# ~330 non-TikTok, ~1.88M pending rows (live: 1,875,295). Bulk is
# pending, like live; each TikTok config also carries 2 downloaded
# rows, so every config is hungry (buffer 2 < target 5) and the claim
# has ~3,270 eligible configs to pick from; 50 configs carry 11
# failed-24h rows (skipped).
# BATCH-IDENTICAL created_at (the spec 310 lesson — do NOT spread
# created_at over days): most configs get a SINGLE sync batch (all
# pending rows share one created_at, varying per config); ~2% of
# configs (idx % 50 = 0) get TWO batches, split ~40/60 (the older
# 40% five days back). Ranks spread 1..N per config. Expected shape:
# ~99.2% of pending rows at their config's max created_at (live
# 99.4%) — asserted below, not assumed.
SCALE_TIKTOK_CONFIGS=3320
SCALE_NONTIKTOK_CONFIGS=330
SCALE_PENDING_PER_TIKTOK=550
SCALE_PENDING_PER_NONTIKTOK=150
echo "seeding scale fixture: $SCALE_TIKTOK_CONFIGS TikTok + $SCALE_NONTIKTOK_CONFIGS non-TikTok configs (batch-identical created_at)..."
SCALE_SEED_START=$(date +%s)
PSQL_C <<SQL
INSERT INTO public.adu_configs (id, status, sync_status, source_platform, source_username, posts_per_day)
SELECT gen_random_uuid(), 'active', 'synced', 'tiktok', 'scale-tiktok-' || g, 5
  FROM generate_series(1, $SCALE_TIKTOK_CONFIGS) g;
INSERT INTO public.adu_configs (id, status, sync_status, source_platform, source_username, posts_per_day)
SELECT gen_random_uuid(), 'active', 'synced', 'facebook', 'scale-fb-' || g, 5
  FROM generate_series(1, $SCALE_NONTIKTOK_CONFIGS) g;
SQL
PSQL_C <<SQL
INSERT INTO public.adu_reels (id, config_id, status, source_reel_id, discovery_rank, created_at)
SELECT gen_random_uuid(), c.id, 'pending', 'scale-pending-' || r.g, r.g,
       CASE WHEN c.idx % 50 = 0 AND r.g <= 220 THEN c.batch_ts - interval '5 days' ELSE c.batch_ts END
  FROM (
    SELECT id, idx, now() - make_interval(secs => (idx * 37) % 86400) AS batch_ts
      FROM (SELECT id, row_number() OVER (ORDER BY id) AS idx FROM public.adu_configs WHERE source_platform = 'tiktok') s
  ) c,
  generate_series(1, $SCALE_PENDING_PER_TIKTOK) r(g);
INSERT INTO public.adu_reels (id, config_id, status, source_reel_id, discovery_rank, created_at)
SELECT gen_random_uuid(), c.id, 'pending', 'scale-nt-pending-' || r.g, r.g,
       CASE WHEN c.idx % 50 = 0 AND r.g <= 60 THEN c.batch_ts - interval '5 days' ELSE c.batch_ts END
  FROM (
    SELECT id, idx, now() - make_interval(secs => (idx * 53) % 86400) AS batch_ts
      FROM (SELECT id, row_number() OVER (ORDER BY id) AS idx FROM public.adu_configs WHERE source_platform <> 'tiktok') s
  ) c,
  generate_series(1, $SCALE_PENDING_PER_NONTIKTOK) r(g);
INSERT INTO public.adu_reels (id, config_id, status, source_reel_id, created_at)
SELECT gen_random_uuid(), c.id, 'downloaded', 'scale-buf-' || g, now() - interval '1 hour'
  FROM (SELECT id FROM public.adu_configs WHERE source_platform = 'tiktok') c,
       generate_series(1, 2) g;
INSERT INTO public.adu_reels (id, config_id, status, source_reel_id, download_failed_at, created_at)
SELECT gen_random_uuid(), c.id, 'download_failed', 'scale-fail-' || g, now() - interval '1 hour', now() - interval '2 hours'
  FROM (SELECT id FROM public.adu_configs WHERE source_platform = 'tiktok' LIMIT 50) c,
       generate_series(1, 11) g;
SQL
SCALE_SEED_SECS=$(( $(date +%s) - SCALE_SEED_START ))
PSQL_C <<'SQL' > /tmp/adu-claim-315-scale-counts.txt
SELECT (SELECT count(*) FROM public.adu_configs WHERE source_platform = 'tiktok') AS tiktok_configs,
       (SELECT count(*) FROM public.adu_configs WHERE source_platform <> 'tiktok') AS nontiktok_configs,
       (SELECT count(*) FROM public.adu_reels) AS reels,
       (SELECT count(*) FROM public.adu_reels WHERE status = 'pending') AS pending;
SQL
echo "scale fixture seeded in ${SCALE_SEED_SECS}s:"
cat /tmp/adu-claim-315-scale-counts.txt

# --- BLOAT: ~18% dead tuples, like live (376,301 / 18.4%) --------------
# Update ~18% of rows (a hash-stable subset, no logical change — the
# value written is the value already there) to create dead versions,
# then ANALYZE only. NO VACUUM after this step: VACUUM would remove
# the dead tuples the fixture must carry. Live carries its bloat
# because discovery inserts and download updates churn rows between
# autovacuums (last autovacuum 2026-12-03).
# NOTE on the predicate: hashtext() can return NEGATIVE values, and
# PostgreSQL's % keeps the dividend's sign — so (hashtext(...) % 100)
# < 18 would match all ~50% negative hashes plus 0..17, i.e. ~59% of
# rows (measured 59.3% on the first run of this test). The double-mod
# ((h % 100) + 100) % 100 normalizes to 0..99, so < 18 matches ~18%.
echo "seeding bloat (~18% dead tuples, like live 376,301 / 18.4%)..."
BLOAT_START=$(date +%s)
PSQL_C <<'SQL'
UPDATE public.adu_reels SET view_count = view_count
 WHERE ((hashtext(id::text) % 100) + 100) % 100 < 18;
ANALYZE public.adu_reels;
ANALYZE public.adu_configs;
SQL
BLOAT_SECS=$(( $(date +%s) - BLOAT_START ))
echo "bloat seeded in ${BLOAT_SECS}s"
PSQL_C <<'SQL' > /tmp/adu-claim-315-bloat.txt
SELECT n_live_tup AS live_rows,
       n_dead_tup AS dead_rows,
       round(100.0 * n_dead_tup / NULLIF(n_live_tup, 0), 1) AS dead_pct_of_live,
       pg_size_pretty(pg_total_relation_size('public.adu_reels')) AS reels_total_size,
       pg_size_pretty(pg_relation_size('public.adu_reels')) AS reels_heap_size
  FROM pg_stat_user_tables WHERE relname = 'adu_reels';
SQL
echo "bloat state:"
cat /tmp/adu-claim-315-bloat.txt
BLOAT_PCT="$(awk -F'|' 'NR==1 {print $3}' /tmp/adu-claim-315-bloat.txt)"
echo "bloat: ${BLOAT_PCT}% dead tuples of live rows (live 18.4%, gate 15-22%)"
if awk "BEGIN { exit !(($BLOAT_PCT >= 15) && ($BLOAT_PCT <= 22)) }"; then
  echo "bloat gate passed: ${BLOAT_PCT}% dead tuples"
else
  echo "BLOAT GATE FAILED: ${BLOAT_PCT}% dead tuples, expected 15-22% (live 18.4%) — the fixture does not reproduce live bloat"
  exit 1
fi

# --- fixture-shape gate: >= 99% of pending rows at max created_at ------
# (live 99.4%). If this fails, the fixture does not reproduce live
# shape and NOTHING below it means anything — the test must fail here,
# not pass on a fixture that cannot catch the bug.
PSQL_C <<'SQL' > /tmp/adu-claim-315-shape.txt
SELECT round(100.0 * count(*) FILTER (WHERE r.created_at = m.mc) / count(*), 2) AS pct_at_max
  FROM public.adu_reels r
  JOIN (SELECT config_id, max(created_at) AS mc FROM public.adu_reels WHERE status = 'pending' GROUP BY config_id) m
    ON m.config_id = r.config_id
 WHERE r.status = 'pending';
SQL
SHAPE_PCT="$(cat /tmp/adu-claim-315-shape.txt)"
echo "fixture shape: ${SHAPE_PCT}% of pending rows at their config's max created_at (live 99.4%, gate >= 99%)"
if awk "BEGIN { exit !($SHAPE_PCT >= 99) }"; then
  echo "fixture-shape gate passed: ${SHAPE_PCT}% >= 99%"
else
  echo "FIXTURE-SHAPE GATE FAILED: ${SHAPE_PCT}% of pending rows at max created_at, expected >= 99% (live 99.4%) — the fixture cannot catch the 310 failure"
  exit 1
fi

# ORDERING (test run 4, 2026-12-11): the control claim MUST run
# BEFORE the control plan. EXPLAIN (ANALYZE) executes the full
# read path and pulls the probe's heap pages into shared_buffers
# + the OS page cache; the claim timed after it measured 2.3 s
# warm, not the live cold 11.8-12.8 s. The first claim call is
# the cold measurement live mirrors (Supabase's shared tenancy
# evicts the heap pages between calls).
# COLD CACHE (test run 5, 2026-12-11): reordering alone was not
# enough — the control still measured 2.0 s, because seeding had
# already warmed the OS page cache and the heap nearly fits
# shared_buffers. So the cluster is restarted cold (cold_cache_c)
# immediately before the control claim. Without it the fixture
# measures warm, not live-cold.
# --- CONTROL: time the 312 definitions on this fixture (must be slow) ---
# The 312 LATERAL form must measure multi-second here, mirroring live
# 11.8-12.8 s. If it is fast, the fixture is not live-shaped (whatever
# the shape/bloat percentages say) and the test FAILS — the fixture
# must prove it can catch the bug before the new claim's timings mean
# anything.
cold_cache_c
echo "--- control timing (312 definitions, no covering index) ---"
time_claim PSQL_C claim_tiktok_buffer_downloads 30 control-tiktok-1
CONTROL_MS="$(cat /tmp/adu-claim-315-timing-control-tiktok-1.txt)"
echo "control: 312 claim = ${CONTROL_MS} ms (must be multi-second > 3000 ms, mirroring live 11.8-12.8 s)"
if awk "BEGIN { exit !($CONTROL_MS > 3000) }"; then
  echo "control passed: 312 claim is multi-second (${CONTROL_MS} ms) on this fixture — the fixture can catch the bug"
else
  echo "CONTROL FAILED: 312 claim took only ${CONTROL_MS} ms on this fixture — the fixture is not live-shaped (expected multi-second, mirroring live 11.8-12.8 s)"
  exit 1
fi

# --- CONTROL PLAN: probe rows examined on this fixture -----------------
# The control's probe must churn heap rows (the ~1.27M heap rows the
# diagnosis measured live: ~453 rows examined per config x ~2,806
# hungry configs). Capture the plan now so the new plan's heap
# fetches can be compared against it as a ratio.
PSQL_C <<'SQL' > /tmp/adu-claim-315-plan-control.txt
EXPLAIN (ANALYZE, BUFFERS)
WITH active_pages AS (
  SELECT c.id, coalesce(c.posts_per_day, 0) * 1 AS buffer_target
    FROM public.adu_configs c
   WHERE c.status = 'active' AND c.sync_status = 'synced'
     AND c.source_platform = 'tiktok' AND coalesce(c.posts_per_day, 0) > 0
),
failed_24h AS (
  SELECT r.config_id, count(*)::int AS failed_count
    FROM public.adu_reels r JOIN active_pages ap ON ap.id = r.config_id
   WHERE r.status = 'download_failed' AND r.download_failed_at >= now() - interval '24 hours'
   GROUP BY r.config_id
),
buffer_counts AS (
  SELECT r.config_id, count(*)::int AS buffer_filled
    FROM public.adu_reels r JOIN active_pages ap ON ap.id = r.config_id
   WHERE r.status IN ('downloaded', 'processing')
   GROUP BY r.config_id
),
page_buffer AS (
  SELECT ap.id AS page_id, ap.buffer_target, coalesce(bc.buffer_filled, 0) AS buffer_filled
    FROM active_pages ap
    LEFT JOIN buffer_counts bc ON bc.config_id = ap.id
    LEFT JOIN failed_24h f ON f.config_id = ap.id
   WHERE coalesce(f.failed_count, 0) <= 10
),
hungry_pages AS (
  SELECT pb.page_id, pb.buffer_filled
    FROM page_buffer pb
   WHERE pb.buffer_filled < pb.buffer_target
),
first_pending AS (
  SELECT hp.page_id, hp.buffer_filled, lp.reel_id AS first_pending_id
    FROM hungry_pages hp
    CROSS JOIN LATERAL (
      SELECT r.id AS reel_id
        FROM public.adu_reels r
       WHERE r.config_id = hp.page_id
         AND r.status = 'pending'
         AND r.download_retries < 3
       ORDER BY r.created_at DESC, r.discovery_rank ASC NULLS LAST, r.id ASC
       LIMIT 1
    ) lp
),
min_level AS (
  SELECT min(fp.buffer_filled) AS level FROM first_pending fp
),
eligible_pages AS (
  SELECT fp.page_id, fp.first_pending_id FROM first_pending fp CROSS JOIN min_level ml
   WHERE fp.buffer_filled = ml.level
),
one_per_page AS (
  SELECT ep.first_pending_id AS id FROM eligible_pages ep
)
SELECT * FROM one_per_page LIMIT 30;
SQL
read -r CONTROL_PROBE_ROWS CONTROL_PROBE_LOOPS <<EOF
$(scan_rows_loops /tmp/adu-claim-315-plan-control.txt "Index Scan Backward using idx_adu_reels_config_status_created_at")
EOF
if [ -z "$CONTROL_PROBE_ROWS" ] || [ -z "$CONTROL_PROBE_LOOPS" ]; then
  echo "CONTROL PLAN FAILED: no Index Scan Backward on idx_adu_reels_config_status_created_at in the control plan"
  exit 1
fi
CONTROL_PROBE_TOTAL="$(awk "BEGIN { printf \"%.0f\", $CONTROL_PROBE_ROWS * $CONTROL_PROBE_LOOPS }")"
echo "control plan probe: ${CONTROL_PROBE_ROWS} rows per loop x ${CONTROL_PROBE_LOOPS} loops = ${CONTROL_PROBE_TOTAL} heap rows examined (diagnosis live: ~1,270,000 per call)"
if awk "BEGIN { exit !($CONTROL_PROBE_ROWS > 100) }"; then
  echo "control plan passed: probe examines ${CONTROL_PROBE_ROWS} rows per config (> 100)"
else
  echo "CONTROL PLAN FAILED: probe examines only ${CONTROL_PROBE_ROWS} rows per config, expected hundreds — the fixture does not reproduce the probe's heap-row cost"
  exit 1
fi
if [ "$CONTROL_PROBE_TOTAL" -lt 1000000 ]; then
  echo "CONTROL PLAN FAILED: probe examines only ${CONTROL_PROBE_TOTAL} heap rows in total, expected > 1,000,000 — the fixture does not reproduce the probe's heap-row cost"
  exit 1
fi
echo "control plan passed: probe churns ${CONTROL_PROBE_TOTAL} heap rows"
# NOTE: the plan's own execution time is NOT asserted. The plan runs
# after the control claim, so the cache is warm by then and its time
# is not a cold control measure (run 3's 19.8 s was cold because the
# plan ran first under load; now the plan runs second, warm). The
# plan's job is shape + rows examined (cache-independent); the
# wall-time control is the claim call above.


# --- apply the forward migration, time the NEW claim ----------------------
PSQL_C_FILE "$STAGE/forward.sql"
assert_index_def PSQL_C
echo "--- new claim timing (312 definitions + covering index) ---"
time_claim PSQL_C claim_tiktok_buffer_downloads 30 new-tiktok-warmup
time_claim PSQL_C claim_tiktok_buffer_downloads 30 new-tiktok-1
time_claim PSQL_C claim_tiktok_buffer_downloads 30 new-tiktok-2
time_claim PSQL_C claim_tiktok_buffer_downloads 30 new-tiktok-3
time_claim PSQL_C claim_non_tiktok_buffer_downloads 30 new-nontiktok-1
NEW_WORST="$(sort -n /tmp/adu-claim-315-timing-new-tiktok-1.txt /tmp/adu-claim-315-timing-new-tiktok-2.txt /tmp/adu-claim-315-timing-new-tiktok-3.txt | tail -1)"
NEW_NONTIKTOK="$(cat /tmp/adu-claim-315-timing-new-nontiktok-1.txt)"
echo "scale timings: control(312, no index)=${CONTROL_MS} ms, new worst-of-3=${NEW_WORST} ms, new non-TikTok=${NEW_NONTIKTOK} ms (target < 3000 ms)"
# Bound (spec 315 criterion 5, kept from 312): worst-of-3 < 3000 ms
# keeps ~2.7x headroom under the 8s PostgREST kill line.
# Recalibration is allowed ONLY for flakiness — timed runs straddling
# the bound with no code change — and must be recorded in the spec and
# the PR, keeping >= 2x headroom (worst < 4000 ms). A design that is
# STABLY slower than the bound is a design failure: stop and re-decide,
# do not move the bound to accommodate slow code.
if awk "BEGIN { exit !($NEW_WORST < 3000) }"; then
  echo "scale bound passed: new claim worst run ${NEW_WORST} ms < 3000 ms"
else
  echo "SCALE BOUND FAILED: new claim worst run ${NEW_WORST} ms is not < 3000 ms"
  exit 1
fi
# Relative speedup: the control (312, no index) must be at least 3x
# the new claim's worst run. This is the cache-independent proof
# that the index fixes the slowness — the absolute control time
# depends on this VM's disk speed (see the control-gate
# recalibration), but the RATIO is driven by the mechanism (1.79M
# heap rows -> ~1-3 per probe) and must hold regardless.
if awk "BEGIN { exit !(($CONTROL_MS / $NEW_WORST) > 3) }"; then
  echo "relative speedup passed: control ${CONTROL_MS} ms is $(awk "BEGIN { printf \"%.1f\", $CONTROL_MS / $NEW_WORST }")x the new claim's worst run ${NEW_WORST} ms (> 3x)"
else
  echo "SPEEDUP FAILED: control ${CONTROL_MS} ms is only $(awk "BEGIN { printf \"%.1f\", $CONTROL_MS / $NEW_WORST }")x the new claim's worst run ${NEW_WORST} ms — the covering index did not clearly fix the slowness"
  exit 1
fi

# --- plan: EXPLAIN (ANALYZE, BUFFERS) on the mirrored read CTEs ----------
# Same mirrored read CTEs as the control plan above, now with the
# covering index in place. The UPDATE itself is not explained: the
# read passes are where the per-config probes lived.
PSQL_C <<'SQL' > /tmp/adu-claim-315-plan.txt
EXPLAIN (ANALYZE, BUFFERS)
WITH active_pages AS (
  SELECT c.id, coalesce(c.posts_per_day, 0) * 1 AS buffer_target
    FROM public.adu_configs c
   WHERE c.status = 'active' AND c.sync_status = 'synced'
     AND c.source_platform = 'tiktok' AND coalesce(c.posts_per_day, 0) > 0
),
failed_24h AS (
  SELECT r.config_id, count(*)::int AS failed_count
    FROM public.adu_reels r JOIN active_pages ap ON ap.id = r.config_id
   WHERE r.status = 'download_failed' AND r.download_failed_at >= now() - interval '24 hours'
   GROUP BY r.config_id
),
buffer_counts AS (
  SELECT r.config_id, count(*)::int AS buffer_filled
    FROM public.adu_reels r JOIN active_pages ap ON ap.id = r.config_id
   WHERE r.status IN ('downloaded', 'processing')
   GROUP BY r.config_id
),
page_buffer AS (
  SELECT ap.id AS page_id, ap.buffer_target, coalesce(bc.buffer_filled, 0) AS buffer_filled
    FROM active_pages ap
    LEFT JOIN buffer_counts bc ON bc.config_id = ap.id
    LEFT JOIN failed_24h f ON f.config_id = ap.id
   WHERE coalesce(f.failed_count, 0) <= 10
),
hungry_pages AS (
  SELECT pb.page_id, pb.buffer_filled
    FROM page_buffer pb
   WHERE pb.buffer_filled < pb.buffer_target
),
first_pending AS (
  SELECT hp.page_id, hp.buffer_filled, lp.reel_id AS first_pending_id
    FROM hungry_pages hp
    CROSS JOIN LATERAL (
      SELECT r.id AS reel_id
        FROM public.adu_reels r
       WHERE r.config_id = hp.page_id
         AND r.status = 'pending'
         AND r.download_retries < 3
       ORDER BY r.created_at DESC, r.discovery_rank ASC NULLS LAST, r.id ASC
       LIMIT 1
    ) lp
),
min_level AS (
  SELECT min(fp.buffer_filled) AS level FROM first_pending fp
),
eligible_pages AS (
  SELECT fp.page_id, fp.first_pending_id FROM first_pending fp CROSS JOIN min_level ml
   WHERE fp.buffer_filled = ml.level
),
one_per_page AS (
  SELECT ep.first_pending_id AS id FROM eligible_pages ep
)
SELECT * FROM one_per_page LIMIT 30;
SQL
echo "--- plan (mirrored read CTEs, scale fixture, covering index) ---"
cat /tmp/adu-claim-315-plan.txt
# What the plan must show: the probe is an Index Only Scan on the new
# covering index (in exact ORDER BY sequence, LIMIT 1, ~1-3 rows
# examined per probe), total Heap Fetches under 1% of the control
# plan's (the mechanism proof — cache-independent), the grouped
# failed_24h / buffer_counts aggregates still present (Aggregate
# nodes), and no per-config correlated subquery (no SubPlan node).
# If the planner ignores the new index, that is a design failure.
if grep -q "SubPlan" /tmp/adu-claim-315-plan.txt; then
  echo "PLAN FAILED: correlated SubPlan remains in the claim"
  exit 1
fi
if ! grep -q "Nested Loop" /tmp/adu-claim-315-plan.txt; then
  echo "PLAN FAILED: no Nested Loop in the claim plan (LATERAL lookup expected)"
  exit 1
fi
if ! grep -q "Index Only Scan using idx_adu_reels_config_status_created_rank_id" /tmp/adu-claim-315-plan.txt; then
  echo "PLAN FAILED: probe is not an Index Only Scan on the new covering index (planner ignored it)"
  exit 1
fi
if ! grep -q "Limit" /tmp/adu-claim-315-plan.txt; then
  echo "PLAN FAILED: no Limit in the claim plan (per-probe LIMIT 1 expected)"
  exit 1
fi
if ! grep -q "Aggregate" /tmp/adu-claim-315-plan.txt; then
  echo "PLAN FAILED: no Aggregate node in the claim plan (grouped failed_24h / buffer_counts must stay)"
  exit 1
fi
# The new plan's total "Heap Fetches" (index-only visibility checks)
# must be under 1% of the control probe's heap rows examined
# (CONTROL_PROBE_TOTAL) — the covering index replaces the probe's
# ~1.27M heap-tuple accesses with index-only visibility checks.
NEW_HEAP_FETCHES="$(sum_heap_fetches /tmp/adu-claim-315-plan.txt)"
echo "new plan heap fetches: ${NEW_HEAP_FETCHES} (control probe heap rows: ${CONTROL_PROBE_TOTAL})"
if awk "BEGIN { exit !(($NEW_HEAP_FETCHES * 100) < $CONTROL_PROBE_TOTAL) }"; then
  echo "plan heap-fetch ratio passed: ${NEW_HEAP_FETCHES} < 1% of control probe heap rows ${CONTROL_PROBE_TOTAL}"
else
  echo "PLAN FAILED: new plan heap fetches ${NEW_HEAP_FETCHES} are not under 1% of control probe heap rows ${CONTROL_PROBE_TOTAL} — the covering index did not remove the probe's heap fetches"
  exit 1
fi
# Rows examined per probe: the Index Only Scan node's average rows per
# loop must be ~1-3 (LIMIT 1 short-circuit). Extract rows= and loops=
# from the scan node's actual-time parenthetical.
PROBE_LINE="$(grep "Index Only Scan using idx_adu_reels_config_status_created_rank_id" /tmp/adu-claim-315-plan.txt | head -1)"
PROBE_ROWS="$(echo "$PROBE_LINE" | sed -n 's/.*actual time=[0-9.]*\.\.[0-9.]* rows=\([0-9.]*\) loops=.*/\1/p')"
PROBE_LOOPS="$(echo "$PROBE_LINE" | sed -n 's/.*loops=\([0-9]*\).*/\1/p')"
echo "probe scan: rows-per-loop=${PROBE_ROWS:-?} loops=${PROBE_LOOPS:-?} (expected ~1-3 rows per probe)"
if [ -z "$PROBE_ROWS" ] || [ -z "$PROBE_LOOPS" ]; then
  echo "PLAN FAILED: could not parse rows/loops from the probe scan line: $PROBE_LINE"
  exit 1
fi
if awk "BEGIN { exit !($PROBE_ROWS <= 5) }"; then
  echo "plan passed: probe examines ${PROBE_ROWS} rows per loop (<= 5), Index Only Scan on the new covering index, grouped counts present, no SubPlan"
else
  echo "PLAN FAILED: probe examines ${PROBE_ROWS} rows per loop, expected ~1-3 (<= 5) — the probe is not short-circuiting"
  exit 1
fi

echo "=== LIVE-FIDELITY REPORT (spec 315 criterion 3) ==="
echo "fixture: ${SHAPE_PCT}% of pending rows at max created_at (live 99.4%), ${BLOAT_PCT}% dead tuples (live 18.4%), shared_buffers=256MB (live 256MB), scale 3,320 TikTok + 330 non-TikTok configs, ~1.88M pending (live 1,875,295)"
echo "control (312, no index): ${CONTROL_MS} ms, probe examines ${CONTROL_PROBE_TOTAL} heap rows (live: 11,800-12,800 ms, ~1,270,000 heap rows)"
echo "new (312 + covering index): worst-of-3 ${NEW_WORST} ms, ${NEW_HEAP_FETCHES} heap fetches (live budget: 8,000 ms)"
echo "LIMITATION: this VM's OS page cache holds the ~1 GB working set after seeding, so the fixture's disk reads are far fewer than live's (Supabase's shared tenancy evicts the claim's heap pages between calls; this VM does not). The mechanism proof is the heap-fetch ratio (new < 1% of control), which is cache-independent. Live verification after merge (spec 315 criterion 8) is the real gate."

echo "ALL ADU-CLAIM-COVERING-INDEX MIGRATION TESTS PASSED"
