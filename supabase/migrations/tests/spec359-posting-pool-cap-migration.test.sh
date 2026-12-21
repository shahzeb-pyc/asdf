#!/usr/bin/env bash
# Scratch verification for spec 359 (posting pool caps 50 -> 3,000):
#   supabase/migrations/20261221190000_spec359_posting_pool_cap.sql
# applied on top of spec 357's migration.
#
# On a throwaway PostgreSQL cluster (pgserver binaries, run as
# `nobody`) with minimal fixture tables. Nothing touches the live DB.
#
# Proves: 3,000-entry pools accepted in all three pools, 3,001
# rejected by CHECK; SQL pick returns a singleton member (empty /
# non-array -> []), uniform over a 10-entry pool; load_publish_context
# and load_workspace_posting_defaults embed picked singletons, never
# full pools; disabled pools arrive empty; no row -> NULL; grants
# service_role only; re-apply succeeds; reverse restores the 50 caps
# and full-pool context.
#
# Usage: bash supabase/migrations/tests/spec359-posting-pool-cap-migration.test.sh
set -euo pipefail

BIN=/home/hatch/pgvenv/lib/python3.12/site-packages/pgserver/pginstall/bin
BASE=/home/hatch/workspace/tmpdir/pg359
SOCK="$BASE/sock"
PORT=54359
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
MIGRATION_357="$ROOT/supabase/migrations/20261220180000_spec357_workspace_posting_settings.sql"
MIGRATION="$ROOT/supabase/migrations/20261221190000_spec359_posting_pool_cap.sql"
REVERSE="$ROOT/supabase/migrations/reverse/20261221190000_spec359_posting_pool_cap.sql"

USER_ID=11111111-1111-4111-8111-111111111111
WS_A=22222222-2222-4222-8222-222222222222
WS_B=33333333-3333-4333-8333-333333333333
ITEM=66666666-6666-4666-8666-666666666666

fail() { echo "FAIL: $*" >&2; exit 1; }
note() { echo "== $*"; }
psql_nb() {
  local db="$1"; shift
  runuser -u nobody -- env HOME="$BASE/home" "$BIN/psql" -h "$SOCK" -p "$PORT" -U postgres -d "$db" -v ON_ERROR_STOP=1 -q -t -A "$@"
}
assert_eq() {
  if [ "$2" != "$3" ]; then fail "$1: got [$2], want [$3]"; fi
  echo "  ok: $1 = $2"
}
scalar() { psql_nb "$1" -c "$2" | tr -d ' \r'; }

note "rebuilding scratch cluster in $BASE"
[ -x "$BIN/initdb" ] || fail "no pgserver binaries at $BIN"
chmod o+x /home/hatch 2>/dev/null || true
rm -rf "$BASE"
mkdir -p "$BASE/data" "$BASE/sock" "$BASE/home"
chown -R nobody:nogroup "$BASE"
cp "$MIGRATION_357" "$BASE/migration357.sql"
cp "$MIGRATION" "$BASE/migration.sql"
cp "$REVERSE" "$BASE/reverse.sql"
chown nobody:nogroup "$BASE/migration357.sql" "$BASE/migration.sql" "$BASE/reverse.sql"
runuser -u nobody -- env HOME="$BASE/home" "$BIN/initdb" -D "$BASE/data" --auth=trust --encoding=utf8 -U postgres >/dev/null
runuser -u nobody -- env HOME="$BASE/home" "$BIN/pg_ctl" -D "$BASE/data" \
  -o "-k $SOCK -p $PORT -c listen_addresses=''" -l "$BASE/pg.log" start >/dev/null
sleep 2
trap 'runuser -u nobody -- env HOME="$BASE/home" "$BIN/pg_ctl" -D "$BASE/data" -m fast stop >/dev/null 2>&1 || true' EXIT

psql_nb postgres -c "DROP DATABASE IF EXISTS spec359" >/dev/null
psql_nb postgres -c "CREATE DATABASE spec359" >/dev/null
psql_nb spec359 <<SQL >/dev/null
DO \$\$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon; END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated; END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role; END IF;
END \$\$;
CREATE TABLE public.users (id uuid PRIMARY KEY);
CREATE TABLE public.workspaces (id uuid PRIMARY KEY, owner_id uuid NOT NULL);
CREATE TABLE public.destinations (
  id uuid PRIMARY KEY, account_id uuid, workspace_id uuid);
