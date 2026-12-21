-- Posting settings pool caps 50 -> 3,000 per pool (spec 359, owner
-- order 2026-12-21: "change Posting settings cap 50 texts + 50 images
-- per workspace to full 3,000 per niche").
--
-- Cap is PER POOL: caption texts, comment texts, and comment images
-- each hold at most 3,000 entries per workspace. The contracts
-- constant POSTING_POOL_MAX = 3000 is the single source of truth;
-- these CHECKs mirror it. Existing pools are untouched (no content
-- migration); over-cap writes fail loud on the CHECK, never truncate.
--
-- Publish-path cost: a 3,000-entry text pool is ~335 KB of JSON.
-- Loading full pools per publish (spec 357 shape) would move
-- ~335 KB-1 MB per post. Instead the pick now happens in SQL:
-- pick_posting_pool_entry returns a one-element array holding one
-- uniformly random entry (independent call per pool, same semantics
-- as the worker's pickRandom), and both publish paths embed only
-- those singletons. Transfer + worker parse per publish drops to
-- <1 KB of pool data regardless of pool size. Postgres still reads
-- the settings row itself; no normalized pool table is introduced.
--
-- Deploy order: an old worker against the new context works
-- unchanged (singleton pools parse as ordinary pools). A new web
-- save above 50 before this migration lands fails loud on the old
-- CHECK. Reverse restores the 50 caps and spec 357's context.

-- Replace the three pool-cap CHECKs (unnamed in spec 357, so drop by
-- definition match) with named 3,000 caps.
DO $$
DECLARE
  c RECORD;
BEGIN
  FOR c IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'public.workspace_posting_settings'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%jsonb_array_length%'
  LOOP
    EXECUTE format(
      'ALTER TABLE public.workspace_posting_settings DROP CONSTRAINT %I',
      c.conname);
  END LOOP;
END
$$;

ALTER TABLE public.workspace_posting_settings
  ADD CONSTRAINT workspace_posting_settings_caption_texts_cap
    CHECK (jsonb_array_length(caption_start_texts) <= 3000),
  ADD CONSTRAINT workspace_posting_settings_comment_texts_cap
    CHECK (jsonb_array_length(first_comment_texts) <= 3000),
  ADD CONSTRAINT workspace_posting_settings_comment_images_cap
    CHECK (jsonb_array_length(first_comment_images) <= 3000);

-- One uniformly random entry from a pool, as a one-element array so
-- the envelope/row shape the worker already parses is unchanged.
-- Empty or non-array pools pick nothing ('[]').
CREATE OR REPLACE FUNCTION public.pick_posting_pool_entry(p_pool JSONB)
RETURNS JSONB
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT CASE
    WHEN p_pool IS NULL
      OR jsonb_typeof(p_pool) <> 'array'
      OR jsonb_array_length(p_pool) = 0
    THEN '[]'::jsonb
    ELSE jsonb_build_array(
      p_pool -> floor(random() * jsonb_array_length(p_pool))::int)
  END;
$$;

REVOKE EXECUTE ON FUNCTION public.pick_posting_pool_entry(JSONB)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pick_posting_pool_entry(JSONB)
  TO service_role;

-- The workspace posting-defaults row with each enabled pool reduced
-- to its picked singleton (disabled pools arrive empty). NULL when
-- the workspace has no row (blank start). Used by the Schedule
-- publish context below and directly by the ADU tick.
CREATE OR REPLACE FUNCTION public.load_workspace_posting_defaults(
  p_workspace_id UUID
)
RETURNS JSONB
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT jsonb_build_object(
           'workspace_id', s.workspace_id,
           'caption_start_enabled', s.caption_start_enabled,
           'caption_start_texts',
             CASE WHEN s.caption_start_enabled
               THEN public.pick_posting_pool_entry(s.caption_start_texts)
               ELSE '[]'::jsonb END,
           'first_comment_enabled', s.first_comment_enabled,
           'first_comment_texts',
             CASE WHEN s.first_comment_enabled
               THEN public.pick_posting_pool_entry(s.first_comment_texts)
               ELSE '[]'::jsonb END,
           'first_comment_images',
             CASE WHEN s.first_comment_enabled
               THEN public.pick_posting_pool_entry(s.first_comment_images)
               ELSE '[]'::jsonb END,
           'created_at', s.created_at,
           'updated_at', s.updated_at
         )
  FROM public.workspace_posting_settings s
  WHERE s.workspace_id = p_workspace_id;
$$;

REVOKE EXECUTE ON FUNCTION public.load_workspace_posting_defaults(UUID)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.load_workspace_posting_defaults(UUID)
  TO service_role;


CREATE OR REPLACE FUNCTION public.load_publish_context(
  p_queue_item_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_item JSONB;
  v_destination JSONB;
  v_account JSONB;
  v_carousel_media JSONB := '[]'::jsonb;
  v_posting_defaults JSONB;
  v_defaults_error TEXT;
  v_destination_id UUID;
  v_platform TEXT;
  v_kind TEXT;
  v_status TEXT;
  v_external_post_id TEXT;
  v_account_id UUID;
  v_destination_workspace_id UUID;
BEGIN
  SELECT to_jsonb(qi), qi.destination_id, qi.platform::text, qi.kind,
         qi.status, qi.external_post_id
    INTO v_item, v_destination_id, v_platform, v_kind, v_status,
         v_external_post_id
  FROM public.queue_items qi
  WHERE qi.id = p_queue_item_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'item', NULL,
      'destination', NULL,
      'account', NULL,
      'carousel_media', '[]'::jsonb,
      'posting_defaults', NULL,
      'posting_defaults_error', NULL
    );
  END IF;

  -- Only a publishing item with no stored external post id can reach
  -- destination/account/media/defaults in the consumer (every other
  -- shape skips or settles from the stored id first).
  IF v_status = 'publishing' AND v_external_post_id IS NULL THEN
    SELECT to_jsonb(d), d.account_id, d.workspace_id
      INTO v_destination, v_account_id, v_destination_workspace_id
    FROM public.destinations d
    WHERE d.id = v_destination_id;

    IF FOUND THEN
      SELECT to_jsonb(sa)
        INTO v_account
      FROM public.social_accounts sa
      WHERE sa.id = v_account_id;

      IF v_platform = 'facebook' THEN
        -- Spec 301: a posting-defaults read failure never blocks a
        -- post. Catch it here and return it for the consumer to log
        -- loudly while publishing the stored caption/comment.
        BEGIN
          -- Spec 359: pools arrive already reduced to the one
          -- randomly picked entry per pool (or []), never the full
          -- pool — a 3,000-entry pool must not ride every publish.
          v_posting_defaults :=
            public.load_workspace_posting_defaults(
              v_destination_workspace_id);
        EXCEPTION WHEN OTHERS THEN
          v_posting_defaults := NULL;
          v_defaults_error := SQLERRM;
        END;
      END IF;
    END IF;

    IF v_kind = 'carousel' THEN
      -- Bounded exactly as the consumer load was: MAX+1 rows, enough
      -- to prove overflow; shape validation stays in the consumer.
      SELECT COALESCE(jsonb_agg(to_jsonb(m) ORDER BY m.position),
                      '[]'::jsonb)
        INTO v_carousel_media
      FROM (
        SELECT *
        FROM public.queue_item_media
        WHERE queue_item_id = p_queue_item_id
        ORDER BY position ASC
        LIMIT 11
      ) m;
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'item', v_item,
    'destination', v_destination,
    'account', v_account,
    'carousel_media', v_carousel_media,
    'posting_defaults', v_posting_defaults,
    'posting_defaults_error', v_defaults_error
  );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.load_publish_context(UUID)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.load_publish_context(UUID)
  TO service_role;
