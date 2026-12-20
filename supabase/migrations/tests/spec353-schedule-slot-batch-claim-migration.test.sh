#!/usr/bin/env bash
# Scratch verification for spec 353 (Schedule slot batch claim):
#   supabase/migrations/20261220130000_spec353_schedule_slot_batch_claim.sql
#
# What this proves, on a throwaway PostgreSQL cluster (pgserver
# binaries, run as `nobody` — postgres refuses root) seeded with the
# CURRENT per-slot claim + list definitions extracted verbatim from
# the repo migrations (claim_posting_slot_item from
# 20261121135516, list_active_facebook_posting_slots from
# 20261113060000) and a can_publish_for stub (entitled unless the
# workspace is the denied fixture id — the real entitlement logic
# is unchanged by this spec and covered elsewhere). Nothing
# touches the live DB.
#
#   Run A — semantics parity on small fixtures: format fitting,
#     publish-now exclusion, empty-queue slot does not consume the
#     limit or block a later claimable slot, not-entitled /
#     inactive / disconnected / inactive-account / inactive-slot /
#     wrong-section / outside-window / future slots claim nothing,
#     already-claimed claims nothing on retry, invalid timezone
#     falls back to UTC, elapsed rate-limited flips and claims,
#     fresh rate-limited does not, page-timezone occurrence +
#     claim date, oldest-occurrence-first under a limit of 1.
#   Run B — scale shape for the 1M/day requirement (~700/min):
#     10,000 destinations x 5 slots = 50,000 slots, one due slot
#     per destination inside the 30-minute window (15 minutes old
#     — outside the old 5-minute window). Batch rounds of 1,000
#     drain all 10,000 due in 10 calls (one tick's ceiling), every
#     claim distinct, one claim row per slot, due_slot_count =
#     10,000, per-round time measured and bounded.
#   Run C — concurrency: two simultaneous batch calls over the same
#     200 due slots produce disjoint claimed sets whose union is
#     all 200, with exactly 200 claim rows — no double-claim.
#   Run D — negative control: without the migration the batch
#     function does not exist, and the old list shape truncates:
#     the list returns 10,000 rows while a 1,000-row cap (PostgREST
#     max_rows) exposes only a subset of destinations. If either
#     fails to reproduce, this rig cannot catch the bug.
#   Run E — idempotency + grants: re-applying the migration
#     succeeds; security definer, service_role only.
#
# Usage: bash supabase/migrations/tests/spec353-schedule-slot-batch-claim-migration.test.sh
# Exits 0 only if every assertion passes. The scratch cluster lives
# in ~/workspace/tmpdir/pg353; re-running rebuilds it from scratch.
set -euo pipefail

BIN=/home/hatch/pgvenv/lib/python3.12/site-packages/pgserver/pginstall/bin
BASE=/home/hatch/workspace/tmpdir/pg353
SOCK="$BASE/sock"
PORT=54353
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
MIGRATION="$ROOT/supabase/migrations/20261220130000_spec353_schedule_slot_batch_claim.sql"
CLAIM_SRC="$ROOT/supabase/migrations/20261121135516_rate_limit_recovery_empty_queue.sql"
LIST_SRC="$ROOT/supabase/migrations/20261113060000_claim_rpc_section.sql"

DENIED_WS=99999999-9999-4999-8999-999999999999
NOW='2026-12-20T10:30:00Z'

fail() { echo "FAIL: $*" >&2; exit 1; }
note() { echo "== $*"; }
psql_nb() { # db, then psql args
  local db="$1"; shift
  runuser -u nobody -- env HOME="$BASE/home" "$BIN/psql" -h "$SOCK" -p "$PORT" -U postgres -d "$db" -v ON_ERROR_STOP=1 -q -t -A "$@"
}
assert_eq() { # label, got, want
  if [ "$2" != "$3" ]; then fail "$1: got [$2], want [$3]"; fi
  echo "  ok: $1 = $2"
}
scalar() { psql_nb "$1" -c "$2" | tr -d ' \r'; }

