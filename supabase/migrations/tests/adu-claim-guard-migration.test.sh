#!/usr/bin/env bash
# Live migration test for the ADU claim guard (spec 329).
#
# The bug: both claim RPCs pick candidate reels where
# status = 'pending', then a locked CTE (join on row id only,
# FOR UPDATE SKIP LOCKED), then one UPDATE flipping them to
# 'processing'. Neither the locked join nor the UPDATE re-checked
# status = 'pending'. Under READ COMMITTED, a second claimant whose
# statement snapshot predates the first claimant's commit re-claims
# reels the first already flipped. Safe only while one downloader
# claims serially; the approved second downloader instance creates
# the concurrency. The fix adds `and r.status = 'pending'` to the
# locked join and the UPDATE WHERE in both twins; bodies are
# otherwise identical to the spec 312 definitions.
#
# What this proves, on throwaway PostgreSQL 16 clusters as the
# `postgres` system user (postgres refuses to run as root), with the
# production claim indexes created so plans match live. Nothing
# touches the live DB.
#
#   Run A — parity + grants + shape + reverse:
#     seeds configs + reels covering the claim branches (min-level
#     fairness, failed-24h over/at the > 10 skip, buffer at target,
#     retries at 3, batch-identical created_at — the spec 310
#     lesson), runs the OLD claim (spec 312 definitions) and the NEW
#     claim (this migration) on identical state and asserts the
#     claimed rows AND the resulting reels-table state are identical
#     for BOTH twins. Then asserts grant closure survives CREATE OR
#     REPLACE, asserts both guards are present in both function
#     definitions, applies the reverse and asserts the guards are
#     gone and claiming still works.
#   Run B — concurrency (the bug itself):
#     seeds 4,000 TikTok + 1,000 non-TikTok hungry configs, each with
#     a 100-row batch of pending rows sharing one created_at (live shape),
#     then fires TWO simultaneous claim transactions per round, both
#     asking for every eligible reel — the exact overlap window.
#     CONTROL first: under the OLD bodies at least one round MUST
#     produce overlapping claimed sets (and a reel with
#     download_retries = 2); if no round overlaps, the fixture cannot
#     catch the bug and the test FAILS. Then the forward migration:
#     every round MUST be disjoint, the union must equal the
#     processing count, and no reel may have retries > 1. Also times
#     a single new claim (worst of 3, asserted < 3000 ms; live is
#     ~62 ms against the 8s role timeout).
#
# NOTE on order: the claim picks among eligible pages
# `ORDER BY random()`, so returned ROW ORDER is nondeterministic.
# Every comparison sorts by reel_id first.
#
#   bash supabase/migrations/tests/adu-claim-guard-migration.test.sh
#
# Exit code 0 = all assertions passed.
set -euo pipefail

PG_BIN=${PG_BIN:-/usr/lib/postgresql/16/bin}
if [ ! -x "$PG_BIN/initdb" ] && [ -x /usr/lib/postgresql/17/bin/initdb ]; then PG_BIN=/usr/lib/postgresql/17/bin; fi
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
MIGRATION="$ROOT/supabase/migrations/20261216160000_spec329_adu_claim_guard.sql"
REVERSE="$ROOT/supabase/migrations/reverse/20261216160000_spec329_adu_claim_guard.sql"
MIGRATION_312="$ROOT/supabase/migrations/20261211113711_adu_claim_hybrid_lateral.sql"

[ -f "$MIGRATION" ] || { echo "MIGRATION NOT FOUND: $MIGRATION"; exit 1; }
[ -f "$REVERSE" ] || { echo "REVERSE NOT FOUND: $REVERSE"; exit 1; }
[ -f "$MIGRATION_312" ] || { echo "312 DEFINITIONS NOT FOUND: $MIGRATION_312"; exit 1; }
id postgres >/dev/null 2>&1 || { echo "no postgres system user"; exit 1; }
[ -x "$PG_BIN/initdb" ] || { echo "no postgres binaries at $PG_BIN"; exit 1; }

