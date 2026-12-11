#!/usr/bin/env bash
# Live migration test for spec 314 (remove Media Library Download).
#
# Spins up a throwaway PostgreSQL 16 cluster as the `postgres` system
# user (postgres refuses to run as root), applies the RLS rig
# bootstrap + the full migration chain EXCEPT this one, seeds a
# library row + download jobs in every open/terminal state, then:
#
#   Run A — forward: the migration cancels the open jobs (NOTICE
#     reports the count), then drops the jobs table + claim RPC +
#     heartbeat table + enum. Asserts the media_items row survives
#     (count before/after + row intact) and every download object
#     is gone.
#   Run B — reverse: recreates the EMPTY schema (table + enum +
#     claim RPC + heartbeat table), asserts the claim RPC is
#     SECURITY DEFINER and uncallable by anon/authenticated.
#   Run C — negative control (fail loud): the forward migration
#     applied to a database WITHOUT the jobs table must FAIL —
#     no IF EXISTS anywhere in the drops.
#
# Nothing touches the live database.
#
#   bash supabase/migrations/tests/remove-media-library-download-migration.test.sh
#
# Exit code 0 = all assertions passed. Any failure aborts the script
# (set -euo pipefail) after stopping the server and removing the cluster.
#
# NOTE: CI's sql-rigs job also applies this migration (bootstrap + every
# supabase/migrations file, in filename order, against postgres:16), so
# a syntax or dependency break fails the PR checks even without this script.
set -euo pipefail

PG_BIN=/usr/lib/postgresql/16/bin
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
MIGRATION="$ROOT/supabase/migrations/20261211130000_remove_media_library_download.sql"
REVERSE="$ROOT/supabase/migrations/reverse/20261211130000_remove_media_library_download.sql"
BOOTSTRAP="$ROOT/apps/worker/tests/rls-rpc/db/bootstrap.sql"
MIGRATIONS_DIR="$ROOT/supabase/migrations"

[ -f "$MIGRATION" ] || { echo "MIGRATION NOT FOUND: $MIGRATION"; exit 1; }
[ -f "$REVERSE" ] || { echo "REVERSE NOT FOUND: $REVERSE"; exit 1; }
[ -f "$BOOTSTRAP" ] || { echo "BOOTSTRAP NOT FOUND: $BOOTSTRAP"; exit 1; }
id postgres >/dev/null 2>&1 || { echo "no postgres system user"; exit 1; }
[ -x "$PG_BIN/initdb" ] || { echo "no postgres 16 binaries at $PG_BIN"; exit 1; }

