#!/usr/bin/env bash
# Scratch verification for spec 326 (connect short codes + external
# reference):
#   supabase/migrations/20261212210000_spec326_connect_link_codes.sql
#
# What this proves, on a throwaway PostgreSQL cluster (pgserver
# binaries, run as `nobody` — postgres refuses root) with minimal
# live shapes for the tables the migration touches. Nothing touches
# the live DB.
#
#   Run A — the real migration:
#       * table + column + partial unique indexes exist; RLS on, no
#         policies; anon/authenticated hold no table privileges,
#         service_role does;
#       * issue a normal code (15-min expiry, no reference) and a
#         reference code (no expiry); re-issuing the reference
#         revokes the previous code — exactly one active code;
#       * the partial unique index rejects a direct second active
#         code for the same reference;
#       * the pairing CHECK rejects reference+expiry and
#         no-reference+no-expiry rows;
#       * duplicate references in one batch and a 501-code batch are
#         rejected whole (nothing issued);
#       * stamp moves the reference to the latest holder (old holder
#         cleared); the social_accounts partial unique index rejects
#         a direct second holder; stamping a missing account raises;
#       * retention: an expired code 31 days past expiry is deleted
#         by the next issuance;
#       * grants: service_role can execute both RPCs,
#         anon/authenticated cannot (has_function_privilege AND a
#         real denied call), neither function is security definer.
#   Run B — idempotency: re-applying the migration keeps working.
#   Run C — negative control: a mutant whose active-reference index
#     also covers revoked rows MUST fail the re-issue (the revoked
#     row blocks its replacement) — proving the harness can catch a
#     broken replace-revokes-previous rule.
#
# Usage: bash supabase/migrations/tests/spec326-connect-link-codes-migration.test.sh
# Exits 0 only if every assertion passes. The scratch cluster lives
# in ~/workspace/tmpdir/pg326 (kept after the run for inspection);
# re-running the script rebuilds it from scratch.
set -euo pipefail

BIN=/home/hatch/pgvenv/lib/python3.12/site-packages/pgserver/pginstall/bin
BASE=/home/hatch/workspace/tmpdir/pg326
SOCK="$BASE/sock"
PORT=54333
MIGRATION="$(cd "$(dirname "$0")/../../.." && pwd)/supabase/migrations/20261212210000_spec326_connect_link_codes.sql"

# --- helpers ---------------------------------------------------------------
fail() { echo "FAIL: $*" >&2; exit 1; }
note() { echo "== $*"; }
psql_nb() { # db, then psql args
  local db="$1"; shift
  runuser -u nobody -- env HOME="$BASE/home" "$BIN/psql" -h "$SOCK" -p "$PORT" -U postgres -d "$db" -v ON_ERROR_STOP=1 -t -A "$@"
}
assert_eq() { # label, got, want
  if [ "$2" != "$3" ]; then fail "$1: got $2, want $3"; fi
  echo "  ok: $1 = $2"
}
# Run SQL that MUST fail; assert the error mentions $3.
assert_fails() { # label, db, sql, needle
  local out
  out="$(psql_nb "$2" -c "$3" 2>&1 || true)"
  case "$out" in
    *"$4"*) echo "  ok: $1 (rejected: $4)" ;;
    *) fail "$1: expected rejection mentioning '$4', got: $out" ;;
  esac
}
q() { psql_nb "$1" -c "$2" | tr -d ' \r\n'; }

WS='22222222-2222-4222-8222-222222222222'
USR='11111111-1111-4111-a111-111111111111'
ACCT_A='33333333-3333-4333-8333-333333333333'
ACCT_B='44444444-4444-4444-8444-444444444444'
HASH1=$(printf 'a%.0s' $(seq 64))
HASH2=$(printf 'b%.0s' $(seq 64))
HASH3=$(printf 'c%.0s' $(seq 64))
HASH4=$(printf 'd%.0s' $(seq 64))
HASH5=$(printf 'e%.0s' $(seq 64))

