#!/usr/bin/env bash
# Scratch verification for spec 355 (publish DB collapse +
# can_publish_for cost):
#   supabase/migrations/20261220150000_spec355_publish_db_collapse.sql
#
# On a throwaway PostgreSQL cluster (pgserver binaries, run as
# `nobody` — postgres refuses root) with minimal fixture tables in
# the production shapes the migration touches. Nothing touches the
# live DB. settle_queue_item_outcome / refresh / marker are stubs
# here (the real settle is proven by the spec 354 rig; this rig
# proves the wrapper orchestration around it).
#
# Proves: load_publish_context envelope (publishing carousel item
# carries destination/account/ordered media/settings; stored
# external id and missing item fetch nothing extra; defaults read
# failure returns posting_defaults_error instead of throwing; owner
# missing flagged); settle_publish_outcome (settle lands, marker
# apply/clear, refresh+marker failures returned not thrown);
# can_publish_for parity vs the pre-355 body (kept as
# can_publish_for_old) across admin / expired / registered section
# match+mismatch / publish-now-only / under-at-over cap /
# disconnected copies / orphan + other-owner + platform-mismatched
# links / unknown platform / missing workspace; large-owner timing
# (200k usage rows: registered and over-cap unregistered, old vs
# new); grants service_role only; indexes exist; re-applying the
# migration succeeds; negative control: without the migration the
# new functions do not exist.
#
# Usage: bash supabase/migrations/tests/spec355-publish-db-collapse-migration.test.sh
# Exits 0 only if every assertion passes. Scratch cluster lives in
# ~/workspace/tmpdir/pg355; re-running rebuilds it from scratch.
set -euo pipefail

BIN=/home/hatch/pgvenv/lib/python3.12/site-packages/pgserver/pginstall/bin
BASE=/home/hatch/workspace/tmpdir/pg355
SOCK="$BASE/sock"
PORT=54355
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
MIGRATION="$ROOT/supabase/migrations/20261220150000_spec355_publish_db_collapse.sql"
OLD_CAN_PUBLISH_SRC="$ROOT/supabase/migrations/20261113060000_claim_rpc_section.sql"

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
# Pre-355 can_publish_for body, renamed, for parity comparison.
sed -n '45,125p' "$OLD_CAN_PUBLISH_SRC" \
  | sed 's/public\.can_publish_for/public.can_publish_for_old/' \
  > "$BASE/can_publish_old.sql"
chown nobody:nogroup "$BASE/migration.sql" "$BASE/can_publish_old.sql"
runuser -u nobody -- env HOME="$BASE/home" "$BIN/initdb" -D "$BASE/data" --auth=trust --encoding=utf8 -U postgres >/dev/null
runuser -u nobody -- env HOME="$BASE/home" "$BIN/pg_ctl" -D "$BASE/data" \
  -o "-k $SOCK -p $PORT -c listen_addresses=''" -l "$BASE/pg.log" start >/dev/null
sleep 2
trap 'runuser -u nobody -- env HOME="$BASE/home" "$BIN/pg_ctl" -D "$BASE/data" -m fast stop >/dev/null 2>&1 || true' EXIT

