#!/usr/bin/env bash
# Scratch verification for spec 323 (carousel queue_item_media):
#   supabase/migrations/20261215170000_spec323_carousel_queue_item_media.sql
#   supabase/migrations/reverse/20261215170000_spec323_carousel_queue_item_media.sql
#
# What this proves, on a throwaway PostgreSQL 17 cluster (pgserver
# binaries, run as `nobody` — postgres refuses root) with the live
# table shapes the migration touches. Nothing touches the live DB.
#
#   Run A — the real migration:
#       * queue_item_media exists with RLS on and the workspace-
#         owner policy; unique (queue_item_id, position) holds;
#         deleting the parent item cascades the media rows away;
#       * enqueue_carousel_queue_item inserts item + ordered media
#         atomically: kind carousel, primary media mirrors photo 0,
#         queue_seq is next for the destination, positions 0..n-1
#         in input order;
#       * refusals raise and insert nothing: 1 photo, 11 photos,
#         non-Facebook platform, destination in another workspace,
#         a photo with no media_url;
#       * slot backfill: image slots gain carousel exactly once,
#         non-image slots untouched, the column default gains
#         carousel;
#       * grants: service_role can execute the RPC, authenticated
#         cannot (privilege check AND a real denied call), and the
#         function IS security definer;
#       * RLS: the workspace owner reads the media rows as
#         authenticated; another user reads none.
#   Run B — idempotency: re-applying the migration changes nothing
#     (no duplicate 'carousel' in slot kinds).
#   Run C — reverse migration: function and table gone, carousel
#     removed from slot kinds, default restored.
#   Run D — negative control: a mutant whose backfill keys on
#     'video' instead of 'image' must NOT add carousel to the
#     image slot. If it does, the harness cannot catch a backfill
#     regression and the script exits non-zero.
#
# Usage: bash supabase/migrations/tests/spec323-carousel-queue-item-media-migration.test.sh
# Exits 0 only if every assertion passes. The scratch cluster lives
# in ~/workspace/tmpdir/pg323 (kept after the run for inspection);
# re-running the script rebuilds it from scratch.
set -euo pipefail

BIN=/home/hatch/pgvenv/lib/python3.12/site-packages/pgserver/pginstall/bin
BASE=/home/hatch/workspace/tmpdir/pg323
SOCK="$BASE/sock"
PORT=54333
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
MIGRATION="$ROOT/supabase/migrations/20261215170000_spec323_carousel_queue_item_media.sql"
REVERSE="$ROOT/supabase/migrations/reverse/20261215170000_spec323_carousel_queue_item_media.sql"

W1=11111111-1111-4111-8111-111111111111
W2=22222222-2222-4222-8222-222222222222
OWNER=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa
OTHER=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb
DEST=33333333-3333-4333-8333-333333333333

# --- helpers ---------------------------------------------------------------
fail() { echo "FAIL: $*" >&2; exit 1; }
note() { echo "== $*"; }
psql_nb() { # db, then psql args
  local db="$1"; shift
  runuser -u nobody -- env HOME="$BASE/home" "$BIN/psql" -h "$SOCK" -p "$PORT" -U postgres -d "$db" -v ON_ERROR_STOP=1 -q -t -A "$@"
}
assert_eq() { # label, got, want
  if [ "$2" != "$3" ]; then fail "$1: got $2, want $3"; fi
  echo "  ok: $1 = $2"
}
scalar() { psql_nb "$1" -c "$2" | tr -d ' \r\n'; }

# --- cluster ----------------------------------------------------------------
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