# --- cluster ----------------------------------------------------------------
note "rebuilding scratch cluster in $BASE"
chmod o+x /home/hatch 2>/dev/null || true
rm -rf "$BASE"
mkdir -p "$BASE/data" "$BASE/sock" "$BASE/home"
chown -R nobody:nogroup "$BASE"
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
  psql_nb "$db" -c "DO \$\$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF; END \$\$;" >/dev/null
  psql_nb "$db" -c "DO \$\$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF; END \$\$;" >/dev/null
  psql_nb "$db" -c "DO \$\$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN; END IF; END \$\$;" >/dev/null
  psql_nb "$db" <<SQL
CREATE TYPE public.platform AS ENUM ('facebook', 'instagram', 'threads', 'youtube', 'x', 'tiktok');
CREATE TABLE public.users (id uuid PRIMARY KEY);
CREATE TABLE public.workspaces (id uuid PRIMARY KEY);
INSERT INTO public.users VALUES ('$USR');
INSERT INTO public.workspaces VALUES ('$WS');
CREATE TABLE public.social_accounts (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  platform public.platform NOT NULL,
  external_account_id varchar(255) NOT NULL,
  display_name varchar(255) NOT NULL,
  status varchar(20) NOT NULL DEFAULT 'active',
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_social_accounts_workspace_platform_external
    UNIQUE (workspace_id, platform, external_account_id)
);
ALTER TABLE public.social_accounts ENABLE ROW LEVEL SECURITY;
INSERT INTO public.social_accounts (id, workspace_id, platform, external_account_id, display_name) VALUES
  ('$ACCT_A', '$WS', 'facebook', 'fb_a', 'Account A'),
  ('$ACCT_B', '$WS', 'facebook', 'fb_b', 'Account B');
SQL
}

issue() { # db, jsonb-array -> "id|reference" rows
  psql_nb "$1" -c "SELECT id || '|' || coalesce(external_reference, '') FROM public.issue_connect_link_codes('$WS', 'acme', '$USR', 'facebook', '$2'::jsonb)"
}

# --- Run A: real migration ----------------------------------------------------
note "Run A — real migration"
seed_fixture spec326
psql_nb spec326 -f "$MIGRATION" >/dev/null

assert_eq "RLS enabled" "$(q spec326 "SELECT relrowsecurity FROM pg_class WHERE relname = 'connect_link_codes'")" "t"
assert_eq "no policies" "$(q spec326 "SELECT count(*) FROM pg_policies WHERE tablename = 'connect_link_codes'")" "0"
assert_eq "anon has no table privilege" "$(q spec326 "SELECT has_table_privilege('anon', 'public.connect_link_codes', 'select')")" "f"
assert_eq "authenticated has no table privilege" "$(q spec326 "SELECT has_table_privilege('authenticated', 'public.connect_link_codes', 'select')")" "f"
assert_eq "service_role has table privilege" "$(q spec326 "SELECT has_table_privilege('service_role', 'public.connect_link_codes', 'select')")" "t"

# Normal code: expiry, no reference.
issue spec326 "[{\"code_hash\":\"$HASH1\",\"external_reference\":null,\"expected_fb_account_id\":null,\"expected_display_name\":null,\"expires_at\":\"2099-01-01T00:00:00Z\"}]" >/dev/null
assert_eq "normal code stored" "$(q spec326 "SELECT count(*) FROM connect_link_codes WHERE code_hash = '$HASH1' AND external_reference IS NULL AND expires_at IS NOT NULL AND revoked_at IS NULL")" "1"

# Reference code, then replacement revokes it.
issue spec326 "[{\"code_hash\":\"$HASH2\",\"external_reference\":\"143\",\"expected_fb_account_id\":null,\"expected_display_name\":null,\"expires_at\":null}]" >/dev/null
issue spec326 "[{\"code_hash\":\"$HASH3\",\"external_reference\":\"143\",\"expected_fb_account_id\":null,\"expected_display_name\":null,\"expires_at\":null}]" >/dev/null
assert_eq "previous reference code revoked" "$(q spec326 "SELECT count(*) FROM connect_link_codes WHERE code_hash = '$HASH2' AND revoked_at IS NOT NULL")" "1"
assert_eq "exactly one active code for reference" "$(q spec326 "SELECT count(*) FROM connect_link_codes WHERE external_reference = '143' AND revoked_at IS NULL")" "1"

