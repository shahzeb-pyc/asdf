#!/usr/bin/env bash
# Live migration test for the ADU remove-page index (spec 306):
# removing an ADU page deletes its adu_reels first, and each reel
# delete forces Postgres to check the foreign key
# adu_posting_jobs_reel_id_fkey (reel_id REFERENCES adu_reels(id)
# ON DELETE CASCADE). With no index on adu_posting_jobs(reel_id),
# every check seq-scans the whole table — verified live 2026-12-10:
# 151,362 rows, ~20 ms per lookup, so a page with 804 reels takes
# ~16 s, past the 15 s admin fetch timeout, and the delete dies
# mid-way. The migration adds idx_adu_jobs_reel_id.
#
# Spins up a throwaway PostgreSQL 16 cluster as the `postgres`
# system user (postgres refuses to run as root), seeds minimal
# adu_reels + adu_posting_jobs tables (with the live FK and the
# pre-existing indexes) — 500 reels, 50,000 jobs (100 per reel) —
# then:
#   (1) EXPLAINs a reel_id lookup BEFORE the migration and asserts
#       it seq-scans (negative control: the index does not exist yet);
#   (2) applies the forward migration twice (idempotent) and asserts
#       the index exists with the right definition, exactly once;
#   (3) EXPLAINs the same lookup AFTER and asserts it uses the new
#       index (Index Scan, reel_id in the Index Cond);
#   (4) deletes one reel and asserts its 100 jobs are gone via the
#       cascade while the other 49,900 jobs survive (the delete the
#       route actually performs, and the FK still enforced);
#   (5) applies the reverse migration and asserts the index is gone
#       and the lookup seq-scans again (rollback proof).
# Nothing touches the live database. Plan shapes only: no wall-clock
# millisecond improvement is claimed.
#
#   bash supabase/migrations/tests/adu-posting-jobs-reel-id-index-migration.test.sh
#
# Exit code 0 = all assertions passed. Any failure aborts the script
# (set -euo pipefail) after stopping the server and removing the
# cluster.
set -euo pipefail

PG_BIN=/usr/lib/postgresql/16/bin
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
MIGRATION="$ROOT/supabase/migrations/20261209210000_adu_posting_jobs_reel_id_index.sql"
REVERSE="$ROOT/supabase/migrations/reverse/20261209210000_adu_posting_jobs_reel_id_index.sql"

[ -f "$MIGRATION" ] || { echo "MIGRATION NOT FOUND: $MIGRATION"; exit 1; }
[ -f "$REVERSE" ] || { echo "REVERSE NOT FOUND: $REVERSE"; exit 1; }
id postgres >/dev/null 2>&1 || { echo "no postgres system user"; exit 1; }
[ -x "$PG_BIN/initdb" ] || { echo "no postgres 16 binaries at $PG_BIN"; exit 1; }

# The postgres user cannot read the worktree (/home/hatch is not
# world-traversable), so stage the migration files where it can read them.
STAGE=/var/lib/postgresql/16/test-adu-reel-id-index-stage
CLUSTER=/var/lib/postgresql/16/test-adu-reel-id-index
PORT=55444
DB=testreelidindex
mkdir -p "$STAGE"
cp "$MIGRATION" "$STAGE/forward.sql"
cp "$REVERSE" "$STAGE/reverse.sql"
chown -R postgres:postgres "$STAGE"

setup_cluster() { # $1=workdir $2=port
  local workdir="$1" port="$2"
  rm -rf "$workdir"
  mkdir -p "$workdir" "$workdir/sock"
  chown -R postgres:postgres "$workdir"
  chmod 700 "$workdir"
  su postgres -c "$PG_BIN/initdb -D '$workdir/data' -U postgres --auth=trust" >/dev/null
  su postgres -c "$PG_BIN/pg_ctl -D '$workdir/data' -o \"-k '$workdir/sock' -p $port -c listen_addresses=''\" -l '$workdir/log' start" >/dev/null
}

stop_cluster() { # $1=workdir
  local workdir="$1"
  if [ -d "$workdir/data" ]; then
    su postgres -c "$PG_BIN/pg_ctl -D '$workdir/data' -m immediate stop" >/dev/null 2>&1 || true
  fi
  rm -rf "$workdir"
}

cleanup() {
  stop_cluster "$CLUSTER"
  rm -rf "$STAGE"
}
trap cleanup EXIT

