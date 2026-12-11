#!/usr/bin/env bash
# Live migration test for the claim timeout raise (spec 311): the two live
# claim RPCs (TikTok + non-TikTok) gain `SET LOCAL statement_timeout =
# '60s';` as their first statement. Nothing else changes — the bodies
# are the spec 310 definitions verbatim plus that one line per function.
#
# What this proves, on a throwaway PostgreSQL 16 cluster as the
# `postgres` system user (postgres refuses to run as root), with the
# production claim indexes created so plans match live. Nothing touches
# the live DB.
#
#   - The 311 migration applies cleanly over the spec 310 definitions.
#   - Both function definitions carry the SET LOCAL line afterwards
#     (verified from pg_get_functiondef, not by reading the file).
#   - Parity: on identical seeded state, the claims return the SAME
#     rows AND the same resulting reels-table state before and after
#     the migration, for BOTH twins. The expected claim sets are also
#     asserted outright, so a fixture that claims nothing cannot pass
#     vacuously.
#   - Grants survive the redefinition (SECURITY DEFINER, closed to
#     public/anon/authenticated, open to service_role).
#   - The reverse migration restores the spec 310 definitions (no SET
#     LOCAL) and the claims still return identical rows.
#
# What this does NOT prove: that 60s is enough live. The fixture claim
# takes milliseconds, so no timeout behaviour is observable here. The
# live proof is the downloader log after deploy: loop errors stop and
# downloads resume. The 60s budget is ~5x the measured 11.35s live.
#
#   bash supabase/migrations/tests/claim-timeout-60s-migration.test.sh
#
# Exit code 0 = all assertions passed. Any failure aborts the script
# (set -euo pipefail) after stopping the server and removing the cluster.
set -euo pipefail

PG_BIN=${PG_BIN:-/usr/lib/postgresql/16/bin}
if [ ! -x "$PG_BIN/initdb" ] && [ -x /usr/lib/postgresql/17/bin/initdb ]; then PG_BIN=/usr/lib/postgresql/17/bin; fi
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
FORWARD310="$ROOT/supabase/migrations/20261211020000_adu_claim_grouped_aggregates.sql"
MIGRATION="$ROOT/supabase/migrations/20261211105320_claim_timeout_60s.sql"
REVERSE="$ROOT/supabase/migrations/reverse/20261211105320_claim_timeout_60s.sql"

[ -f "$FORWARD310" ] || { echo "SPEC 310 DEFINITIONS NOT FOUND: $FORWARD310"; exit 1; }
[ -f "$MIGRATION" ] || { echo "MIGRATION NOT FOUND: $MIGRATION"; exit 1; }
[ -f "$REVERSE" ] || { echo "REVERSE NOT FOUND: $REVERSE"; exit 1; }
id postgres >/dev/null 2>&1 || { echo "no postgres system user"; exit 1; }
[ -x "$PG_BIN/initdb" ] || { echo "no postgres binaries at $PG_BIN"; exit 1; }

# The postgres user cannot read the worktree (/home/hatch is not
# world-traversable), so stage the migration files where it can read them.
STAGE=/var/lib/postgresql/16/test-adu-claim-311-stage
mkdir -p "$STAGE"
cp "$FORWARD310" "$STAGE/forward310.sql"
cp "$MIGRATION" "$STAGE/forward.sql"
cp "$REVERSE" "$STAGE/reverse.sql"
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
  # initdb default (128MB) is not live-like.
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
  stop_cluster /var/lib/postgresql/16/test-adu-claim-311
  rm -rf "$STAGE"
}
trap cleanup EXIT

PSQL() {
  su postgres -c "$PG_BIN/psql -h '/var/lib/postgresql/16/test-adu-claim-311/sock' -p 55450 -d testclaim -v ON_ERROR_STOP=1 -q -A -t"
}
PSQL_FILE() { # $1=sql file
  su postgres -c "$PG_BIN/psql -h '/var/lib/postgresql/16/test-adu-claim-311/sock' -p 55450 -d testclaim -v ON_ERROR_STOP=1 -q -f '$1'"
}