seed_fixture() {
  local db="$1"
  psql_nb postgres -c "DROP DATABASE IF EXISTS $db" >/dev/null
  psql_nb postgres -c "CREATE DATABASE $db" >/dev/null
  psql_nb "$db" <<'SQL' >/dev/null
DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon NOLOGIN; END IF; END $$;
DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF; END $$;
DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF; END $$;
CREATE TYPE public.platform AS ENUM ('facebook','instagram','threads','youtube','x','tiktok');
CREATE TABLE public.users (id uuid PRIMARY KEY, role text NOT NULL DEFAULT 'user');
CREATE TABLE public.workspaces (id uuid PRIMARY KEY, owner_id uuid);
CREATE TABLE public.subscription_periods (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL,
  superseded_at timestamptz, starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  facebook_count int NOT NULL DEFAULT 0, instagram_count int NOT NULL DEFAULT 0,
  threads_count int NOT NULL DEFAULT 0, x_count int NOT NULL DEFAULT 0,
  tiktok_count int NOT NULL DEFAULT 0, youtube_count int NOT NULL DEFAULT 0);
CREATE TABLE public.subscription_usage (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL,
  platform text NOT NULL, destination_key text NOT NULL,
  section text, feature text NOT NULL DEFAULT 'schedule',
  destination_id uuid);
CREATE TABLE public.social_accounts (
  id uuid PRIMARY KEY, workspace_id uuid, status text NOT NULL DEFAULT 'active',
  updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.destinations (
  id uuid PRIMARY KEY, workspace_id uuid, account_id uuid,
  platform public.platform NOT NULL DEFAULT 'facebook',
  status text NOT NULL DEFAULT 'active',
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.queue_items (
  id uuid PRIMARY KEY, workspace_id uuid NOT NULL, destination_id uuid NOT NULL,
  platform public.platform NOT NULL DEFAULT 'facebook',
  kind varchar NOT NULL DEFAULT 'image', platform_format varchar,
  status varchar NOT NULL DEFAULT 'publishing',
  claimed_at timestamptz, retry_count int NOT NULL DEFAULT 0,
  external_post_id varchar, external_comment_id varchar,
  publish_attempt_id uuid, publish_attempt_started_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.queue_item_media (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), queue_item_id uuid NOT NULL,
  position int NOT NULL, media_url text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.user_posting_settings (
  user_id uuid PRIMARY KEY,
  caption_start_enabled boolean NOT NULL DEFAULT false,
  caption_start_text text,
  global_first_comment_enabled boolean NOT NULL DEFAULT false,
  global_first_comment_text text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now());

-- Pre-355 helper the old body depends on (verbatim semantics).
CREATE OR REPLACE FUNCTION public.workspace_has_active_period(
  p_workspace_id uuid, p_at timestamptz DEFAULT now())
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT COALESCE(EXISTS (
    SELECT 1 FROM public.workspaces w
    JOIN public.users u ON u.id = w.owner_id
    WHERE w.id = p_workspace_id AND u.role = 'admin'
  ) OR EXISTS (
    SELECT 1 FROM public.workspaces w
    JOIN public.subscription_periods p ON p.user_id = w.owner_id
    WHERE w.id = p_workspace_id AND p.superseded_at IS NULL
      AND p.starts_at <= p_at AND p.ends_at > p_at
  ), false);
$$;

-- Stubs for the wrapper's callees (real settle proven in spec 354 rig).
CREATE OR REPLACE FUNCTION public.settle_queue_item_outcome(
  p_queue_item_id uuid, p_workspace_id uuid, p_destination_id uuid,
  p_outcome_status text, p_external_post_id text DEFAULT NULL,
  p_external_comment_id text DEFAULT NULL, p_retry_count int DEFAULT 0,
  p_retry_delay_seconds int DEFAULT 300, p_error_code text DEFAULT NULL,
  p_error_subcode text DEFAULT NULL, p_error_message text DEFAULT NULL,
  p_comment_warning text DEFAULT NULL,
  p_target_destination_status text DEFAULT NULL,
  p_target_account_status text DEFAULT NULL,
  p_rate_usage_pct smallint DEFAULT NULL, p_detail jsonb DEFAULT NULL)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_rows int;
BEGIN
  UPDATE public.queue_items
     SET status = CASE WHEN p_outcome_status = 'published'
                       THEN 'published' ELSE 'queued' END,
         external_post_id = COALESCE(p_external_post_id, external_post_id),
         publish_attempt_id = NULL, publish_attempt_started_at = NULL
   WHERE id = p_queue_item_id AND status = 'publishing';
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN CASE WHEN v_rows = 0 THEN 'already_settled' ELSE 'settled' END;
END $$;
CREATE OR REPLACE FUNCTION public.refresh_destination_unmatched_flag(
  p_destination_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.destinations
             WHERE id = p_destination_id
               AND metadata->>'fail_refresh' = 'true') THEN
    RAISE EXCEPTION 'refresh exploded';
  END IF;
END $$;
CREATE OR REPLACE FUNCTION public.apply_destination_fb_status_marker(
  p_destination_id uuid, p_marker text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.destinations
             WHERE id = p_destination_id
               AND metadata->>'fail_marker' = 'true') THEN
    RAISE EXCEPTION 'marker exploded';
  END IF;
  UPDATE public.destinations
     SET metadata = CASE WHEN p_marker IS NULL
                         THEN metadata - 'fb_status'
                         ELSE metadata || jsonb_build_object('fb_status', p_marker)
                    END
   WHERE id = p_destination_id;
END $$;
SQL
}

note "negative control: no migration, no new functions"
seed_fixture rig_neg
assert_eq "load_publish_context absent pre-migration" \
  "$(scalar rig_neg "SELECT count(*) FROM pg_proc WHERE proname='load_publish_context'")" "0"
assert_eq "settle_publish_outcome absent pre-migration" \
  "$(scalar rig_neg "SELECT count(*) FROM pg_proc WHERE proname='settle_publish_outcome'")" "0"

note "apply migration (twice: idempotent) + old body for parity"
seed_fixture rig
psql_nb rig -f "$BASE/can_publish_old.sql" >/dev/null
psql_nb rig -f "$BASE/migration.sql" >/dev/null
psql_nb rig -f "$BASE/migration.sql" >/dev/null
echo "  ok: migration applies twice"
assert_eq "registered index exists" \
  "$(scalar rig "SELECT count(*) FROM pg_indexes WHERE indexname='idx_subscription_usage_publish_gate_registered'")" "1"
assert_eq "count index exists" \
  "$(scalar rig "SELECT count(*) FROM pg_indexes WHERE indexname='idx_subscription_usage_publish_gate_count'")" "1"

note "seed parity owners"
psql_nb rig <<'SQL' >/dev/null
-- A: admin, no period. B: cap 2. C: cap 3 (under). D: cap 1 (over).
-- E: expired. F: cap 1, other-owner disconnected link. G: other owner.
INSERT INTO public.users (id, role) VALUES
  ('a0000000-0000-4000-8000-00000000000a','admin'),
  ('b0000000-0000-4000-8000-00000000000b','user'),
  ('c0000000-0000-4000-8000-00000000000c','user'),
  ('d0000000-0000-4000-8000-00000000000d','user'),
  ('e0000000-0000-4000-8000-00000000000e','user'),
  ('f0000000-0000-4000-8000-00000000000f','user'),
  ('90000000-0000-4000-8000-000000000009','user');
INSERT INTO public.workspaces (id, owner_id) VALUES
  ('a1111111-1111-4111-8111-111111111111','a0000000-0000-4000-8000-00000000000a'),
  ('b1111111-1111-4111-8111-111111111111','b0000000-0000-4000-8000-00000000000b'),
  ('c1111111-1111-4111-8111-111111111111','c0000000-0000-4000-8000-00000000000c'),
  ('d1111111-1111-4111-8111-111111111111','d0000000-0000-4000-8000-00000000000d'),
  ('e1111111-1111-4111-8111-111111111111','e0000000-0000-4000-8000-00000000000e'),
  ('f1111111-1111-4111-8111-111111111111','f0000000-0000-4000-8000-00000000000f'),
  ('91111111-1111-4111-8111-111111111111','90000000-0000-4000-8000-000000000009');
INSERT INTO public.subscription_periods (user_id, starts_at, ends_at, facebook_count) VALUES
  ('b0000000-0000-4000-8000-00000000000b', now()-interval '1 day', now()+interval '30 days', 2),
  ('c0000000-0000-4000-8000-00000000000c', now()-interval '1 day', now()+interval '30 days', 3),
  ('d0000000-0000-4000-8000-00000000000d', now()-interval '1 day', now()+interval '30 days', 1),
  ('e0000000-0000-4000-8000-00000000000e', now()-interval '40 days', now()-interval '1 day', 10),
  ('f0000000-0000-4000-8000-00000000000f', now()-interval '1 day', now()+interval '30 days', 1);
-- Disconnected destination under B (excluded from B count, still registered)
INSERT INTO public.destinations (id, workspace_id, platform, status) VALUES
  ('b2222222-2222-4222-8222-222222222222','b1111111-1111-4111-8111-111111111111','facebook','disconnected'),
  ('92222222-2222-4222-8222-222222222222','91111111-1111-4111-8111-111111111111','facebook','disconnected'),
  ('f2222222-2222-4222-8222-222222222222','f1111111-1111-4111-8111-111111111111','instagram','disconnected');
-- B usage: page1 countable, page2 disconnected-linked (excluded),
-- page3 publish-now (excluded), page4 orphan (countable) => count 2 = cap.
-- Plus a myspace registration for the unknown-platform case.
INSERT INTO public.subscription_usage (user_id, platform, destination_key, section, feature, destination_id) VALUES
  ('b0000000-0000-4000-8000-00000000000b','facebook','page1','schedule','schedule',NULL),
  ('b0000000-0000-4000-8000-00000000000b','facebook','page2','schedule','schedule','b2222222-2222-4222-8222-222222222222'),
  ('b0000000-0000-4000-8000-00000000000b','facebook','page3','schedule','publish-now',NULL),
  ('b0000000-0000-4000-8000-00000000000b','facebook','page4','adu','adu',NULL),
  ('b0000000-0000-4000-8000-00000000000b','myspace','page9','schedule','schedule',NULL),
  ('c0000000-0000-4000-8000-00000000000c','facebook','page1','schedule','schedule',NULL),
  ('c0000000-0000-4000-8000-00000000000c','facebook','page4','adu','adu',NULL),
  ('d0000000-0000-4000-8000-00000000000d','facebook','page1','schedule','schedule',NULL),
  ('d0000000-0000-4000-8000-00000000000d','facebook','page2','schedule','schedule',NULL),
  ('e0000000-0000-4000-8000-00000000000e','facebook','page1','schedule','schedule',NULL),
  -- F: usage linked to G's disconnected destination (counts: other owner)
  -- and to F's instagram disconnected destination (counts: platform mismatch)
  ('f0000000-0000-4000-8000-00000000000f','facebook','page1','schedule','schedule','92222222-2222-4222-8222-222222222222'),
  ('f0000000-0000-4000-8000-00000000000f','facebook','page2','schedule','schedule','f2222222-2222-4222-8222-222222222222');
SQL

note "can_publish_for parity matrix (old vs new, exact expected)"
psql_nb rig <<'SQL'
DO $$
DECLARE
  cases CONSTANT text[][] := ARRAY[
    -- label, workspace, platform, key, section, expected
    ['admin no period','a1111111-1111-4111-8111-111111111111','facebook','anything',NULL,'true'],
    ['registered section match','b1111111-1111-4111-8111-111111111111','facebook','page1','schedule','true'],
    ['registered no section filter','b1111111-1111-4111-8111-111111111111','facebook','page1',NULL,'true'],
    ['registered section mismatch at cap','b1111111-1111-4111-8111-111111111111','facebook','page1','adu','false'],
    ['disconnected copy still registered','b1111111-1111-4111-8111-111111111111','facebook','page2','schedule','true'],
    ['publish-now only not registered at cap','b1111111-1111-4111-8111-111111111111','facebook','page3','schedule','false'],
    ['unregistered at cap','b1111111-1111-4111-8111-111111111111','facebook','newpage','schedule','false'],
    ['unregistered under cap','c1111111-1111-4111-8111-111111111111','facebook','newpage','schedule','true'],
    ['unregistered over cap','d1111111-1111-4111-8111-111111111111','facebook','newpage','schedule','false'],
    ['registered over cap','d1111111-1111-4111-8111-111111111111','facebook','page1','schedule','true'],
    ['expired registered','e1111111-1111-4111-8111-111111111111','facebook','page1','schedule','false'],
    ['expired unregistered','e1111111-1111-4111-8111-111111111111','facebook','newpage','schedule','false'],
    ['unknown platform registered','b1111111-1111-4111-8111-111111111111','myspace','page9','schedule','true'],
    ['unknown platform unregistered','b1111111-1111-4111-8111-111111111111','myspace','nope','schedule','false'],
    ['other-owner + mismatched links count','f1111111-1111-4111-8111-111111111111','facebook','newpage','schedule','false'],
    ['missing workspace','00000000-0000-4000-8000-000000000099','facebook','page1','schedule','false']
  ];
  c text[]; old_v boolean; new_v boolean;
BEGIN
  FOREACH c SLICE 1 IN ARRAY cases LOOP
    old_v := public.can_publish_for_old(c[2]::uuid, c[3], c[4], now(), c[5]);
    new_v := public.can_publish_for(c[2]::uuid, c[3], c[4], now(), c[5]);
    IF old_v IS DISTINCT FROM new_v THEN
      RAISE EXCEPTION 'PARITY FAIL %: old=% new=%', c[1], old_v, new_v;
    END IF;
    IF new_v IS DISTINCT FROM c[6]::boolean THEN
      RAISE EXCEPTION 'EXPECTED FAIL %: got % want %', c[1], new_v, c[6];
    END IF;
    RAISE NOTICE 'ok: % = %', c[1], new_v;
  END LOOP;
END $$;
SQL
echo "  ok: parity matrix passed"

note "large owner: 200k usage rows, old vs new timing"
psql_nb rig <<'SQL' >/dev/null
INSERT INTO public.users (id, role) VALUES ('10000000-0000-4000-8000-000000000001','user');
INSERT INTO public.workspaces (id, owner_id)
  VALUES ('11111111-1111-4111-8111-111111111111','10000000-0000-4000-8000-000000000001');
INSERT INTO public.subscription_periods (user_id, starts_at, ends_at, facebook_count)
  VALUES ('10000000-0000-4000-8000-000000000001', now()-interval '1 day', now()+interval '30 days', 10);
INSERT INTO public.subscription_usage (user_id, platform, destination_key, section, feature)
  SELECT '10000000-0000-4000-8000-000000000001','facebook','page_'||g,'schedule','schedule'
  FROM generate_series(1,200000) g;
ANALYZE public.subscription_usage;
SQL
# psql NOTICE goes to stderr; capture via a temp run instead.
time_case() { # label, fn, key -> echoes "<ms> <answer>"
  psql_nb rig -c "
    DO \$\$ DECLARE t0 timestamptz; i int; v boolean;
    BEGIN
      FOR i IN 1..5 LOOP
        v := public.$2('11111111-1111-4111-8111-111111111111','facebook','$3',now(),'schedule');
      END LOOP;
      t0 := clock_timestamp();
      FOR i IN 1..100 LOOP
        v := public.$2('11111111-1111-4111-8111-111111111111','facebook','$3',now(),'schedule');
      END LOOP;
      RAISE NOTICE 'TIMING ms=% answer=%',
        round(extract(epoch FROM clock_timestamp()-t0)*1000), v;
    END \$\$;" 2>&1 | sed -n 's/.*TIMING ms=\([0-9]*\) answer=\([a-z]*\).*/\1 \2/p'
}
read -r old_reg_ms old_reg_ans <<< "$(time_case x can_publish_for_old page_123456)"
read -r new_reg_ms new_reg_ans <<< "$(time_case x can_publish_for page_123456)"
read -r old_unreg_ms old_unreg_ans <<< "$(time_case x can_publish_for_old brand_new_page)"
read -r new_unreg_ms new_unreg_ans <<< "$(time_case x can_publish_for brand_new_page)"
echo "  registered (100 calls): old=${old_reg_ms}ms (${old_reg_ans}) new=${new_reg_ms}ms (${new_reg_ans})"
echo "  unregistered over cap (100 calls): old=${old_unreg_ms}ms (${old_unreg_ans}) new=${new_unreg_ms}ms (${new_unreg_ans})"
assert_eq "registered answer parity" "$new_reg_ans" "$old_reg_ans"
assert_eq "unregistered answer parity" "$new_unreg_ans" "$old_unreg_ans"
[ "$new_reg_ms" -lt "$old_reg_ms" ] || fail "registered new (${new_reg_ms}ms) not faster than old (${old_reg_ms}ms)"
[ "$new_unreg_ms" -lt "$old_unreg_ms" ] || fail "unregistered new (${new_unreg_ms}ms) not faster than old (${old_unreg_ms}ms)"
echo "  ok: new faster on both large-owner shapes"

note "load_publish_context envelope"
psql_nb rig <<'SQL' >/dev/null
INSERT INTO public.social_accounts (id, workspace_id)
  VALUES ('33333333-3333-4333-8333-333333333333','b1111111-1111-4111-8111-111111111111');
INSERT INTO public.destinations (id, workspace_id, account_id, platform, status)
  VALUES ('22222222-2222-4222-8222-222222222222','b1111111-1111-4111-8111-111111111111',
          '33333333-3333-4333-8333-333333333333','facebook','active');
INSERT INTO public.user_posting_settings
  (user_id, caption_start_enabled, caption_start_text)
  VALUES ('b0000000-0000-4000-8000-00000000000b', true, 'Watch:');
INSERT INTO public.queue_items (id, workspace_id, destination_id, kind, platform_format)
  VALUES ('e0000000-0000-4000-8000-000000000001','b1111111-1111-4111-8111-111111111111',
          '22222222-2222-4222-8222-222222222222','carousel','carousel'),
         ('e0000000-0000-4000-8000-000000000002','b1111111-1111-4111-8111-111111111111',
          '22222222-2222-4222-8222-222222222222','image','image');
UPDATE public.queue_items SET external_post_id='fb_done'
  WHERE id='e0000000-0000-4000-8000-000000000002';
INSERT INTO public.queue_item_media (queue_item_id, position, media_url) VALUES
  ('e0000000-0000-4000-8000-000000000001',2,'https://m/2.jpg'),
  ('e0000000-0000-4000-8000-000000000001',0,'https://m/0.jpg'),
  ('e0000000-0000-4000-8000-000000000001',1,'https://m/1.jpg');
SQL
ctx() { scalar rig "SELECT public.load_publish_context('$1') $2"; }
assert_eq "context item id" \
  "$(ctx e0000000-0000-4000-8000-000000000001 "->'item'->>'id'")" \
  "e0000000-0000-4000-8000-000000000001"
assert_eq "context destination id" \
  "$(ctx e0000000-0000-4000-8000-000000000001 "->'destination'->>'id'")" \
  "22222222-2222-4222-8222-222222222222"
assert_eq "context account id" \
  "$(ctx e0000000-0000-4000-8000-000000000001 "->'account'->>'id'")" \
  "33333333-3333-4333-8333-333333333333"
assert_eq "context media ordered" \
  "$(scalar rig "SELECT string_agg(m->>'position',',' ORDER BY ord) FROM jsonb_array_elements(public.load_publish_context('e0000000-0000-4000-8000-000000000001')->'carousel_media') WITH ORDINALITY AS t(m,ord)")" \
  "0,1,2"
assert_eq "context settings caption start" \
  "$(ctx e0000000-0000-4000-8000-000000000001 "->'posting_defaults'->>'caption_start_text'")" \
  "Watch:"
assert_eq "external-id item fetches no destination" \
  "$(ctx e0000000-0000-4000-8000-000000000002 "->>'destination'")" ""
assert_eq "missing item is null" \
  "$(ctx e0000000-0000-4000-8000-000000000099 "->>'item'")" ""
# Defaults read failure: rename the settings table away.
psql_nb rig -c "ALTER TABLE public.user_posting_settings RENAME TO user_posting_settings_hidden" >/dev/null
assert_eq "defaults failure returned, not thrown" \
  "$(scalar rig "SELECT public.load_publish_context('e0000000-0000-4000-8000-000000000001')->>'posting_defaults_error' IS NOT NULL")" "t"
psql_nb rig -c "ALTER TABLE public.user_posting_settings_hidden RENAME TO user_posting_settings" >/dev/null
# Owner missing: destination workspace with no owner.
psql_nb rig <<'SQL' >/dev/null
INSERT INTO public.workspaces (id, owner_id)
  VALUES ('c2222222-2222-4222-8222-222222222222', NULL);
UPDATE public.destinations SET workspace_id='c2222222-2222-4222-8222-222222222222'
  WHERE id='22222222-2222-4222-8222-222222222222';
SQL
assert_eq "owner missing flagged" \
  "$(ctx e0000000-0000-4000-8000-000000000001 "->>'posting_defaults_owner_missing'")" "true"
psql_nb rig -c "UPDATE public.destinations SET workspace_id='b1111111-1111-4111-8111-111111111111' WHERE id='22222222-2222-4222-8222-222222222222'" >/dev/null

note "settle_publish_outcome wrapper"
psql_nb rig -c "UPDATE public.queue_items SET publish_attempt_id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', publish_attempt_started_at=now() WHERE id='e0000000-0000-4000-8000-000000000001'" >/dev/null
assert_eq "wrapper settle result" \
  "$(scalar rig "SELECT public.settle_publish_outcome('e0000000-0000-4000-8000-000000000001','b1111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222','published','fb_1',NULL,0,300,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,true,'missing_permission')->>'result'")" \
  "settled"
assert_eq "marker applied" \
  "$(scalar rig "SELECT metadata->>'fb_status' FROM public.destinations WHERE id='22222222-2222-4222-8222-222222222222'")" \
  "missing_permission"
assert_eq "attempt marker cleared" \
  "$(scalar rig "SELECT publish_attempt_id IS NULL FROM public.queue_items WHERE id='e0000000-0000-4000-8000-000000000001'")" "t"
# Refresh + marker failures return in the envelope; settle still lands.
psql_nb rig <<'SQL' >/dev/null
UPDATE public.destinations
   SET metadata = metadata || '{"fail_refresh":true,"fail_marker":true}'::jsonb
 WHERE id='22222222-2222-4222-8222-222222222222';
INSERT INTO public.queue_items (id, workspace_id, destination_id, kind)
  VALUES ('e0000000-0000-4000-8000-000000000003','b1111111-1111-4111-8111-111111111111',
          '22222222-2222-4222-8222-222222222222','image');
SQL
assert_eq "refresh failure in envelope" \
  "$(scalar rig "SELECT public.settle_publish_outcome('e0000000-0000-4000-8000-000000000003','b1111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222','published','fb_3',NULL,0,300,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,true,NULL)->>'refresh_error'")" \
  "refreshexploded"
assert_eq "settle landed despite follower failures" \
  "$(scalar rig "SELECT status FROM public.queue_items WHERE id='e0000000-0000-4000-8000-000000000003'")" \
  "published"
psql_nb rig -c "UPDATE public.destinations SET metadata = metadata - 'fail_refresh' - 'fail_marker' WHERE id='22222222-2222-4222-8222-222222222222'" >/dev/null
# Marker clear (apply=true, marker NULL) on an already-settled item.
assert_eq "already-settled wrapper result" \
  "$(scalar rig "SELECT public.settle_publish_outcome('e0000000-0000-4000-8000-000000000003','b1111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222','published','fb_3',NULL,0,300,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,true,NULL)->>'result'")" \
  "already_settled"
assert_eq "marker cleared" \
  "$(scalar rig "SELECT COALESCE(metadata->>'fb_status','cleared') FROM public.destinations WHERE id='22222222-2222-4222-8222-222222222222'")" \
  "cleared"

note "grants: service_role only"
for sig in "public.load_publish_context(uuid)" \
           "public.settle_publish_outcome(uuid,uuid,uuid,text,text,text,int,int,text,text,text,text,text,text,smallint,jsonb,boolean,text)" \
           "public.can_publish_for(uuid,text,text,timestamptz,text)"; do
  assert_eq "service_role can execute $sig" \
    "$(scalar rig "SELECT has_function_privilege('service_role','$sig','EXECUTE')")" "t"
  assert_eq "anon cannot execute $sig" \
    "$(scalar rig "SELECT has_function_privilege('anon','$sig','EXECUTE')")" "f"
done

echo "ALL SPEC 355 MIGRATION CHECKS PASSED"
