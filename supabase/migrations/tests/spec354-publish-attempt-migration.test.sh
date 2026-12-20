#!/usr/bin/env bash
# Scratch verification for spec 354 (durable publish-attempt ownership):
#   supabase/migrations/20261220140000_spec354_publish_attempt.sql
#
# On a throwaway PostgreSQL cluster (pgserver binaries, run as
# `nobody` — postgres refuses root) with minimal fixture tables in the
# production shapes the migration touches. Nothing touches the live DB.
#
# Proves: begin_publish_attempt acquired / attempt_unknown /
# already_published / not_publishing; same-attempt re-acquire is
# idempotent; a stale marker (re-claimed since) re-acquires; settle
# clears the marker in published and retry outcomes; recovery
# requeues unmarked stuck items but fails marked stuck items loud
# (publish_outcome_unknown + publish-log row) and leaves fresh marked
# items alone; two concurrent begins produce exactly one acquired;
# grants are service_role only; re-applying the migration succeeds;
# negative control: without the migration the function does not exist.
#
# Usage: bash supabase/migrations/tests/spec354-publish-attempt-migration.test.sh
# Exits 0 only if every assertion passes. Scratch cluster lives in
# ~/workspace/tmpdir/pg354; re-running rebuilds it from scratch.
set -euo pipefail

BIN=/home/hatch/pgvenv/lib/python3.12/site-packages/pgserver/pginstall/bin
BASE=/home/hatch/workspace/tmpdir/pg354
SOCK="$BASE/sock"
PORT=54354
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
MIGRATION="$ROOT/supabase/migrations/20261220140000_spec354_publish_attempt.sql"

WS=11111111-1111-4111-8111-111111111111
DEST=22222222-2222-4222-8222-222222222222
ACCT=33333333-3333-4333-8333-333333333333
ATTEMPT_A=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa
ATTEMPT_B=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb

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

