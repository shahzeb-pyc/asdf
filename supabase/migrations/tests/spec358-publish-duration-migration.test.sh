#!/usr/bin/env bash
# Scratch verification for spec 358 (publish duration recording):
#   supabase/migrations/20261220170000_spec358_publish_duration.sql
#
# On a throwaway PostgreSQL cluster (pgserver binaries, run as
# `nobody` — postgres refuses root) with minimal fixture tables in
# the production shapes the settle functions touch. Nothing touches
# the live DB. refresh_destination_unmatched_flag /
# apply_destination_fb_status_marker are stubs (proven by the spec
# 355 rig); this rig proves the duration threading through wrapper
# -> settle -> publish_logs.duration_ms.
#
# Proves: pre-358 signatures reject p_duration_ms (negative
# control); after the forward migration a settle with p_duration_ms
# lands it in publish_logs.duration_ms and still clears the attempt
# marker; omitting it records NULL (honest unknown); grants are
# service_role only on both new signatures; re-applying the forward
# migration succeeds; the reverse restores the pre-358 signatures
# (duration NULL again, p_duration_ms rejected).
#
# Usage: bash supabase/migrations/tests/spec358-publish-duration-migration.test.sh
# Exits 0 only if every assertion passes. Scratch cluster lives in
# ~/workspace/tmpdir/pg358; re-running rebuilds it from scratch.
set -euo pipefail

BIN=/home/hatch/pgvenv/lib/python3.12/site-packages/pgserver/pginstall/bin
BASE=/home/hatch/workspace/tmpdir/pg358
SOCK="$BASE/sock"
PORT=54358
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
FORWARD="$ROOT/supabase/migrations/20261220170000_spec358_publish_duration.sql"
REVERSE="$ROOT/supabase/migrations/reverse/20261220170000_spec358_publish_duration.sql"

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
cp "$FORWARD" "$BASE/forward.sql"
cp "$REVERSE" "$BASE/reverse.sql"
chown nobody:nogroup "$BASE/forward.sql" "$BASE/reverse.sql"
runuser -u nobody -- env HOME="$BASE/home" "$BIN/initdb" -D "$BASE/data" --auth=trust --encoding=utf8 -U postgres >/dev/null
runuser -u nobody -- env HOME="$BASE/home" "$BIN/pg_ctl" -D "$BASE/data" \
  -o "-k $SOCK -p $PORT -c listen_addresses=''" -l "$BASE/pg.log" start >/dev/null
sleep 2
trap 'runuser -u nobody -- env HOME="$BASE/home" "$BIN/pg_ctl" -D "$BASE/data" -m fast stop >/dev/null 2>&1 || true' EXIT

note "fixture schema (production shapes the settle functions touch)"
psql_nb postgres <<'SQL'
CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE ROLE service_role;
CREATE TYPE public.platform AS ENUM ('facebook', 'instagram', 'threads', 'tiktok', 'youtube', 'x');

