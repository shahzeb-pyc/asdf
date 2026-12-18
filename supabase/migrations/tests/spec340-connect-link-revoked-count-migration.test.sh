#!/usr/bin/env bash
# Scratch verification for spec 340:
#   supabase/migrations/20261218173000_spec340_connect_link_revoked_count.sql
#
# Applies spec 326 then spec 340 on a throwaway PostgreSQL cluster and
# proves issue_connect_link_codes reports atomic revoked_count values:
# fresh reference = 0, replacement = 1, mixed bulk = exact per-row
# counts, normal code = 0. Also proves the added return column does not
# break old callers selecting id/external_reference, execution remains
# service-role only, the function is not security definer, and
# re-applying spec 340 keeps working.
#
# Usage: bash supabase/migrations/tests/spec340-connect-link-revoked-count-migration.test.sh
set -euo pipefail

BIN=/home/hatch/pgvenv/lib/python3.12/site-packages/pgserver/pginstall/bin
BASE=/home/hatch/workspace/tmpdir/pg340
SOCK="$BASE/sock"
PORT=54340
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
MIGRATION_326="$ROOT/supabase/migrations/20261212210000_spec326_connect_link_codes.sql"
MIGRATION_340="$ROOT/supabase/migrations/20261218173000_spec340_connect_link_revoked_count.sql"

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
HASH1=$(printf 'a%.0s' $(seq 64))
HASH2=$(printf 'b%.0s' $(seq 64))
HASH3=$(printf 'c%.0s' $(seq 64))
HASH4=$(printf 'd%.0s' $(seq 64))
HASH5=$(printf 'e%.0s' $(seq 64))
HASH6=$(printf 'f%.0s' $(seq 64))
HASH7=$(printf '1%.0s' $(seq 64))

note "rebuilding scratch cluster in $BASE"
chmod o+x /home/hatch 2>/dev/null || true
rm -rf "$BASE"
mkdir -p "$BASE/data" "$BASE/sock" "$BASE/home"
chown -R nobody:nogroup "$BASE"
cp "$MIGRATION_326" "$BASE/migration326.sql"
cp "$MIGRATION_340" "$BASE/migration340.sql"
chown nobody:nogroup "$BASE/migration326.sql" "$BASE/migration340.sql"
runuser -u nobody -- env HOME="$BASE/home" "$BIN/initdb" -D "$BASE/data" --auth=trust --encoding=utf8 -U postgres >/dev/null
runuser -u nobody -- env HOME="$BASE/home" "$BIN/pg_ctl" -D "$BASE/data" \
  -o "-k $SOCK -p $PORT -c listen_addresses=''" -l "$BASE/pg.log" start >/dev/null
sleep 2
trap 'runuser -u nobody -- env HOME="$BASE/home" "$BIN/pg_ctl" -D "$BASE/data" -m fast stop >/dev/null 2>&1 || true' EXIT

psql_nb postgres -c "CREATE DATABASE spec340" >/dev/null
for role in anon authenticated service_role; do
  psql_nb spec340 -c "DO \$\$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '$role') THEN CREATE ROLE $role NOLOGIN; END IF; END \$\$;" >/dev/null
done
psql_nb spec340 <<SQL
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
SQL

note "apply spec 326, then spec 340"
psql_nb spec340 -f "$BASE/migration326.sql" >/dev/null
psql_nb spec340 -f "$BASE/migration340.sql" >/dev/null

issue_counts() {
  psql_nb spec340 -c "SELECT coalesce(external_reference, 'normal') || ':' || revoked_count FROM public.issue_connect_link_codes('$WS', 'acme', '$USR', 'facebook', '$1'::jsonb)"
}

