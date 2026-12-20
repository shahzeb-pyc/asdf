-- Spec 355: publish DB round-trip collapse + can_publish_for cost
-- (1M posts/day, publishing stage 2).
--
-- 1. load_publish_context(queue_item_id) -> JSONB: one round trip
--    carrying every row the publish consumer used to load
--    sequentially (queue item, destination, social account, bounded
--    carousel media list, Facebook posting-defaults inputs). Rows
--    travel raw; the consumer boundary-validates each with its
--    contracts row schema in the original order. Destination /
--    account / media / defaults are only fetched for a `publishing`
--    item with no stored external post id — the only shape that can
--    reach them. A posting-defaults read failure is caught and
--    returned as posting_defaults_error (spec 301: a defaults
--    failure never blocks a post); every other failure throws and
--    the queue message stays un-acked (fail loud).
--
-- 2. settle_publish_outcome(...) -> JSONB: one round trip running
--    settle_queue_item_outcome verbatim, then the best-effort
--    unmatched-flag refresh and optional fb_status marker, each in
--    its own exception block exactly as best-effort as the separate
--    calls were. Follower failures return in the envelope
--    (refresh_error / marker_error) for the consumer to log loud;
--    they never reopen the settle. The settle function itself is
--    not redefined, so spec 354 marker clearing is untouched.
--
-- 3. can_publish_for: same signature, same answer, imperative
--    short-circuits. Admin -> true and no-active-period -> false
--    before any usage work; a registered destination -> true
--    WITHOUT counting (the claim-path common case becomes index
--    probes only, independent of owner size — previously the
--    usage_count CTE could count every usage row the owner has on
--    every call). The unregistered path counts at most `cap`
--    countable rows (LIMIT cap), so an over-cap owner costs cap
--    index rows, never their whole usage. Countable predicate is
--    verbatim: platform total across sections, publish-now
--    features excluded, rows whose linked destination is
--    disconnected under the same owner excluded.
--
-- Deploy order: migration + worker ship on the same merge. A worker
-- starting before this migration lands fails publishes loud
-- (load_publish_context missing -> message un-acked -> queue retry)
-- until it applies; nothing publishes unguarded. An old worker
-- after the migration keeps the pre-355 call shape and works
-- unchanged (can_publish_for answer identical; new functions
-- unused).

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

