#!/usr/bin/env bash
# Scratch verification for spec 351 (media folder children RPCs):
#   supabase/migrations/20261219140000_spec351_media_folder_children.sql
#
# What this proves, on a throwaway PostgreSQL 17 cluster (pgserver
# binaries, run as `nobody` — postgres refuses root) with the live
# table shapes the three RPCs touch. Nothing touches the live DB.
#
#   Run A — the real migration:
#       * children: root level only, nested level only, direct
#         item/subfolder counts identical to the old whole-tree
#         tally (incl. empty folders), name order, other user's
#         folders/items never counted (isolation);
#       * paths: full ancestor chain root-first for a deep folder,
#         empty for unknown / other user's folder;
#       * impact: exact recursive subfolder + media counts, no
#         row for unknown / other user's folder;
#       * grants: service_role can execute all three RPCs,
#         authenticated/anon cannot; none is security definer.
#   Run B — idempotency: re-applying returns the same answers.
#   Run C — reverse migration drops all three functions.
#   Run D — negative control: a mutant children RPC (item count
#     + 1) MUST return a different count, proving the harness can
#     catch a wrong-count regression.
#
# Usage: bash supabase/migrations/tests/spec351-media-folder-children-migration.test.sh
# Exits 0 only if every assertion passes. The scratch cluster lives
# in ~/workspace/tmpdir/pg351 (kept after the run for inspection);
# re-running the script rebuilds it from scratch.
set -euo pipefail

BIN=/home/hatch/pgvenv/lib/python3.12/site-packages/pgserver/pginstall/bin
BASE=/home/hatch/workspace/tmpdir/pg351
SOCK="$BASE/sock"
PORT=54351
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
MIGRATION="$ROOT/supabase/migrations/20261219140000_spec351_media_folder_children.sql"
REVERSE="$ROOT/supabase/migrations/reverse/20261219140000_spec351_media_folder_children.sql"

fail() { echo "FAIL: $*" >&2; exit 1; }
note() { echo "== $*"; }
psql_nb() {
  local db="$1"; shift
  runuser -u nobody -- env HOME="$BASE/home" "$BIN/psql" -h "$SOCK" -p "$PORT" -U postgres -d "$db" -v ON_ERROR_STOP=1 -t -A "$@"
}
assert_eq() {
  if [ "$2" != "$3" ]; then fail "$1: got $2, want $3"; fi
  echo "  ok: $1 = $2"
}

note "rebuilding scratch cluster in $BASE"
chmod o+x /home/hatch 2>/dev/null || true
rm -rf "$BASE"
mkdir -p "$BASE/data" "$BASE/sock" "$BASE/home"
chown -R nobody:nogroup "$BASE"
cp "$MIGRATION" "$BASE/migration.sql"
cp "$REVERSE" "$BASE/reverse.sql"
chown nobody:nogroup "$BASE/migration.sql" "$BASE/reverse.sql"
MIGRATION="$BASE/migration.sql"
REVERSE="$BASE/reverse.sql"
runuser -u nobody -- env HOME="$BASE/home" "$BIN/initdb" -D "$BASE/data" --auth=trust --encoding=utf8 -U postgres >/dev/null
runuser -u nobody -- env HOME="$BASE/home" "$BIN/pg_ctl" -D "$BASE/data" \
  -o "-k $SOCK -p $PORT -c listen_addresses=''" -l "$BASE/pg.log" start >/dev/null
sleep 2
trap 'runuser -u nobody -- env HOME="$BASE/home" "$BIN/pg_ctl" -D "$BASE/data" -m fast stop >/dev/null 2>&1 || true' EXIT

U1=11111111-1111-4111-8111-111111111111
U2=22222222-2222-4222-8222-222222222222
CAMPAIGN=a1111111-1111-4111-8111-111111111111
REELS=a2222222-2222-4222-8222-222222222222
WEEK1=a3333333-3333-4333-8333-333333333333
PHOTOS=a4444444-4444-4444-8444-444444444444
EMPTY=a5555555-5555-4555-8555-555555555555
OTHER=a6666666-6666-4666-8666-666666666666