assert_eq "fresh reference revoked_count" \
  "$(issue_counts "[{\"code_hash\":\"$HASH1\",\"external_reference\":\"143\",\"expected_fb_account_id\":null,\"expected_display_name\":null,\"expires_at\":null}]")" \
  "143:0"
assert_eq "replacement reference revoked_count" \
  "$(issue_counts "[{\"code_hash\":\"$HASH2\",\"external_reference\":\"143\",\"expected_fb_account_id\":null,\"expected_display_name\":null,\"expires_at\":null}]")" \
  "143:1"
assert_eq "exactly one active code after replacement" \
  "$(q spec340 "SELECT count(*) FROM connect_link_codes WHERE external_reference = '143' AND revoked_at IS NULL")" \
  "1"

# Mixed bulk: 143 replaced again, 144 fresh, 145 fresh.
assert_eq "mixed bulk revoked counts in order" \
  "$(issue_counts "[{\"code_hash\":\"$HASH3\",\"external_reference\":\"143\",\"expected_fb_account_id\":null,\"expected_display_name\":null,\"expires_at\":null},{\"code_hash\":\"$HASH4\",\"external_reference\":\"144\",\"expected_fb_account_id\":null,\"expected_display_name\":null,\"expires_at\":null},{\"code_hash\":\"$HASH5\",\"external_reference\":\"145\",\"expected_fb_account_id\":null,\"expected_display_name\":null,\"expires_at\":null}]" | paste -sd, -)" \
  "143:1,144:0,145:0"

assert_eq "normal code revoked_count" \
  "$(issue_counts "[{\"code_hash\":\"$HASH6\",\"external_reference\":null,\"expected_fb_account_id\":null,\"expected_display_name\":null,\"expires_at\":\"2099-01-01T00:00:00Z\"}]")" \
  "normal:0"

# Old callers selecting only the original columns keep working after
# the migration (additive return column).
assert_eq "old caller column selection still works" \
  "$(q spec340 "SELECT count(*) FROM (SELECT id, external_reference FROM public.issue_connect_link_codes('$WS', 'acme', '$USR', 'facebook', '[{\"code_hash\":\"$HASH7\",\"external_reference\":\"146\",\"expected_fb_account_id\":null,\"expected_display_name\":null,\"expires_at\":null}]'::jsonb)) issued")" \
  "1"

assert_eq "service_role can execute issue" \
  "$(q spec340 "SELECT has_function_privilege('service_role', 'public.issue_connect_link_codes(uuid, text, uuid, public.platform, jsonb)', 'execute')")" \
  "t"
assert_eq "authenticated cannot execute issue" \
  "$(q spec340 "SELECT has_function_privilege('authenticated', 'public.issue_connect_link_codes(uuid, text, uuid, public.platform, jsonb)', 'execute')")" \
  "f"
assert_eq "anon cannot execute issue" \
  "$(q spec340 "SELECT has_function_privilege('anon', 'public.issue_connect_link_codes(uuid, text, uuid, public.platform, jsonb)', 'execute')")" \
  "f"
assert_eq "issue not security definer" \
  "$(q spec340 "SELECT prosecdef FROM pg_proc WHERE proname = 'issue_connect_link_codes'")" \
  "f"
DENIED_OUT="$(runuser -u nobody -- env HOME="$BASE/home" "$BIN/psql" -h "$SOCK" -p "$PORT" -U postgres -d spec340 -v ON_ERROR_STOP=1 -t -A -c "SET ROLE authenticated; SELECT * FROM public.issue_connect_link_codes('$WS', 'acme', '$USR', 'facebook', '[]'::jsonb)" 2>&1 || true)"
case "$DENIED_OUT" in
  *"permission denied for function"*) echo "  ok: authenticated issue call denied" ;;
  *) fail "authenticated issue call did not fail with a permission error: $DENIED_OUT" ;;
esac

note "re-apply spec 340"
psql_nb spec340 -f "$BASE/migration340.sql" >/dev/null
HASH8=$(printf '2%.0s' $(seq 64))
assert_eq "replacement after re-apply revoked_count" \
  "$(issue_counts "[{\"code_hash\":\"$HASH8\",\"external_reference\":\"143\",\"expected_fb_account_id\":null,\"expected_display_name\":null,\"expires_at\":null}]")" \
  "143:1"
assert_eq "still exactly one active code after re-apply" \
  "$(q spec340 "SELECT count(*) FROM connect_link_codes WHERE external_reference = '143' AND revoked_at IS NULL")" \
  "1"

echo
echo "PASS: spec 340 revoked_count verified (fresh 0, replacement 1, mixed bulk exact, normal 0, old caller compatible, grants, idempotent)"
