#!/usr/bin/env bash
# Scratch verification for spec 364 (delayed publish recheck):
#   supabase/migrations/20261231190000_spec364_delayed_publish_recheck.sql
#
# On a throwaway PostgreSQL cluster (pgserver binaries, run as
# `nobody` — postgres refuses root) with minimal fixture tables in
# the production shapes the settle functions touch. Nothing touches
# the live DB. refresh_destination_unmatched_flag /
# apply_destination_fb_status_marker are stubs (proven by the spec
# 355 rig); this rig proves the recheck-marker threading through
# wrapper -> settle -> queue_items.publish_recheck.
#
# Proves: pre-364 signatures reject p_publish_recheck (negative
# control); forward adds publish_recheck to queue_items and
# adu_posting_jobs; a retry settle writes the marker atomically, a
# deferred settle preserves it, a retry without it clears it, and
# published/failed settles always clear it; grants are service_role
# only; re-applying forward succeeds; the reverse drops the columns
# and restores the pre-364 signatures.
#
# Usage: bash supabase/migrations/tests/spec364-delayed-publish-recheck-migration.test.sh
# Exits 0 only if every assertion passes. Scratch cluster lives in
# ~/workspace/tmpdir/pg364; re-running rebuilds it from scratch.
set -euo pipefail