# Minimal shapes the two claim RPCs touch, plus the production claim
# indexes so plans match live. The roles exist only so the
# grant-closure assertions can run.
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

# Small fixture covering both twins and the branches that decide a
# claim: buffer-empty (claimable), buffer-full, failed-24h > 10 skip,
# paused config, and min-level fairness (the level-1 non-TikTok config
# is excluded on the first claim while a level-0 config is eligible).
SEED_FIXTURE='
insert into public.adu_configs (id, status, sync_status, source_platform, source_username, posts_per_day) values
  ('"'"'aaaaaaaa-0000-0000-0000-000000000001'"'"', '"'"'active'"'"', '"'"'synced'"'"', '"'"'tiktok'"'"', '"'"'a'"'"', 3),
  ('"'"'aaaaaaaa-0000-0000-0000-000000000002'"'"', '"'"'active'"'"', '"'"'synced'"'"', '"'"'tiktok'"'"', '"'"'b'"'"', 3),
  ('"'"'aaaaaaaa-0000-0000-0000-000000000003'"'"', '"'"'active'"'"', '"'"'synced'"'"', '"'"'tiktok'"'"', '"'"'c'"'"', 3),
  ('"'"'aaaaaaaa-0000-0000-0000-000000000004'"'"', '"'"'active'"'"', '"'"'paused'"'"', '"'"'tiktok'"'"', '"'"'d'"'"', 3),
  ('"'"'aaaaaaaa-0000-0000-0000-000000000101'"'"', '"'"'active'"'"', '"'"'synced'"'"', '"'"'facebook'"'"', '"'"'e'"'"', 3),
  ('"'"'aaaaaaaa-0000-0000-0000-000000000102'"'"', '"'"'active'"'"', '"'"'synced'"'"', '"'"'instagram'"'"', '"'"'f'"'"', 3);
insert into public.adu_reels (id, config_id, status, source_reel_id, discovery_rank, created_at) values
  ('"'"'f1000001-0000-0000-0000-000000000001'"'"', '"'"'aaaaaaaa-0000-0000-0000-000000000001'"'"', '"'"'pending'"'"', '"'"'a-rank1'"'"', 1, now()),
  ('"'"'e1000002-0000-0000-0000-000000000001'"'"', '"'"'aaaaaaaa-0000-0000-0000-000000000001'"'"', '"'"'pending'"'"', '"'"'a-rank2'"'"', 2, now()),
  ('"'"'fb000001-0000-0000-0000-000000000004'"'"', '"'"'aaaaaaaa-0000-0000-0000-000000000004'"'"', '"'"'pending'"'"', '"'"'d-paused'"'"', 1, now()),
  ('"'"'f1000001-0000-0000-0000-000000000101'"'"', '"'"'aaaaaaaa-0000-0000-0000-000000000101'"'"', '"'"'pending'"'"', '"'"'e-only'"'"', 1, now()),
  ('"'"'f2000001-0000-0000-0000-000000000102'"'"', '"'"'aaaaaaaa-0000-0000-0000-000000000102'"'"', '"'"'pending'"'"', '"'"'f-only'"'"', 1, now());
insert into public.adu_reels (id, config_id, status, source_reel_id, created_at)
select gen_random_uuid(), '"'"'aaaaaaaa-0000-0000-0000-000000000002'"'"', '"'"'downloaded'"'"', '"'"'b-buf-'"'"' || g, now() - interval '"'"'1 hour'"'"' from generate_series(1, 3) g;
insert into public.adu_reels (id, config_id, status, source_reel_id, download_failed_at, created_at)
select gen_random_uuid(), '"'"'aaaaaaaa-0000-0000-0000-000000000003'"'"', '"'"'download_failed'"'"', '"'"'c-fail-'"'"' || g, now() - interval '"'"'1 hour'"'"', now() - interval '"'"'2 hours'"'"' from generate_series(1, 11) g;
insert into public.adu_reels (id, config_id, status, source_reel_id, created_at)
select gen_random_uuid(), '"'"'aaaaaaaa-0000-0000-0000-000000000102'"'"', '"'"'downloaded'"'"', '"'"'f-buf-1'"'"', now() - interval '"'"'1 hour'"'"';
'

