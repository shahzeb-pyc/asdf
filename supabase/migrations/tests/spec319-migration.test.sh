#!/usr/bin/env bash
# Scratch verification for spec 319 §2 (guarded one-time migration):
#   supabase/migrations/20261212010000_spec319_remove_frozen_schedule_queue_items.sql
#
# Live re-count (newdb, 2026-12-12 ~00:35 PKT): 743 queued items on the
# 4 error Schedule destinations (Muhammad Muavia 553, True American
# Facts 123, Alma Arita 65, Inflight Pilot Training 2). Live FK check
# the same day: ZERO publish_logs / posting_slot_claims rows reference
# the 743 queued items (both tables FK-reference queue_items ON
# DELETE CASCADE), while 45 publish_logs rows reference the 6 failed +
# 38 published items on the same destinations.
#
# What this proves, on a throwaway PostgreSQL 17 cluster (pgserver
# binaries, run as `nobody` — postgres refuses root) with the live
# FK shapes. Nothing touches the live DB.
#
#   Run A — the real migration, on a fixture seeded with the LIVE
#     ids and LIVE counts, with one destination flipped to 'active'
#     before the run (a page that recovered between the re-count and
#     the migration):
#       * deletes exactly 741 rows (553 + 123 + 65) — the queued
#         items on the 3 still-error listed destinations;
#       * the recovered page's 2 queued items SURVIVE (the
#         status='error' guard);
#       * a 5th error Schedule destination NOT in the id list keeps
#         its queued items (the id list, not the status, scopes it);
#       * the ADU twin row (same name, different id) keeps its items
#         (name is never the key);
#       * the 6 failed + 38 published items on the 4 destinations
#         survive (only status='queued' is deleted) and their 45
#         publish_logs rows survive;
#       * publish_logs and posting_slot_claims row counts are
#         unchanged (no cascade fires — live shape has zero
#         referencing rows on the doomed items).
#   Run B — idempotency: running the migration a second time deletes
#     0 rows and changes no count.
#   Run C — negative control (the test must catch a missing guard):
#     the same fixture under a MUTANT migration (the real file with
#     the `AND d.status = 'error'` line removed) MUST delete the
#     recovered page's items. If it does not, the harness cannot
#     catch a guard regression and the script exits non-zero.
#
# Usage: bash supabase/migrations/tests/spec319-migration.test.sh
# Exits 0 only if every assertion passes. The scratch cluster lives
# in ~/workspace/tmpdir/pg319 (kept after the run for inspection);
# re-running the script rebuilds it from scratch.
set -euo pipefail

BIN=/home/hatch/pgvenv/lib/python3.12/site-packages/pgserver/pginstall/bin
BASE=/home/hatch/workspace/tmpdir/pg319
SOCK="$BASE/sock"
PORT=54331
MIGRATION="$(cd "$(dirname "$0")/../../.." && pwd)/supabase/migrations/20261212010000_spec319_remove_frozen_schedule_queue_items.sql"

# --- helpers ---------------------------------------------------------------
fail() { echo "FAIL: $*" >&2; exit 1; }
note() { echo "== $*"; }
# psql as nobody (postgres refuses root); -t -A for assertions. No -q:
# the DELETE command tag from -f runs is asserted on below.
psql_nb() { # db, then psql args
  local db="$1"; shift
  runuser -u nobody -- env HOME="$BASE/home" "$BIN/psql" -h "$SOCK" -p "$PORT" -U postgres -d "$db" -v ON_ERROR_STOP=1 -t -A "$@"
}
assert_eq() { # label, got, want
  if [ "$2" != "$3" ]; then fail "$1: got $2, want $3"; fi
  echo "  ok: $1 = $2"
}
assert_contains() { # label, haystack, needle
  case "$2" in *"$3"*) echo "  ok: $1" ;; *) fail "$1: '$3' not in '$2'" ;; esac
}