BIN=/home/hatch/pgvenv/lib/python3.12/site-packages/pgserver/pginstall/bin
BASE=/home/hatch/workspace/tmpdir/pg364
SOCK="$BASE/sock"
PORT=54364
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
FORWARD="$ROOT/supabase/migrations/20261231190000_spec364_delayed_publish_recheck.sql"
PRE="$ROOT/supabase/migrations/20261220170000_spec358_publish_duration.sql"
REVERSE="$ROOT/supabase/migrations/reverse/20261231190000_spec364_delayed_publish_recheck.sql"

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
cp "$PRE" "$BASE/pre.sql"
chown nobody:nogroup "$BASE/forward.sql" "$BASE/reverse.sql" "$BASE/pre.sql"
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
CREATE TABLE public.adu_posting_jobs (
  id UUID PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'pending_publish'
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


MARKER='{"kind":"feed","caption":"The 361-Foot Submarine","knownVideoId":null,"attemptStartedAt":"2026-12-30T00:01:00.000Z","notBefore":"2026-12-30T01:01:00.000Z","recheckCount":1,"inconclusiveCount":0}'
WS='44444444-4444-4444-8444-444444444444'
DEST='22222222-2222-4222-8222-222222222222'
ITEM='11111111-1111-4111-8111-111111111111'

note "install pre-364 functions (spec 358 forward creates them)"
psql_nb postgres -f "$BASE/pre.sql" >/dev/null

note "negative control: pre-364 wrapper rejects p_publish_recheck"
seed_item "$ITEM"
if psql_nb postgres -c "
  SELECT public.settle_publish_outcome(
    p_queue_item_id => '$ITEM',
    p_workspace_id => '$WS',
    p_destination_id => '$DEST',
    p_outcome_status => 'retry',
    p_publish_recheck => '$MARKER'::jsonb);" >/dev/null 2>&1; then
  fail "pre-364 settle accepted p_publish_recheck"
fi
echo "  ok: p_publish_recheck rejected before migration"

note "apply forward migration"
psql_nb postgres -f "$BASE/forward.sql" >/dev/null
assert_eq "queue_items.publish_recheck exists" \
  "$(scalar postgres "SELECT count(*) FROM information_schema.columns WHERE table_name='queue_items' AND column_name='publish_recheck'")" "1"
assert_eq "adu_posting_jobs.publish_recheck exists" \
  "$(scalar postgres "SELECT count(*) FROM information_schema.columns WHERE table_name='adu_posting_jobs' AND column_name='publish_recheck'")" "1"

note "retry settle writes the marker atomically"
seed_item "$ITEM"
psql_nb postgres -c "
  SELECT public.settle_publish_outcome(
    p_queue_item_id => '$ITEM',
    p_workspace_id => '$WS',
    p_destination_id => '$DEST',
    p_outcome_status => 'retry',
    p_retry_count => 1,
    p_error_code => 'publish_recheck_required',
    p_publish_recheck => '$MARKER'::jsonb);" >/dev/null
assert_eq "marker stored" \
  "$(scalar postgres "SELECT publish_recheck->>'kind' || ':' || (publish_recheck->>'recheckCount') FROM public.queue_items WHERE id = '$ITEM'")" \
  "feed:1"
assert_eq "item queued for retry" \
  "$(scalar postgres "SELECT status FROM public.queue_items WHERE id = '$ITEM'")" "queued"
assert_eq "attempt marker cleared" \
  "$(scalar postgres "SELECT publish_attempt_id IS NULL FROM public.queue_items WHERE id = '$ITEM'")" "t"

note "deferred settle preserves the marker it is handed"
psql_nb postgres -c "UPDATE public.queue_items SET status='publishing' WHERE id='$ITEM'" >/dev/null
psql_nb postgres -c "
  SELECT public.settle_publish_outcome(
    p_queue_item_id => '$ITEM',
    p_workspace_id => '$WS',
    p_destination_id => '$DEST',
    p_outcome_status => 'deferred',
    p_error_code => 'publish_recheck_pending',
    p_publish_recheck => '$MARKER'::jsonb);" >/dev/null
assert_eq "marker preserved on defer" \
  "$(scalar postgres "SELECT publish_recheck IS NOT NULL FROM public.queue_items WHERE id = '$ITEM'")" "t"

note "retry settle without a marker clears it"
psql_nb postgres -c "UPDATE public.queue_items SET status='publishing' WHERE id='$ITEM'" >/dev/null
psql_nb postgres -c "
  SELECT public.settle_publish_outcome(
    p_queue_item_id => '$ITEM',
    p_workspace_id => '$WS',
    p_destination_id => '$DEST',
    p_outcome_status => 'retry',
    p_retry_count => 2,
    p_error_code => '23');" >/dev/null
assert_eq "marker cleared on plain retry" \
  "$(scalar postgres "SELECT publish_recheck IS NULL FROM public.queue_items WHERE id = '$ITEM'")" "t"

note "published settle always clears the marker"
psql_nb postgres -c "UPDATE public.queue_items SET status='publishing', publish_recheck='$MARKER'::jsonb WHERE id='$ITEM'" >/dev/null
psql_nb postgres -c "
  SELECT public.settle_publish_outcome(
    p_queue_item_id => '$ITEM',
    p_workspace_id => '$WS',
    p_destination_id => '$DEST',
    p_outcome_status => 'published',
    p_external_post_id => 'post_1',
    p_publish_recheck => '$MARKER'::jsonb);" >/dev/null
assert_eq "marker cleared on published" \
  "$(scalar postgres "SELECT publish_recheck IS NULL FROM public.queue_items WHERE id = '$ITEM'")" "t"

note "failed settle always clears the marker"
seed_item "$ITEM"
psql_nb postgres -c "UPDATE public.queue_items SET publish_recheck='$MARKER'::jsonb WHERE id='$ITEM'" >/dev/null
psql_nb postgres -c "
  SELECT public.settle_publish_outcome(
    p_queue_item_id => '$ITEM',
    p_workspace_id => '$WS',
    p_destination_id => '$DEST',
    p_outcome_status => 'failed',
    p_retry_count => 3,
    p_error_code => 'publish_outcome_unknown');" >/dev/null
assert_eq "marker cleared on failed" \
  "$(scalar postgres "SELECT publish_recheck IS NULL FROM public.queue_items WHERE id = '$ITEM'")" "t"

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
  "$(scalar postgres "SELECT count(*) FROM pg_proc WHERE proname = 'settle_publish_outcome'")" "1"
assert_eq "exactly one inner overload" \
  "$(scalar postgres "SELECT count(*) FROM pg_proc WHERE proname = 'settle_queue_item_outcome'")" "1"

note "re-apply forward migration (idempotent)"
psql_nb postgres -f "$BASE/forward.sql" >/dev/null
echo "  ok: forward re-applied"

note "reverse drops columns and restores pre-364 behaviour"
psql_nb postgres -f "$BASE/reverse.sql" >/dev/null
assert_eq "queue_items.publish_recheck dropped" \
  "$(scalar postgres "SELECT count(*) FROM information_schema.columns WHERE table_name='queue_items' AND column_name='publish_recheck'")" "0"
assert_eq "adu_posting_jobs.publish_recheck dropped" \
  "$(scalar postgres "SELECT count(*) FROM information_schema.columns WHERE table_name='adu_posting_jobs' AND column_name='publish_recheck'")" "0"
seed_item "$ITEM"
psql_nb postgres -c "
  SELECT public.settle_publish_outcome(
    p_queue_item_id => '$ITEM',
    p_workspace_id => '$WS',
    p_destination_id => '$DEST',
    p_outcome_status => 'published',
    p_external_post_id => 'post_3');" >/dev/null
assert_eq "normal settle works after reverse" \
  "$(scalar postgres "SELECT status FROM public.queue_items WHERE id = '$ITEM'")" "published"
if psql_nb postgres -c "
  SELECT public.settle_publish_outcome(
    p_queue_item_id => '$ITEM',
    p_workspace_id => '$WS',
    p_destination_id => '$DEST',
    p_outcome_status => 'retry',
    p_publish_recheck => '$MARKER'::jsonb);" >/dev/null 2>&1; then
  fail "reversed settle accepted p_publish_recheck"
fi
echo "  ok: p_publish_recheck rejected after reverse"

echo "ALL SPEC 364 MIGRATION CHECKS PASSED"