# --- fixture (shared by all runs; $1 = db name) ------------------------------
seed_fixture() {
  local db="$1"
  psql_nb postgres -c "DROP DATABASE IF EXISTS $db" >/dev/null
  psql_nb postgres -c "CREATE DATABASE $db" >/dev/null
  psql_nb "$db" -c "DO \$\$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF; END \$\$;" >/dev/null
  psql_nb "$db" -c "DO \$\$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF; END \$\$;" >/dev/null
  psql_nb "$db" -c "DO \$\$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF; END \$\$;" >/dev/null
  psql_nb "$db" <<SQL
CREATE TYPE public.platform AS ENUM ('facebook','instagram','threads','youtube','x','tiktok');
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE
  AS \$\$ SELECT NULLIF(current_setting('test.uid', true), '')::uuid \$\$;
CREATE TABLE public.workspaces (
  id UUID PRIMARY KEY, owner_id UUID NOT NULL
);
CREATE TABLE public.destinations (
  id UUID PRIMARY KEY,
  workspace_id UUID NOT NULL REFERENCES public.workspaces(id),
  platform public.platform NOT NULL
);
CREATE TABLE public.posting_slots (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  destination_id UUID NOT NULL REFERENCES public.destinations(id) ON DELETE CASCADE,
  kind TEXT[] NOT NULL DEFAULT ARRAY['text','image','reel','video','story'],
  time_of_day TIME NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE public.queue_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  destination_id UUID NOT NULL REFERENCES public.destinations(id) ON DELETE CASCADE,
  platform public.platform NOT NULL,
  kind VARCHAR(20) NOT NULL CHECK (kind IN ('text','image','video','story','carousel')),
  platform_format VARCHAR(50) NULL,
  caption TEXT NOT NULL DEFAULT '',
  title TEXT NULL,
  first_comment TEXT NULL,
  media_item_id UUID NULL,
  media_url TEXT NULL,
  media_storage_key VARCHAR(500) NULL,
  link_url TEXT NULL,
  platform_options JSONB NOT NULL DEFAULT '{}'::jsonb,
  scheduled_time TIMESTAMPTZ NULL,
  slot_id UUID NULL,
  queue_seq BIGINT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'queued',
  retry_count INT NOT NULL DEFAULT 0,
  max_retries INT NOT NULL DEFAULT 3,
  idempotency_key TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Table privileges the RLS policy subquery needs (Supabase grants
-- these by default in production).
GRANT SELECT ON public.queue_items, public.workspaces TO authenticated;
INSERT INTO public.workspaces (id, owner_id) VALUES ('$W1', '$OWNER'), ('$W2', '$OTHER');
INSERT INTO public.destinations (id, workspace_id, platform) VALUES
  ('$DEST', '$W1', 'facebook');
-- Existing queued item at queue_seq 5: the carousel must land at 6.
INSERT INTO public.queue_items (workspace_id, destination_id, platform, kind, caption, queue_seq)
  VALUES ('$W1', '$DEST', 'facebook', 'image', 'existing', 5);
-- Slots: image (gains carousel), video-only (untouched),
-- already-carousel (no duplicate).
INSERT INTO public.posting_slots (id, destination_id, kind, time_of_day) VALUES
  ('d0000000-0000-4000-8000-000000000001', '$DEST', ARRAY['text','image','reel'], '09:00'),
  ('d0000000-0000-4000-8000-000000000002', '$DEST', ARRAY['video','reel'], '10:00'),
  ('d0000000-0000-4000-8000-000000000003', '$DEST', ARRAY['image','carousel'], '11:00');
SQL
}

enqueue_sql() { # workspace, platform, media-json -> SELECT of the RPC row summary
  echo "SELECT kind || '|' || queue_seq || '|' || media_url || '|' || COALESCE(media_storage_key,'-') || '|' || status FROM public.enqueue_carousel_queue_item('$1', '$DEST', '$2', 'cap', NULL, 'first', NULL, '{\"isAiGenerated\":true}'::jsonb, NULL, NULL, NULL, '$3'::jsonb)"
}
MEDIA3='[{"media_url":"https://cdn/a.jpg","media_storage_key":"k/a.jpg"},{"media_url":"https://cdn/b.jpg","media_storage_key":"k/b.jpg"},{"media_url":"https://cdn/c.jpg"}]'

# --- Run A: real migration ----------------------------------------------------
note "Run A — real migration"
seed_fixture spec323
psql_nb spec323 -f "$MIGRATION" >/dev/null

assert_eq "queue_item_media RLS enabled" \
  "$(scalar spec323 "SELECT relrowsecurity FROM pg_class WHERE relname='queue_item_media'")" "t"
assert_eq "workspace-owner policy exists" \
  "$(scalar spec323 "SELECT count(*) FROM pg_policies WHERE tablename='queue_item_media' AND policyname='queue_item_media_workspace_owner_access'")" "1"
assert_eq "image slot gained carousel" \
  "$(scalar spec323 "SELECT array_to_string(kind,',') FROM posting_slots WHERE id='d0000000-0000-4000-8000-000000000001'")" "text,image,reel,carousel"
assert_eq "video-only slot untouched" \
  "$(scalar spec323 "SELECT array_to_string(kind,',') FROM posting_slots WHERE id='d0000000-0000-4000-8000-000000000002'")" "video,reel"
assert_eq "already-carousel slot not duplicated" \
  "$(scalar spec323 "SELECT array_to_string(kind,',') FROM posting_slots WHERE id='d0000000-0000-4000-8000-000000000003'")" "image,carousel"
psql_nb spec323 -c "INSERT INTO posting_slots (destination_id, time_of_day) VALUES ('$DEST', '12:00')" >/dev/null
assert_eq "new slot default includes carousel" \
  "$(scalar spec323 "SELECT 'carousel' = ANY(kind) FROM posting_slots WHERE time_of_day='12:00'")" "t"

assert_eq "RPC inserts carousel (kind|seq|primary|key|status)" \
  "$(scalar spec323 "$(enqueue_sql "$W1" facebook "$MEDIA3")")" \
  "carousel|6|https://cdn/a.jpg|k/a.jpg|queued"
assert_eq "media rows ordered by position" \
  "$(psql_nb spec323 -c "SELECT string_agg(position || ':' || media_url, ',' ORDER BY position) FROM queue_item_media" | tr -d '\r\n')" \
  "0:https://cdn/a.jpg,1:https://cdn/b.jpg,2:https://cdn/c.jpg"
ITEM_ID="$(scalar spec323 "SELECT id FROM queue_items WHERE kind='carousel'")"

# Unique position.
DUP_OUT="$(psql_nb spec323 -c "INSERT INTO queue_item_media (queue_item_id, position, media_url) VALUES ('$ITEM_ID', 0, 'https://cdn/dup.jpg')" 2>&1 || true)"
case "$DUP_OUT" in
  *"queue_item_media_item_position_unique"*) echo "  ok: duplicate position refused" ;;
  *) fail "duplicate position was not refused: $DUP_OUT" ;;