# The postgres user cannot read the worktree (/home/hatch is not
# world-traversable), so stage the migration files where it can read
# them. old.sql is the CURRENT (spec 312) claim definitions,
# extracted verbatim from the 312 forward migration.
STAGE=/var/lib/postgresql/16/test-adu-claim-329-stage
mkdir -p "$STAGE"
cp "$MIGRATION" "$STAGE/forward.sql"
cp "$REVERSE" "$STAGE/reverse.sql"
sed -n '/^create or replace function public.claim_tiktok_buffer_downloads/,$p' "$MIGRATION_312" > "$STAGE/old.sql"
chown -R postgres:postgres "$STAGE"

setup_cluster() { # $1=workdir $2=port $3=db
  local workdir="$1" port="$2" db="$3"
  rm -rf "$workdir"
  mkdir -p "$workdir" "$workdir/sock"
  chown -R postgres:postgres "$workdir"
  chmod 700 "$workdir"
  su postgres -c "$PG_BIN/initdb -D '$workdir/data' -U postgres --auth=trust" >/dev/null
  su postgres -c "$PG_BIN/pg_ctl -D '$workdir/data' -o \"-k '$workdir/sock' -p $port -c listen_addresses='' -c shared_buffers=256MB\" -l '$workdir/log' start" >/dev/null
  # shared_buffers=256MB matches live (diagnosis 2026-12-11).
  su postgres -c "$PG_BIN/createdb -h '$workdir/sock' -p $port $db" >/dev/null
}

stop_cluster() { # $1=workdir
  local workdir="$1"
  if [ -d "$workdir/data" ]; then
    su postgres -c "$PG_BIN/pg_ctl -D '$workdir/data' -m immediate stop" >/dev/null 2>&1 || true
  fi
  rm -rf "$workdir"
}

cleanup() {
  stop_cluster /var/lib/postgresql/16/test-adu-claim-329-a
  stop_cluster /var/lib/postgresql/16/test-adu-claim-329-b
  rm -rf "$STAGE"
}
trap cleanup EXIT

PSQL_A() {
  su postgres -c "$PG_BIN/psql -h '/var/lib/postgresql/16/test-adu-claim-329-a/sock' -p 55460 -d testclaim -v ON_ERROR_STOP=1 -q -A -t"
}
PSQL_B() {
  su postgres -c "$PG_BIN/psql -h '/var/lib/postgresql/16/test-adu-claim-329-b/sock' -p 55461 -d testclaim -v ON_ERROR_STOP=1 -q -A -t"
}
PSQL_A_FILE() { # $1=sql file
  su postgres -c "$PG_BIN/psql -h '/var/lib/postgresql/16/test-adu-claim-329-a/sock' -p 55460 -d testclaim -v ON_ERROR_STOP=1 -q -f '$1'"
}
PSQL_B_FILE() { # $1=sql file
  su postgres -c "$PG_BIN/psql -h '/var/lib/postgresql/16/test-adu-claim-329-b/sock' -p 55461 -d testclaim -v ON_ERROR_STOP=1 -q -f '$1'"
}

fail() { echo "FAIL: $1"; exit 1; }
assert_eq() { # $1=label $2=expected $3=actual
  if [ "$2" != "$3" ]; then
    echo "FAIL: $1"; echo "--- expected ---"; echo "$2"; echo "--- actual ---"; echo "$3"; exit 1
  fi
  echo "ok: $1"
}

# Minimal shapes the two claim RPCs touch, plus the production claim
# indexes (including the spec 315 covering index) so plans match
# live. The roles exist only so grant-closure assertions can run.
SEED_SCHEMA="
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
create index idx_adu_reels_config_status_buffer on public.adu_reels (config_id, status, id) where status in ('pending', 'downloaded', 'processing');
create index idx_adu_reels_config_status_rank on public.adu_reels (config_id, status, discovery_rank);
create index idx_adu_reels_config_status_created_at on public.adu_reels (config_id, status, created_at);
create index idx_adu_reels_config_status_created_rank_id on public.adu_reels (config_id, status, created_at desc, discovery_rank, id) include (download_retries);
create index idx_adu_reels_config_status_failed_at on public.adu_reels (config_id, status, download_failed_at);
create index idx_adu_reels_config_download_failed_at on public.adu_reels (config_id, download_failed_at desc);
"

