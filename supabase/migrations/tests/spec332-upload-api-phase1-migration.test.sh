#!/usr/bin/env bash
# Scratch verification for spec 332 (upload API Phase 1):
#   supabase/migrations/20261217190000_spec332_upload_api_phase1.sql
#
# What this proves, on a throwaway PostgreSQL 17 cluster (pgserver
# binaries, run as `nobody` — postgres refuses root) with the live
# table shapes the two RPCs touch. Nothing touches the live DB.
#
#   Run A — the real migration:
#       * media_storage_usage sums only the asked user's rows
#         (isolation), unknown user = 0;
#       * the covering (user_id, file_size) index exists;
#       * resolve_agent_key outcomes: ok (owner + admin without a
#         workspace), unauthorized (unknown / expired / inactive /
#         missing user), forbidden (seller role, workspace not
#         owned);
#       * grants: service_role can execute both RPCs,
#         authenticated/anon cannot; neither is security definer.
#   Run B — idempotency: re-applying returns the same answers.
#   Run C — reverse migration drops both functions and the index.
#   Run D — negative control: a mutant usage RPC (SUM + 1) MUST
#     return a different total, proving the harness can catch a
#     wrong-sum regression.
#
# Usage: bash supabase/migrations/tests/spec332-upload-api-phase1-migration.test.sh
# Exits 0 only if every assertion passes. The scratch cluster lives
# in ~/workspace/tmpdir/pg332 (kept after the run for inspection);
# re-running the script rebuilds it from scratch.
set -euo pipefail

BIN=/home/hatch/pgvenv/lib/python3.12/site-packages/pgserver/pginstall/bin
BASE=/home/hatch/workspace/tmpdir/pg332
SOCK="$BASE/sock"
PORT=54333
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
MIGRATION="$ROOT/supabase/migrations/20261217190000_spec332_upload_api_phase1.sql"
REVERSE="$ROOT/supabase/migrations/reverse/20261217190000_spec332_upload_api_phase1.sql"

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

note "rebuilding scratch cluster in $BASE"
chmod o+x /home/hatch 2>/dev/null || true
rm -rf "$BASE"
mkdir -p "$BASE/data" "$BASE/sock" "$BASE/home"
chown -R nobody:nogroup "$BASE"
cp "$MIGRATION" "$BASE/migration.sql"
cp "$REVERSE" "$BASE/reverse.sql"
chown nobody:nogroup "$BASE/migration.sql" "$BASE/reverse.sql"
MIGRATION="$BASE/migration.sql"
REVERSE="$BASE/reverse.sql"
runuser -u nobody -- env HOME="$BASE/home" "$BIN/initdb" -D "$BASE/data" --auth=trust --encoding=utf8 -U postgres >/dev/null
runuser -u nobody -- env HOME="$BASE/home" "$BIN/pg_ctl" -D "$BASE/data" \
  -o "-k $SOCK -p $PORT -c listen_addresses=''" -l "$BASE/pg.log" start >/dev/null
sleep 2
trap 'runuser -u nobody -- env HOME="$BASE/home" "$BIN/pg_ctl" -D "$BASE/data" -m fast stop >/dev/null 2>&1 || true' EXIT