esac

# Refusals insert nothing.
for spec in \
  "one-photo|$W1|facebook|[{\"media_url\":\"https://cdn/a.jpg\"}]" \
  "eleven-photos|$W1|facebook|[$(printf '{"media_url":"https://cdn/%s.jpg"},' 1 2 3 4 5 6 7 8 9 10 11 | sed 's/,$//')]" \
  "non-facebook|$W1|instagram|$MEDIA3" \
  "wrong-workspace|$W2|facebook|$MEDIA3" \
  "empty-url|$W1|facebook|[{\"media_url\":\"\"},{\"media_url\":\"https://cdn/b.jpg\"}]"
do
  label="${spec%%|*}"; rest="${spec#*|}"
  ws="${rest%%|*}"; rest="${rest#*|}"
  platform="${rest%%|*}"; media="${rest#*|}"
  BEFORE="$(scalar spec323 "SELECT count(*) FROM queue_items")"
  OUT="$(psql_nb spec323 -c "$(enqueue_sql "$ws" "$platform" "$media")" 2>&1 || true)"
  case "$OUT" in
    *"ERROR"*) echo "  ok: refusal $label raised" ;;
    *) fail "refusal $label did not raise: $OUT" ;;
  esac
  assert_eq "refusal $label inserted nothing" \
    "$(scalar spec323 "SELECT count(*) FROM queue_items")" "$BEFORE"
done

# Grants + definer.
SIG="public.enqueue_carousel_queue_item(uuid,uuid,public.platform,text,text,text,text,jsonb,timestamptz,uuid,text,jsonb)"
assert_eq "service_role can execute" \
  "$(scalar spec323 "SELECT has_function_privilege('service_role', '$SIG', 'execute')")" "t"
assert_eq "authenticated cannot execute" \
  "$(scalar spec323 "SELECT has_function_privilege('authenticated', '$SIG', 'execute')")" "f"
assert_eq "anon cannot execute" \
  "$(scalar spec323 "SELECT has_function_privilege('anon', '$SIG', 'execute')")" "f"
assert_eq "security definer" \
  "$(scalar spec323 "SELECT prosecdef FROM pg_proc WHERE proname='enqueue_carousel_queue_item'")" "t"