CREATE TABLE public.social_accounts (id uuid PRIMARY KEY);
CREATE TABLE public.queue_items (
  id uuid PRIMARY KEY, destination_id uuid, platform text, kind text,
  status text, external_post_id text);
CREATE TABLE public.queue_item_media (
  queue_item_id uuid, position integer);
INSERT INTO public.users VALUES ('$USER_ID');
INSERT INTO public.workspaces VALUES ('$WS_A', '$USER_ID'), ('$WS_B', '$USER_ID');
INSERT INTO public.social_accounts VALUES ('44444444-4444-4444-8444-444444444444');
INSERT INTO public.destinations VALUES
  ('55555555-5555-4555-8555-555555555555',
   '44444444-4444-4444-8444-444444444444', '$WS_A');
INSERT INTO public.queue_items VALUES
  ('$ITEM', '55555555-5555-4555-8555-555555555555',
   'facebook', 'video', 'publishing', NULL);
SQL

note "applying spec 357 then spec 359"
psql_nb spec359 -f "$BASE/migration357.sql" >/dev/null
psql_nb spec359 -f "$BASE/migration.sql" >/dev/null

note "3,000-entry pools accepted, 3,001 rejected"
psql_nb spec359 -c "INSERT INTO public.workspace_posting_settings
  (workspace_id, caption_start_enabled, caption_start_texts,
   first_comment_enabled, first_comment_texts, first_comment_images)
  VALUES ('$WS_A', true,
    (SELECT jsonb_agg('Caption ' || g) FROM generate_series(1,3000) g),
    true,
    (SELECT jsonb_agg('Comment ' || g) FROM generate_series(1,3000) g),
    (SELECT jsonb_agg(jsonb_build_object(
       'media_item_id', '44444444-4444-4444-8444-444444444444',
       'url', 'https://media.example.com/' || g || '.jpg',
       'thumbnail_url', NULL)) FROM generate_series(1,3000) g))" >/dev/null
assert_eq "pool sizes stored" \
  "$(scalar spec359 "SELECT jsonb_array_length(caption_start_texts)::text || '|' || jsonb_array_length(first_comment_texts)::text || '|' || jsonb_array_length(first_comment_images)::text FROM public.workspace_posting_settings WHERE workspace_id='$WS_A'")" \
  "3000|3000|3000"
for col in caption_start_texts first_comment_texts first_comment_images; do
  if psql_nb spec359 -c "UPDATE public.workspace_posting_settings SET $col=(SELECT jsonb_agg('x') FROM generate_series(1,3001)) WHERE workspace_id='$WS_A'" >/dev/null 2>&1; then
    fail "3,001-entry $col pool was accepted"
  fi
  echo "  ok: 3,001-entry $col pool rejected"
done

note "SQL pick: singleton member, empty/non-array, uniformity"
assert_eq "pick singleton length" \
  "$(scalar spec359 "SELECT jsonb_array_length(public.pick_posting_pool_entry('[\"a\",\"b\",\"c\"]'::jsonb))")" "1"
assert_eq "pick empty pool" \
  "$(scalar spec359 "SELECT public.pick_posting_pool_entry('[]'::jsonb)::text")" "[]"
assert_eq "pick non-array" \
  "$(scalar spec359 "SELECT public.pick_posting_pool_entry('{}'::jsonb)::text")" "[]"
assert_eq "pick is always a pool member (3,000 pool, 200 draws)" \
  "$(scalar spec359 "SELECT count(*) FROM generate_series(1,200) g, public.workspace_posting_settings s WHERE s.workspace_id='$WS_A' AND NOT (s.first_comment_texts @> public.pick_posting_pool_entry(s.first_comment_texts))")" "0"
# Uniformity: 20,000 draws from a 10-entry pool; expected 2,000 each,
# sd ~42. Bounds are ~7 sd — a biased pick fails, noise does not.
assert_eq "pick uniform over 10 entries (min/max of 20,000 draws)" \
  "$(scalar spec359 "SELECT (min(c) > 1700 AND max(c) < 2300)::text FROM (SELECT count(*) c FROM (SELECT public.pick_posting_pool_entry((SELECT jsonb_agg(g::text) FROM generate_series(0,9) g))->>0 AS v FROM generate_series(1,20000)) d GROUP BY v) counts")" "true"