seed_fixture() {
  local db="$1"
  psql_nb postgres -c "DROP DATABASE IF EXISTS $db" >/dev/null
  psql_nb postgres -c "CREATE DATABASE $db" >/dev/null
  psql_nb "$db" -c "DO \$\$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF; END \$\$;" >/dev/null
  psql_nb "$db" -c "DO \$\$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF; END \$\$;" >/dev/null
  psql_nb "$db" -c "DO \$\$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN; END IF; END \$\$;" >/dev/null
  psql_nb "$db" <<'SQL'
CREATE TABLE users (
  id UUID PRIMARY KEY,
  email VARCHAR(255) NOT NULL,
  role VARCHAR(20) NOT NULL DEFAULT 'user',
  status VARCHAR(20) NOT NULL DEFAULT 'active',
  brand TEXT NOT NULL DEFAULT 'fbuploadpro'
);
CREATE TABLE workspaces (
  id UUID PRIMARY KEY,
  owner_id UUID NOT NULL,
  subdomain VARCHAR(50) NOT NULL UNIQUE
);
CREATE TABLE agent_keys (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ,
  last_used_at TIMESTAMPTZ
);
CREATE TABLE media_items (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL,
  file_size BIGINT NOT NULL
);
INSERT INTO users (id, email, role, status, brand) VALUES
  ('11111111-1111-4111-8111-111111111111', 'owner@example.com', 'user', 'active', 'fbuploadpro'),
  ('22222222-2222-4222-8222-222222222222', 'other@example.com', 'user', 'active', 'nextrise'),
  ('33333333-3333-4333-8333-333333333333', 'admin@example.com', 'admin', 'active', 'fbuploadpro'),
  ('44444444-4444-4444-8444-444444444444', 'seller@example.com', 'seller', 'active', 'fbuploadpro'),
  ('55555555-5555-4555-8555-555555555555', 'inactive@example.com', 'user', 'suspended', 'fbuploadpro');
INSERT INTO workspaces (id, owner_id, subdomain) VALUES
  ('a1111111-1111-4111-8111-111111111111', '11111111-1111-4111-8111-111111111111', 'creatorstack'),
  ('a2222222-2222-4222-8222-222222222222', '22222222-2222-4222-8222-222222222222', 'otherstack'),
  ('a4444444-4444-4444-8444-444444444444', '44444444-4444-4444-8444-444444444444', 'creatorstack2'),
  ('a5555555-5555-4555-8555-555555555555', '55555555-5555-4555-8555-555555555555', 'creatorstack3');
INSERT INTO agent_keys (id, user_id, key_hash, expires_at, last_used_at) VALUES
  ('b1111111-1111-4111-8111-111111111111', '11111111-1111-4111-8111-111111111111', 'hash-owner', NULL, '2026-12-17T00:00:00Z'),
  ('b2222222-2222-4222-8222-222222222222', '22222222-2222-4222-8222-222222222222', 'hash-other', NULL, NULL),
  ('b3333333-3333-4333-8333-333333333333', '33333333-3333-4333-8333-333333333333', 'hash-admin', NULL, NULL),
  ('b4444444-4444-4444-8444-444444444444', '44444444-4444-4444-8444-444444444444', 'hash-seller', NULL, NULL),
  ('b5555555-5555-4555-8555-555555555555', '55555555-5555-4555-8555-555555555555', 'hash-inactive', NULL, NULL),
  ('b6666666-6666-4666-8666-666666666666', '11111111-1111-4111-8111-111111111111', 'hash-expired', '2020-01-01T00:00:00Z', NULL),
  ('b7777777-7777-4777-8777-777777777777', '99999999-9999-4999-8999-999999999999', 'hash-orphan', NULL, NULL);
INSERT INTO media_items (id, user_id, file_size) VALUES
  ('c1111111-1111-4111-8111-111111111111', '11111111-1111-4111-8111-111111111111', 100),
  ('c2222222-2222-4222-8222-222222222222', '11111111-1111-4111-8111-111111111111', 250),
  ('c3333333-3333-4333-8333-333333333333', '22222222-2222-4222-8222-222222222222', 9999);
SQL
}

usage() { psql_nb "$1" -c "SELECT media_storage_usage('$2')" | tr -d ' \r\n'; }
outcome() { psql_nb "$1" -c "SELECT outcome FROM resolve_agent_key('$2', '$3')" | tr -d ' \r\n'; }