CREATE TABLE public.queue_items (
  id UUID PRIMARY KEY,
  workspace_id UUID NOT NULL,
  destination_id UUID NOT NULL,
  platform public.platform NOT NULL,
  status TEXT NOT NULL,
  external_post_id TEXT,
  external_comment_id TEXT,
  retry_count INT NOT NULL DEFAULT 0,
  scheduled_time TIMESTAMPTZ,
  slot_id UUID,
  claimed_at TIMESTAMPTZ,
  publish_attempt_id UUID,
  publish_attempt_started_at TIMESTAMPTZ,
  error_code TEXT,
  error_subcode TEXT,
  error_message TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE public.destinations (
  id UUID PRIMARY KEY,
  workspace_id UUID,
  account_id UUID,
  status TEXT NOT NULL DEFAULT 'active',
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  rate_limited_at TIMESTAMPTZ,
  rate_usage_pct SMALLINT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE public.social_accounts (
  id UUID PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'active',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE public.publish_logs (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  queue_item_id UUID,
  destination_id UUID,
  platform public.platform,
  attempt_no INT,
  result TEXT,
  external_post_id TEXT,
  response_code INT,
  response_message TEXT,
  duration_ms INT,
  detail JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Wrapper followers: stubs (spec 355 rig proves the real ones).
CREATE FUNCTION public.refresh_destination_unmatched_flag(UUID)
RETURNS void LANGUAGE sql AS $$ SELECT NULL::void $$;
CREATE FUNCTION public.apply_destination_fb_status_marker(UUID, TEXT)
RETURNS void LANGUAGE sql AS $$ SELECT NULL::void $$;

INSERT INTO public.destinations (id, workspace_id, account_id)
VALUES ('22222222-2222-4222-8222-222222222222', '44444444-4444-4444-8444-444444444444', '33333333-3333-4333-8333-333333333333');
INSERT INTO public.social_accounts (id)
VALUES ('33333333-3333-4333-8333-333333333333');
SQL

seed_item() {
  psql_nb postgres -c "
    INSERT INTO public.queue_items
      (id, workspace_id, destination_id, platform, status, retry_count,
       publish_attempt_id, publish_attempt_started_at)
    VALUES
      ('$1', '44444444-4444-4444-8444-444444444444',
       '22222222-2222-4222-8222-222222222222', 'facebook', 'publishing', 0,
       '55555555-5555-4555-8555-555555555555', now())
    ON CONFLICT (id) DO UPDATE SET status = 'publishing',
      publish_attempt_id = EXCLUDED.publish_attempt_id,
      publish_attempt_started_at = now();"
}

note "install pre-358 functions (reverse migration creates them)"
psql_nb postgres -f "$BASE/reverse.sql" >/dev/null

note "negative control: pre-358 wrapper rejects p_duration_ms"
seed_item '11111111-1111-4111-8111-111111111111'
if psql_nb postgres -c "
  SELECT public.settle_publish_outcome(
    p_queue_item_id => '11111111-1111-4111-8111-111111111111',
    p_workspace_id => '44444444-4444-4444-8444-444444444444',
    p_destination_id => '22222222-2222-4222-8222-222222222222',
    p_outcome_status => 'published',
    p_external_post_id => 'post_1',
    p_duration_ms => 12345);" >/dev/null 2>&1; then
  fail "pre-358 settle accepted p_duration_ms"
fi
echo "  ok: p_duration_ms rejected before migration"

note "apply forward migration"
psql_nb postgres -f "$BASE/forward.sql" >/dev/null

note "settle with duration lands in publish_logs, marker cleared"
seed_item '11111111-1111-4111-8111-111111111111'
psql_nb postgres -c "
  SELECT public.settle_publish_outcome(
    p_queue_item_id => '11111111-1111-4111-8111-111111111111',
    p_workspace_id => '44444444-4444-4444-8444-444444444444',
    p_destination_id => '22222222-2222-4222-8222-222222222222',
    p_outcome_status => 'published',
    p_external_post_id => 'post_1',
    p_duration_ms => 18450);" >/dev/null
assert_eq "duration_ms recorded" \
  "$(scalar postgres "SELECT duration_ms FROM public.publish_logs WHERE queue_item_id = '11111111-1111-4111-8111-111111111111' ORDER BY id DESC LIMIT 1")" \
  "18450"
assert_eq "attempt marker cleared" \
  "$(scalar postgres "SELECT publish_attempt_id IS NULL FROM public.queue_items WHERE id = '11111111-1111-4111-8111-111111111111'")" \
  "t"
assert_eq "item published" \
  "$(scalar postgres "SELECT status FROM public.queue_items WHERE id = '11111111-1111-4111-8111-111111111111'")" \
  "published"

note "settle without duration records NULL (honest unknown)"
seed_item '11111111-1111-4111-8111-111111111112'
psql_nb postgres -c "
  SELECT public.settle_publish_outcome(
    p_queue_item_id => '11111111-1111-4111-8111-111111111112',
    p_workspace_id => '44444444-4444-4444-8444-444444444444',
    p_destination_id => '22222222-2222-4222-8222-222222222222',
    p_outcome_status => 'deferred',
    p_error_code => 'destination_not_active',
    p_error_message => 'deferred');" >/dev/null
assert_eq "duration_ms NULL when omitted" \
  "$(scalar postgres "SELECT duration_ms IS NULL FROM public.publish_logs WHERE queue_item_id = '11111111-1111-4111-8111-111111111112' ORDER BY id DESC LIMIT 1")" \
  "t"

note "grants service_role only on both new signatures"
assert_eq "wrapper execute grantees" \
  "$(scalar postgres "
    SELECT string_agg(DISTINCT grantee, ',' ORDER BY grantee)
    FROM information_schema.routine_privileges
    WHERE routine_schema = 'public' AND routine_name = 'settle_publish_outcome'
      AND privilege_type = 'EXECUTE' AND grantee <> 'postgres'")" \
  "service_role"
assert_eq "inner execute grantees" \
  "$(scalar postgres "
    SELECT string_agg(DISTINCT grantee, ',' ORDER BY grantee)
    FROM information_schema.routine_privileges
    WHERE routine_schema = 'public' AND routine_name = 'settle_queue_item_outcome'
      AND privilege_type = 'EXECUTE' AND grantee <> 'postgres'")" \
  "service_role"
assert_eq "exactly one wrapper overload" \
  "$(scalar postgres "SELECT count(*) FROM pg_proc WHERE proname = 'settle_publish_outcome'")" \
  "1"
assert_eq "exactly one inner overload" \
  "$(scalar postgres "SELECT count(*) FROM pg_proc WHERE proname = 'settle_queue_item_outcome'")" \
  "1"

note "re-apply forward migration (idempotent)"
psql_nb postgres -f "$BASE/forward.sql" >/dev/null
echo "  ok: forward re-applied"

note "reverse restores pre-358 behaviour"
psql_nb postgres -f "$BASE/reverse.sql" >/dev/null
seed_item '11111111-1111-4111-8111-111111111113'
psql_nb postgres -c "
  SELECT public.settle_publish_outcome(
    p_queue_item_id => '11111111-1111-4111-8111-111111111113',
    p_workspace_id => '44444444-4444-4444-8444-444444444444',
    p_destination_id => '22222222-2222-4222-8222-222222222222',
    p_outcome_status => 'published',
    p_external_post_id => 'post_3');" >/dev/null
assert_eq "duration_ms NULL after reverse" \
  "$(scalar postgres "SELECT duration_ms IS NULL FROM public.publish_logs WHERE queue_item_id = '11111111-1111-4111-8111-111111111113' ORDER BY id DESC LIMIT 1")" \
  "t"
if psql_nb postgres -c "
  SELECT public.settle_publish_outcome(
    p_queue_item_id => '11111111-1111-4111-8111-111111111113',
    p_workspace_id => '44444444-4444-4444-8444-444444444444',
    p_destination_id => '22222222-2222-4222-8222-222222222222',
    p_outcome_status => 'published',
    p_duration_ms => 1);" >/dev/null 2>&1; then
  fail "reversed settle accepted p_duration_ms"
fi
echo "  ok: p_duration_ms rejected after reverse"

echo "ALL SPEC 358 MIGRATION CHECKS PASSED"