# ---------------------------------------------------------------- Run A
echo "== Run A: parity + grants + shape + reverse =="
setup_cluster /var/lib/postgresql/16/test-adu-claim-329-a 55460 testclaim
echo "$SEED_SCHEMA" | PSQL_A >/dev/null

# Branch-covering seed. TikTok: T1 level 0 batch-identical pending
# (rank 1/2/NULL at one created_at); T2 failed-24h 11 (skipped);
# T3 failed-24h exactly 10 (eligible); T4 buffer at target;
# T5 level 1 (min-level excluded); T6 only pending has retries = 3.
# Non-TikTok: F1 level 0; F2 level 1; F3 failed-24h 11 (skipped).
SEED_A="
insert into public.adu_configs (id, status, sync_status, source_platform, source_username, posts_per_day) values
  ('aaaaaaaa-0000-0000-0000-000000000001', 'active', 'synced', 'tiktok', 't1', 5),
  ('aaaaaaaa-0000-0000-0000-000000000002', 'active', 'synced', 'tiktok', 't2', 5),
  ('aaaaaaaa-0000-0000-0000-000000000003', 'active', 'synced', 'tiktok', 't3', 5),
  ('aaaaaaaa-0000-0000-0000-000000000004', 'active', 'synced', 'tiktok', 't4', 5),
  ('aaaaaaaa-0000-0000-0000-000000000005', 'active', 'synced', 'tiktok', 't5', 5),
  ('aaaaaaaa-0000-0000-0000-000000000006', 'active', 'synced', 'tiktok', 't6', 5),
  ('aaaaaaaa-0000-0000-0000-000000000101', 'active', 'synced', 'facebook', 'f1', 5),
  ('aaaaaaaa-0000-0000-0000-000000000102', 'active', 'synced', 'instagram', 'f2', 5),
  ('aaaaaaaa-0000-0000-0000-000000000103', 'active', 'synced', 'facebook', 'f3', 5);
insert into public.adu_reels (id, config_id, status, source_reel_id, discovery_rank, created_at) values
  ('f1000001-0000-0000-0000-000000000001', 'aaaaaaaa-0000-0000-0000-000000000001', 'pending', 't1-rank1', 1, now()),
  ('e1000002-0000-0000-0000-000000000001', 'aaaaaaaa-0000-0000-0000-000000000001', 'pending', 't1-rank2', 2, now()),
  ('d1000003-0000-0000-0000-000000000001', 'aaaaaaaa-0000-0000-0000-000000000001', 'pending', 't1-unranked', NULL, now()),
  ('f2000001-0000-0000-0000-000000000002', 'aaaaaaaa-0000-0000-0000-000000000002', 'pending', 't2-only', 1, now()),
  ('f3000001-0000-0000-0000-000000000003', 'aaaaaaaa-0000-0000-0000-000000000003', 'pending', 't3-only', 1, now()),
  ('f4000001-0000-0000-0000-000000000004', 'aaaaaaaa-0000-0000-0000-000000000004', 'pending', 't4-only', 1, now()),
  ('f5000001-0000-0000-0000-000000000005', 'aaaaaaaa-0000-0000-0000-000000000005', 'pending', 't5-only', 1, now()),
  ('f6000001-0000-0000-0000-000000000006', 'aaaaaaaa-0000-0000-0000-000000000006', 'pending', 't6-exhausted', 1, now()),
  ('f1000001-0000-0000-0000-000000000101', 'aaaaaaaa-0000-0000-0000-000000000101', 'pending', 'f1-only', 1, now()),
  ('f2000001-0000-0000-0000-000000000102', 'aaaaaaaa-0000-0000-0000-000000000102', 'pending', 'f2-only', 1, now()),
  ('f3000001-0000-0000-0000-000000000103', 'aaaaaaaa-0000-0000-0000-000000000103', 'pending', 'f3-only', 1, now());