# --- cluster ----------------------------------------------------------------
note "rebuilding scratch cluster in $BASE"
[ -x "$BIN/initdb" ] || fail "no pgserver binaries at $BIN"
chmod o+x /home/hatch 2>/dev/null || true
rm -rf "$BASE"
mkdir -p "$BASE/data" "$BASE/sock" "$BASE/home"
chown -R nobody:nogroup "$BASE"
cp "$MIGRATION" "$BASE/migration.sql"
# Extract the current per-slot claim + list definitions verbatim.
sed -n '/^CREATE OR REPLACE FUNCTION public.claim_posting_slot_item/,/^REVOKE EXECUTE ON FUNCTION public.claim_posting_slot_item/p' \
  "$CLAIM_SRC" | sed '$d' > "$BASE/claim_fn.sql"
sed -n '/^CREATE OR REPLACE FUNCTION public.list_active_facebook_posting_slots/,/^\$function\$;/p' \
  "$LIST_SRC" > "$BASE/list_fn.sql"
grep -q "claim_posting_slot_item" "$BASE/claim_fn.sql" || fail "claim fn extraction empty"
grep -q "list_active_facebook_posting_slots" "$BASE/list_fn.sql" || fail "list fn extraction empty"
chown nobody:nogroup "$BASE"/*.sql
runuser -u nobody -- env HOME="$BASE/home" "$BIN/initdb" -D "$BASE/data" --auth=trust --encoding=utf8 -U postgres >/dev/null
runuser -u nobody -- env HOME="$BASE/home" "$BIN/pg_ctl" -D "$BASE/data" \
  -o "-k $SOCK -p $PORT -c listen_addresses=''" -l "$BASE/pg.log" start >/dev/null
sleep 2
trap 'runuser -u nobody -- env HOME="$BASE/home" "$BIN/pg_ctl" -D "$BASE/data" -m fast stop >/dev/null 2>&1 || true' EXIT

# --- fixture ----------------------------------------------------------------
seed_fixture() { # $1 = db name
  local db="$1"
  psql_nb postgres -c "DROP DATABASE IF EXISTS $db" >/dev/null
  psql_nb postgres -c "CREATE DATABASE $db" >/dev/null
  psql_nb "$db" <<SQL >/dev/null
DO \$\$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon NOLOGIN; END IF; END \$\$;
DO \$\$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF; END \$\$;
DO \$\$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF; END \$\$;
CREATE TABLE public.social_accounts (id uuid PRIMARY KEY, status text NOT NULL DEFAULT 'active');
CREATE TABLE public.destinations (
  id uuid PRIMARY KEY, platform text NOT NULL DEFAULT 'facebook',
  status text NOT NULL DEFAULT 'active', section text NOT NULL DEFAULT 'schedule',
  timezone varchar(50) NOT NULL DEFAULT 'UTC', workspace_id uuid,
  external_destination_id text, account_id uuid,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.posting_slots (
  id uuid PRIMARY KEY, destination_id uuid NOT NULL,
  time_of_day time NOT NULL, kind text[] NOT NULL DEFAULT '{image}',
  is_active boolean NOT NULL DEFAULT true
);
CREATE TABLE public.queue_items (
  id uuid PRIMARY KEY, destination_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'queued', kind varchar NOT NULL DEFAULT 'image',
  platform_format varchar, publish_now_requested_at timestamptz,
  scheduled_time timestamptz, queue_seq bigint,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.posting_slot_claims (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  destination_id uuid NOT NULL, slot_id uuid NOT NULL,
  claim_date date NOT NULL, queue_item_id uuid NOT NULL,
  claimed_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_posting_slot_claims_destination_slot_date
    UNIQUE (destination_id, slot_id, claim_date)
);
-- Production indexes the claim path relies on (verbatim shapes:
-- idx_queue_items_destination_queue_seq 20261027130000,
-- idx_destinations_platform_status + idx_posting_slots_destination_active
-- 20261122210000). Without them the rig measures seq scans the
-- real database does not do.
CREATE INDEX idx_queue_items_destination_queue_seq
  ON public.queue_items (destination_id, queue_seq) WHERE status = 'queued';
CREATE INDEX idx_destinations_platform_status
  ON public.destinations (platform, status);
CREATE INDEX idx_posting_slots_destination_active
  ON public.posting_slots (destination_id, is_active);
-- Entitlement stub: entitled unless the denied fixture workspace.
CREATE OR REPLACE FUNCTION public.can_publish_for(
  p_workspace_id uuid, p_platform text, p_destination_key text,
  p_now timestamptz, p_section text)
RETURNS boolean LANGUAGE sql STABLE AS \$\$
  SELECT p_workspace_id IS DISTINCT FROM '$DENIED_WS'::uuid
\$\$;
SQL
  psql_nb "$db" -f "$BASE/claim_fn.sql" >/dev/null
  psql_nb "$db" -f "$BASE/list_fn.sql" >/dev/null
}

# Helper: one destination + account + slot + queued items.
# $1 db, $2 dest uuid, $3 slot time, $4 slot kinds, $5 dest status,
# $6 account status, $7 section, $8 timezone, $9 workspace, $10 slot active
seed_dest() {
  psql_nb "$1" <<SQL >/dev/null
INSERT INTO public.social_accounts (id, status)
VALUES ('a${2:1}', '$6') ON CONFLICT (id) DO NOTHING;
INSERT INTO public.destinations
  (id, status, section, timezone, workspace_id, external_destination_id, account_id)
VALUES ('$2', '$5', '$7', '$8', '$9', 'ext-$2', 'a${2:1}');
INSERT INTO public.posting_slots (id, destination_id, time_of_day, kind, is_active)
VALUES ('5${2:1}', '$2', '$3', '$4', ${10});
SQL
}
seed_item() { # db, item uuid, dest uuid, kind, platform_format, seq, publish_now
  psql_nb "$1" -c "INSERT INTO public.queue_items
    (id, destination_id, kind, platform_format, queue_seq, publish_now_requested_at)
    VALUES ('$2', '$3', '$4', '$5', $6, $7)" >/dev/null
}
batch() { # db, limit -> claimed ids, one per line
  psql_nb "$1" -c "SELECT id FROM public.claim_due_posting_slot_items(
    '$NOW'::timestamptz, 30, 'schedule', $2) ORDER BY id"
}
WS=11111111-1111-4111-8111-111111111111

# --- Run A: semantics parity --------------------------------------------------
note "Run A: semantics parity"
seed_fixture rig_a
psql_nb rig_a -f "$BASE/migration.sql" >/dev/null

# A1 format fitting: slot allows image only; reel is first in queue.
D=d0000000-0000-4000-8000-000000000001
seed_dest rig_a $D 10:15 '{image}' active active schedule UTC $WS true
seed_item rig_a e0000000-0000-4000-8000-000000000011 $D video reel 1 NULL
seed_item rig_a e0000000-0000-4000-8000-000000000012 $D image image 2 NULL
# A2 publish-now exclusion: marked item first, unmarked second.
D=d0000000-0000-4000-8000-000000000002
seed_dest rig_a $D 10:15 '{image}' active active schedule UTC $WS true
seed_item rig_a e0000000-0000-4000-8000-000000000021 $D image image 1 "'$NOW'"
seed_item rig_a e0000000-0000-4000-8000-000000000022 $D image image 2 NULL
# A3 empty-queue oldest due must not consume limit=1 (checked in A-order below).
D=d0000000-0000-4000-8000-000000000003
seed_dest rig_a $D 10:05 '{image}' active active schedule UTC $WS true
# A4 claimable, later occurrence than A3, earlier than the 10:15 group.
D=d0000000-0000-4000-8000-000000000004
seed_dest rig_a $D 10:10 '{image}' active active schedule UTC $WS true
seed_item rig_a e0000000-0000-4000-8000-000000000041 $D image image 1 NULL
# A5 not entitled.
D=d0000000-0000-4000-8000-000000000005
seed_dest rig_a $D 10:15 '{image}' active active schedule UTC $DENIED_WS true
seed_item rig_a e0000000-0000-4000-8000-000000000051 $D image image 1 NULL
# A6..A11 excluded shapes, each with a queued item.
seed_dest rig_a d0000000-0000-4000-8000-000000000006 10:15 '{image}' disconnected active schedule UTC $WS true
seed_item rig_a e0000000-0000-4000-8000-000000000061 d0000000-0000-4000-8000-000000000006 image image 1 NULL
seed_dest rig_a d0000000-0000-4000-8000-000000000007 10:15 '{image}' active expired schedule UTC $WS true
seed_item rig_a e0000000-0000-4000-8000-000000000071 d0000000-0000-4000-8000-000000000007 image image 1 NULL
seed_dest rig_a d0000000-0000-4000-8000-000000000008 10:15 '{image}' active active adu UTC $WS true
seed_item rig_a e0000000-0000-4000-8000-000000000081 d0000000-0000-4000-8000-000000000008 image image 1 NULL
seed_dest rig_a d0000000-0000-4000-8000-000000000009 09:59 '{image}' active active schedule UTC $WS true
seed_item rig_a e0000000-0000-4000-8000-000000000091 d0000000-0000-4000-8000-000000000009 image image 1 NULL
seed_dest rig_a d0000000-0000-4000-8000-000000000010 10:45 '{image}' active active schedule UTC $WS true
seed_item rig_a e0000000-0000-4000-8000-000000000101 d0000000-0000-4000-8000-000000000010 image image 1 NULL
seed_dest rig_a d0000000-0000-4000-8000-000000000011 10:15 '{image}' active active schedule UTC $WS false
seed_item rig_a e0000000-0000-4000-8000-000000000111 d0000000-0000-4000-8000-000000000011 image image 1 NULL
# A12 invalid timezone: due scan must not error the batch; the
# per-slot claim raises on the bad zone, is isolated + warned, and
# claims nothing (parity with the old tick).
D=d0000000-0000-4000-8000-000000000012
seed_dest rig_a $D 10:15 '{image}' active active schedule Not/AZone $WS true
seed_item rig_a e0000000-0000-4000-8000-000000000121 $D image image 1 NULL
# A13 elapsed rate-limited (4 days) flips and claims.
D=d0000000-0000-4000-8000-000000000013
seed_dest rig_a $D 10:15 '{image}' rate_limited active schedule UTC $WS true
psql_nb rig_a -c "UPDATE public.destinations
  SET metadata = jsonb_build_object('rate_limited_at', (now() - interval '4 days')::text)
  WHERE id = '$D'" >/dev/null
seed_item rig_a e0000000-0000-4000-8000-000000000131 $D image image 1 NULL
# A14 fresh rate-limited (1 day) claims nothing.
D=d0000000-0000-4000-8000-000000000014
seed_dest rig_a $D 10:15 '{image}' rate_limited active schedule UTC $WS true
psql_nb rig_a -c "UPDATE public.destinations
  SET metadata = jsonb_build_object('rate_limited_at', (now() - interval '1 day')::text)
  WHERE id = '$D'" >/dev/null
seed_item rig_a e0000000-0000-4000-8000-000000000141 $D image image 1 NULL
# A15 page timezone: 10:30Z = 15:30 PKT; slot 15:15 PKT is due.
D=d0000000-0000-4000-8000-000000000015
seed_dest rig_a $D 15:15 '{image}' active active schedule Asia/Karachi $WS true
seed_item rig_a e0000000-0000-4000-8000-000000000151 $D image image 1 NULL

# Limit=1 first: oldest occurrence is A3 (10:05, empty queue); the
# claimable A4 (10:10) must still claim — unclaimable slots do not
# consume the limit. (A1/A2/A5... at 10:15 sit between them.)
FIRST=$(batch rig_a 1)
assert_eq "limit=1 skips empty-queue oldest, claims next claimable" \
  "$FIRST" "e0000000-0000-4000-8000-000000000041"

GOT=$(batch rig_a 200 | sort)
WANT=$(printf '%s\n' \
  e0000000-0000-4000-8000-000000000012 \
  e0000000-0000-4000-8000-000000000022 \
  e0000000-0000-4000-8000-000000000131 \
  e0000000-0000-4000-8000-000000000151 | sort)
assert_eq "batch claims exactly the claimable set" "$GOT" "$WANT"
assert_eq "retry claims nothing (already claimed)" \
  "$(batch rig_a 200 | wc -l | tr -d ' ')" "0"
assert_eq "claim rows = 5 (A1,A2,A4,A13,A15; invalid-tz A12 claims nothing)" \
  "$(scalar rig_a 'SELECT count(*) FROM public.posting_slot_claims')" "5"
assert_eq "elapsed rate-limited flipped to active" \
  "$(scalar rig_a "SELECT status FROM public.destinations WHERE id='d0000000-0000-4000-8000-000000000013'")" "active"
assert_eq "fresh rate-limited untouched" \
  "$(scalar rig_a "SELECT status FROM public.destinations WHERE id='d0000000-0000-4000-8000-000000000014'")" "rate_limited"
assert_eq "Karachi claim_date is the local date" \
  "$(scalar rig_a "SELECT claim_date FROM public.posting_slot_claims WHERE destination_id='d0000000-0000-4000-8000-000000000015'")" "2026-12-20"
assert_eq "reel ahead of fitting image stays queued" \
  "$(scalar rig_a "SELECT status FROM public.queue_items WHERE id='e0000000-0000-4000-8000-000000000011'")" "queued"
# A16 two due slots on one destination: one claim per call (oldest
# slot first), the second on the next round — distinct items.
D=d0000000-0000-4000-8000-000000000016
seed_dest rig_a $D 10:10 '{image}' active active schedule UTC $WS true
psql_nb rig_a -c "INSERT INTO public.posting_slots (id, destination_id, time_of_day, kind, is_active)
  VALUES ('50000000-0000-4000-8000-000000000116', '$D', '10:20', '{image}', true)" >/dev/null
seed_item rig_a e0000000-0000-4000-8000-000000000161 $D image image 1 NULL
seed_item rig_a e0000000-0000-4000-8000-000000000162 $D image image 2 NULL
assert_eq "multi-slot destination: first round claims oldest slot" \
  "$(batch rig_a 200)" "e0000000-0000-4000-8000-000000000161"
assert_eq "multi-slot destination: second round claims next slot" \
  "$(batch rig_a 200)" "e0000000-0000-4000-8000-000000000162"
assert_eq "multi-slot destination: third round claims nothing" \
  "$(batch rig_a 200 | wc -l | tr -d ' ')" "0"

assert_eq "publish-now item stays queued" \
  "$(scalar rig_a "SELECT status FROM public.queue_items WHERE id='e0000000-0000-4000-8000-000000000021'")" "queued"

# --- Run B: live-scale shape --------------------------------------------------
note "Run B: 10,000 destinations x 5 slots, batch rounds drain all due"
seed_fixture rig_b
psql_nb rig_b -f "$BASE/migration.sql" >/dev/null
psql_nb rig_b <<SQL >/dev/null
INSERT INTO public.social_accounts (id, status)
SELECT ('a0000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, 'active'
FROM generate_series(1, 10000) n;
INSERT INTO public.destinations
  (id, status, section, timezone, workspace_id, external_destination_id, account_id)
SELECT ('d0000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid,
       'active', 'schedule', 'UTC', '$WS', 'ext-' || n,
       ('a0000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid
FROM generate_series(1, 10000) n;
-- 5 slots per destination: one due at 10:15 (15 min before NOW —
-- inside the 30-minute window, outside the old 5), four future.
INSERT INTO public.posting_slots (id, destination_id, time_of_day, kind, is_active)
SELECT ('50000000-0000-4000-8000-' || lpad((n * 10 + k)::text, 12, '0'))::uuid,
       ('d0000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid,
       (ARRAY['10:15','13:00','16:00','19:00','22:00'])[k]::time,
       '{image}', true
FROM generate_series(1, 10000) n, generate_series(1, 5) k;
INSERT INTO public.queue_items (id, destination_id, kind, platform_format, queue_seq)
SELECT ('e0000000-0000-4000-8000-' || lpad((n * 10 + j)::text, 12, '0'))::uuid,
       ('d0000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid,
       'image', 'image', j
FROM generate_series(1, 10000) n, generate_series(1, 1) j;
SQL
TOTAL=0
for round in $(seq 1 10); do
  START=$(date +%s%N)
  ROWS=$(psql_nb rig_b -c "SELECT id || ' ' || due_slot_count
    FROM public.claim_due_posting_slot_items('$NOW'::timestamptz, 30, 'schedule', 1000)")
  END=$(date +%s%N)
  COUNT=$(printf '%s\n' "$ROWS" | grep -c . || true)
  DUE=$(printf '%s\n' "$ROWS" | awk 'NR==1 {print $2}')
  MS=$(( (END - START) / 1000000 ))
  echo "  round $round: claimed=$COUNT due_slot_count=$DUE ${MS}ms"
  [ "$MS" -lt 5000 ] || fail "round $round took ${MS}ms (>= 5000)"
  if [ "$round" = "1" ]; then assert_eq "due_slot_count at first scan" "$DUE" "10000"; fi
  TOTAL=$((TOTAL + COUNT))
done
assert_eq "10 batch rounds claimed every due slot" "$TOTAL" "10000"
assert_eq "claim rows" "$(scalar rig_b 'SELECT count(*) FROM public.posting_slot_claims')" "10000"
assert_eq "distinct destinations claimed" \
  "$(scalar rig_b 'SELECT count(DISTINCT destination_id) FROM public.posting_slot_claims')" "10000"
assert_eq "queue items publishing (one per destination)" \
  "$(scalar rig_b "SELECT count(*) FROM public.queue_items WHERE status='publishing'")" "10000"
assert_eq "11th round claims nothing" "$(batch rig_b 1000 | wc -l | tr -d ' ')" "0"

# --- Run C: concurrency -------------------------------------------------------
note "Run C: two simultaneous batch calls, disjoint claims"
seed_fixture rig_c
psql_nb rig_c -f "$BASE/migration.sql" >/dev/null
psql_nb rig_c <<SQL >/dev/null
INSERT INTO public.social_accounts (id, status)
SELECT ('a0000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, 'active'
FROM generate_series(1, 200) n;
INSERT INTO public.destinations
  (id, status, section, timezone, workspace_id, external_destination_id, account_id)
SELECT ('d0000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid,
       'active', 'schedule', 'UTC', '$WS', 'ext-' || n,
       ('a0000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid
FROM generate_series(1, 200) n;
INSERT INTO public.posting_slots (id, destination_id, time_of_day, kind, is_active)
SELECT ('50000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid,
       ('d0000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid,
       '10:15'::time, '{image}', true
FROM generate_series(1, 200) n;
INSERT INTO public.queue_items (id, destination_id, kind, platform_format, queue_seq)
SELECT ('e0000000-0000-4000-8000-' || lpad((n * 10 + j)::text, 12, '0'))::uuid,
       ('d0000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid,
       'image', 'image', j
FROM generate_series(1, 200) n, generate_series(1, 3) j;
SQL
batch rig_c 200 > "$BASE/conc1.txt" &
P1=$!
batch rig_c 200 > "$BASE/conc2.txt" &
P2=$!
wait $P1 || fail "concurrent batch 1 errored"
wait $P2 || fail "concurrent batch 2 errored"
sort "$BASE/conc1.txt" > "$BASE/conc1.sorted"
sort "$BASE/conc2.txt" > "$BASE/conc2.sorted"
OVERLAP=$(comm -12 "$BASE/conc1.sorted" "$BASE/conc2.sorted" | grep -c . || true)
UNION=$(cat "$BASE/conc1.sorted" "$BASE/conc2.sorted" | sort -u | grep -c . || true)
assert_eq "concurrent claims disjoint" "$OVERLAP" "0"
assert_eq "concurrent union = all 200 due" "$UNION" "200"
assert_eq "claim rows under concurrency" \
  "$(scalar rig_c 'SELECT count(*) FROM public.posting_slot_claims')" "200"
assert_eq "no queue item claimed twice" \
  "$(scalar rig_c 'SELECT count(*) FROM (SELECT queue_item_id FROM public.posting_slot_claims GROUP BY queue_item_id HAVING count(*) > 1) x')" "0"

# --- Run D: negative control --------------------------------------------------
note "Run D: negative control (old shape truncates, batch fn absent)"
seed_fixture rig_d
psql_nb rig_d <<SQL >/dev/null
INSERT INTO public.social_accounts (id, status)
SELECT ('a0000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, 'active'
FROM generate_series(1, 2000) n;
INSERT INTO public.destinations
  (id, status, section, timezone, workspace_id, external_destination_id, account_id)
SELECT ('d0000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid,
       'active', 'schedule', 'UTC', '$WS', 'ext-' || n,
       ('a0000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid
FROM generate_series(1, 2000) n;
INSERT INTO public.posting_slots (id, destination_id, time_of_day, kind, is_active)
SELECT ('50000000-0000-4000-8000-' || lpad((n * 10 + k)::text, 12, '0'))::uuid,
       ('d0000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid,
       (ARRAY['10:15','13:00','16:00','19:00','22:00'])[k]::time,
       '{image}', true
FROM generate_series(1, 2000) n, generate_series(1, 5) k;
SQL
assert_eq "batch function absent before migration" \
  "$(scalar rig_d "SELECT count(*) FROM pg_proc WHERE proname='claim_due_posting_slot_items'")" "0"
assert_eq "old list returns every slot" \
  "$(scalar rig_d "SELECT count(*) FROM public.list_active_facebook_posting_slots('schedule')")" "10000"
CAPPED_DESTS=$(scalar rig_d "SELECT count(DISTINCT destination_id) FROM
  (SELECT * FROM public.list_active_facebook_posting_slots('schedule') LIMIT 1000) capped")
echo "  capped list (1000 rows) exposes $CAPPED_DESTS of 2000 destinations"
[ "$CAPPED_DESTS" -lt 2000 ] || fail "negative control: capped list unexpectedly covers all destinations"
echo "  ok: old shape truncates (bug reproduced)"

# --- Run E: idempotency + grants ----------------------------------------------
note "Run E: re-apply migration, grants"
psql_nb rig_b -f "$BASE/migration.sql" >/dev/null
echo "  ok: migration re-applies"
assert_eq "security definer" \
  "$(scalar rig_b "SELECT prosecdef FROM pg_proc WHERE proname='claim_due_posting_slot_items'")" "t"
assert_eq "anon cannot execute" \
  "$(scalar rig_b "SELECT has_function_privilege('anon', 'public.claim_due_posting_slot_items(timestamptz,int,text,int)', 'EXECUTE')")" "f"
assert_eq "authenticated cannot execute" \
  "$(scalar rig_b "SELECT has_function_privilege('authenticated', 'public.claim_due_posting_slot_items(timestamptz,int,text,int)', 'EXECUTE')")" "f"
assert_eq "service_role can execute" \
  "$(scalar rig_b "SELECT has_function_privilege('service_role', 'public.claim_due_posting_slot_items(timestamptz,int,text,int)', 'EXECUTE')")" "t"

note "ALL SPEC 353 RIG ASSERTIONS PASSED"