seed_fixture() {
  local db="$1"
  psql_nb postgres -c "DROP DATABASE IF EXISTS $db" >/dev/null
  psql_nb postgres -c "CREATE DATABASE $db" >/dev/null
  psql_nb "$db" -c "DO \$\$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF; END \$\$;" >/dev/null
  psql_nb "$db" -c "DO \$\$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF; END \$\$;" >/dev/null
  psql_nb "$db" -c "DO \$\$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN; END IF; END \$\$;" >/dev/null
  psql_nb "$db" <<SQL
CREATE TABLE media_folders (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL,
  parent_id UUID,
  name VARCHAR(100) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_media_folders_user_parent ON media_folders(user_id, parent_id);
CREATE TABLE media_items (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL,
  folder_id UUID
);
CREATE INDEX idx_media_items_user_folder ON media_items(user_id, folder_id);
INSERT INTO media_folders (id, user_id, parent_id, name) VALUES
  ('$CAMPAIGN', '$U1', NULL, 'Campaign A'),
  ('$REELS', '$U1', '$CAMPAIGN', 'Reels'),
  ('$WEEK1', '$U1', '$REELS', 'Week 1'),
  ('$PHOTOS', '$U1', '$CAMPAIGN', 'Photos'),
  ('$EMPTY', '$U1', NULL, 'Empty'),
  ('$OTHER', '$U2', NULL, 'Campaign A');
-- Campaign A: 2 items, Reels: 5, Week 1: 3, Photos: 4, root: 4,
-- other user: 7 in their same-named folder.
INSERT INTO media_items (id, user_id, folder_id)
  SELECT gen_random_uuid(), '$U1', '$CAMPAIGN' FROM generate_series(1, 2);
INSERT INTO media_items (id, user_id, folder_id)
  SELECT gen_random_uuid(), '$U1', '$REELS' FROM generate_series(1, 5);
INSERT INTO media_items (id, user_id, folder_id)
  SELECT gen_random_uuid(), '$U1', '$WEEK1' FROM generate_series(1, 3);
INSERT INTO media_items (id, user_id, folder_id)
  SELECT gen_random_uuid(), '$U1', '$PHOTOS' FROM generate_series(1, 4);
INSERT INTO media_items (id, user_id, folder_id)
  SELECT gen_random_uuid(), '$U1', NULL FROM generate_series(1, 4);
INSERT INTO media_items (id, user_id, folder_id)
  SELECT gen_random_uuid(), '$U2', '$OTHER' FROM generate_series(1, 7);
SQL
}

children() { psql_nb "$1" -c "SELECT name || ':' || item_count || ':' || subfolder_count FROM media_folder_children('$2', $3)" | tr -d '\r' | paste -sd, -; }
path_names() { psql_nb "$1" -c "SELECT name FROM media_folder_paths('$2', ARRAY['$3']::uuid[])" | tr -d '\r' | paste -sd/ -; }
impact() { psql_nb "$1" -c "SELECT subfolder_count || ':' || total_media_count FROM media_folder_subtree_impact('$2', '$3')" | tr -d ' \r\n'; }

note "Run A — real migration"
seed_fixture spec351
psql_nb spec351 -f "$MIGRATION" >/dev/null
assert_eq "root children (name order, direct counts)" "$(children spec351 "$U1" NULL)" "Campaign A:2:2,Empty:0:0"
assert_eq "nested children" "$(children spec351 "$U1" "'$CAMPAIGN'")" "Photos:4:0,Reels:5:1"
assert_eq "deep children" "$(children spec351 "$U1" "'$REELS'")" "Week 1:3:0"
assert_eq "leaf children empty" "$(children spec351 "$U1" "'$WEEK1'")" ""
assert_eq "other user root isolated" "$(children spec351 "$U2" NULL)" "Campaign A:7:0"
assert_eq "unknown parent empty" "$(children spec351 "$U1" "'99999999-9999-4999-8999-999999999999'")" ""
assert_eq "deep path root-first" "$(path_names spec351 "$U1" "$WEEK1")" "Campaign A/Reels/Week 1"
assert_eq "root path is itself" "$(path_names spec351 "$U1" "$CAMPAIGN")" "Campaign A"
assert_eq "other user path empty (isolation)" "$(path_names spec351 "$U1" "$OTHER")" ""
assert_eq "unknown path empty" "$(path_names spec351 "$U1" "99999999-9999-4999-8999-999999999999")" ""
assert_eq "batch paths" "$(psql_nb spec351 -c "SELECT count(*) FROM media_folder_paths('$U1', ARRAY['$WEEK1','$PHOTOS']::uuid[])" | tr -d ' \r\n')" "5"
assert_eq "campaign impact" "$(impact spec351 "$U1" "$CAMPAIGN")" "3:14"
assert_eq "reels impact" "$(impact spec351 "$U1" "$REELS")" "1:8"
assert_eq "empty impact" "$(impact spec351 "$U1" "$EMPTY")" "0:0"
assert_eq "other user impact no row" "$(impact spec351 "$U1" "$OTHER")" ""
assert_eq "unknown impact no row" "$(impact spec351 "$U1" "99999999-9999-4999-8999-999999999999")" ""
for fn in "public.media_folder_children(uuid,uuid)" "public.media_folder_paths(uuid,uuid[])" "public.media_folder_subtree_impact(uuid,uuid)"; do
  assert_eq "service_role execute $fn" "$(psql_nb spec351 -c "SELECT has_function_privilege('service_role', '$fn', 'execute')" | tr -d ' \r\n')" "t"
  assert_eq "authenticated denied $fn" "$(psql_nb spec351 -c "SELECT has_function_privilege('authenticated', '$fn', 'execute')" | tr -d ' \r\n')" "f"
  assert_eq "anon denied $fn" "$(psql_nb spec351 -c "SELECT has_function_privilege('anon', '$fn', 'execute')" | tr -d ' \r\n')" "f"
done
assert_eq "none security definer" "$(psql_nb spec351 -c "SELECT count(*) FROM pg_proc WHERE proname LIKE 'media_folder_%' AND prosecdef" | tr -d ' \r\n')" "0"

note "Run B — second run returns the same answers"
psql_nb spec351 -f "$MIGRATION" >/dev/null
assert_eq "root children after second run" "$(children spec351 "$U1" NULL)" "Campaign A:2:2,Empty:0:0"
assert_eq "campaign impact after second run" "$(impact spec351 "$U1" "$CAMPAIGN")" "3:14"

note "Run C — reverse drops all three functions"
psql_nb spec351 -f "$REVERSE" >/dev/null
assert_eq "children gone" "$(psql_nb spec351 -c "SELECT to_regprocedure('public.media_folder_children(uuid,uuid)') IS NULL" | tr -d ' \r\n')" "t"
assert_eq "paths gone" "$(psql_nb spec351 -c "SELECT to_regprocedure('public.media_folder_paths(uuid,uuid[])') IS NULL" | tr -d ' \r\n')" "t"
assert_eq "impact gone" "$(psql_nb spec351 -c "SELECT to_regprocedure('public.media_folder_subtree_impact(uuid,uuid)') IS NULL" | tr -d ' \r\n')" "t"

note "Run D — mutant item count (+1) must differ"
seed_fixture spec351mutant
MUTANT="$BASE/mutant.sql"
sed 's/COALESCE(ic.cnt, 0)::integer/COALESCE(ic.cnt, 0)::integer + 1/' "$MIGRATION" > "$MUTANT"
chmod o+r "$MUTANT"
grep -q 'ic.cnt, 0)::integer + 1' "$MUTANT" || fail "mutant did not change the count"
psql_nb spec351mutant -f "$MUTANT" >/dev/null
assert_eq "mutant root children" "$(children spec351mutant "$U1" NULL)" "Campaign A:3:2,Empty:1:0"

echo
echo "PASS: spec 351 RPCs verified (children counts, paths, impact, isolation, grants, idempotent, reverse, mutant)"