update public.adu_reels set download_retries = 3 where source_reel_id = 't6-exhausted';
insert into public.adu_reels (id, config_id, status, source_reel_id, download_failed_at, created_at)
select gen_random_uuid(), 'aaaaaaaa-0000-0000-0000-000000000002', 'download_failed', 't2-fail-' || g, now() - interval '1 hour', now() - interval '2 hours' from generate_series(1, 11) g;
insert into public.adu_reels (id, config_id, status, source_reel_id, download_failed_at, created_at)
select gen_random_uuid(), 'aaaaaaaa-0000-0000-0000-000000000003', 'download_failed', 't3-fail-' || g, now() - interval '1 hour', now() - interval '2 hours' from generate_series(1, 10) g;
insert into public.adu_reels (id, config_id, status, source_reel_id, created_at)
select gen_random_uuid(), 'aaaaaaaa-0000-0000-0000-000000000004', 'downloaded', 't4-buf-' || g, now() - interval '1 hour' from generate_series(1, 5) g;
insert into public.adu_reels (id, config_id, status, source_reel_id, created_at)
select gen_random_uuid(), 'aaaaaaaa-0000-0000-0000-000000000005', 'downloaded', 't5-buf-1', now() - interval '1 hour';
insert into public.adu_reels (id, config_id, status, source_reel_id, created_at)
select gen_random_uuid(), 'aaaaaaaa-0000-0000-0000-000000000102', 'downloaded', 'f2-buf-1', now() - interval '1 hour';
insert into public.adu_reels (id, config_id, status, source_reel_id, download_failed_at, created_at)
select gen_random_uuid(), 'aaaaaaaa-0000-0000-0000-000000000103', 'download_failed', 'f3-fail-' || g, now() - interval '1 hour', now() - interval '2 hours' from generate_series(1, 11) g;
"
# Snapshot the seeded state so old/new run on identical data.
echo "$SEED_A" | PSQL_A >/dev/null
echo "create table public.seed_reels as select * from public.adu_reels;" | PSQL_A >/dev/null

reset_a() {
  echo "delete from public.adu_reels; insert into public.adu_reels select * from public.seed_reels;" | PSQL_A >/dev/null
}
state_a() {
  echo "select id, status, download_retries from public.adu_reels order by id;" | PSQL_A
}

PSQL_A_FILE "$STAGE/old.sql" >/dev/null
reset_a
OLD_TIKTOK=$(echo "select reel_id from public.claim_tiktok_buffer_downloads(100) order by reel_id;" | PSQL_A)
OLD_NONTIKTOK=$(echo "select reel_id from public.claim_non_tiktok_buffer_downloads(100) order by reel_id;" | PSQL_A)
OLD_STATE=$(state_a)

PSQL_A_FILE "$STAGE/forward.sql" >/dev/null
reset_a
NEW_TIKTOK=$(echo "select reel_id from public.claim_tiktok_buffer_downloads(100) order by reel_id;" | PSQL_A)
NEW_NONTIKTOK=$(echo "select reel_id from public.claim_non_tiktok_buffer_downloads(100) order by reel_id;" | PSQL_A)
NEW_STATE=$(state_a)

assert_eq "parity: TikTok claimed set old == new" "$OLD_TIKTOK" "$NEW_TIKTOK"
assert_eq "parity: non-TikTok claimed set old == new" "$OLD_NONTIKTOK" "$NEW_NONTIKTOK"
assert_eq "parity: resulting reels state old == new" "$OLD_STATE" "$NEW_STATE"
# Sanity: the fixture actually claims the expected level-0 reels
# (T1 rank-1 + T3; F1) — parity on an empty claim would prove nothing.
assert_eq "fixture claims T1 rank-1 + T3" \
  "f1000001-0000-0000-0000-000000000001