seed_fixture() {
  local db="$1"
  psql_nb postgres -c "DROP DATABASE IF EXISTS $db" >/dev/null
  psql_nb postgres -c "CREATE DATABASE $db" >/dev/null
  psql_nb "$db" <<SQL >/dev/null
DO \$\$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon NOLOGIN; END IF; END \$\$;
DO \$\$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF; END \$\$;
DO \$\$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF; END \$\$;
CREATE TYPE public.platform AS ENUM ('facebook','instagram','threads','youtube','x','tiktok');
CREATE TABLE public.social_accounts (
  id uuid PRIMARY KEY, workspace_id uuid, status text NOT NULL DEFAULT 'active',
  updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.destinations (
  id uuid PRIMARY KEY, workspace_id uuid, account_id uuid,
  status text NOT NULL DEFAULT 'active',
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  rate_usage_pct int, updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.queue_items (
  id uuid PRIMARY KEY, workspace_id uuid NOT NULL, destination_id uuid NOT NULL,
  platform public.platform NOT NULL DEFAULT 'facebook',
  kind varchar NOT NULL DEFAULT 'image', platform_format varchar,
  scheduled_time timestamptz, slot_id uuid,
  status varchar NOT NULL DEFAULT 'publishing',
  claimed_at timestamptz, retry_count int NOT NULL DEFAULT 0,
  error_code text, error_subcode text, error_message text,
  external_post_id varchar, external_comment_id varchar,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.publish_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  queue_item_id uuid NOT NULL, destination_id uuid NOT NULL,
  platform public.platform NOT NULL, attempt_no int NOT NULL DEFAULT 1,
  result varchar NOT NULL, external_post_id varchar,
  response_code int, response_message text, duration_ms int,
  detail jsonb, created_at timestamptz NOT NULL DEFAULT now());
INSERT INTO public.social_accounts (id, workspace_id) VALUES ('$ACCT', '$WS');
INSERT INTO public.destinations (id, workspace_id, account_id)
VALUES ('$DEST', '$WS', '$ACCT');
SQL
}

item() { echo "e0000000-0000-4000-8000-00000000000$1"; }
seed_item() { # db, n, extra columns sql
  psql_nb "$1" -c "INSERT INTO public.queue_items
    (id, workspace_id, destination_id, claimed_at $3)
    VALUES ('$(item "$2")', '$WS', '$DEST', now() $4)" >/dev/null
}
begin_attempt() { # db, n, attempt
  scalar "$1" "SELECT public.begin_publish_attempt('$(item "$2")', '$WS', '$3')"
}

note "negative control: no migration, no function"
seed_fixture rig_neg
assert_eq "begin_publish_attempt absent pre-migration" \
  "$(scalar rig_neg "SELECT count(*) FROM pg_proc WHERE proname='begin_publish_attempt'")" "0"

note "apply migration (twice: idempotent)"
seed_fixture rig
psql_nb rig -f "$BASE/migration.sql" >/dev/null
psql_nb rig -f "$BASE/migration.sql" >/dev/null
echo "  ok: migration applies twice"

note "begin / unknown / same-attempt / settle published clears marker"
seed_item rig 1 "" ""
assert_eq "first begin acquired" "$(begin_attempt rig 1 "$ATTEMPT_A")" "acquired"
assert_eq "second attempt unknown" "$(begin_attempt rig 1 "$ATTEMPT_B")" "attempt_unknown"
assert_eq "same attempt re-acquire idempotent" "$(begin_attempt rig 1 "$ATTEMPT_A")" "acquired"
assert_eq "settle published" \
  "$(scalar rig "SELECT public.settle_queue_item_outcome('$(item 1)','$WS','$DEST','published','fb_1',NULL,0,300)")" "settled"
assert_eq "marker cleared by settle" \
  "$(scalar rig "SELECT publish_attempt_id IS NULL AND publish_attempt_started_at IS NULL FROM public.queue_items WHERE id='$(item 1)'")" "t"
assert_eq "begin after published" "$(begin_attempt rig 1 "$ATTEMPT_B")" "not_publishing"

note "already_published and stale marker"
seed_item rig 2 ", external_post_id" ", 'fb_existing'"
assert_eq "external id present" "$(begin_attempt rig 2 "$ATTEMPT_A")" "already_published"
seed_item rig 3 ", publish_attempt_id, publish_attempt_started_at" \
  ", '$ATTEMPT_A', now() - interval '1 hour'"
# claimed_at (now) is later than the marker start: re-claimed since.
assert_eq "stale marker re-acquires" "$(begin_attempt rig 3 "$ATTEMPT_B")" "acquired"
assert_eq "marker overwritten" \
  "$(scalar rig "SELECT publish_attempt_id FROM public.queue_items WHERE id='$(item 3)'")" "$ATTEMPT_B"

note "settle retry clears marker"
assert_eq "settle queued (retry)" \
  "$(scalar rig "SELECT public.settle_queue_item_outcome('$(item 3)','$WS','$DEST','queued',NULL,NULL,1,300,'613')")" "settled"
assert_eq "retry marker cleared + queued" \
  "$(scalar rig "SELECT status || ':' || (publish_attempt_id IS NULL) FROM public.queue_items WHERE id='$(item 3)'")" "queued:true"

note "recovery: unmarked requeues, marked fails loud, fresh marked untouched"
seed_item rig 4 "" ""
psql_nb rig -c "UPDATE public.queue_items SET claimed_at = now() - interval '20 minutes' WHERE id='$(item 4)'" >/dev/null
seed_item rig 5 ", publish_attempt_id, publish_attempt_started_at" \
  ", '$ATTEMPT_A', now() - interval '20 minutes'"
psql_nb rig -c "UPDATE public.queue_items SET claimed_at = publish_attempt_started_at WHERE id='$(item 5)'" >/dev/null
seed_item rig 6 ", publish_attempt_id, publish_attempt_started_at" ", '$ATTEMPT_A', now()"
assert_eq "recovery count" \
  "$(scalar rig "SELECT public.recover_stuck_publishing_items('facebook', 10)")" "2"
assert_eq "unmarked requeued" \
  "$(scalar rig "SELECT status FROM public.queue_items WHERE id='$(item 4)'")" "queued"
assert_eq "marked failed loud" \
  "$(scalar rig "SELECT status || ':' || error_code FROM public.queue_items WHERE id='$(item 5)'")" \
  "failed:publish_outcome_unknown"
assert_eq "marked failure logged" \
  "$(scalar rig "SELECT count(*) FROM public.publish_logs WHERE queue_item_id='$(item 5)' AND result='failure'")" "1"
assert_eq "fresh marked untouched" \
  "$(scalar rig "SELECT status FROM public.queue_items WHERE id='$(item 6)'")" "publishing"

note "concurrent begins: exactly one acquired"
seed_item rig 7 "" ""
psql_nb rig -c "SELECT public.begin_publish_attempt('$(item 7)', '$WS', '$ATTEMPT_A')" > "$BASE/conc_a.out" &
pid_a=$!
psql_nb rig -c "SELECT public.begin_publish_attempt('$(item 7)', '$WS', '$ATTEMPT_B')" > "$BASE/conc_b.out" &
pid_b=$!
wait "$pid_a" "$pid_b"
conc="$(cat "$BASE/conc_a.out" "$BASE/conc_b.out" | sort | tr '\n' ' ')"
assert_eq "one acquired, one unknown" "$conc" "acquired attempt_unknown "

note "grants: service_role only, security definer"
assert_eq "service_role can execute" \
  "$(scalar rig "SELECT has_function_privilege('service_role','public.begin_publish_attempt(uuid,uuid,uuid)','EXECUTE')")" "t"
assert_eq "anon cannot execute" \
  "$(scalar rig "SELECT has_function_privilege('anon','public.begin_publish_attempt(uuid,uuid,uuid)','EXECUTE')")" "f"
assert_eq "security definer" \
  "$(scalar rig "SELECT prosecdef FROM pg_proc WHERE proname='begin_publish_attempt'")" "t"

echo "ALL SPEC 354 MIGRATION CHECKS PASSED"
