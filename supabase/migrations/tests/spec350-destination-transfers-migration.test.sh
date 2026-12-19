#!/usr/bin/env bash
# Scratch verification for spec 350:
#   supabase/migrations/20261219120000_spec350_destination_transfers.sql
#
# Applies the migration on a throwaway PostgreSQL cluster with stub
# tables shaped like production and proves transfer_destination_page:
# all section copies move in place (queue/slot ids untouched, error
# marks cleared, baseline preserved), idempotent replay, already-on-
# target, conflict block, import-race unique_violation reported as
# conflict with partial move rolled back, publishing-in-flight
# refusal (queue + ADU),
# paused preserved, rate_limited kept, disconnected reactivates,
# target-not-active / not-found, service-role-only execute, not
# security definer, idempotent re-apply.
#
# Usage: bash supabase/migrations/tests/spec350-destination-transfers-migration.test.sh
set -euo pipefail

BIN=/home/hatch/pgvenv/lib/python3.12/site-packages/pgserver/pginstall/bin
BASE=/home/hatch/workspace/tmpdir/pg350
SOCK="$BASE/sock"
PORT=54350
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
MIGRATION="$ROOT/supabase/migrations/20261219120000_spec350_destination_transfers.sql"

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
q() { psql_nb "$1" -c "$2" | tr -d ' \r\n'; }

WS='22222222-2222-4222-8222-222222222222'
USR='11111111-1111-4111-a111-111111111111'
SRC='33333333-3333-4333-8333-333333333333'
TGT='44444444-4444-4444-8444-444444444444'
EXP='55555555-5555-4555-8555-555555555555'
OTHER='66666666-6666-4666-8666-666666666666'
PAGE_JSON='{"encryptedPageToken":"cipher-new","pageName":"Moved Page","avatarUrl":"https://example.com/a.jpg","refreshAvatar":true,"category":"News","tasks":["CREATE_CONTENT","MANAGE"],"currentFollowers":900}'

note "rebuilding scratch cluster in $BASE"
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

psql_nb postgres -c "CREATE DATABASE spec350" >/dev/null
for role in anon authenticated service_role; do
  psql_nb spec350 -c "DO \$\$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '$role') THEN CREATE ROLE $role NOLOGIN; END IF; END \$\$;" >/dev/null
done