# --- cluster ----------------------------------------------------------------
note "rebuilding scratch cluster in $BASE"
# postgres runs as `nobody` (it refuses root), so the binary path must
# be traversable by nobody — /home/hatch periodically loses its o+x
# (daemon restarts reset it), so re-assert it here.
chmod o+x /home/hatch 2>/dev/null || true
rm -rf "$BASE"
mkdir -p "$BASE/data" "$BASE/sock" "$BASE/home"
chown -R nobody:nogroup "$BASE"
# Copy the migration into the nobody-owned dir so the -f runs never
# need to read out of the (root-owned, 770) worktree.
cp "$MIGRATION" "$BASE/migration.sql"
chown nobody:nogroup "$BASE/migration.sql"
MIGRATION="$BASE/migration.sql"
runuser -u nobody -- env HOME="$BASE/home" "$BIN/initdb" -D "$BASE/data" --auth=trust --encoding=utf8 -U postgres >/dev/null
runuser -u nobody -- env HOME="$BASE/home" "$BIN/pg_ctl" -D "$BASE/data" \
  -o "-k $SOCK -p $PORT -c listen_addresses=''" -l "$BASE/pg.log" start >/dev/null
sleep 2
trap 'runuser -u nobody -- env HOME="$BASE/home" "$BIN/pg_ctl" -D "$BASE/data" -m fast stop >/dev/null 2>&1 || true' EXIT

# --- fixture (shared by all runs; $1 = db name) ------------------------------
seed_fixture() {
  local db="$1"
  psql_nb postgres -c "DROP DATABASE IF EXISTS $db" >/dev/null
  psql_nb postgres -c "CREATE DATABASE $db" >/dev/null
  psql_nb "$db" <<'SQL'
CREATE TABLE destinations (
  id UUID PRIMARY KEY,
  platform TEXT NOT NULL,
  section TEXT NOT NULL,
  status TEXT NOT NULL,
  name TEXT NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE TABLE queue_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  destination_id UUID NOT NULL REFERENCES destinations(id),
  status TEXT NOT NULL,
  retry_count INT NOT NULL DEFAULT 0
);
CREATE TABLE publish_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  queue_item_id UUID NOT NULL REFERENCES queue_items(id) ON DELETE CASCADE,
  destination_id UUID NOT NULL REFERENCES destinations(id) ON DELETE CASCADE
);
CREATE TABLE posting_slot_claims (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  queue_item_id UUID NOT NULL REFERENCES queue_items(id) ON DELETE CASCADE
);
-- The 4 live error Schedule destinations (exact live ids).
INSERT INTO destinations (id, platform, section, status, name, metadata) VALUES
  ('d831f05a-fe95-4bdd-8110-0f2171f4f694', 'facebook', 'schedule', 'error', 'Muhammad Muavia', '{"fb_status":"checkpoint"}'),
  ('338bdc20-6e49-433e-8447-98882fd0aacd', 'facebook', 'schedule', 'error', 'True American Facts', '{"fb_status":"checkpoint"}'),
  ('a4d546e4-b74e-4b0d-8ac2-bc698d3fc9b6', 'facebook', 'schedule', 'error', 'Alma Arita', '{"fb_status":"missing_page_access"}'),
  ('119b1309-97ab-42dc-b3fb-0cf12fb7d58e', 'facebook', 'schedule', 'error', 'Inflight Pilot Training', '{"fb_status":"checkpoint"}');
-- A 5th error Schedule destination NOT in the migration's id list.
INSERT INTO destinations (id, platform, section, status, name, metadata) VALUES
  ('e0000000-0000-4000-8000-000000000001', 'facebook', 'schedule', 'error', 'Brand New Error', '{"fb_status":"checkpoint"}');
