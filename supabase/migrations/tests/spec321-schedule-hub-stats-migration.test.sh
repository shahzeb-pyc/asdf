#!/usr/bin/env bash
# Scratch verification for spec 321 §2 (Schedule hub stats RPC):
#   supabase/migrations/20261212020000_spec321_schedule_hub_stats.sql
#
# What this proves, on a throwaway PostgreSQL 17 cluster (pgserver
# binaries, run as `nobody` — postgres refuses root) with the live
# `destinations` shapes the function touches. Nothing touches the
# live DB.
#
#   Run A — the real migration, on a fixture with one hub workspace
#     (W1, 10 Schedule Facebook rows) and a second workspace (W2,
#     1 row) to prove isolation:
#       * total = 10 — disconnected (no paused marker), Instagram,
#         and ADU rows are excluded; a paused row counts;
#       * active = 5 — active rows + STALE rate-limited rows (stale
#         by rate_limited_at, and stale by the updated_at fallback
#         when the metadata key is absent); a FRESH rate-limited
#         row does NOT count (stale reads as active, as the list's
#         'active' tab treats it);
#       * gained = 530 — per-page greatest(current - starting, 0),
#         so a page that lost followers contributes 0, never a
#         negative; rows with no follower keys contribute 0;
#       * followers = 3040 — the sum of current_followers over the
#         counted rows only;
#       * W2 returns (1, 1, 0, 99999) and a nonexistent workspace
#         returns (0, 0, 0, 0);
#       * grants: service_role can execute, authenticated cannot
#         (has_function_privilege AND a real denied call, 42501),
#         and the function is NOT security definer.
#   Run B — idempotency: re-applying the migration returns the same
#     numbers.
#   Run C — negative control (the test must catch an inverted
#     freshness rule): the same fixture under a MUTANT migration
#     (fresh/stale swapped in the active filter) MUST return
#     active = 6, not 5 (the three fresh rows count, the two stale
#     ones do not). If it does not, the harness cannot catch
#     a freshness regression and the script exits non-zero.
#
# Usage: bash supabase/migrations/tests/spec321-schedule-hub-stats-migration.test.sh
# Exits 0 only if every assertion passes. The scratch cluster lives
# in ~/workspace/tmpdir/pg321 (kept after the run for inspection);
# re-running the script rebuilds it from scratch.
set -euo pipefail

BIN=/home/hatch/pgvenv/lib/python3.12/site-packages/pgserver/pginstall/bin
BASE=/home/hatch/workspace/tmpdir/pg321
SOCK="$BASE/sock"
PORT=54332
MIGRATION="$(cd "$(dirname "$0")/../../.." && pwd)/supabase/migrations/20261212020000_spec321_schedule_hub_stats.sql"