# The postgres user cannot read the worktree (/home/hatch is not
# world-traversable), so stage the files where it can read them.
STAGE=/var/lib/postgresql/16/test-remove-download-stage
mkdir -p "$STAGE"
cp "$MIGRATION" "$STAGE/forward.sql"
cp "$REVERSE" "$STAGE/reverse.sql"
cp "$BOOTSTRAP" "$STAGE/bootstrap.sql"
mkdir -p "$STAGE/chain"
for f in "$MIGRATIONS_DIR"/*.sql; do
  base="$(basename "$f")"
  [ "$base" = "20261211130000_remove_media_library_download.sql" ] && continue
  cp "$f" "$STAGE/chain/$base"
done
chown -R postgres:postgres "$STAGE"

WORKDIR=/var/lib/postgresql/16/test-remove-download-a
PORT=55439

setup_cluster() {
  rm -rf "$WORKDIR"
  mkdir -p "$WORKDIR" "$WORKDIR/sock"
  chown -R postgres:postgres "$WORKDIR"
  chmod 700 "$WORKDIR"
  su postgres -c "$PG_BIN/initdb -D '$WORKDIR/data' -U postgres --auth=trust" >/dev/null
  su postgres -c "$PG_BIN/pg_ctl -D '$WORKDIR/data' -o \"-k '$WORKDIR/sock' -p $PORT -c listen_addresses=''\" -l '$WORKDIR/log' start" >/dev/null
  su postgres -c "$PG_BIN/createdb -h '$WORKDIR/sock' -p $PORT testdl" >/dev/null
}

stop_cluster() {
  if [ -d "$WORKDIR/data" ]; then
    su postgres -c "$PG_BIN/pg_ctl -D '$WORKDIR/data' -m immediate stop" >/dev/null 2>&1 || true
  fi
  rm -rf "$WORKDIR"
}

cleanup() {
  stop_cluster
  rm -rf "$STAGE"
}
trap cleanup EXIT

PSQL() {
  # Usage: PSQL -c "<query>" runs one query; bare PSQL reads SQL from
  # stdin (heredoc). NOTE: unlike the older migration-test template,
  # the query MUST be forwarded explicitly — a bare `su postgres -c
  # "psql ..."` call drops the function's arguments, so `PSQL -c`
  # without this dispatch hangs psql on stdin forever.
  if [ "${1:-}" = "-c" ]; then
    local q="$2"
    su postgres -c "$PG_BIN/psql -h '$WORKDIR/sock' -p $PORT -d testdl -v ON_ERROR_STOP=1 -q -t -A -c \"$q\""
  else
    su postgres -c "$PG_BIN/psql -h '$WORKDIR/sock' -p $PORT -d testdl -v ON_ERROR_STOP=1 -q -t -A"
  fi
}

PSQL_FILE() {
  su postgres -c "$PG_BIN/psql -h '$WORKDIR/sock' -p $PORT -d testdl -v ON_ERROR_STOP=1 -q -f '$1'"
}

setup_cluster

# --- Build the pre-314 database: bootstrap + full chain except this one.
PSQL_FILE "$STAGE/bootstrap.sql" >/dev/null
for f in "$STAGE"/chain/*.sql; do
  PSQL_FILE "$f" >/dev/null
done
echo "chain applied (excluding 20261211130000)"

# --- Seed: one library row + jobs in every state. The 'processing'
# row is the legacy active value still in the enum.
USER_ID='11111111-1111-1111-1111-111111111111'
MEDIA_ID='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
PSQL <<SQL >/dev/null
insert into auth.users (id, email) values ('$USER_ID', 'seed314@gmail.com');
insert into public.users (id, email, name) values ('$USER_ID', 'seed314@gmail.com', 'Seed User');
insert into public.media_items (id, user_id, folder_id, name, file_size, mime_type, media_type, storage_key, url)
  values ('$MEDIA_ID', '$USER_ID', null, 'seed-reel.mp4', 1234, 'video/mp4', 'video', 'users/seed/m1.mp4', 'https://example.com/m1.mp4');
insert into public.media_download_jobs (user_id, source_url, status, media_id) values
  ('$USER_ID', 'https://example.com/open-queued.mp4', 'queued', '$MEDIA_ID'),
  ('$USER_ID', 'https://example.com/open-downloading.mp4', 'downloading', null),
  ('$USER_ID', 'https://example.com/open-processing.mp4', 'processing', null),
  ('$USER_ID', 'https://example.com/done.mp4', 'done', '$MEDIA_ID'),
  ('$USER_ID', 'https://example.com/failed.mp4', 'failed', null);
SQL

MEDIA_BEFORE=$(PSQL -c "select count(*) from public.media_items;")
[ "$MEDIA_BEFORE" = "1" ] || { echo "FAIL: seed media_items count is $MEDIA_BEFORE, expected 1"; exit 1; }
JOBS_BEFORE=$(PSQL -c "select count(*) from public.media_download_jobs;")
[ "$JOBS_BEFORE" = "5" ] || { echo "FAIL: seed jobs count is $JOBS_BEFORE, expected 5"; exit 1; }

# --- Run A: forward. The NOTICE reports the cancelled open count (3).
NOTICE_FILE="$STAGE/forward-notice.txt"
su postgres -c "$PG_BIN/psql -h '$WORKDIR/sock' -p $PORT -d testdl -v ON_ERROR_STOP=1 -q -f '$STAGE/forward.sql' 2>'$NOTICE_FILE'" >/dev/null
grep -q "spec314: cancelled 3 open media download jobs" "$NOTICE_FILE" \
  || { echo "FAIL: forward migration did not report 3 cancelled jobs:"; cat "$NOTICE_FILE"; exit 1; }

JOBS_TABLE=$(PSQL -c "select count(*) from information_schema.tables where table_schema='public' and table_name='media_download_jobs';")
[ "$JOBS_TABLE" = "0" ] || { echo "FAIL: media_download_jobs table still present"; exit 1; }
HEARTBEAT_TABLE=$(PSQL -c "select count(*) from information_schema.tables where table_schema='public' and table_name='download_worker_heartbeats';")
[ "$HEARTBEAT_TABLE" = "0" ] || { echo "FAIL: download_worker_heartbeats table still present"; exit 1; }
CLAIM_FN=$(PSQL -c "select count(*) from pg_proc where proname='claim_download_jobs';")
[ "$CLAIM_FN" = "0" ] || { echo "FAIL: claim_download_jobs function still present"; exit 1; }
ENUM_TYPE=$(PSQL -c "select count(*) from pg_type where typname='media_download_job_status';")
[ "$ENUM_TYPE" = "0" ] || { echo "FAIL: media_download_job_status enum still present"; exit 1; }

# No library file deleted: the seeded media_items row survives intact.
MEDIA_AFTER=$(PSQL -c "select count(*) from public.media_items;")
[ "$MEDIA_AFTER" = "1" ] || { echo "FAIL: media_items count changed $MEDIA_BEFORE -> $MEDIA_AFTER"; exit 1; }
MEDIA_ROW=$(PSQL -c "select name || '|' || storage_key from public.media_items where id='$MEDIA_ID';")
[ "$MEDIA_ROW" = "seed-reel.mp4|users/seed/m1.mp4" ] || { echo "FAIL: seeded media_items row changed: $MEDIA_ROW"; exit 1; }

# --- Run B: reverse recreates the EMPTY schema.
PSQL_FILE "$STAGE/reverse.sql" >/dev/null
JOBS_TABLE_AFTER=$(PSQL -c "select count(*) from information_schema.tables where table_schema='public' and table_name='media_download_jobs';")
[ "$JOBS_TABLE_AFTER" = "1" ] || { echo "FAIL: reverse did not recreate media_download_jobs"; exit 1; }
JOBS_EMPTY=$(PSQL -c "select count(*) from public.media_download_jobs;")
[ "$JOBS_EMPTY" = "0" ] || { echo "FAIL: reverse recreated $JOBS_EMPTY job rows, expected 0"; exit 1; }
ENUM_AFTER=$(PSQL -c "select count(*) from pg_type where typname='media_download_job_status';")
[ "$ENUM_AFTER" = "1" ] || { echo "FAIL: reverse did not recreate the enum"; exit 1; }
HEARTBEAT_AFTER=$(PSQL -c "select count(*) from information_schema.tables where table_schema='public' and table_name='download_worker_heartbeats';")
[ "$HEARTBEAT_AFTER" = "1" ] || { echo "FAIL: reverse did not recreate download_worker_heartbeats"; exit 1; }
SECDEF=$(PSQL -c "select prosecdef from pg_proc where proname='claim_download_jobs';")
[ "$SECDEF" = "t" ] || { echo "FAIL: recreated claim_download_jobs is not SECURITY DEFINER"; exit 1; }
ANON_EXEC=$(PSQL -c "select has_function_privilege('anon', 'public.claim_download_jobs(text, uuid, integer)', 'execute');")
[ "$ANON_EXEC" = "f" ] || { echo "FAIL: anon can execute the recreated claim RPC"; exit 1; }
AUTH_EXEC=$(PSQL -c "select has_function_privilege('authenticated', 'public.claim_download_jobs(text, uuid, integer)', 'execute');")
[ "$AUTH_EXEC" = "f" ] || { echo "FAIL: authenticated can execute the recreated claim RPC"; exit 1; }
SVC_EXEC=$(PSQL -c "select has_function_privilege('service_role', 'public.claim_download_jobs(text, uuid, integer)', 'execute');")
[ "$SVC_EXEC" = "t" ] || { echo "FAIL: service_role cannot execute the recreated claim RPC"; exit 1; }

echo "PASS: remove-media-library-download migration (forward + reverse)"

# --- Run C: negative control — forward on a DB without the jobs table
# must FAIL (no IF EXISTS in the drops). Fresh cluster, bootstrap only.
stop_cluster
setup_cluster
PSQL_FILE "$STAGE/bootstrap.sql" >/dev/null
if su postgres -c "$PG_BIN/psql -h '$WORKDIR/sock' -p $PORT -d testdl -v ON_ERROR_STOP=1 -q -f '$STAGE/forward.sql'" >/dev/null 2>&1; then
  echo "FAIL: forward migration SUCCEEDED without the jobs table — it must fail loud"
  exit 1
fi

echo "PASS: forward migration fails loud without the jobs table"