# Partial unique index rejects a direct second active code.
assert_fails "second active code rejected" spec326 \
  "INSERT INTO connect_link_codes (code_hash, workspace_id, tenant_subdomain, user_id, platform, external_reference) VALUES ('$HASH4', '$WS', 'acme', '$USR', 'facebook', '143')" \
  "uq_connect_link_codes_active_reference"

# Pairing CHECK.
assert_fails "reference+expiry rejected" spec326 \
  "INSERT INTO connect_link_codes (code_hash, workspace_id, tenant_subdomain, user_id, platform, external_reference, expires_at) VALUES ('$HASH4', '$WS', 'acme', '$USR', 'facebook', '999', now())" \
  "connect_link_codes_reference_expiry_pairing"
assert_fails "no-reference+no-expiry rejected" spec326 \
  "INSERT INTO connect_link_codes (code_hash, workspace_id, tenant_subdomain, user_id, platform) VALUES ('$HASH4', '$WS', 'acme', '$USR', 'facebook')" \
  "connect_link_codes_reference_expiry_pairing"

# Duplicate references in one batch: rejected whole.
assert_fails "duplicate batch references rejected" spec326 \
  "SELECT * FROM public.issue_connect_link_codes('$WS', 'acme', '$USR', 'facebook', '[{\"code_hash\":\"$HASH4\",\"external_reference\":\"7\",\"expected_fb_account_id\":null,\"expected_display_name\":null,\"expires_at\":null},{\"code_hash\":\"$HASH5\",\"external_reference\":\"7\",\"expected_fb_account_id\":null,\"expected_display_name\":null,\"expires_at\":null}]'::jsonb)" \
  "duplicate external references"
assert_eq "nothing issued from duplicate batch" "$(q spec326 "SELECT count(*) FROM connect_link_codes WHERE external_reference = '7'")" "0"

# Over-cap batch: rejected whole.
assert_fails "501-code batch rejected" spec326 \
  "SELECT * FROM public.issue_connect_link_codes('$WS', 'acme', '$USR', 'facebook', (SELECT jsonb_agg(jsonb_build_object('code_hash', lpad(to_hex(i), 64, '0'), 'external_reference', 'r' || i, 'expected_fb_account_id', NULL, 'expected_display_name', NULL, 'expires_at', NULL)) FROM generate_series(1, 501) i))" \
  "between 1 and 500"

# Stamp: first holder, then latest wins.
assert_eq "stamp A" "$(q spec326 "SELECT public.stamp_social_account_external_reference('$WS', 'facebook', '$ACCT_A', '143')")" "t"
assert_eq "A holds reference" "$(q spec326 "SELECT external_reference FROM social_accounts WHERE id = '$ACCT_A'")" "143"
assert_eq "stamp B" "$(q spec326 "SELECT public.stamp_social_account_external_reference('$WS', 'facebook', '$ACCT_B', '143')")" "t"
assert_eq "A cleared" "$(q spec326 "SELECT coalesce(external_reference, 'null') FROM social_accounts WHERE id = '$ACCT_A'")" "null"
assert_eq "B holds reference" "$(q spec326 "SELECT external_reference FROM social_accounts WHERE id = '$ACCT_B'")" "143"
assert_eq "exactly one holder" "$(q spec326 "SELECT count(*) FROM social_accounts WHERE external_reference = '143'")" "1"

# Unique index rejects a direct second holder.
assert_fails "second holder rejected" spec326 \
  "UPDATE social_accounts SET external_reference = '143' WHERE id = '$ACCT_A'" \
  "uq_social_accounts_workspace_platform_external_reference"

# Stamping a missing account raises (and does not clear B).
assert_fails "missing account stamp raises" spec326 \
  "SELECT public.stamp_social_account_external_reference('$WS', 'facebook', '55555555-5555-4555-8555-555555555555', '143')" \
  "not found in workspace"
assert_eq "B still holds reference after failed stamp" "$(q spec326 "SELECT external_reference FROM social_accounts WHERE id = '$ACCT_B'")" "143"