# --- helpers ---------------------------------------------------------------
fail() { echo "FAIL: $*" >&2; exit 1; }
note() { echo "== $*"; }
# psql as nobody (postgres refuses root); -t -A for assertions.
psql_nb() { # db, then psql args
  local db="$1"; shift
  runuser -u nobody -- env HOME="$BASE/home" "$BIN/psql" -h "$SOCK" -p "$PORT" -U postgres -d "$db" -v ON_ERROR_STOP=1 -t -A "$@"
}
assert_eq() { # label, got, want
  if [ "$2" != "$3" ]; then fail "$1: got $2, want $3"; fi
  echo "  ok: $1 = $2"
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
  # Supabase roles the migration's grants name (a fresh cluster has
  # none of them; the REVOKE/GRANT would fail without them). Roles
  # are cluster-global, so the second seed must not re-create them.
  psql_nb "$db" -c "DO \$\$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF; END \$\$;" >/dev/null
  psql_nb "$db" -c "DO \$\$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF; END \$\$;" >/dev/null
  psql_nb "$db" -c "DO \$\$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN; END IF; END \$\$;" >/dev/null
  psql_nb "$db" <<'SQL'
CREATE TABLE destinations (
  id UUID PRIMARY KEY,
  workspace_id UUID NOT NULL,
  platform TEXT NOT NULL,
  section TEXT NOT NULL,
  status TEXT NOT NULL,
  name TEXT NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  external_destination_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- W1: the hub workspace. Expected: total 10, active 5, gained 530,
-- followers 3040.
INSERT INTO destinations (id, workspace_id, platform, section, status, name, metadata, updated_at) VALUES
  -- A: active, +200 gained
  ('a0000000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'facebook', 'schedule', 'active', 'A Active', '{"current_followers":1000,"starting_followers":800}', now()),
  -- B: active, lost followers -> gained 0 (floor)
  ('a0000000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111', 'facebook', 'schedule', 'active', 'B Active Lost', '{"current_followers":500,"starting_followers":600}', now()),
  -- C: disconnected + paused marker -> in Total, not Active, gained +200
  ('a0000000-0000-4000-8000-000000000003', '11111111-1111-4111-8111-111111111111', 'facebook', 'schedule', 'disconnected', 'C Paused', '{"fb_status":"paused","current_followers":300,"starting_followers":100}', now()),
  -- D: error checkpoint -> not Active, gained 0
  ('a0000000-0000-4000-8000-000000000004', '11111111-1111-4111-8111-111111111111', 'facebook', 'schedule', 'error', 'D Checkpoint', '{"fb_status":"checkpoint","current_followers":50,"starting_followers":50}', now()),
  -- E: rate_limited, fresh by rate_limited_at -> NOT Active, gained 0
  ('a0000000-0000-4000-8000-000000000005', '11111111-1111-4111-8111-111111111111', 'facebook', 'schedule', 'rate_limited', 'E Fresh RL', '{"current_followers":700,"starting_followers":700,"rate_limited_at":"2099-01-01T00:00:00Z"}', now()),
  -- E2: rate_limited, fresh by rate_limited_at -> NOT Active, gained +10
  ('a0000000-0000-4000-8000-000000000006', '11111111-1111-4111-8111-111111111111', 'facebook', 'schedule', 'rate_limited', 'E2 Fresh RL', '{"current_followers":10,"starting_followers":0,"rate_limited_at":"2099-01-01T00:00:00Z"}', now()),
  -- F: rate_limited, stale (10 days) -> Active, gained +100
  ('a0000000-0000-4000-8000-000000000007', '11111111-1111-4111-8111-111111111111', 'facebook', 'schedule', 'rate_limited', 'F Stale RL', '{"current_followers":400,"starting_followers":300,"rate_limited_at":"2000-01-01T00:00:00Z"}', now()),
  -- H2: rate_limited, no rate_limited_at key, updated_at fresh -> NOT Active (updated_at fallback), gained 0
  ('a0000000-0000-4000-8000-000000000008', '11111111-1111-4111-8111-111111111111', 'facebook', 'schedule', 'rate_limited', 'H2 Fresh by updated_at', '{"current_followers":60,"starting_followers":60}', now()),
  -- H3: rate_limited, no rate_limited_at key, updated_at stale -> Active, gained +20
  ('a0000000-0000-4000-8000-000000000009', '11111111-1111-4111-8111-111111111111', 'facebook', 'schedule', 'rate_limited', 'H3 Stale by updated_at', '{"current_followers":20,"starting_followers":0}', now() - interval '10 days'),
  -- J: active, no follower keys at all -> Active, gained 0, followers 0
  ('a0000000-0000-4000-8000-000000000010', '11111111-1111-4111-8111-111111111111', 'facebook', 'schedule', 'active', 'J No Keys', '{}', now()),
  -- G: disconnected, no paused marker -> excluded entirely
  ('a0000000-0000-4000-8000-000000000011', '11111111-1111-4111-8111-111111111111', 'facebook', 'schedule', 'disconnected', 'G Disconnected', '{"current_followers":9000,"starting_followers":0}', now()),
  -- Instagram twin -> excluded (wrong platform)
  ('a0000000-0000-4000-8000-000000000012', '11111111-1111-4111-8111-111111111111', 'instagram', 'schedule', 'active', 'IG Twin', '{"current_followers":8000,"starting_followers":0}', now()),
  -- ADU twin -> excluded (wrong section)
  ('a0000000-0000-4000-8000-000000000013', '11111111-1111-4111-8111-111111111111', 'facebook', 'adu', 'active', 'ADU Twin', '{"current_followers":7000,"starting_followers":0}', now());
-- W2: a second workspace, one active row -> must not leak into W1.
INSERT INTO destinations (id, workspace_id, platform, section, status, name, metadata, updated_at) VALUES
  ('b0000000-0000-4000-8000-000000000001', '22222222-2222-4222-8222-222222222222', 'facebook', 'schedule', 'active', 'W2 Only', '{"current_followers":99999,"starting_followers":99999}', now());
SQL
}

stats() { # db, workspace -> "total|active|gained|followers"
  psql_nb "$1" -c "SELECT total_pages || '|' || active_pages || '|' || followers_gained || '|' || total_followers FROM schedule_hub_stats('$2')" | tr -d ' \r\n'
}

# --- Run A: real migration ----------------------------------------------------
note "Run A — real migration"
seed_fixture spec321
psql_nb spec321 -f "$MIGRATION" >/dev/null
assert_eq "W1 stats (total|active|gained|followers)" "$(stats spec321 11111111-1111-4111-8111-111111111111)" "10|5|530|3040"
assert_eq "W2 stats (isolation)" "$(stats spec321 22222222-2222-4222-8222-222222222222)" "1|1|0|99999"
assert_eq "unknown workspace stats" "$(stats spec321 33333333-3333-4333-8333-333333333333)" "0|0|0|0"
assert_eq "service_role can execute" "$(psql_nb spec321 -c "SELECT has_function_privilege('service_role', 'public.schedule_hub_stats(uuid)', 'execute')" | tr -d ' \r\n')" "t"
assert_eq "authenticated cannot execute" "$(psql_nb spec321 -c "SELECT has_function_privilege('authenticated', 'public.schedule_hub_stats(uuid)', 'execute')" | tr -d ' \r\n')" "f"
assert_eq "anon cannot execute" "$(psql_nb spec321 -c "SELECT has_function_privilege('anon', 'public.schedule_hub_stats(uuid)', 'execute')" | tr -d ' \r\n')" "f"
assert_eq "not security definer" "$(psql_nb spec321 -c "SELECT prosecdef FROM pg_proc WHERE proname = 'schedule_hub_stats'" | tr -d ' \r\n')" "f"
# A real denied call as authenticated must fail with a permission
# error (42501; psql prints the message, not the code, so match
# the message). SET ROLE: the role is NOLOGIN, so it cannot
# connect directly.
DENIED_OUT="$(runuser -u nobody -- env HOME="$BASE/home" "$BIN/psql" -h "$SOCK" -p "$PORT" -U postgres -d spec321 -v ON_ERROR_STOP=1 -t -A -c "SET ROLE authenticated; SELECT * FROM schedule_hub_stats('11111111-1111-4111-8111-111111111111')" 2>&1 || true)"
case "$DENIED_OUT" in
  *"permission denied for function"*) echo "  ok: authenticated call denied (permission denied for function)" ;;
  *) fail "authenticated call did not fail with a permission error: $DENIED_OUT" ;;
