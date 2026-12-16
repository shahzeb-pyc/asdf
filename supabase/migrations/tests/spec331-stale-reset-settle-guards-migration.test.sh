#!/usr/bin/env bash
# Scratch verification for spec 331 (stale-reset terminal transition
# + settle guards + stale-reset logging):
#   supabase/migrations/20261216210000_spec331_stale_reset_settle_guards.sql
#
# What this proves, on a throwaway PostgreSQL cluster (pgserver
# binaries, run as `nobody` — postgres refuses root) seeded with the
# OLD function definitions verbatim (reset + mark_failed from
# 20261030130000, mark_downloaded from 20261113120000, grant closure
# from 20261030140000). Nothing touches the live DB.
#
#   Run A — the real migration over the old definitions:
#       * stuck row (processing, retries=3, old claim) ->
#         download_failed + download_failed_at + outcome 'failed'
#         with platform; retries<3 old claim -> pending + outcome
#         'reset' with ids/platform; fresh processing and
#         null-claimed_at rows untouched.
#       * mark_downloaded/mark_failed with the correct claim token
#         settle (true); wrong/old token settles nothing (false);
#         mark_downloaded on pending no longer settles (false,
#         deliberate); null-token mark_failed cannot flip a
#         downloaded row (status guard); old-style calls without the
#         token argument still resolve and settle a processing row.
#       * mark_failed tail preserved: >50 download_failed rows
#         suspends the config, exactly 50 does not.
#       * grants: security definer, service_role only, one function
#         per name (old signatures gone).
#   Run B — idempotency: re-applying the migration succeeds and the
#     guards still hold.
#   Run C — negative control: OLD definitions only, the three bugs
#     reproduce (stuck row stays processing forever, late
#     mark_failed flips a downloaded row, mark_downloaded settles a
#     pending row). If they do not reproduce, this rig cannot catch
#     the bug and exits non-zero.
#
# Usage: bash supabase/migrations/tests/spec331-stale-reset-settle-guards-migration.test.sh
# Exits 0 only if every assertion passes. The scratch cluster lives
# in ~/workspace/tmpdir/pg331; re-running rebuilds it from scratch.
set -euo pipefail

BIN=/home/hatch/pgvenv/lib/python3.12/site-packages/pgserver/pginstall/bin
BASE=/home/hatch/workspace/tmpdir/pg331
SOCK="$BASE/sock"
PORT=54331
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
MIGRATION="$ROOT/supabase/migrations/20261216210000_spec331_stale_reset_settle_guards.sql"

C_TIKTOK=11111111-1111-4111-8111-111111111111
C_YOUTUBE=22222222-2222-4222-8222-222222222222
C_SUSPEND=33333333-3333-4333-8333-333333333333
C_NOSUSPEND=44444444-4444-4444-8444-444444444444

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
chown nobody:nogroup "$BASE/migration.sql"
MIGRATION="$BASE/migration.sql"
runuser -u nobody -- env HOME="$BASE/home" "$BIN/initdb" -D "$BASE/data" --auth=trust --encoding=utf8 -U postgres >/dev/null
runuser -u nobody -- env HOME="$BASE/home" "$BIN/pg_ctl" -D "$BASE/data" \
  -o "-k $SOCK -p $PORT -c listen_addresses=''" -l "$BASE/pg.log" start >/dev/null
sleep 2
trap 'runuser -u nobody -- env HOME="$BASE/home" "$BIN/pg_ctl" -D "$BASE/data" -m fast stop >/dev/null 2>&1 || true' EXIT