SOCK="$CLUSTER/sock"
PSQL() {
  su postgres -c "$PG_BIN/psql -h '$SOCK' -p $PORT -d $DB -v ON_ERROR_STOP=1 -q -t -A"
}
PSQL_FILE() { # $1=file
  su postgres -c "$PG_BIN/psql -h '$SOCK' -p $PORT -d $DB -v ON_ERROR_STOP=1 -q -f '$1'"
}

# Minimal tables mirroring the live schema (20261030120001_adu.sql):
# the FK under test plus the pre-existing indexes on adu_posting_jobs.
# 500 reels, 50,000 jobs (100 per reel) — large enough that the
# planner prefers the index for a single-reel lookup once it exists.
cat > "$STAGE/seed.sql" <<'SEEDSQL'
create table public.adu_reels (
  id uuid primary key default gen_random_uuid(),
  config_id uuid not null
);
create table public.adu_posting_jobs (
  id uuid primary key default gen_random_uuid(),
  config_id uuid not null,
  reel_id uuid not null references public.adu_reels(id) on delete cascade,
  schedule_slot_at timestamptz,
  status text not null default 'pending_publish',
  created_at timestamptz not null default now()
);
create unique index idx_adu_jobs_config_slot_unique
  on public.adu_posting_jobs (config_id, schedule_slot_at)
  where schedule_slot_at is not null;
create index idx_adu_jobs_status_created
  on public.adu_posting_jobs (status, created_at);
insert into public.adu_reels (id, config_id)
select md5('reel' || g)::uuid, md5('config1')::uuid
from generate_series(1, 500) g;
insert into public.adu_posting_jobs (config_id, reel_id, status)
select md5('config1')::uuid, md5('reel' || ((g - 1) % 500 + 1))::uuid, 'pending_publish'
from generate_series(1, 50000) g;
analyze public.adu_reels;
analyze public.adu_posting_jobs;
SEEDSQL
chown -R postgres:postgres "$STAGE"

# The lookup the FK check performs: one reel's jobs. Reel 1's id is
# md5('reel1')::uuid, the same value the seed used.
cat > "$STAGE/explain-lookup.sql" <<'SQL'
explain (analyze, buffers)
select id from public.adu_posting_jobs
where reel_id = md5('reel1')::uuid;
SQL
chown -R postgres:postgres "$STAGE"

setup_cluster "$CLUSTER" $PORT
su postgres -c "$PG_BIN/createdb -h '$SOCK' -p $PORT $DB" >/dev/null
PSQL_FILE "$STAGE/seed.sql"

# --- (1) BEFORE: the lookup must seq-scan (negative control) --------------
echo "=== EXPLAIN BEFORE (no reel_id index) ==="
PSQL_FILE "$STAGE/explain-lookup.sql" > /tmp/adu-reel-id-index-before.plan
cat /tmp/adu-reel-id-index-before.plan
grep -q "Seq Scan on adu_posting_jobs" /tmp/adu-reel-id-index-before.plan || {
  echo "NEGATIVE CONTROL FAILED: before-plan has no Seq Scan on adu_posting_jobs"
  exit 1
}
grep -q "idx_adu_jobs_reel_id" /tmp/adu-reel-id-index-before.plan && {
  echo "NEGATIVE CONTROL FAILED: before-plan mentions the new index, which does not exist yet"
  exit 1
}
echo "before-plan seq-scans adu_posting_jobs, as expected"

# --- (2) apply the forward migration twice (idempotent) --------------------
PSQL_FILE "$STAGE/forward.sql"
PSQL_FILE "$STAGE/forward.sql"
echo "forward migration applied twice (idempotent)"

PSQL <<'SQL' > /tmp/adu-reel-id-index-after.out
select 'indexdef:' || indexdef from pg_indexes
 where schemaname = 'public' and indexname = 'idx_adu_jobs_reel_id';
select 'indexcount:' || count(*) from pg_indexes
 where schemaname = 'public' and indexname = 'idx_adu_jobs_reel_id';
SQL
cat /tmp/adu-reel-id-index-after.out
grep -q "indexdef:CREATE INDEX idx_adu_jobs_reel_id ON public.adu_posting_jobs USING btree (reel_id)" /tmp/adu-reel-id-index-after.out || {
  echo "INDEX CHECK FAILED: index missing or wrong definition"
  exit 1
}
grep -q "indexcount:1" /tmp/adu-reel-id-index-after.out || {
  echo "INDEX CHECK FAILED: index created more than once"
  exit 1
}
echo "index exists with the right definition, exactly once"