psql_nb spec350 <<SQL
CREATE TYPE public.platform AS ENUM ('facebook', 'instagram', 'threads', 'youtube', 'x', 'tiktok');
CREATE TABLE public.workspaces (id uuid PRIMARY KEY);
INSERT INTO public.workspaces VALUES ('$WS');
CREATE TABLE public.social_accounts (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  platform public.platform NOT NULL,
  status varchar(20) NOT NULL DEFAULT 'active',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO public.social_accounts (id, workspace_id, platform, status) VALUES
  ('$SRC', '$WS', 'facebook', 'active'),
  ('$TGT', '$WS', 'facebook', 'active'),
  ('$EXP', '$WS', 'facebook', 'expired'),
  ('$OTHER', '$WS', 'facebook', 'active');
CREATE TABLE public.destinations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  account_id uuid NOT NULL REFERENCES public.social_accounts(id) ON DELETE CASCADE,
  platform public.platform NOT NULL,
  external_destination_id varchar(255) NOT NULL,
  section text,
  name varchar(255) NOT NULL,
  avatar_url text,
  status varchar(30) NOT NULL DEFAULT 'active',
  encrypted_destination_token text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX uq_destinations_account_external_section
  ON public.destinations (account_id, external_destination_id, section);
CREATE TABLE public.posting_slots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  destination_id uuid NOT NULL REFERENCES public.destinations(id) ON DELETE CASCADE
);
CREATE TABLE public.queue_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  destination_id uuid NOT NULL REFERENCES public.destinations(id) ON DELETE CASCADE,
  status varchar(20) NOT NULL DEFAULT 'queued'
);
CREATE TABLE public.adu_configs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  destination_id uuid NOT NULL REFERENCES public.destinations(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'active',
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.adu_posting_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  config_id uuid NOT NULL REFERENCES public.adu_configs(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'pending_publish'
);
CREATE TABLE public.mirrors (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  target_platform text NOT NULL,
  target_external_id text NOT NULL,
  status varchar(20) NOT NULL DEFAULT 'active',
  last_error text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
SQL

note "apply spec 350 migration"
psql_nb spec350 -f "$BASE/migration.sql" >/dev/null

# Page 1001: all three sections under source, error marks everywhere.
psql_nb spec350 <<SQL
INSERT INTO public.destinations (id, workspace_id, account_id, platform, external_destination_id, section, name, status, encrypted_destination_token, metadata) VALUES
  ('a0000000-0000-4000-8000-000000000001', '$WS', '$SRC', 'facebook', '1001', 'schedule', 'Old Name', 'error', 'cipher-old', '{"fb_status":"checkpoint","starting_followers":100,"current_followers":500,"tasks":[]}'),
  ('a0000000-0000-4000-8000-000000000002', '$WS', '$SRC', 'facebook', '1001', 'adu', 'Old Name', 'error', 'cipher-old', '{"fb_status":"invalid_token","starting_followers":100,"current_followers":500}'),
  ('a0000000-0000-4000-8000-000000000003', '$WS', '$SRC', 'facebook', '1001', 'mirror', 'Old Name', 'error', 'cipher-old', '{"fb_status":"checkpoint","starting_followers":100,"current_followers":500}');
INSERT INTO public.posting_slots (id, destination_id) VALUES ('b0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000001');
INSERT INTO public.queue_items (id, destination_id, status) VALUES
  ('c0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000001', 'queued'),
  ('c0000000-0000-4000-8000-000000000002', 'a0000000-0000-4000-8000-000000000001', 'queued');
INSERT INTO public.adu_configs (id, destination_id, status) VALUES ('d0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000002', 'invalid_token');
INSERT INTO public.mirrors (workspace_id, target_platform, target_external_id, status, last_error) VALUES ('$WS', 'facebook', '1001', 'error', 'checkpoint');
SQL

transfer() {
  # $1 external id, $2 target, $3 key
  psql_nb spec350 -c "SELECT reason || ':' || coalesce(array_length(destination_ids, 1), 0) || ':' || array_to_string(sections, ',') FROM public.transfer_destination_page('$WS', '$1', '$2', '$USR', '$3', '$PAGE_JSON'::jsonb)"
}

assert_eq "page 1001 transfers all sections" "$(transfer 1001 "$TGT" key-1001-a)" "transferred:3:adu,mirror,schedule"
assert_eq "copies now on target, active, new token" \
  "$(q spec350 "SELECT count(*) FROM destinations WHERE external_destination_id='1001' AND account_id='$TGT' AND status='active' AND encrypted_destination_token='cipher-new' AND name='Moved Page'")" "3"
assert_eq "fb_status cleared everywhere" \
  "$(q spec350 "SELECT count(*) FROM destinations WHERE external_destination_id='1001' AND metadata ? 'fb_status'")" "0"
assert_eq "starting baseline preserved" \
  "$(q spec350 "SELECT count(*) FROM destinations WHERE external_destination_id='1001' AND (metadata->>'starting_followers')::int = 100")" "3"
assert_eq "current followers refreshed" \
  "$(q spec350 "SELECT count(*) FROM destinations WHERE external_destination_id='1001' AND (metadata->>'current_followers')::int = 900")" "3"
assert_eq "queue ids untouched" \
  "$(q spec350 "SELECT count(*) FROM queue_items WHERE id IN ('c0000000-0000-4000-8000-000000000001','c0000000-0000-4000-8000-000000000002') AND status='queued'")" "2"
assert_eq "slot untouched" \
  "$(q spec350 "SELECT count(*) FROM posting_slots WHERE id='b0000000-0000-4000-8000-000000000001'")" "1"
assert_eq "adu config error cleared" \
  "$(q spec350 "SELECT status FROM adu_configs WHERE id='d0000000-0000-4000-8000-000000000001'")" "active"
assert_eq "mirror error cleared" \
  "$(q spec350 "SELECT status || ':' || coalesce(last_error, 'null') FROM mirrors WHERE target_external_id='1001'")" "active:null"
assert_eq "audit rows written" \
  "$(q spec350 "SELECT count(*) FROM destination_transfers WHERE external_destination_id='1001' AND from_account_id='$SRC' AND to_account_id='$TGT'")" "3"

assert_eq "idempotent replay returns recorded result" "$(transfer 1001 "$TGT" key-1001-a)" "transferred:3:adu,mirror,schedule"
assert_eq "replay wrote no new audit rows" \
  "$(q spec350 "SELECT count(*) FROM destination_transfers WHERE external_destination_id='1001'")" "3"
assert_eq "already on target with fresh key" "$(transfer 1001 "$TGT" key-1001-b)" "already_on_target:0:adu,mirror,schedule"

# Page 1002: duplicate schedule copy already under target -> conflict.
psql_nb spec350 <<SQL
INSERT INTO public.destinations (workspace_id, account_id, platform, external_destination_id, section, name, status, metadata) VALUES
  ('$WS', '$SRC', 'facebook', '1002', 'schedule', 'Dup', 'active', '{}'),
  ('$WS', '$TGT', 'facebook', '1002', 'schedule', 'Dup', 'active', '{}'),
  ('$WS', '$SRC', 'facebook', '1002', 'adu', 'Dup', 'active', '{}');
SQL
assert_eq "conflict blocks whole page" "$(transfer 1002 "$TGT" key-1002-a)" "conflict_existing_copy:0:adu,schedule"
assert_eq "conflict moved nothing" \
  "$(q spec350 "SELECT count(*) FROM destinations WHERE external_destination_id='1002' AND account_id='$SRC'")" "2"

# Page 1009: duplicate schedule copies under two NON-target accounts
# (page re-added under a second account), transferred to a third.
# Must block with the named reason, not die on the unique index.
psql_nb spec350 <<SQL
INSERT INTO public.destinations (workspace_id, account_id, platform, external_destination_id, section, name, status, metadata) VALUES
  ('$WS', '$SRC', 'facebook', '1009', 'schedule', 'Dup Elsewhere', 'active', '{}'),
  ('$WS', '$OTHER', 'facebook', '1009', 'schedule', 'Dup Elsewhere', 'active', '{}'),
  ('$WS', '$SRC', 'facebook', '1009', 'adu', 'Dup Elsewhere', 'active', '{}');
SQL
assert_eq "duplicate copies elsewhere block whole page" "$(transfer 1009 "$TGT" key-1009-a)" "conflict_existing_copy:0:adu,schedule"
assert_eq "duplicate-elsewhere conflict moved nothing" \
  "$(q spec350 "SELECT count(*) FROM destinations WHERE external_destination_id='1009' AND account_id='$TGT'")" "0"
assert_eq "duplicate copies stay where they were" \
  "$(q spec350 "SELECT count(*) FROM destinations WHERE external_destination_id='1009' AND account_id IN ('$SRC', '$OTHER')")" "3"

# Page 1003: queue publishing. Page 1004: ADU job publishing.
psql_nb spec350 <<SQL
INSERT INTO public.destinations (id, workspace_id, account_id, platform, external_destination_id, section, name, status, metadata) VALUES
  ('a0000000-0000-4000-8000-000000000013', '$WS', '$SRC', 'facebook', '1003', 'schedule', 'Busy', 'active', '{}'),
  ('a0000000-0000-4000-8000-000000000014', '$WS', '$SRC', 'facebook', '1004', 'adu', 'Busy Adu', 'active', '{}');
INSERT INTO public.queue_items (destination_id, status) VALUES ('a0000000-0000-4000-8000-000000000013', 'publishing');
INSERT INTO public.adu_configs (id, destination_id, status) VALUES ('d0000000-0000-4000-8000-000000000004', 'a0000000-0000-4000-8000-000000000014', 'active');
INSERT INTO public.adu_posting_jobs (config_id, status) VALUES ('d0000000-0000-4000-8000-000000000004', 'publishing');
SQL
assert_eq "queue publishing refused" "$(transfer 1003 "$TGT" key-1003-a)" "publishing_in_flight:0:schedule"
assert_eq "adu publishing refused" "$(transfer 1004 "$TGT" key-1004-a)" "publishing_in_flight:0:adu"
assert_eq "publishing refusals moved nothing" \
  "$(q spec350 "SELECT count(*) FROM destinations WHERE external_destination_id IN ('1003','1004') AND account_id='$SRC'")" "2"

# Page 1005 paused, 1006 rate_limited, 1007 disconnected.
psql_nb spec350 <<SQL
INSERT INTO public.destinations (workspace_id, account_id, platform, external_destination_id, section, name, status, metadata) VALUES
  ('$WS', '$SRC', 'facebook', '1005', 'schedule', 'Paused', 'disconnected', '{"fb_status":"paused","starting_followers":7}'),
  ('$WS', '$SRC', 'facebook', '1006', 'schedule', 'Limited', 'rate_limited', '{"rate_limited_at":"2026-12-19T00:00:00Z"}'),
  ('$WS', '$SRC', 'facebook', '1007', 'schedule', 'Gone', 'disconnected', '{"starting_followers":7}');
SQL
assert_eq "paused page transfers" "$(transfer 1005 "$TGT" key-1005-a)" "transferred:1:schedule"
assert_eq "paused stays paused on target" \
  "$(q spec350 "SELECT status || ':' || (metadata->>'fb_status') FROM destinations WHERE external_destination_id='1005' AND account_id='$TGT'")" "disconnected:paused"
assert_eq "rate limited page transfers" "$(transfer 1006 "$TGT" key-1006-a)" "transferred:1:schedule"
assert_eq "rate_limited kept" \
  "$(q spec350 "SELECT status FROM destinations WHERE external_destination_id='1006'")" "rate_limited"
assert_eq "disconnected page transfers" "$(transfer 1007 "$TGT" key-1007-a)" "transferred:1:schedule"
assert_eq "disconnected reactivates" \
  "$(q spec350 "SELECT status FROM destinations WHERE external_destination_id='1007'")" "active"

# Page 1008: disconnected copy already on target reactivates in place.
psql_nb spec350 <<SQL
INSERT INTO public.destinations (workspace_id, account_id, platform, external_destination_id, section, name, status, metadata) VALUES
  ('$WS', '$TGT', 'facebook', '1008', 'schedule', 'Back', 'disconnected', '{"starting_followers":7}');
SQL
assert_eq "on-target disconnected reactivates" "$(transfer 1008 "$TGT" key-1008-a)" "transferred:1:schedule"
assert_eq "reactivated status active" \
  "$(q spec350 "SELECT status FROM destinations WHERE external_destination_id='1008'")" "active"
assert_eq "now already on target" "$(transfer 1008 "$TGT" key-1008-b)" "already_on_target:0:schedule"

assert_eq "expired target refused" "$(transfer 1003 "$EXP" key-1003-b)" "target_not_active:0:"
assert_eq "unknown page not found" "$(transfer 9999 "$TGT" key-9999-a)" "not_found:0:"

assert_eq "service_role can execute" \
  "$(q spec350 "SELECT has_function_privilege('service_role', 'public.transfer_destination_page(uuid, text, uuid, uuid, text, jsonb)', 'execute')")" "t"
assert_eq "authenticated cannot execute" \
  "$(q spec350 "SELECT has_function_privilege('authenticated', 'public.transfer_destination_page(uuid, text, uuid, uuid, text, jsonb)', 'execute')")" "f"
assert_eq "anon cannot execute" \
  "$(q spec350 "SELECT has_function_privilege('anon', 'public.transfer_destination_page(uuid, text, uuid, uuid, text, jsonb)', 'execute')")" "f"
assert_eq "not security definer" \
  "$(q spec350 "SELECT prosecdef FROM pg_proc WHERE proname = 'transfer_destination_page'")" "f"
DENIED_OUT="$(runuser -u nobody -- env HOME="$BASE/home" "$BIN/psql" -h "$SOCK" -p "$PORT" -U postgres -d spec350 -v ON_ERROR_STOP=1 -t -A -c "SET ROLE authenticated; SELECT * FROM public.transfer_destination_page('$WS', '1001', '$TGT', '$USR', 'key-denied', '$PAGE_JSON'::jsonb)" 2>&1 || true)"
case "$DENIED_OUT" in
  *"permission denied for function"*) echo "  ok: authenticated call denied" ;;
  *) fail "authenticated call did not fail with a permission error: $DENIED_OUT" ;;