# Retention: expired 31 days ago is deleted by the next issuance.
psql_nb spec326 -c "INSERT INTO connect_link_codes (code_hash, workspace_id, tenant_subdomain, user_id, platform, expires_at) VALUES ('$HASH4', '$WS', 'acme', '$USR', 'facebook', now() - interval '31 days')" >/dev/null
issue spec326 "[{\"code_hash\":\"$HASH5\",\"external_reference\":\"200\",\"expected_fb_account_id\":null,\"expected_display_name\":null,\"expires_at\":null}]" >/dev/null
assert_eq "stale expired code cleaned up" "$(q spec326 "SELECT count(*) FROM connect_link_codes WHERE code_hash = '$HASH4'")" "0"

# Grants.
assert_eq "service_role can execute issue" "$(q spec326 "SELECT has_function_privilege('service_role', 'public.issue_connect_link_codes(uuid, text, uuid, public.platform, jsonb)', 'execute')")" "t"
assert_eq "authenticated cannot execute issue" "$(q spec326 "SELECT has_function_privilege('authenticated', 'public.issue_connect_link_codes(uuid, text, uuid, public.platform, jsonb)', 'execute')")" "f"
assert_eq "anon cannot execute stamp" "$(q spec326 "SELECT has_function_privilege('anon', 'public.stamp_social_account_external_reference(uuid, public.platform, uuid, text)', 'execute')")" "f"
assert_eq "issue not security definer" "$(q spec326 "SELECT prosecdef FROM pg_proc WHERE proname = 'issue_connect_link_codes'")" "f"
assert_eq "stamp not security definer" "$(q spec326 "SELECT prosecdef FROM pg_proc WHERE proname = 'stamp_social_account_external_reference'")" "f"
DENIED_OUT="$(runuser -u nobody -- env HOME="$BASE/home" "$BIN/psql" -h "$SOCK" -p "$PORT" -U postgres -d spec326 -v ON_ERROR_STOP=1 -t -A -c "SET ROLE authenticated; SELECT public.stamp_social_account_external_reference('$WS', 'facebook', '$ACCT_A', '143')" 2>&1 || true)"
case "$DENIED_OUT" in
  *"permission denied for function"*) echo "  ok: authenticated stamp call denied" ;;
  *) fail "authenticated stamp call did not fail with a permission error: $DENIED_OUT" ;;
esac

# --- Run B: idempotency -------------------------------------------------------
note "Run B — second apply keeps working"
psql_nb spec326 -f "$MIGRATION" >/dev/null
issue spec326 "[{\"code_hash\":\"$(printf 'f%.0s' $(seq 64))\",\"external_reference\":\"143\",\"expected_fb_account_id\":null,\"expected_display_name\":null,\"expires_at\":null}]" >/dev/null
assert_eq "still exactly one active code after re-apply + re-issue" "$(q spec326 "SELECT count(*) FROM connect_link_codes WHERE external_reference = '143' AND revoked_at IS NULL")" "1"

# --- Run C: negative control --------------------------------------------------
note "Run C — mutant index covering revoked rows must break re-issue"
seed_fixture spec326mutant
MUTANT="$BASE/mutant.sql"
python3 - "$MIGRATION" "$MUTANT" <<'PY'
import sys
src = open(sys.argv[1]).read()
needle = "WHERE external_reference IS NOT NULL AND revoked_at IS NULL;"
assert src.count(needle) == 1, src.count(needle)
open(sys.argv[2], "w").write(
    src.replace(needle, "WHERE external_reference IS NOT NULL;", 1)
)
PY
chmod o+r "$MUTANT"
psql_nb spec326mutant -f "$MUTANT" >/dev/null
issue spec326mutant "[{\"code_hash\":\"$HASH2\",\"external_reference\":\"143\",\"expected_fb_account_id\":null,\"expected_display_name\":null,\"expires_at\":null}]" >/dev/null
assert_fails "mutant re-issue blocked by revoked row" spec326mutant \
  "SELECT * FROM public.issue_connect_link_codes('$WS', 'acme', '$USR', 'facebook', '[{\"code_hash\":\"$HASH3\",\"external_reference\":\"143\",\"expected_fb_account_id\":null,\"expected_display_name\":null,\"expires_at\":null}]'::jsonb)" \
  "uq_connect_link_codes_active_reference"

echo
echo "PASS: spec 326 connect_link_codes verified (issue/revoke, stamp latest-wins, unique indexes, pairing CHECK, retention, grants, idempotent, mutant caught)"