-- The ADU twin of Inflight Pilot Training (same name, different id).
INSERT INTO destinations (id, platform, section, status, name, metadata) VALUES
  ('32e28a2b-d1b8-4899-b67f-1d33686bd11c', 'facebook', 'adu', 'active', 'Inflight Pilot Training', '{}');
-- Queued items in the LIVE counts on the 4 listed destinations.
INSERT INTO queue_items (destination_id, status, retry_count)
  SELECT 'd831f05a-fe95-4bdd-8110-0f2171f4f694', 'queued', 0 FROM generate_series(1, 553);
INSERT INTO queue_items (destination_id, status, retry_count)
  SELECT '338bdc20-6e49-433e-8447-98882fd0aacd', 'queued', 0 FROM generate_series(1, 123);
INSERT INTO queue_items (destination_id, status, retry_count)
  SELECT 'a4d546e4-b74e-4b0d-8ac2-bc698d3fc9b6', 'queued', 0 FROM generate_series(1, 65);
INSERT INTO queue_items (destination_id, status, retry_count)
  SELECT '119b1309-97ab-42dc-b3fb-0cf12fb7d58e', 'queued', 0 FROM generate_series(1, 2);
-- Queued items on the destinations that must keep them.
INSERT INTO queue_items (destination_id, status, retry_count)
  SELECT 'e0000000-0000-4000-8000-000000000001', 'queued', 0 FROM generate_series(1, 4);
INSERT INTO queue_items (destination_id, status, retry_count)
  SELECT '32e28a2b-d1b8-4899-b67f-1d33686bd11c', 'queued', 0 FROM generate_series(1, 3);
-- Non-queued items on the 4 listed destinations (live: 6 failed + 38 published).
INSERT INTO queue_items (destination_id, status, retry_count)
  SELECT 'd831f05a-fe95-4bdd-8110-0f2171f4f694', 'failed', 1 FROM generate_series(1, 6);
INSERT INTO queue_items (destination_id, status, retry_count)
  SELECT 'd831f05a-fe95-4bdd-8110-0f2171f4f694', 'published', 0 FROM generate_series(1, 38);
-- publish_logs on the NON-queued items only (live: 45 rows; zero reference the queued items).
-- 44 items carry 45 logs: one failed item was attempted twice.
INSERT INTO publish_logs (queue_item_id, destination_id)
  SELECT id, destination_id FROM queue_items WHERE status <> 'queued';
INSERT INTO publish_logs (queue_item_id, destination_id)
  SELECT id, destination_id FROM queue_items WHERE status = 'failed' LIMIT 1;
-- posting_slot_claims on SURVIVING queued items only (live: zero reference the doomed items).
INSERT INTO posting_slot_claims (queue_item_id)
  SELECT id FROM queue_items WHERE destination_id = '119b1309-97ab-42dc-b3fb-0cf12fb7d58e' AND status = 'queued' LIMIT 1;
INSERT INTO posting_slot_claims (queue_item_id)
  SELECT id FROM queue_items WHERE destination_id = 'e0000000-0000-4000-8000-000000000001' AND status = 'queued' LIMIT 1;
SQL
}

counts() { # db -> "queued_listed_error queued_recovered queued_fifth queued_twin nonqueued logs claims total"
  local db="$1"
  psql_nb "$db" -c "
SELECT
  (SELECT count(*) FROM queue_items qi JOIN destinations d ON d.id = qi.destination_id
     WHERE qi.destination_id IN ('d831f05a-fe95-4bdd-8110-0f2171f4f694','338bdc20-6e49-433e-8447-98882fd0aacd','a4d546e4-b74e-4b0d-8ac2-bc698d3fc9b6','119b1309-97ab-42dc-b3fb-0cf12fb7d58e')
       AND qi.status = 'queued' AND d.status = 'error'),
  (SELECT count(*) FROM queue_items WHERE destination_id = '119b1309-97ab-42dc-b3fb-0cf12fb7d58e' AND status = 'queued'),
  (SELECT count(*) FROM queue_items WHERE destination_id = 'e0000000-0000-4000-8000-000000000001' AND status = 'queued'),
  (SELECT count(*) FROM queue_items WHERE destination_id = '32e28a2b-d1b8-4899-b67f-1d33686bd11c' AND status = 'queued'),
  (SELECT count(*) FROM queue_items WHERE status <> 'queued'),
  (SELECT count(*) FROM publish_logs),
  (SELECT count(*) FROM posting_slot_claims),
  (SELECT count(*) FROM queue_items);
" | tr -d ' \r\n'
}

