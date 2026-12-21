-- Reverse of spec 359: pool caps back to 50, full pools embedded in
-- the publish context again (spec 357 shape), pick functions dropped.
--
-- WARNING: re-adding the 50 caps fails loud if any workspace pool
-- already holds more than 50 entries. Trim pools to 50 or fewer
-- before running this reverse; it never truncates data itself.
-- Pair with a worker rollback (the ADU tick's picked-defaults RPC
-- goes away with this reverse).


CREATE OR REPLACE FUNCTION public.load_publish_context(
  p_queue_item_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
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
          SELECT jsonb_build_object(
                   'workspace_id', s.workspace_id,
                   'caption_start_enabled', s.caption_start_enabled,
                   'caption_start_texts', s.caption_start_texts,
                   'first_comment_enabled', s.first_comment_enabled,
                   'first_comment_texts', s.first_comment_texts,
                   'first_comment_images', s.first_comment_images,
                   'created_at', s.created_at,
                   'updated_at', s.updated_at
                 )
            INTO v_posting_defaults
          FROM public.workspace_posting_settings s
          WHERE s.workspace_id = v_destination_workspace_id;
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

ALTER TABLE public.workspace_posting_settings
  DROP CONSTRAINT workspace_posting_settings_caption_texts_cap,
  DROP CONSTRAINT workspace_posting_settings_comment_texts_cap,
  DROP CONSTRAINT workspace_posting_settings_comment_images_cap;

ALTER TABLE public.workspace_posting_settings
  ADD CONSTRAINT workspace_posting_settings_caption_texts_cap
    CHECK (jsonb_array_length(caption_start_texts) <= 50),
  ADD CONSTRAINT workspace_posting_settings_comment_texts_cap
    CHECK (jsonb_array_length(first_comment_texts) <= 50),
  ADD CONSTRAINT workspace_posting_settings_comment_images_cap
    CHECK (jsonb_array_length(first_comment_images) <= 50);

DROP FUNCTION IF EXISTS public.load_workspace_posting_defaults(UUID);
DROP FUNCTION IF EXISTS public.pick_posting_pool_entry(JSONB);