esac

# --- Run B: idempotency -------------------------------------------------------
note "Run B — second run returns the same numbers"
psql_nb spec321 -f "$MIGRATION" >/dev/null
assert_eq "W1 stats after second run" "$(stats spec321 11111111-1111-4111-8111-111111111111)" "10|5|530|3040"

# --- Run C: negative control --------------------------------------------------
note "Run C — mutant with fresh/stale swapped must return active = 6, not 5"
seed_fixture spec321mutant
MUTANT="$BASE/mutant.sql"
sed 's/(wire_status = .fb_rate_limited. and not rate_limit_fresh)/(wire_status = '"'"'fb_rate_limited'"'"' and rate_limit_fresh)/' "$MIGRATION" > "$MUTANT"
chmod o+r "$MUTANT" # psql runs as nobody; the file is created by root
[ -s "$MUTANT" ] || fail "mutant file is empty"
grep -q "(wire_status = 'fb_rate_limited' and rate_limit_fresh)" "$MUTANT" || fail "mutant did not swap the freshness rule"
psql_nb spec321mutant -f "$MUTANT" >/dev/null
assert_eq "mutant W1 stats (fresh counted, stale not)" "$(stats spec321mutant 11111111-1111-4111-8111-111111111111)" "10|6|530|3040"

echo
echo "PASS: spec 321 schedule_hub_stats verified (10|5|530|3040, isolation, grants, idempotent, freshness proven by mutant)"