esac

# Page 1010: import race. A copy imported under the target between
# the conflict check and the move updates must surface as
# conflict_existing_copy, with the partial move (adu section, which
# updates first) and its audit row rolled back — not a raw
# unique_violation. Simulated deterministically with a trigger that
# inserts the target schedule copy just before the schedule update.
psql_nb spec350 <<SQL
INSERT INTO public.destinations (workspace_id, account_id, platform, external_destination_id, section, name, status, metadata) VALUES
  ('$WS', '$SRC', 'facebook', '1010', 'adu', 'Race', 'active', '{}'),
  ('$WS', '$SRC', 'facebook', '1010', 'schedule', 'Race', 'active', '{}');
CREATE OR REPLACE FUNCTION public.spec350_race_import() RETURNS trigger
LANGUAGE plpgsql AS \$\$
BEGIN
  IF NEW.external_destination_id = '1010' AND NEW.section = 'schedule' THEN
    INSERT INTO public.destinations (workspace_id, account_id, platform, external_destination_id, section, name, status, metadata)
    VALUES ('$WS', '$TGT', 'facebook', '1010', 'schedule', 'Race Import', 'active', '{}');
  END IF;
  RETURN NEW;
END;
\$\$;
CREATE TRIGGER spec350_race_import
  BEFORE UPDATE ON public.destinations
  FOR EACH ROW EXECUTE FUNCTION public.spec350_race_import();