CREATE OR REPLACE FUNCTION public.settle_publish_outcome(
  p_queue_item_id UUID,
  p_workspace_id UUID,
  p_destination_id UUID,
  p_outcome_status TEXT,
  p_external_post_id TEXT DEFAULT NULL,
  p_external_comment_id TEXT DEFAULT NULL,
  p_retry_count INT DEFAULT 0,
  p_retry_delay_seconds INT DEFAULT 300,
  p_error_code TEXT DEFAULT NULL,
  p_error_subcode TEXT DEFAULT NULL,
  p_error_message TEXT DEFAULT NULL,
  p_comment_warning TEXT DEFAULT NULL,
  p_target_destination_status TEXT DEFAULT NULL,
  p_target_account_status TEXT DEFAULT NULL,
  p_rate_usage_pct SMALLINT DEFAULT NULL,
  p_detail JSONB DEFAULT NULL,
  p_apply_fb_status_marker BOOLEAN DEFAULT false,
  p_fb_status_marker TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_result TEXT;
  v_refresh_error TEXT;
  v_marker_error TEXT;
BEGIN
  v_result := public.settle_queue_item_outcome(
    p_queue_item_id => p_queue_item_id,
    p_workspace_id => p_workspace_id,
    p_destination_id => p_destination_id,
    p_outcome_status => p_outcome_status,
    p_external_post_id => p_external_post_id,
    p_external_comment_id => p_external_comment_id,
    p_retry_count => p_retry_count,
    p_retry_delay_seconds => p_retry_delay_seconds,
    p_error_code => p_error_code,
    p_error_subcode => p_error_subcode,
    p_error_message => p_error_message,
    p_comment_warning => p_comment_warning,
    p_target_destination_status => p_target_destination_status,
    p_target_account_status => p_target_account_status,
    p_rate_usage_pct => p_rate_usage_pct,
    p_detail => p_detail
  );

  -- Best-effort followers, in the pre-355 order (refresh inside the
  -- settle call, marker after it). Each failure is caught and
  -- returned for the consumer to log loud; neither reopens the
  -- settle that already landed above.
  BEGIN
    PERFORM public.refresh_destination_unmatched_flag(p_destination_id);
  EXCEPTION WHEN OTHERS THEN
    v_refresh_error := SQLERRM;
  END;

  IF p_apply_fb_status_marker THEN
    BEGIN
      PERFORM public.apply_destination_fb_status_marker(
        p_destination_id, p_fb_status_marker
      );
    EXCEPTION WHEN OTHERS THEN
      v_marker_error := SQLERRM;
    END;
  END IF;

  RETURN jsonb_build_object(
    'result', v_result,
    'refresh_error', v_refresh_error,
    'marker_error', v_marker_error
  );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.settle_publish_outcome(
  UUID, UUID, UUID, TEXT, TEXT, TEXT, INT, INT, TEXT, TEXT, TEXT,
  TEXT, TEXT, TEXT, SMALLINT, JSONB, BOOLEAN, TEXT
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.settle_publish_outcome(
  UUID, UUID, UUID, TEXT, TEXT, TEXT, INT, INT, TEXT, TEXT, TEXT,
  TEXT, TEXT, TEXT, SMALLINT, JSONB, BOOLEAN, TEXT
) TO service_role;

-- can_publish_for: imperative short-circuits, identical answer.
-- Equivalence with the 20261113060000 body:
--   admin OR (workspace_has_active_period AND (registered OR
--   usage_count < cap)), where workspace_has_active_period is
--   itself admin OR active-period — so admin OR (active-period AND
--   (registered OR count < cap)). Cap comes from the active period
--   with the latest ends_at, exactly as before.
CREATE OR REPLACE FUNCTION public.can_publish_for(
  p_workspace_id uuid,
  p_platform text,
  p_destination_key text,
  p_at timestamp with time zone DEFAULT now(),
  p_section text DEFAULT NULL
)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_owner_id uuid;
  v_admin boolean;
  v_has_period boolean;
  v_cap integer;
  v_count bigint;
BEGIN
  SELECT w.owner_id,
         COALESCE(u.role = 'admin', false),
         p.id IS NOT NULL,
         p.cap
    INTO v_owner_id, v_admin, v_has_period, v_cap
  FROM public.workspaces w
  LEFT JOIN public.users u ON u.id = w.owner_id
  LEFT JOIN LATERAL (
    SELECT sp.id,
           CASE p_platform
             WHEN 'facebook' THEN sp.facebook_count
             WHEN 'instagram' THEN sp.instagram_count
             WHEN 'threads' THEN sp.threads_count
             WHEN 'x' THEN sp.x_count
             WHEN 'tiktok' THEN sp.tiktok_count
             WHEN 'youtube' THEN sp.youtube_count
             ELSE NULL
           END AS cap
    FROM public.subscription_periods sp
    WHERE sp.user_id = w.owner_id
      AND sp.superseded_at IS NULL
      AND sp.starts_at <= p_at
      AND sp.ends_at > p_at
    ORDER BY sp.ends_at DESC
    LIMIT 1
  ) p ON true
  WHERE w.id = p_workspace_id;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  -- Admin owners are exempt; no period/registered/count work.
  IF v_admin THEN
    RETURN true;
  END IF;

  IF NOT v_has_period THEN
    RETURN false;
  END IF;

  -- Already-registered destination: allowed without counting.
  -- This is the claim-path common case and must not scale with
  -- owner size.
  IF EXISTS (
    SELECT 1
    FROM public.subscription_usage u
    WHERE u.user_id = v_owner_id
      AND u.platform = p_platform
      AND u.destination_key = p_destination_key
      AND (p_section IS NULL OR u.section = p_section)
      AND u.feature NOT IN (
        'publish-now', 'instagram-publish-now', 'threads-publish-now'
      )
  ) THEN
    RETURN true;
  END IF;

  -- Unknown platform (cap NULL) or a zero cap can never admit an
  -- unregistered destination; do not count.
  IF v_cap IS NULL OR v_cap <= 0 THEN
    RETURN false;
  END IF;

  -- Cap-bounded count: only whether countable usage reaches the
  -- cap matters, so stop at cap rows. Countable predicate verbatim
  -- from the previous body (platform total across sections,
  -- publish-now features excluded, disconnected-destination rows
  -- excluded by the destination link under the same owner).
  SELECT count(*)
    INTO v_count
  FROM (
    SELECT 1
    FROM public.subscription_usage u
    WHERE u.user_id = v_owner_id
      AND u.platform = p_platform
      AND u.feature NOT IN (
        'publish-now', 'instagram-publish-now', 'threads-publish-now'
      )
      AND NOT EXISTS (
        SELECT 1
        FROM public.destinations d
        JOIN public.workspaces dw ON dw.id = d.workspace_id
        WHERE d.id = u.destination_id
          AND d.status = 'disconnected'
          AND d.platform::text = u.platform
          AND dw.owner_id = v_owner_id
      )
    LIMIT v_cap
  ) bounded;

  RETURN v_count < v_cap;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.can_publish_for(uuid, text, text, timestamptz, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.can_publish_for(uuid, text, text, timestamptz, text)
  TO service_role;

-- Covering indexes for the two can_publish_for probes above.
CREATE INDEX IF NOT EXISTS idx_subscription_usage_publish_gate_registered
  ON public.subscription_usage
  (user_id, platform, destination_key, section, feature);
CREATE INDEX IF NOT EXISTS idx_subscription_usage_publish_gate_count
  ON public.subscription_usage
  (user_id, platform, feature, destination_id);