DENIED_OUT="$(runuser -u nobody -- env HOME="$BASE/home" "$BIN/psql" -h "$SOCK" -p "$PORT" -U postgres -d spec323 -v ON_ERROR_STOP=1 -t -A -c "SET ROLE authenticated; SELECT 1 FROM public.enqueue_carousel_queue_item('$W1','$DEST','facebook','c',NULL,NULL,NULL,'{}'::jsonb,NULL,NULL,NULL,'$MEDIA3'::jsonb)" 2>&1 || true)"
case "$DENIED_OUT" in
  *"permission denied for function"*) echo "  ok: authenticated RPC call denied" ;;
  *) fail "authenticated RPC call did not fail with a permission error: $DENIED_OUT" ;;
esac

# RLS: owner reads, other user does not.
assert_eq "owner reads media rows under RLS" \
  "$(scalar spec323 "SET ROLE authenticated; SET test.uid='$OWNER'; SELECT count(*) FROM queue_item_media")" "3"
assert_eq "other user reads no media rows under RLS" \
  "$(scalar spec323 "SET ROLE authenticated; SET test.uid='$OTHER'; SELECT count(*) FROM queue_item_media")" "0"

# Cascade delete.
psql_nb spec323 -c "DELETE FROM queue_items WHERE id='$ITEM_ID'" >/dev/null
assert_eq "media rows cascade with parent item" \
  "$(scalar spec323 "SELECT count(*) FROM queue_item_media")" "0"

# --- Run B: idempotency -------------------------------------------------------
note "Run B — second run changes nothing"
psql_nb spec323 -f "$MIGRATION" >/dev/null
assert_eq "image slot still has carousel exactly once" \
  "$(scalar spec323 "SELECT array_to_string(kind,',') FROM posting_slots WHERE id='d0000000-0000-4000-8000-000000000001'")" "text,image,reel,carousel"

# --- Run C: reverse ------------------------------------------------------------
note "Run C — reverse migration"
psql_nb spec323 -f "$REVERSE" >/dev/null
assert_eq "queue_item_media dropped" \
  "$(scalar spec323 "SELECT to_regclass('public.queue_item_media') IS NULL")" "t"
assert_eq "RPC dropped" \
  "$(scalar spec323 "SELECT count(*) FROM pg_proc WHERE proname='enqueue_carousel_queue_item'")" "0"
assert_eq "carousel removed from slot kinds" \
  "$(scalar spec323 "SELECT count(*) FROM posting_slots WHERE 'carousel' = ANY(kind)")" "0"
psql_nb spec323 -c "INSERT INTO posting_slots (destination_id, time_of_day) VALUES ('$DEST', '13:00')" >/dev/null
assert_eq "slot default restored (no carousel)" \
  "$(scalar spec323 "SELECT 'carousel' = ANY(kind) FROM posting_slots WHERE time_of_day='13:00'")" "f"

# --- Run D: negative control ----------------------------------------------------
note "Run D — mutant backfill (video instead of image) must not touch the image slot"
seed_fixture spec323mutant
MUTANT="$BASE/mutant.sql"
sed "s/WHERE 'image' = ANY(kind)/WHERE 'video' = ANY(kind)/" "$MIGRATION" > "$MUTANT"
chmod o+r "$MUTANT"
[ -s "$MUTANT" ] || fail "mutant file is empty"
grep -q "WHERE 'video' = ANY(kind)" "$MUTANT" || fail "mutant did not swap the backfill key"
psql_nb spec323mutant -f "$MUTANT" >/dev/null
assert_eq "mutant leaves image slot without carousel" \
  "$(scalar spec323mutant "SELECT array_to_string(kind,',') FROM posting_slots WHERE id='d0000000-0000-4000-8000-000000000001'")" "text,image,reel"
assert_eq "mutant adds carousel to the video slot instead" \
  "$(scalar spec323mutant "SELECT array_to_string(kind,',') FROM posting_slots WHERE id='d0000000-0000-4000-8000-000000000002'")" "video,reel,carousel"

echo
echo "PASS: spec 323 carousel migration verified (table+RLS, atomic RPC, refusals, slot backfill, grants, reverse, mutant)"
