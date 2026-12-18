#!/usr/bin/env bash
# Scratch verification for spec 347 (ADU unknown followers):
#   supabase/migrations/20261218234500_spec347_adu_followers_unknown.sql
#
# Proves on a throwaway PostgreSQL cluster (pgserver binaries, run
# as `nobody`) with the pre-347 schema (NOT NULL DEFAULT 0 follower
# columns + the spec-294 adu_hub_list/adu_hub_stats):
#   * before: an omitted count fabricates 0 and NULL is refused;
#   * after: NULL inserts, omitted counts stay NULL (no default),
#     a real 0 stays 0, negatives are refused on both columns;
#   * "Most Followers Gained" sorts unknown pairs last (not as 0
#     gained), Most/Least Followers sort unknown current last;
#   * adu_hub_stats sums known values only;
#   * re-applying the migration is a no-op (idempotent);
#   * reverse fails while NULL rows exist, then restores
#     NOT NULL DEFAULT 0 once they are deleted.
#
# Usage: bash supabase/migrations/tests/spec347-adu-followers-unknown-migration.test.sh
set -euo pipefail

BIN=/home/hatch/pgvenv/lib/python3.12/site-packages/pgserver/pginstall/bin
BASE=/home/hatch/workspace/tmpdir/pg347
SOCK="$BASE/sock"
PORT=54347
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
MIGRATION="$ROOT/supabase/migrations/20261218234500_spec347_adu_followers_unknown.sql"
REVERSE="$ROOT/supabase/migrations/reverse/20261218234500_spec347_adu_followers_unknown.sql"
BASELINE="$ROOT/supabase/migrations/20261208130000_spec294_error_tab_destination_error.sql"

fail() { echo "FAIL: $*" >&2; exit 1; }
note() { echo "== $*"; }
psql_nb() {
  local db="$1"; shift
  runuser -u nobody -- env HOME="$BASE/home" "$BIN/psql" -h "$SOCK" -p "$PORT" -U postgres -d "$db" -v ON_ERROR_STOP=1 -t -A "$@"
}
expect_fail() {
  local label="$1"; shift
  if psql_nb scratch -c "$1" >/dev/null 2>&1; then
    fail "$label: statement unexpectedly succeeded"
  fi
  echo "  ok: $label refused"
}
expect_eq() {
  local label="$1" expected="$2" actual="$3"
  [ "$actual" = "$expected" ] || fail "$label: expected [$expected] got [$actual]"
  echo "  ok: $label"
}

note "rebuilding scratch cluster in $BASE"
chmod o+x /home/hatch 2>/dev/null || true
rm -rf "$BASE"
mkdir -p "$BASE/data" "$BASE/sock" "$BASE/home"
chown -R nobody:nogroup "$BASE"
cp "$MIGRATION" "$BASE/migration.sql"
cp "$REVERSE" "$BASE/reverse.sql"
cp "$BASELINE" "$BASE/baseline.sql"
chown nobody:nogroup "$BASE/migration.sql" "$BASE/reverse.sql" "$BASE/baseline.sql"
runuser -u nobody -- env HOME="$BASE/home" "$BIN/initdb" -D "$BASE/data" --auth=trust --encoding=utf8 -U postgres >/dev/null
runuser -u nobody -- env HOME="$BASE/home" "$BIN/pg_ctl" -D "$BASE/data" -o "-k $SOCK -p $PORT -c listen_addresses=''" -l "$BASE/pg.log" -w start >/dev/null
trap 'runuser -u nobody -- env HOME="$BASE/home" "$BIN/pg_ctl" -D "$BASE/data" -m immediate stop >/dev/null 2>&1 || true' EXIT
psql_nb postgres -c "CREATE DATABASE scratch" >/dev/null