# Expected first claims (sorted by reel_id): A is the only level-0
# TikTok config with a claimable pending reel (B buffer-full, C
# failed-24h > 10, D paused); E is the only level-0 non-TikTok config
# (F is level 1, excluded by min-level fairness).
EXPECTED_TIKTOK_FIRST='f1000001-0000-0000-0000-000000000001'
EXPECTED_NONTIKTOK_FIRST='f1000001-0000-0000-0000-000000000101'

# Restores the reels table to the pristine seeded state (configs are
# never mutated by a claim). Used between runs.
reset_reels() {
  PSQL <<'SQL'
TRUNCATE public.adu_reels;
INSERT INTO public.adu_reels SELECT * FROM public.snap_reels;
SQL
}

# Captures a claim's returned reel_ids, sorted, to a file.
# $1 = function name, $2 = p_limit, $3 = output file.
capture_claim() { # $1=function $2=limit $3=file
  PSQL <<SQL > "$3"
SELECT reel_id FROM public.$1($2) ORDER BY reel_id;
SQL
}

# Captures the full resulting reels-table state (status, retries and
# whether a claim timestamp was set — the timestamp VALUES differ
# between runs, so only their presence is compared). $1 = output file.
capture_state() { # $1=file
  PSQL <<SQL > "$1"
SELECT id, config_id, status, download_retries, (download_claimed_at IS NOT NULL) AS claimed FROM public.adu_reels ORDER BY id;
SQL
}

# Asserts the SET LOCAL line is present (or absent) in BOTH claim
# function definitions, as stored in the catalog. $1 = present|absent.
assert_setting() { # $1=present|absent
  PSQL <<'SQL' > /tmp/adu-claim-311-defs.txt
SELECT pg_get_functiondef(oid) FROM pg_proc WHERE proname IN ('claim_tiktok_buffer_downloads', 'claim_non_tiktok_buffer_downloads') ORDER BY proname;
SQL
  local count
  count="$(grep -c "SET LOCAL statement_timeout = '60s';" /tmp/adu-claim-311-defs.txt || true)"
  if [ "$1" = "present" ]; then
    [ "$count" = "2" ] || { echo "SETTING FAILED: expected SET LOCAL in 2 definitions, found $count"; exit 1; }
    echo "setting OK: SET LOCAL statement_timeout = '60s' present in both definitions"
  else
    [ "$count" = "0" ] || { echo "SETTING FAILED: expected no SET LOCAL in definitions, found $count"; exit 1; }
    echo "setting OK: no SET LOCAL in either definition"
  fi
}

# Asserts both claim functions are SECURITY DEFINER, closed to
# public/anon/authenticated and open to service_role.
assert_grants() {
  PSQL <<'SQL' > /tmp/adu-claim-311-grants.txt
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
  grep -q "claim_non_tiktok_buffer_downloads|t|f|f|f|t" /tmp/adu-claim-311-grants.txt || { echo "GRANTS FAILED (non-TikTok):"; cat /tmp/adu-claim-311-grants.txt; exit 1; }
  grep -q "claim_tiktok_buffer_downloads|t|f|f|f|t" /tmp/adu-claim-311-grants.txt || { echo "GRANTS FAILED (TikTok):"; cat /tmp/adu-claim-311-grants.txt; exit 1; }
  echo "grants OK: both claims SECURITY DEFINER, closed to public/anon/authenticated, open to service_role"
}

# Asserts a capture file holds exactly the expected reel_ids.
# $1 = file, $2 = expected (newline-separated), $3 = label.
assert_expected() { # $1=file $2=expected $3=label
  if ! diff -u <(printf '%s\n' "$2") "$1" > /tmp/adu-claim-311-expected.diff; then
    echo "EXPECTED FAILED ($3):"; cat /tmp/adu-claim-311-expected.diff; exit 1
  fi
  echo "expected OK ($3)"
}