f3000001-0000-0000-0000-000000000003" "$NEW_TIKTOK"
assert_eq "fixture claims F1" "f1000001-0000-0000-0000-000000000101" "$NEW_NONTIKTOK"

# Guards present in both definitions (locked join + UPDATE = 2 new
# occurrences per function on top of the first-pending probe's one).
for FN in claim_tiktok_buffer_downloads claim_non_tiktok_buffer_downloads; do
  GUARDS=$(echo "select (length(pg_get_functiondef(oid)) - length(replace(pg_get_functiondef(oid), 'r.status = ''pending''', ''))) / length('r.status = ''pending''') from pg_proc where proname = '$FN';" | PSQL_A)
  assert_eq "shape: $FN has 3 pending guards (probe + locked + update)" "3" "$GUARDS"
done

# Grant closure: service_role only.
GRANTS=$(echo "select proname || ':' || coalesce(array_to_string(proacl, ','), 'null') from pg_proc where proname like 'claim_%_buffer_downloads' and proname <> 'claim_adu_buffer_downloads' order by proname;" | PSQL_A)
echo "$GRANTS" | grep -q "service_role=X" || fail "service_role EXECUTE missing: $GRANTS"
if echo "$GRANTS" | grep -qE "(^|,)(anon|authenticated)=X"; then fail "anon/authenticated EXECUTE present: $GRANTS"; fi
echo "ok: grant closure (service_role only)"

# Reverse restores the unguarded 312 definitions; claiming still works.
PSQL_A_FILE "$STAGE/reverse.sql" >/dev/null
for FN in claim_tiktok_buffer_downloads claim_non_tiktok_buffer_downloads; do
  GUARDS=$(echo "select (length(pg_get_functiondef(oid)) - length(replace(pg_get_functiondef(oid), 'r.status = ''pending''', ''))) / length('r.status = ''pending''') from pg_proc where proname = '$FN';" | PSQL_A)
  assert_eq "reverse: $FN back to 1 pending guard (probe only)" "1" "$GUARDS"
done
reset_a
REV_TIKTOK=$(echo "select reel_id from public.claim_tiktok_buffer_downloads(100) order by reel_id;" | PSQL_A)
assert_eq "reverse: claim still returns the level-0 set" "$OLD_TIKTOK" "$REV_TIKTOK"
stop_cluster /var/lib/postgresql/16/test-adu-claim-329-a

# ---------------------------------------------------------------- Run B
echo "== Run B: concurrency control (old) vs guarded (new) =="
setup_cluster /var/lib/postgresql/16/test-adu-claim-329-b 55461 testclaim
echo "$SEED_SCHEMA" | PSQL_B >/dev/null

# 4,000 TikTok + 1,000 non-TikTok hungry configs (buffer 0, target 5),
# each with a 100-row pending batch sharing one created_at (live
# shape: discovery inserts a sync batch with one timestamp).
echo "
insert into public.adu_configs (id, status, sync_status, source_platform, source_username, posts_per_day)
select md5('cfg-t-' || g)::uuid, 'active', 'synced', 'tiktok', 't' || g, 5 from generate_series(1, 4000) g;
insert into public.adu_configs (id, status, sync_status, source_platform, source_username, posts_per_day)
select md5('cfg-f-' || g)::uuid, 'active', 'synced', 'facebook', 'f' || g, 5 from generate_series(1, 1000) g;
insert into public.adu_reels (id, config_id, status, source_reel_id, discovery_rank, created_at)
select md5('reel-' || c.id || '-' || g)::uuid, c.id, 'pending', 'r' || g, g, now()
from public.adu_configs c cross join generate_series(1, 100) g;
analyze public.adu_reels;
analyze public.adu_configs;
" | PSQL_B >/dev/null

reset_b() {
  echo "update public.adu_reels set status = 'pending', download_retries = 0, download_claimed_at = null where status = 'processing';" | PSQL_B >/dev/null
}