# --- Run A: real migration ----------------------------------------------------
note "Run A — real migration, with Inflight recovered before the run"
seed_fixture spec319
# The recovery that happens between the re-count and the migration:
psql_nb spec319 -c "UPDATE destinations SET status = 'active' WHERE id = '119b1309-97ab-42dc-b3fb-0cf12fb7d58e'" >/dev/null
BEFORE="$(counts spec319)"
echo "  before: $BEFORE"
OUT="$(psql_nb spec319 -f "$MIGRATION")"
assert_contains "run A deletes 741 rows" "$OUT" "DELETE 741"
AFTER="$(counts spec319)"
echo "  after:  $AFTER"
# queued-on-still-error-listed | queued-recovered | queued-fifth | queued-twin | nonqueued | logs | claims | total
assert_eq "queued on still-error listed destinations" "$(echo "$AFTER" | cut -d'|' -f1)" "0"
assert_eq "recovered Inflight queued items survive" "$(echo "$AFTER" | cut -d'|' -f2)" "2"
assert_eq "unlisted 5th error destination keeps its items" "$(echo "$AFTER" | cut -d'|' -f3)" "4"
assert_eq "ADU twin keeps its items" "$(echo "$AFTER" | cut -d'|' -f4)" "3"
assert_eq "non-queued items on the 4 destinations survive" "$(echo "$AFTER" | cut -d'|' -f5)" "44"
assert_eq "publish_logs rows unchanged" "$(echo "$AFTER" | cut -d'|' -f6)" "45"
assert_eq "posting_slot_claims rows unchanged" "$(echo "$AFTER" | cut -d'|' -f7)" "2"
assert_eq "total queue_items left" "$(echo "$AFTER" | cut -d'|' -f8)" "53"

# --- Run B: idempotency -------------------------------------------------------
note "Run B — second run deletes 0"
OUT2="$(psql_nb spec319 -f "$MIGRATION")"
assert_contains "run B deletes 0 rows" "$OUT2" "DELETE 0"
assert_eq "counts unchanged after second run" "$(counts spec319)" "$AFTER"

# --- Run C: negative control --------------------------------------------------
note "Run C — mutant without the status guard must delete the recovered page's items"
seed_fixture spec319mutant
psql_nb spec319mutant -c "UPDATE destinations SET status = 'active' WHERE id = '119b1309-97ab-42dc-b3fb-0cf12fb7d58e'" >/dev/null
MUTANT="$BASE/mutant.sql"
grep -v "AND d.status = 'error'" "$MIGRATION" > "$MUTANT"
chmod o+r "$MUTANT" # psql runs as nobody; the file is created by root
[ -s "$MUTANT" ] || fail "mutant file is empty"
OUT3="$(psql_nb spec319mutant -f "$MUTANT")"
assert_contains "mutant deletes 743 rows" "$OUT3" "DELETE 743"
SURVIVORS="$(psql_nb spec319mutant -c "SELECT count(*) FROM queue_items WHERE destination_id = '119b1309-97ab-42dc-b3fb-0cf12fb7d58e' AND status = 'queued'" | tr -d ' \r\n')"
assert_eq "mutant deletes the recovered page's items" "$SURVIVORS" "0"

echo
echo "PASS: spec 319 migration verified (741 deleted, recovered page survives, second run 0, guard proven by mutant)"