# --- fixture: minimal tables + OLD definitions verbatim ---------------------
seed_fixture() { # $1 = db name
  local db="$1"
  psql_nb postgres -c "DROP DATABASE IF EXISTS $db" >/dev/null
  psql_nb postgres -c "CREATE DATABASE $db" >/dev/null
  psql_nb "$db" <<SQL >/dev/null
DO \$\$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon NOLOGIN; END IF; END \$\$;
DO \$\$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF; END \$\$;
DO \$\$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF; END \$\$;
CREATE TABLE public.adu_configs (
  id uuid PRIMARY KEY,
  source_platform text NOT NULL,
  status text NOT NULL DEFAULT 'active',
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.adu_reels (
  id uuid PRIMARY KEY,
  config_id uuid REFERENCES public.adu_configs(id),
  status text NOT NULL,
  media_object_key text,
  media_size_bytes bigint,
  media_content_type text,
  media_sha256 text,
  media_url text,
  caption text,
  downloaded_at timestamptz,
  download_retries int NOT NULL DEFAULT 0,
  download_claimed_at timestamptz,
  download_failed_at timestamptz
);
INSERT INTO public.adu_configs (id, source_platform) VALUES
  ('$C_TIKTOK','tiktok'), ('$C_YOUTUBE','youtube'),
  ('$C_SUSPEND','facebook'), ('$C_NOSUSPEND','instagram');

-- OLD reset (20261030130000:102, never redefined before spec 331).
CREATE OR REPLACE FUNCTION public.reset_stale_adu_reel_downloads(p_stale_minutes int DEFAULT 40)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS \$\$
DECLARE v_reset_count integer;
BEGIN
  UPDATE public.adu_reels
  SET status = 'pending', download_claimed_at = NULL
  WHERE status = 'processing'
    AND download_claimed_at IS NOT NULL
    AND download_claimed_at < now() - make_interval(mins => p_stale_minutes)
    AND download_retries < 3;
  GET DIAGNOSTICS v_reset_count = ROW_COUNT;
  RETURN v_reset_count;
END \$\$;

-- OLD mark_downloaded (20261113120000, clear-claim version).
CREATE OR REPLACE FUNCTION public.mark_adu_reel_downloaded(
  p_reel_id uuid, p_media_object_key text, p_media_size_bytes bigint,
  p_media_content_type text, p_media_sha256 text, p_reel_caption text,
  p_media_url text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS \$\$
BEGIN
  UPDATE public.adu_reels
  SET status = 'downloaded',
    media_object_key = p_media_object_key,
    media_size_bytes = p_media_size_bytes,
    media_content_type = p_media_content_type,
    media_sha256 = p_media_sha256,
    media_url = coalesce(p_media_url, media_url),
    caption = coalesce(nullif(trim(p_reel_caption), ''), caption, '...'),
    downloaded_at = now(),
    download_retries = 0,
    download_claimed_at = NULL
  WHERE id = p_reel_id AND status IN ('pending', 'processing');
END \$\$;

-- OLD mark_failed (20261030130000:258, no status guard, tail logic).
CREATE OR REPLACE FUNCTION public.mark_adu_reel_download_failed(p_reel_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS \$\$
DECLARE v_config_id uuid; v_failed_count int; v_new_status text;
BEGIN
  UPDATE public.adu_reels
  SET status = CASE WHEN download_retries >= 3 THEN 'download_failed' ELSE 'pending' END,
    download_failed_at = CASE WHEN download_retries >= 3 THEN now() ELSE NULL END,
    download_claimed_at = NULL
  WHERE id = p_reel_id
  RETURNING config_id, status INTO v_config_id, v_new_status;
  IF v_config_id IS NOT NULL AND v_new_status = 'download_failed' THEN
    SELECT count(*)::int INTO v_failed_count FROM public.adu_reels r
    WHERE r.config_id = v_config_id AND r.status = 'download_failed';
    IF v_failed_count > 50 THEN
      UPDATE public.adu_configs c SET status = 'creator_suspended', updated_at = now()
      WHERE c.id = v_config_id AND c.status = 'active';
    END IF;
  END IF;
END \$\$;

-- Grant closure (20261030140000) on the old signatures.
REVOKE EXECUTE ON FUNCTION public.reset_stale_adu_reel_downloads(integer) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reset_stale_adu_reel_downloads(integer) TO service_role;
REVOKE EXECUTE ON FUNCTION public.mark_adu_reel_downloaded(uuid, text, bigint, text, text, text, text) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.mark_adu_reel_downloaded(uuid, text, bigint, text, text, text, text) TO service_role;
REVOKE EXECUTE ON FUNCTION public.mark_adu_reel_download_failed(uuid) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.mark_adu_reel_download_failed(uuid) TO service_role;
SQL
}

reel() { echo "a0000000-0000-4000-8000-0000000000$1"; }

# --- Run A: real migration ---------------------------------------------------
note "Run A — real migration over old definitions"
seed_fixture spec331
psql_nb spec331 <<SQL >/dev/null
INSERT INTO public.adu_reels (id, config_id, status, download_retries, download_claimed_at) VALUES
  ('$(reel 01)', '$C_TIKTOK', 'processing', 3, now() - interval '2 hours'),
  ('$(reel 02)', '$C_YOUTUBE', 'processing', 1, now() - interval '2 hours'),
  ('$(reel 03)', '$C_TIKTOK', 'processing', 1, now()),
  ('$(reel 04)', '$C_TIKTOK', 'processing', 3, NULL);
SQL
psql_nb spec331 -f "$MIGRATION" >/dev/null

# Reset: stuck -> failed/tiktok, retries<3 -> reset/youtube, others untouched.
assert_eq "reset rows (id|platform|outcome, sorted)" \
  "$(scalar spec331 "SELECT string_agg(reel_id::text||'|'||source_platform||'|'||outcome, ',' ORDER BY reel_id) FROM public.reset_stale_adu_reel_downloads(40)")" \
  "$(reel 01)|tiktok|failed,$(reel 02)|youtube|reset"
assert_eq "stuck row terminal" \
  "$(scalar spec331 "SELECT status||'|'||(download_failed_at IS NOT NULL)||'|'||(download_claimed_at IS NULL) FROM public.adu_reels WHERE id='$(reel 01)'")" \
  "download_failed|true|true"
assert_eq "reset row pending, claim cleared" \
  "$(scalar spec331 "SELECT status||'|'||(download_claimed_at IS NULL) FROM public.adu_reels WHERE id='$(reel 02)'")" \
  "pending|true"
assert_eq "fresh processing untouched" \
  "$(scalar spec331 "SELECT status||'|'||(download_claimed_at IS NOT NULL) FROM public.adu_reels WHERE id='$(reel 03)'")" \
  "processing|true"
assert_eq "null-claimed_at untouched" \
  "$(scalar spec331 "SELECT status FROM public.adu_reels WHERE id='$(reel 04)'")" \
  "processing"
assert_eq "second reset is a no-op" \
  "$(scalar spec331 "SELECT count(*) FROM public.reset_stale_adu_reel_downloads(40)")" "0"

# Settle guards.
psql_nb spec331 <<SQL >/dev/null
INSERT INTO public.adu_reels (id, config_id, status, download_retries, download_claimed_at) VALUES
  ('$(reel 11)', '$C_YOUTUBE', 'processing', 1, '2026-12-16T10:00:00Z'),
  ('$(reel 12)', '$C_YOUTUBE', 'pending', 1, NULL),
  ('$(reel 13)', '$C_TIKTOK', 'processing', 1, '2026-12-16T10:05:00Z'),
  ('$(reel 14)', '$C_TIKTOK', 'processing', 3, '2026-12-16T10:10:00Z'),
  ('$(reel 15)', '$C_YOUTUBE', 'downloaded', 0, NULL),
  ('$(reel 16)', '$C_TIKTOK', 'processing', 1, '2026-12-16T10:15:00Z'),
  ('$(reel 17)', '$C_YOUTUBE', 'processing', 2, '2026-12-16T10:20:00Z');
SQL
assert_eq "mark_downloaded wrong token rejected" \
  "$(scalar spec331 "SELECT public.mark_adu_reel_downloaded('$(reel 11)','k.mp4',10,'video/mp4','sha','cap','https://x.invalid/k.mp4','2026-12-16T09:00:00Z')")" "f"
assert_eq "wrong-token row still processing" \
  "$(scalar spec331 "SELECT status FROM public.adu_reels WHERE id='$(reel 11)'")" "processing"
assert_eq "mark_downloaded correct token settles" \
  "$(scalar spec331 "SELECT public.mark_adu_reel_downloaded('$(reel 11)','k.mp4',10,'video/mp4','sha','cap','https://x.invalid/k.mp4','2026-12-16T10:00:00Z')")" "t"
assert_eq "downloaded row claim cleared, retries reset" \
  "$(scalar spec331 "SELECT status||'|'||download_retries||'|'||(download_claimed_at IS NULL) FROM public.adu_reels WHERE id='$(reel 11)'")" \
  "downloaded|0|true"
assert_eq "mark_downloaded on pending rejected (deliberate)" \
  "$(scalar spec331 "SELECT public.mark_adu_reel_downloaded('$(reel 12)','k.mp4',10,'video/mp4','sha','cap')")" "f"
assert_eq "pending row unchanged" \
  "$(scalar spec331 "SELECT status FROM public.adu_reels WHERE id='$(reel 12)'")" "pending"
assert_eq "mark_failed correct token settles to pending" \
  "$(scalar spec331 "SELECT public.mark_adu_reel_download_failed('$(reel 13)','2026-12-16T10:05:00Z')")" "t"
assert_eq "failed-to-pending row shape" \
  "$(scalar spec331 "SELECT status||'|'||(download_claimed_at IS NULL)||'|'||(download_failed_at IS NULL) FROM public.adu_reels WHERE id='$(reel 13)'")" \
  "pending|true|true"
assert_eq "mark_failed at retries=3 settles terminal" \
  "$(scalar spec331 "SELECT public.mark_adu_reel_download_failed('$(reel 14)','2026-12-16T10:10:00Z')")" "t"
assert_eq "terminal failed row shape" \
  "$(scalar spec331 "SELECT status||'|'||(download_failed_at IS NOT NULL) FROM public.adu_reels WHERE id='$(reel 14)'")" \
  "download_failed|true"
assert_eq "null-token mark_failed cannot flip downloaded" \
  "$(scalar spec331 "SELECT public.mark_adu_reel_download_failed('$(reel 15)')")" "f"
assert_eq "old-token mark_failed cannot flip downloaded" \
  "$(scalar spec331 "SELECT public.mark_adu_reel_download_failed('$(reel 15)','2026-12-16T08:00:00Z')")" "f"
assert_eq "downloaded row intact" \
  "$(scalar spec331 "SELECT status FROM public.adu_reels WHERE id='$(reel 15)'")" "downloaded"
assert_eq "old-style mark_failed (no token arg) settles processing" \
  "$(scalar spec331 "SELECT public.mark_adu_reel_download_failed('$(reel 16)')")" "t"
assert_eq "old-style mark_downloaded (no token arg) settles processing" \
  "$(scalar spec331 "SELECT public.mark_adu_reel_downloaded('$(reel 17)','k.mp4',10,'video/mp4','sha','cap')")" "t"

# mark_failed tail: >50 suspends, exactly 50 does not.
psql_nb spec331 <<SQL >/dev/null
INSERT INTO public.adu_reels (id, config_id, status, download_retries, download_claimed_at)
SELECT ('b0000000-0000-4000-8000-' || lpad(g::text, 12, '0'))::uuid, '$C_SUSPEND', 'download_failed', 3, NULL
FROM generate_series(1, 50) g;
INSERT INTO public.adu_reels (id, config_id, status, download_retries, download_claimed_at) VALUES
  ('$(reel 21)', '$C_SUSPEND', 'processing', 3, '2026-12-16T10:25:00Z');
INSERT INTO public.adu_reels (id, config_id, status, download_retries, download_claimed_at)
SELECT ('c0000000-0000-4000-8000-' || lpad(g::text, 12, '0'))::uuid, '$C_NOSUSPEND', 'download_failed', 3, NULL
FROM generate_series(1, 49) g;
INSERT INTO public.adu_reels (id, config_id, status, download_retries, download_claimed_at) VALUES
  ('$(reel 22)', '$C_NOSUSPEND', 'processing', 3, '2026-12-16T10:30:00Z');
SQL
assert_eq "suspend-path settle" \
  "$(scalar spec331 "SELECT public.mark_adu_reel_download_failed('$(reel 21)','2026-12-16T10:25:00Z')")" "t"
assert_eq "config suspended at 51 failed" \
  "$(scalar spec331 "SELECT status FROM public.adu_configs WHERE id='$C_SUSPEND'")" "creator_suspended"
assert_eq "no-suspend-path settle" \
  "$(scalar spec331 "SELECT public.mark_adu_reel_download_failed('$(reel 22)','2026-12-16T10:30:00Z')")" "t"
assert_eq "config active at exactly 50 failed" \
  "$(scalar spec331 "SELECT status FROM public.adu_configs WHERE id='$C_NOSUSPEND'")" "active"

# Grants + single definition per name.
assert_eq "one function per name, secdef, service_role only" \
  "$(scalar spec331 "SELECT count(*)||'|'||bool_and(p.prosecdef)||'|'||bool_and(has_function_privilege('service_role',p.oid,'EXECUTE'))||'|'||bool_or(has_function_privilege('anon',p.oid,'EXECUTE'))||'|'||bool_or(has_function_privilege('authenticated',p.oid,'EXECUTE'))||'|'||bool_or(has_function_privilege('public',p.oid,'EXECUTE')) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname IN ('reset_stale_adu_reel_downloads','mark_adu_reel_downloaded','mark_adu_reel_download_failed')")" \
  "3|true|true|false|false|false"

# --- Run B: idempotency -------------------------------------------------------
note "Run B — re-apply migration"
psql_nb spec331 -f "$MIGRATION" >/dev/null
assert_eq "guards hold after re-apply" \
  "$(scalar spec331 "SELECT public.mark_adu_reel_download_failed('$(reel 15)')")" "f"
echo "  ok: re-apply succeeded"

# --- Run C: negative control (old definitions must reproduce the bugs) -------
note "Run C — negative control on old definitions"
seed_fixture spec331old
psql_nb spec331old <<SQL >/dev/null
INSERT INTO public.adu_reels (id, config_id, status, download_retries, download_claimed_at) VALUES
  ('$(reel 01)', '$C_TIKTOK', 'processing', 3, now() - interval '41 days'),
  ('$(reel 15)', '$C_YOUTUBE', 'downloaded', 3, NULL),
  ('$(reel 12)', '$C_YOUTUBE', 'pending', 1, NULL);
SQL
assert_eq "OLD reset count excludes stuck row" \
  "$(scalar spec331old "SELECT public.reset_stale_adu_reel_downloads(40)")" "0"
assert_eq "OLD stuck row stays processing (terminal hole)" \
  "$(scalar spec331old "SELECT status FROM public.adu_reels WHERE id='$(reel 01)'")" "processing"
psql_nb spec331old -c "SELECT public.mark_adu_reel_download_failed('$(reel 15)')" >/dev/null
assert_eq "OLD late mark_failed flips downloaded row" \
  "$(scalar spec331old "SELECT status FROM public.adu_reels WHERE id='$(reel 15)'")" "download_failed"
psql_nb spec331old -c "SELECT public.mark_adu_reel_downloaded('$(reel 12)','k.mp4',10,'video/mp4','sha','cap')" >/dev/null
assert_eq "OLD mark_downloaded settles pending row" \
  "$(scalar spec331old "SELECT status FROM public.adu_reels WHERE id='$(reel 12)'")" "downloaded"

echo "ALL SPEC 331 MIGRATION TESTS PASSED"