# One round: two simultaneous claimants, each asking for every
# eligible reel. Echoes "<overlap> <union> <max_retries>".
race_round() { # $1=function $2=limit
  local fn="$1" limit="$2"
  reset_b
  echo "select reel_id from public.$fn($limit);" | PSQL_B > "$STAGE/race1.txt" &
  local pid1=$!
  echo "select reel_id from public.$fn($limit);" | PSQL_B > "$STAGE/race2.txt" &
  local pid2=$!
  wait $pid1; wait $pid2
  sort -u "$STAGE/race1.txt" > "$STAGE/race1.sorted"
  sort -u "$STAGE/race2.txt" > "$STAGE/race2.sorted"
  local overlap union maxretries
  overlap=$(comm -12 "$STAGE/race1.sorted" "$STAGE/race2.sorted" | wc -l)
  union=$(cat "$STAGE/race1.sorted" "$STAGE/race2.sorted" | sort -u | wc -l)
  maxretries=$(echo "select coalesce(max(download_retries), 0) from public.adu_reels where status = 'processing';" | PSQL_B)
  echo "$overlap $union $maxretries"
}

PSQL_B_FILE "$STAGE/old.sql" >/dev/null
CONTROL_OVERLAP=0
for round in $(seq 1 30); do
  read -r OV UN MR <<< "$(race_round claim_tiktok_buffer_downloads 4000)"
  echo "control round $round: overlap=$OV union=$UN max_retries=$MR"
  if [ "$OV" -gt 0 ]; then CONTROL_OVERLAP=1; break; fi
done
[ "$CONTROL_OVERLAP" = "1" ] || fail "control never overlapped on old bodies — fixture cannot catch the bug"
echo "ok: control reproduces double-claim on old bodies"

PSQL_B_FILE "$STAGE/forward.sql" >/dev/null
for round in 1 2 3 4 5 6 7 8 9 10; do
  read -r OV UN MR <<< "$(race_round claim_tiktok_buffer_downloads 4000)"
  echo "guarded tiktok round $round: overlap=$OV union=$UN max_retries=$MR"
  [ "$OV" = "0" ] || fail "guarded TikTok round $round overlapped by $OV"
  [ "$MR" = "1" ] || fail "guarded TikTok round $round max_retries=$MR (want 1)"
  PROC=$(echo "select count(*) from public.adu_reels where status = 'processing';" | PSQL_B)
  assert_eq "guarded tiktok round $round union == processing count" "$UN" "$PROC"
done
for round in 1 2 3 4 5; do
  read -r OV UN MR <<< "$(race_round claim_non_tiktok_buffer_downloads 1000)"
  echo "guarded non-tiktok round $round: overlap=$OV union=$UN max_retries=$MR"
  [ "$OV" = "0" ] || fail "guarded non-TikTok round $round overlapped by $OV"
  [ "$MR" = "1" ] || fail "guarded non-TikTok round $round max_retries=$MR (want 1)"
done
echo "ok: guarded claims are disjoint under concurrency (both twins)"

# Single-claim timing, worst of 3 (reset between runs so each claim
# sees the full eligible set). Live is ~62 ms; budget is the 8s role
# timeout — assert far under it.
WORST=0
for i in 1 2 3; do
  reset_b
  MS=$(echo "do \$\$ declare t0 timestamptz := clock_timestamp(); n int; begin select count(*) into n from public.claim_tiktok_buffer_downloads(50); raise notice 'MS=%', round(extract(epoch from (clock_timestamp() - t0)) * 1000); end \$\$;" | PSQL_B 2>&1 | sed -n 's/.*MS=\([0-9]*\).*/\1/p')
  echo "claim timing run $i: ${MS} ms"
  if [ "$MS" -gt "$WORST" ]; then WORST=$MS; fi
done
[ "$WORST" -lt 3000 ] || fail "worst claim ${WORST} ms >= 3000 ms"
echo "ok: worst-of-3 claim ${WORST} ms (< 3000 ms, live ~62 ms, budget 8000 ms)"

stop_cluster /var/lib/postgresql/16/test-adu-claim-329-b
echo "PASS: adu-claim-guard migration test"