setup_cluster /var/lib/postgresql/16/test-adu-claim-311 55450 testclaim

PSQL <<SQL
$SEED_SCHEMA
SQL

# Spec 310 definitions first, so the 311 migration is proven to apply
# cleanly over them — as it will on production.
PSQL_FILE "$STAGE/forward310.sql"

PSQL <<SQL
$SEED_FIXTURE
SQL

# Pristine snapshot for exact restores between runs.
PSQL <<'SQL'
CREATE TABLE public.snap_reels AS SELECT * FROM public.adu_reels;
SQL

# --- baseline: spec 310 definitions, no SET LOCAL -------------------------
assert_setting absent
capture_claim claim_tiktok_buffer_downloads 100 /tmp/adu-claim-311-before-tiktok.txt
capture_claim claim_non_tiktok_buffer_downloads 100 /tmp/adu-claim-311-before-nontiktok.txt
capture_state /tmp/adu-claim-311-before-state.txt
assert_expected /tmp/adu-claim-311-before-tiktok.txt "$EXPECTED_TIKTOK_FIRST" "TikTok baseline claim"
assert_expected /tmp/adu-claim-311-before-nontiktok.txt "$EXPECTED_NONTIKTOK_FIRST" "non-TikTok baseline claim"

# --- apply the 311 migration, setting present, claims identical -----------
reset_reels
PSQL_FILE "$STAGE/forward.sql"
assert_setting present
capture_claim claim_tiktok_buffer_downloads 100 /tmp/adu-claim-311-after-tiktok.txt
capture_claim claim_non_tiktok_buffer_downloads 100 /tmp/adu-claim-311-after-nontiktok.txt
capture_state /tmp/adu-claim-311-after-state.txt

if ! diff -u /tmp/adu-claim-311-before-tiktok.txt /tmp/adu-claim-311-after-tiktok.txt; then
  echo "PARITY FAILED: TikTok claim rows differ after the 311 migration"
  exit 1
fi
if ! diff -u /tmp/adu-claim-311-before-nontiktok.txt /tmp/adu-claim-311-after-nontiktok.txt; then
  echo "PARITY FAILED: non-TikTok claim rows differ after the 311 migration"
  exit 1
fi
if ! diff -u /tmp/adu-claim-311-before-state.txt /tmp/adu-claim-311-after-state.txt; then
  echo "PARITY FAILED: resulting reels-table state differs after the 311 migration"
  exit 1
fi
echo "parity OK: identical claimed rows and table state before/after the 311 migration (both twins)"
assert_grants

# --- reverse: spec 310 definitions restored, claims identical -------------
reset_reels
PSQL_FILE "$STAGE/reverse.sql"
assert_setting absent
capture_claim claim_tiktok_buffer_downloads 100 /tmp/adu-claim-311-reverse-tiktok.txt
capture_claim claim_non_tiktok_buffer_downloads 100 /tmp/adu-claim-311-reverse-nontiktok.txt
capture_state /tmp/adu-claim-311-reverse-state.txt

if ! diff -u /tmp/adu-claim-311-before-tiktok.txt /tmp/adu-claim-311-reverse-tiktok.txt; then
  echo "REVERSE FAILED: TikTok claim rows differ after the reverse migration"
  exit 1
fi
if ! diff -u /tmp/adu-claim-311-before-nontiktok.txt /tmp/adu-claim-311-reverse-nontiktok.txt; then
  echo "REVERSE FAILED: non-TikTok claim rows differ after the reverse migration"
  exit 1
fi
if ! diff -u /tmp/adu-claim-311-before-state.txt /tmp/adu-claim-311-reverse-state.txt; then
  echo "REVERSE FAILED: resulting reels-table state differs after the reverse migration"
  exit 1
fi
echo "reverse OK: spec 310 definitions restored, identical claims"
assert_grants

echo "ALL PASSED: claim timeout 60s migration (spec 311)"
