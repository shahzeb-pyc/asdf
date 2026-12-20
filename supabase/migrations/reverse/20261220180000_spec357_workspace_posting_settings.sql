-- Reverse of spec 357: restore the account-level table shape
-- (empty — the forward migration dropped its rows by owner
-- decision, so there is nothing to restore), drop the
-- per-workspace table, and restore spec 355's original
-- load_publish_context (account-row read + owner-missing flag).
-- Pair with a worker/web rollback: code expecting
-- workspace_posting_settings must not run against this schema.

CREATE TABLE IF NOT EXISTS public.user_posting_settings (
  user_id uuid PRIMARY KEY REFERENCES public.users (id) ON DELETE CASCADE,
  caption_start_enabled boolean NOT NULL DEFAULT false,
  caption_start_text text NOT NULL DEFAULT '',
  global_first_comment_enabled boolean NOT NULL DEFAULT false,
  global_first_comment_text text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.user_posting_settings ENABLE ROW LEVEL SECURITY;

DROP TABLE IF EXISTS public.workspace_posting_settings;

-- Spec 355 original RPC, restored verbatim.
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
  v_owner_missing BOOLEAN := false;
  v_defaults_error TEXT;
  v_destination_id UUID;
  v_platform TEXT;
  v_kind TEXT;
  v_status TEXT;
  v_external_post_id TEXT;
  v_account_id UUID;
  v_destination_workspace_id UUID;
  v_owner_id UUID;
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
      'posting_defaults_owner_missing', false,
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
          SELECT w.owner_id
            INTO v_owner_id
          FROM public.workspaces w
          WHERE w.id = v_destination_workspace_id;

          IF NOT FOUND OR v_owner_id IS NULL THEN
            v_owner_missing := true;
          ELSE
            SELECT jsonb_build_object(
                     'user_id', s.user_id,
                     'caption_start_enabled', s.caption_start_enabled,
                     'caption_start_text', s.caption_start_text,
                     'global_first_comment_enabled',
                       s.global_first_comment_enabled,
                     'global_first_comment_text',
                       s.global_first_comment_text,
                     'created_at', s.created_at,
                     'updated_at', s.updated_at
                   )
              INTO v_posting_defaults
            FROM public.user_posting_settings s
            WHERE s.user_id = v_owner_id;
          END IF;
        EXCEPTION WHEN OTHERS THEN
          v_posting_defaults := NULL;
          v_owner_missing := false;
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
    'posting_defaults_owner_missing', v_owner_missing,
    'posting_defaults_error', v_defaults_error
  );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.load_publish_context(UUID)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.load_publish_context(UUID)
  TO service_role;