note "publish paths embed singletons, never full pools"
assert_eq "context pool lengths" \
  "$(scalar spec359 "SELECT jsonb_array_length(d->'caption_start_texts')::text || '|' || jsonb_array_length(d->'first_comment_texts')::text || '|' || jsonb_array_length(d->'first_comment_images')::text FROM (SELECT public.load_publish_context('$ITEM')->'posting_defaults' AS d) x")" \
  "1|1|1"
assert_eq "context picked comment is a member" \
  "$(scalar spec359 "SELECT (s.first_comment_texts @> (public.load_publish_context('$ITEM')->'posting_defaults'->'first_comment_texts'))::text FROM public.workspace_posting_settings s WHERE s.workspace_id='$WS_A'")" "true"
assert_eq "ADU rpc pool lengths" \
  "$(scalar spec359 "SELECT jsonb_array_length(d->'caption_start_texts')::text || '|' || jsonb_array_length(d->'first_comment_texts')::text || '|' || jsonb_array_length(d->'first_comment_images')::text FROM (SELECT public.load_workspace_posting_defaults('$WS_A') AS d) x")" \
  "1|1|1"
assert_eq "ADU rpc no row -> NULL" \
  "$(scalar spec359 "SELECT public.load_workspace_posting_defaults('$WS_B') IS NULL")" "t"
psql_nb spec359 -c "UPDATE public.workspace_posting_settings SET caption_start_enabled=false, first_comment_enabled=false WHERE workspace_id='$WS_A'" >/dev/null
assert_eq "disabled pools arrive empty" \
  "$(scalar spec359 "SELECT jsonb_array_length(d->'caption_start_texts')::text || '|' || jsonb_array_length(d->'first_comment_texts')::text || '|' || jsonb_array_length(d->'first_comment_images')::text FROM (SELECT public.load_workspace_posting_defaults('$WS_A') AS d) x")" \
  "0|0|0"
psql_nb spec359 -c "UPDATE public.workspace_posting_settings SET caption_start_enabled=true, first_comment_enabled=true WHERE workspace_id='$WS_A'" >/dev/null

note "grants service_role only"
for fn in "public.pick_posting_pool_entry(jsonb)" "public.load_workspace_posting_defaults(uuid)" "public.load_publish_context(uuid)"; do
  assert_eq "$fn service_role" \
    "$(scalar spec359 "SELECT has_function_privilege('service_role', '$fn', 'EXECUTE')")" "t"
  assert_eq "$fn anon denied" \
    "$(scalar spec359 "SELECT has_function_privilege('anon', '$fn', 'EXECUTE')")" "f"
done

note "re-applying migration succeeds"
psql_nb spec359 -f "$BASE/migration.sql" >/dev/null
echo "  ok: re-apply"

note "reverse restores 50 caps + full-pool context"
# Reverse refuses >50 pools by CHECK; trim first (operator step).
psql_nb spec359 -c "UPDATE public.workspace_posting_settings SET caption_start_texts='[\"Caption A\",\"Caption B\"]'::jsonb, first_comment_texts='[\"Comment A\",\"Comment B\"]'::jsonb, first_comment_images='[]'::jsonb WHERE workspace_id='$WS_A'" >/dev/null
psql_nb spec359 -f "$BASE/reverse.sql" >/dev/null
if psql_nb spec359 -c "UPDATE public.workspace_posting_settings SET first_comment_texts=(SELECT jsonb_agg('x') FROM generate_series(1,51)) WHERE workspace_id='$WS_A'" >/dev/null 2>&1; then
  fail "51-entry pool accepted after reverse"
fi
echo "  ok: 51-entry pool rejected after reverse"
assert_eq "context embeds full pool after reverse" \
  "$(scalar spec359 "SELECT jsonb_array_length(public.load_publish_context('$ITEM')->'posting_defaults'->'first_comment_texts')")" "2"
assert_eq "pick function dropped" \
  "$(scalar spec359 "SELECT count(*) FROM pg_proc WHERE proname='pick_posting_pool_entry'")" "0"
assert_eq "defaults rpc dropped" \
  "$(scalar spec359 "SELECT count(*) FROM pg_proc WHERE proname='load_workspace_posting_defaults'")" "0"

echo "PASS spec359 migration"