SQL
assert_eq "import race reports conflict, not unique_violation" "$(transfer 1010 "$TGT" key-1010-a)" "conflict_existing_copy:0:adu,schedule"
psql_nb spec350 -c "DROP TRIGGER spec350_race_import ON public.destinations; DROP FUNCTION public.spec350_race_import();" >/dev/null
assert_eq "race rolled back partial adu move" \
  "$(q spec350 "SELECT count(*) FROM destinations WHERE external_destination_id='1010' AND account_id='$SRC'")" "2"
assert_eq "race left no copies on target" \
  "$(q spec350 "SELECT count(*) FROM destinations WHERE external_destination_id='1010' AND account_id='$TGT'")" "0"
assert_eq "race wrote no audit rows" \
  "$(q spec350 "SELECT count(*) FROM destination_transfers WHERE external_destination_id='1010'")" "0"
assert_eq "retry after race transfers cleanly" "$(transfer 1010 "$TGT" key-1010-b)" "transferred:2:adu,schedule"

note "re-apply migration (idempotent)"
psql_nb spec350 -f "$BASE/migration.sql" >/dev/null
assert_eq "transfer still works after re-apply" "$(transfer 1005 "$SRC" key-1005-b)" "transferred:1:schedule"

echo "PASS: spec 350 destination transfers verified"