note "Run A — real migration"
seed_fixture spec332
psql_nb spec332 -f "$MIGRATION" >/dev/null
assert_eq "owner usage" "$(usage spec332 11111111-1111-4111-8111-111111111111)" "350"
assert_eq "other usage (isolation)" "$(usage spec332 22222222-2222-4222-8222-222222222222)" "9999"
assert_eq "unknown user usage" "$(usage spec332 99999999-9999-4999-8999-999999999999)" "0"
assert_eq "covering index exists" "$(psql_nb spec332 -c "SELECT count(*) FROM pg_indexes WHERE indexname = 'idx_media_items_user_file_size' AND indexdef LIKE '%(user_id, file_size)%'" | tr -d ' \r\n')" "1"
assert_eq "owner key ok" "$(outcome spec332 hash-owner creatorstack)" "ok"
assert_eq "owner key fields" "$(psql_nb spec332 -c "SELECT agent_key_id || '|' || user_id || '|' || email || '|' || role || '|' || brand FROM resolve_agent_key('hash-owner', 'CreatorStack')" | tr -d ' \r\n')" "b1111111-1111-4111-8111-111111111111|11111111-1111-4111-8111-111111111111|owner@example.com|user|fbuploadpro"
assert_eq "admin key ok without workspace" "$(outcome spec332 hash-admin creatorstack)" "ok"
assert_eq "unknown key" "$(outcome spec332 hash-nope creatorstack)" "unauthorized"
assert_eq "expired key" "$(outcome spec332 hash-expired creatorstack)" "unauthorized"
assert_eq "inactive user" "$(outcome spec332 hash-inactive creatorstack3)" "unauthorized"
assert_eq "missing user" "$(outcome spec332 hash-orphan creatorstack)" "unauthorized"
assert_eq "seller role" "$(outcome spec332 hash-seller creatorstack2)" "forbidden"
assert_eq "workspace not owned" "$(outcome spec332 hash-other creatorstack)" "forbidden"
assert_eq "service_role usage execute" "$(psql_nb spec332 -c "SELECT has_function_privilege('service_role', 'public.media_storage_usage(uuid)', 'execute')" | tr -d ' \r\n')" "t"
assert_eq "service_role auth execute" "$(psql_nb spec332 -c "SELECT has_function_privilege('service_role', 'public.resolve_agent_key(text,text)', 'execute')" | tr -d ' \r\n')" "t"
assert_eq "authenticated usage denied" "$(psql_nb spec332 -c "SELECT has_function_privilege('authenticated', 'public.media_storage_usage(uuid)', 'execute')" | tr -d ' \r\n')" "f"
assert_eq "authenticated auth denied" "$(psql_nb spec332 -c "SELECT has_function_privilege('authenticated', 'public.resolve_agent_key(text,text)', 'execute')" | tr -d ' \r\n')" "f"
assert_eq "anon auth denied" "$(psql_nb spec332 -c "SELECT has_function_privilege('anon', 'public.resolve_agent_key(text,text)', 'execute')" | tr -d ' \r\n')" "f"
assert_eq "neither security definer" "$(psql_nb spec332 -c "SELECT count(*) FROM pg_proc WHERE proname IN ('media_storage_usage','resolve_agent_key') AND prosecdef" | tr -d ' \r\n')" "0"

note "Run B — second run returns the same answers"
psql_nb spec332 -f "$MIGRATION" >/dev/null
assert_eq "owner usage after second run" "$(usage spec332 11111111-1111-4111-8111-111111111111)" "350"
assert_eq "owner key after second run" "$(outcome spec332 hash-owner creatorstack)" "ok"

note "Run C — reverse drops both functions and the index"
psql_nb spec332 -f "$REVERSE" >/dev/null
assert_eq "usage function gone" "$(psql_nb spec332 -c "SELECT to_regprocedure('public.media_storage_usage(uuid)') IS NULL" | tr -d ' \r\n')" "t"
assert_eq "auth function gone" "$(psql_nb spec332 -c "SELECT to_regprocedure('public.resolve_agent_key(text,text)') IS NULL" | tr -d ' \r\n')" "t"
assert_eq "index gone" "$(psql_nb spec332 -c "SELECT count(*) FROM pg_indexes WHERE indexname = 'idx_media_items_user_file_size'" | tr -d ' \r\n')" "0"

note "Run D — mutant usage (SUM + 1) must differ"
seed_fixture spec332mutant
MUTANT="$BASE/mutant.sql"
sed 's/COALESCE(SUM(file_size), 0)/COALESCE(SUM(file_size), 0) + 1/' "$MIGRATION" > "$MUTANT"
chmod o+r "$MUTANT"
grep -q 'SUM(file_size), 0) + 1' "$MUTANT" || fail "mutant did not change the sum"
psql_nb spec332mutant -f "$MUTANT" >/dev/null
assert_eq "mutant owner usage" "$(usage spec332mutant 11111111-1111-4111-8111-111111111111)" "351"

echo
echo "PASS: spec 332 RPCs verified (usage isolation, auth outcomes, grants, idempotent, reverse, mutant)"
