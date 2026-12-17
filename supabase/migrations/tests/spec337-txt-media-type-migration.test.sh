#!/usr/bin/env bash
# Scratch verification for spec 337 (.txt media type):
#   supabase/migrations/20261217220000_spec337_txt_media_type.sql
#
# Proves on a throwaway PostgreSQL cluster (pgserver binaries, run
# as `nobody`) with the pre-337 two-value check constraints in
# place (including an UNNAMED/inline-style constraint, so the
# migration's pg_constraint lookup — not an assumed name — is what
# gets exercised):
#   * before: media_type 'text' is refused on both tables;
#   * after: 'text' inserts on media_items AND agent_activity,
#     'audio' is still refused on both;
#   * re-applying the migration is a no-op (idempotent);
#   * reverse fails while text rows exist, then restores the
#     two-value checks once they are deleted.
#
# Usage: bash supabase/migrations/tests/spec337-txt-media-type-migration.test.sh
set -euo pipefail

BIN=/home/hatch/pgvenv/lib/python3.12/site-packages/pgserver/pginstall/bin
BASE=/home/hatch/workspace/tmpdir/pg337
SOCK="$BASE/sock"
PORT=54337
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
MIGRATION="$ROOT/supabase/migrations/20261217220000_spec337_txt_media_type.sql"
REVERSE="$ROOT/supabase/migrations/reverse/20261217220000_spec337_txt_media_type.sql"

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

note "rebuilding scratch cluster in $BASE"
chmod o+x /home/hatch 2>/dev/null || true
rm -rf "$BASE"
mkdir -p "$BASE/data" "$BASE/sock" "$BASE/home"
chown -R nobody:nogroup "$BASE"
cp "$MIGRATION" "$BASE/migration.sql"
cp "$REVERSE" "$BASE/reverse.sql"
chown nobody:nogroup "$BASE/migration.sql" "$BASE/reverse.sql"
runuser -u nobody -- env HOME="$BASE/home" "$BIN/initdb" -D "$BASE/data" --auth=trust --encoding=utf8 -U postgres >/dev/null
runuser -u nobody -- env HOME="$BASE/home" "$BIN/pg_ctl" -D "$BASE/data" -o "-k $SOCK -p $PORT -c listen_addresses=''" -l "$BASE/pg.log" -w start >/dev/null
trap 'runuser -u nobody -- env HOME="$BASE/home" "$BIN/pg_ctl" -D "$BASE/data" -m immediate stop >/dev/null 2>&1 || true' EXIT
psql_nb postgres -c "CREATE DATABASE scratch" >/dev/null

note "pre-337 schema (inline checks, auto-named constraints)"
psql_nb scratch >/dev/null <<'SQL'
CREATE TABLE public.media_items (
  id uuid PRIMARY KEY,
  media_type text NOT NULL CHECK (media_type IN ('video', 'image'))
);
CREATE TABLE public.agent_activity (
  id uuid PRIMARY KEY,
  media_type text CHECK (media_type IN ('video', 'image'))
);
INSERT INTO public.media_items VALUES ('11111111-1111-4111-a111-111111111111', 'image');
SQL
expect_fail "text on media_items before migration" \
  "INSERT INTO public.media_items VALUES ('22222222-2222-4222-a222-222222222222', 'text')"
expect_fail "text on agent_activity before migration" \
  "INSERT INTO public.agent_activity VALUES ('22222222-2222-4222-a222-222222222222', 'text')"

note "apply migration"
psql_nb scratch -f "$BASE/migration.sql" >/dev/null
psql_nb scratch -c "INSERT INTO public.media_items VALUES ('22222222-2222-4222-a222-222222222222', 'text')" >/dev/null
psql_nb scratch -c "INSERT INTO public.agent_activity VALUES ('22222222-2222-4222-a222-222222222222', 'text')" >/dev/null
echo "  ok: text inserts on both tables"
expect_fail "audio on media_items after migration" \
  "INSERT INTO public.media_items VALUES ('33333333-3333-4333-a333-333333333333', 'audio')"
expect_fail "audio on agent_activity after migration" \
  "INSERT INTO public.agent_activity VALUES ('33333333-3333-4333-a333-333333333333', 'audio')"

note "idempotent re-apply"
psql_nb scratch -f "$BASE/migration.sql" >/dev/null
COUNT="$(psql_nb scratch -c "SELECT count(*) FROM public.media_items WHERE media_type = 'text'")"
[ "$COUNT" = "1" ] || fail "text row lost on re-apply (count=$COUNT)"
echo "  ok: re-apply no-op, text row intact"

note "reverse"
expect_fail "reverse while text rows exist" \
  "$(cat "$BASE/reverse.sql")"
psql_nb scratch -c "DELETE FROM public.media_items WHERE media_type = 'text'" >/dev/null
psql_nb scratch -c "DELETE FROM public.agent_activity WHERE media_type = 'text'" >/dev/null
psql_nb scratch -f "$BASE/reverse.sql" >/dev/null
expect_fail "text on media_items after reverse" \
  "INSERT INTO public.media_items VALUES ('44444444-4444-4444-a444-444444444444', 'text')"
echo "PASS: spec337 txt media type migration"