WS='11111111-1111-4111-8111-111111111111'
note "pre-347 schema (NOT NULL DEFAULT 0) + spec-294 hub RPCs"
psql_nb scratch >/dev/null <<SQL
CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE ROLE service_role;
CREATE TABLE public.destinations (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL,
  platform text NOT NULL,
  section text NOT NULL,
  status text NOT NULL DEFAULT 'active',
  name text,
  external_destination_id text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE TABLE public.adu_configs (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL,
  destination_id uuid NOT NULL REFERENCES public.destinations(id),
  source_platform text NOT NULL DEFAULT 'tiktok',
  source_username text NOT NULL DEFAULT 'someone',
  timezone text NOT NULL DEFAULT 'Asia/Karachi',
  posts_per_day integer NOT NULL DEFAULT 2,
  schedule_type text NOT NULL DEFAULT 'dailyrandom',
  posting_times text[] NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'active',
  sync_status text NOT NULL DEFAULT 'synced',
  starting_followers integer NOT NULL DEFAULT 0,
  current_followers integer NOT NULL DEFAULT 0,
  followers_updated_at timestamptz,
  display_name text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO public.destinations (id, workspace_id, platform, section, name, external_destination_id)
SELECT ('d0000000-0000-4000-8000-00000000000' || n)::uuid, '$WS', 'facebook', 'adu', 'Page ' || n, 'fb-' || n
FROM generate_series(1, 6) AS n;
SQL
psql_nb scratch -f "$BASE/baseline.sql" >/dev/null

# Config 1: omitted counts fabricate 0/0 before the migration.
psql_nb scratch -c "INSERT INTO public.adu_configs (id, workspace_id, destination_id) VALUES ('c0000000-0000-4000-8000-000000000001', '$WS', 'd0000000-0000-4000-8000-000000000001')" >/dev/null
expect_eq "omitted counts fabricate 0 before migration" "0/0" \
  "$(psql_nb scratch -c "SELECT starting_followers || '/' || current_followers FROM public.adu_configs WHERE id = 'c0000000-0000-4000-8000-000000000001'")"
expect_fail "NULL starting before migration" \
  "INSERT INTO public.adu_configs (id, workspace_id, destination_id, starting_followers, current_followers) VALUES ('c0000000-0000-4000-8000-000000000002', '$WS', 'd0000000-0000-4000-8000-000000000002', NULL, NULL)"
psql_nb scratch -c "DELETE FROM public.adu_configs" >/dev/null

note "apply migration"
psql_nb scratch -f "$BASE/migration.sql" >/dev/null

# Rows: 1 gained 400, 2 gained 0, 3 unknown baseline, 4 unknown
# current, 5 unknown both, 6 real 0/0.
psql_nb scratch >/dev/null <<SQL
INSERT INTO public.adu_configs (id, workspace_id, destination_id, starting_followers, current_followers, created_at) VALUES
  ('c0000000-0000-4000-8000-000000000001', '$WS', 'd0000000-0000-4000-8000-000000000001', 100, 500, '2026-12-01T00:00:00Z'),
  ('c0000000-0000-4000-8000-000000000002', '$WS', 'd0000000-0000-4000-8000-000000000002', 100, 100, '2026-12-02T00:00:00Z'),
  ('c0000000-0000-4000-8000-000000000003', '$WS', 'd0000000-0000-4000-8000-000000000003', NULL, 9999, '2026-12-03T00:00:00Z'),
  ('c0000000-0000-4000-8000-000000000004', '$WS', 'd0000000-0000-4000-8000-000000000004', 100, NULL, '2026-12-04T00:00:00Z'),
  ('c0000000-0000-4000-8000-000000000005', '$WS', 'd0000000-0000-4000-8000-000000000005', NULL, NULL, '2026-12-05T00:00:00Z'),
  ('c0000000-0000-4000-8000-000000000006', '$WS', 'd0000000-0000-4000-8000-000000000006', 0, 0, '2026-12-06T00:00:00Z');
SQL
echo "  ok: NULLs and a real 0 insert after migration"
expect_fail "negative starting after migration" \
  "UPDATE public.adu_configs SET starting_followers = -1 WHERE id = 'c0000000-0000-4000-8000-000000000001'"
expect_fail "negative current after migration" \
  "UPDATE public.adu_configs SET current_followers = -1 WHERE id = 'c0000000-0000-4000-8000-000000000001'"

# Omitted counts stay NULL now (defaults dropped). Probe on a
# throwaway destination so the sort fixtures stay exact.
psql_nb scratch -c "INSERT INTO public.destinations (id, workspace_id, platform, section) VALUES ('d0000000-0000-4000-8000-000000000009', '$WS', 'facebook', 'adu')" >/dev/null
psql_nb scratch -c "INSERT INTO public.adu_configs (id, workspace_id, destination_id) VALUES ('c0000000-0000-4000-8000-000000000009', '$WS', 'd0000000-0000-4000-8000-000000000009')" >/dev/null
expect_eq "omitted counts stay NULL after migration" "null/null" \
  "$(psql_nb scratch -c "SELECT coalesce(starting_followers::text, 'null') || '/' || coalesce(current_followers::text, 'null') FROM public.adu_configs WHERE id = 'c0000000-0000-4000-8000-000000000009'")"
psql_nb scratch -c "DELETE FROM public.adu_configs WHERE id = 'c0000000-0000-4000-8000-000000000009'" >/dev/null
psql_nb scratch -c "DELETE FROM public.destinations WHERE id = 'd0000000-0000-4000-8000-000000000009'" >/dev/null

note "sorts: unknown last"
GAINED_ORDER="$(psql_nb scratch -c "SELECT right(id::text, 1) FROM public.adu_hub_list('$WS', 'facebook', NULL, NULL, 'Most Followers Gained', 50, 0)" | paste -sd, -)"
# Known gained first (400, then the two 0-gained rows 2 and 6 in
# created_at desc order), unknown pairs (3, 4, 5) last.
expect_eq "Most Followers Gained order" "1,6,2,5,4,3" "$GAINED_ORDER"
MOST_ORDER="$(psql_nb scratch -c "SELECT right(id::text, 1) FROM public.adu_hub_list('$WS', 'facebook', NULL, NULL, 'Most Followers', 50, 0)" | paste -sd, -)"
expect_eq "Most Followers order (unknown current last)" "3,1,2,6,5,4" "$MOST_ORDER"
LEAST_ORDER="$(psql_nb scratch -c "SELECT right(id::text, 1) FROM public.adu_hub_list('$WS', 'facebook', NULL, NULL, 'Least Followers', 50, 0)" | paste -sd, -)"
expect_eq "Least Followers order (real 0 first, unknown current last)" "6,2,1,3,5,4" "$LEAST_ORDER"

note "stats sum known values only"
# total = 500 + 100 + 9999 + 0 = 10599; gained = 400 + 0 + 0 = 400.
expect_eq "adu_hub_stats totals" "10599/400" \
  "$(psql_nb scratch -c "SELECT total_followers_sum || '/' || net_gained_sum FROM public.adu_hub_stats('$WS', 'facebook', NULL, NULL)")"

note "idempotent re-apply"
psql_nb scratch -f "$BASE/migration.sql" >/dev/null
expect_eq "rows intact after re-apply" "6" \
  "$(psql_nb scratch -c "SELECT count(*) FROM public.adu_configs")"

note "reverse"
expect_fail "reverse while NULL rows exist" "$(cat "$BASE/reverse.sql")"
psql_nb scratch -c "DELETE FROM public.adu_configs WHERE starting_followers IS NULL OR current_followers IS NULL" >/dev/null
psql_nb scratch -f "$BASE/reverse.sql" >/dev/null
expect_fail "NULL starting after reverse" \
  "INSERT INTO public.adu_configs (id, workspace_id, destination_id, starting_followers, current_followers) VALUES ('c0000000-0000-4000-8000-000000000003', '$WS', 'd0000000-0000-4000-8000-000000000003', NULL, NULL)"
psql_nb scratch -c "INSERT INTO public.adu_configs (id, workspace_id, destination_id) VALUES ('c0000000-0000-4000-8000-000000000003', '$WS', 'd0000000-0000-4000-8000-000000000003')" >/dev/null
expect_eq "default 0 restored after reverse" "0/0" \
  "$(psql_nb scratch -c "SELECT starting_followers || '/' || current_followers FROM public.adu_configs WHERE id = 'c0000000-0000-4000-8000-000000000003'")"
echo "PASS: spec347 adu followers unknown migration"