# --- (3) AFTER: the lookup must use the new index --------------------------
echo "=== EXPLAIN AFTER (reel_id index present) ==="
PSQL_FILE "$STAGE/explain-lookup.sql" > /tmp/adu-reel-id-index-after.plan
cat /tmp/adu-reel-id-index-after.plan
grep -qE "(Index Scan using idx_adu_jobs_reel_id on adu_posting_jobs|Bitmap Index Scan on idx_adu_jobs_reel_id)" /tmp/adu-reel-id-index-after.plan || {
  echo "AFTER PLAN FAILED: lookup does not use idx_adu_jobs_reel_id"
  exit 1
}
grep -qE "(Index Cond: \(reel_id = |Recheck Cond: \(reel_id = )" /tmp/adu-reel-id-index-after.plan || {
  echo "AFTER PLAN FAILED: index cond does not cover reel_id"
  exit 1
}
grep -q "Seq Scan on adu_posting_jobs" /tmp/adu-reel-id-index-after.plan && {
  echo "AFTER PLAN FAILED: lookup still seq-scans adu_posting_jobs"
  exit 1
}
echo "after-plan uses idx_adu_jobs_reel_id on reel_id, no seq scan"

# --- (4) the real operation: deleting a reel cascades its jobs ------------
PSQL <<'SQL' > /tmp/adu-reel-id-index-cascade.out
select 'jobs_before:' || count(*) from public.adu_posting_jobs;
delete from public.adu_reels where id = md5('reel1')::uuid;
select 'jobs_after:' || count(*) from public.adu_posting_jobs;
select 'reel1_jobs:' || count(*) from public.adu_posting_jobs
 where reel_id = md5('reel1')::uuid;
select 'reel2_jobs:' || count(*) from public.adu_posting_jobs
 where reel_id = md5('reel2')::uuid;
SQL
cat /tmp/adu-reel-id-index-cascade.out
grep -q "jobs_before:50000" /tmp/adu-reel-id-index-cascade.out || {
  echo "CASCADE CHECK FAILED: expected 50000 jobs before the delete"
  exit 1
}
grep -q "jobs_after:49900" /tmp/adu-reel-id-index-cascade.out || {
  echo "CASCADE CHECK FAILED: expected 49900 jobs after deleting one reel's 100 jobs"
  exit 1
}
grep -q "reel1_jobs:0" /tmp/adu-reel-id-index-cascade.out || {
  echo "CASCADE CHECK FAILED: deleted reel still has jobs"
  exit 1
}
grep -q "reel2_jobs:100" /tmp/adu-reel-id-index-cascade.out || {
  echo "CASCADE CHECK FAILED: another reel lost jobs it should have kept"
  exit 1
}
echo "cascade check passed: deleting a reel removes only its own 100 jobs"

# --- (5) rollback proof: reverse drops the index, seq scan returns ---------
PSQL_FILE "$STAGE/reverse.sql"
PSQL <<'SQL' > /tmp/adu-reel-id-index-rollback.out
select 'indexcount:' || count(*) from pg_indexes
 where schemaname = 'public' and indexname = 'idx_adu_jobs_reel_id';
SQL
grep -q "indexcount:0" /tmp/adu-reel-id-index-rollback.out || {
  echo "ROLLBACK CHECK FAILED: index still present after the reverse migration"
  exit 1
}
PSQL_FILE "$STAGE/explain-lookup.sql" > /tmp/adu-reel-id-index-rollback.plan
grep -q "Seq Scan on adu_posting_jobs" /tmp/adu-reel-id-index-rollback.plan || {
  echo "ROLLBACK CHECK FAILED: after dropping the index the lookup has no Seq Scan"
  exit 1
}
grep -q "idx_adu_jobs_reel_id" /tmp/adu-reel-id-index-rollback.plan && {
  echo "ROLLBACK CHECK FAILED: dropped index still in plan"
  exit 1
}
echo "rollback check passed: dropping the index brings the Seq Scan back"

echo "ALL ADU-POSTING-JOBS-REEL-ID-INDEX MIGRATION TESTS PASSED"
