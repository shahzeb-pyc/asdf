#!/usr/bin/env bash
# Scratch verification for spec 357 (per-workspace posting settings):
#   supabase/migrations/20261220160000_spec357_workspace_posting_settings.sql
#
# On a throwaway PostgreSQL cluster (pgserver binaries, run as
# `nobody`) with minimal fixture tables. Nothing touches the live DB.
#
# Proves: workspace_posting_settings created keyed by workspace with
# blank defaults; user_posting_settings dropped with NO copy (owner
# decision — seeded account row does not appear per-workspace);
# pool jsonb cap (51 rejected, non-array rejected); FK cascade on
# workspace delete; RLS enabled; re-applying succeeds.
#
# Usage: bash supabase/migrations/tests/spec357-workspace-posting-settings-migration.test.sh
set -euo pipefail

BIN=/home/hatch/pgvenv/lib/python3.12/site-packages/pgserver/pginstall/bin
BASE=/home/hatch/workspace/tmpdir/pg357
SOCK="$BASE/sock"
PORT=54357
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
MIGRATION="$ROOT/supabase/migrations/20261220160000_spec357_workspace_posting_settings.sql"

USER_ID=11111111-1111-4111-8111-111111111111
WS_A=22222222-2222-4222-8222-222222222222
WS_B=33333333-3333-4333-8333-333333333333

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
cp "$MIGRATION" "$BASE/migration.sql"
chown nobody:nogroup "$BASE/migration.sql"
runuser -u nobody -- env HOME="$BASE/home" "$BIN/initdb" -D "$BASE/data" --auth=trust --encoding=utf8 -U postgres >/dev/null
runuser -u nobody -- env HOME="$BASE/home" "$BIN/pg_ctl" -D "$BASE/data" \
  -o "-k $SOCK -p $PORT -c listen_addresses=''" -l "$BASE/pg.log" start >/dev/null
sleep 2
trap 'runuser -u nobody -- env HOME="$BASE/home" "$BIN/pg_ctl" -D "$BASE/data" -m fast stop >/dev/null 2>&1 || true' EXIT

psql_nb postgres -c "DROP DATABASE IF EXISTS spec357" >/dev/null
psql_nb postgres -c "CREATE DATABASE spec357" >/dev/null
psql_nb spec357 <<SQL >/dev/null
CREATE TABLE public.users (id uuid PRIMARY KEY);
CREATE TABLE public.workspaces (id uuid PRIMARY KEY, owner_id uuid NOT NULL);
CREATE TABLE public.user_posting_settings (
  user_id uuid PRIMARY KEY REFERENCES public.users (id) ON DELETE CASCADE,
  caption_start_enabled boolean NOT NULL DEFAULT false,
  caption_start_text text NOT NULL DEFAULT '',
  global_first_comment_enabled boolean NOT NULL DEFAULT false,
  global_first_comment_text text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now());
ALTER TABLE public.user_posting_settings ENABLE ROW LEVEL SECURITY;
INSERT INTO public.users VALUES ('$USER_ID');
INSERT INTO public.workspaces VALUES ('$WS_A', '$USER_ID'), ('$WS_B', '$USER_ID');
INSERT INTO public.user_posting_settings
  (user_id, caption_start_enabled, caption_start_text,
   global_first_comment_enabled, global_first_comment_text)
VALUES ('$USER_ID', true, 'Follow for more', true, 'Nice one!');
SQL

note "applying migration"
psql_nb spec357 -f "$BASE/migration.sql" >/dev/null

assert_eq "old table dropped" \
  "$(scalar spec357 "SELECT count(*) FROM information_schema.tables WHERE table_name='user_posting_settings'")" "0"
assert_eq "new table exists" \
  "$(scalar spec357 "SELECT count(*) FROM information_schema.tables WHERE table_name='workspace_posting_settings'")" "1"
assert_eq "no copy: seeded account row not carried over" \
  "$(scalar spec357 "SELECT count(*) FROM public.workspace_posting_settings")" "0"
assert_eq "RLS enabled" \
  "$(scalar spec357 "SELECT relrowsecurity FROM pg_class WHERE relname='workspace_posting_settings'")" "t"

note "blank defaults + pool storage"
psql_nb spec357 -c "INSERT INTO public.workspace_posting_settings (workspace_id) VALUES ('$WS_A')" >/dev/null
assert_eq "defaults off/empty" \
  "$(scalar spec357 "SELECT caption_start_enabled::text || '|' || first_comment_enabled::text || '|' || first_comment_images::text FROM public.workspace_posting_settings WHERE workspace_id='$WS_A'")" \
  "false|false|[]"
psql_nb spec357 -c "UPDATE public.workspace_posting_settings SET first_comment_images='[{\"media_item_id\":\"44444444-4444-4444-8444-444444444444\",\"url\":\"https://media.example.com/a.jpg\",\"thumbnail_url\":null}]'::jsonb WHERE workspace_id='$WS_A'" >/dev/null
assert_eq "pool stored" \
  "$(scalar spec357 "SELECT jsonb_array_length(first_comment_images) FROM public.workspace_posting_settings WHERE workspace_id='$WS_A'")" "1"

note "pool cap + shape checks"
if psql_nb spec357 -c "UPDATE public.workspace_posting_settings SET first_comment_images=(SELECT jsonb_agg('{}'::jsonb) FROM generate_series(1,51)) WHERE workspace_id='$WS_A'" >/dev/null 2>&1; then
  fail "51-image pool was accepted"
fi
echo "  ok: 51-image pool rejected"
if psql_nb spec357 -c "UPDATE public.workspace_posting_settings SET first_comment_images='{}'::jsonb WHERE workspace_id='$WS_A'" >/dev/null 2>&1; then
  fail "non-array pool was accepted"
fi
echo "  ok: non-array pool rejected"

note "isolation + cascade"
psql_nb spec357 -c "INSERT INTO public.workspace_posting_settings (workspace_id, first_comment_enabled, first_comment_text) VALUES ('$WS_B', true, 'B only')" >/dev/null
assert_eq "workspace A untouched by B" \
  "$(scalar spec357 "SELECT first_comment_text FROM public.workspace_posting_settings WHERE workspace_id='$WS_A'")" ""
psql_nb spec357 -c "DELETE FROM public.workspaces WHERE id='$WS_A'" >/dev/null
assert_eq "cascade deletes settings row" \
  "$(scalar spec357 "SELECT count(*) FROM public.workspace_posting_settings WHERE workspace_id='$WS_A'")" "0"
assert_eq "workspace B row survives" \
  "$(scalar spec357 "SELECT count(*) FROM public.workspace_posting_settings WHERE workspace_id='$WS_B'")" "1"

note "re-applying migration succeeds"
psql_nb spec357 -f "$BASE/migration.sql" >/dev/null
echo "  ok: re-apply"

echo "PASS spec357 migration"
