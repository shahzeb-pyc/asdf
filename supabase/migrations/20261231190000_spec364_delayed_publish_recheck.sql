-- Spec 364: delayed recheck before retrying a timed-out publish.
--
-- Spec 362 verifies on Facebook inside the timed-out attempt (~20s
-- of reads). A long feed video is not listed yet at that point, so
-- it read provably absent and blind retries hours later duplicated
-- the post twice (Mysteries Mapped, 2026-12-30/31). The retry must
-- recheck on Facebook after a real delay, immediately before
-- republishing. That needs a durable marker that survives worker
-- restarts and is written atomically with the retry settle — a
-- crash between settle and a separate marker write would lose it
-- and fall back to exactly the blind retry this fixes.
--
-- This migration adds `publish_recheck` JSONB to queue_items and
-- adu_posting_jobs (ADU writes its job row directly; Schedule goes
-- through the settle RPC) and threads a trailing
-- p_publish_recheck JSONB DEFAULT NULL through
-- settle_publish_outcome into settle_queue_item_outcome:
-- retry/deferred settles write it verbatim (NULL clears any stored
-- marker), published/failed settles always clear it. Bodies are
-- otherwise verbatim (spec 358 form; attempt-marker clearing,
-- follower exception blocks untouched). The old signatures are
-- dropped first: CREATE OR REPLACE with an added defaulted
-- parameter would create an overload and make named-argument calls
-- ambiguous.
--
-- Deploy order: migration + worker ship on the same merge. Callers
-- only send p_publish_recheck when arming/preserving a marker, so
-- normal settles are unaffected if the worker lands first; a
-- recheck settle in that window is rejected loud by PostgREST
-- (un-acked, queue retry, attempt-marker recovery — nothing
-- double-posts). An old worker after the migration omits the
-- argument (NULL default) and clears markers on retry — blind
-- retry only inside the deploy window, as spec 358.

ALTER TABLE public.queue_items
  ADD COLUMN IF NOT EXISTS publish_recheck JSONB;

ALTER TABLE public.adu_posting_jobs
  ADD COLUMN IF NOT EXISTS publish_recheck JSONB;

DROP FUNCTION IF EXISTS public.settle_publish_outcome(UUID, UUID, UUID, TEXT, TEXT, TEXT, INT, INT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, SMALLINT, JSONB, BOOLEAN, TEXT, INT);
DROP FUNCTION IF EXISTS public.settle_queue_item_outcome(UUID, UUID, UUID, TEXT, TEXT, TEXT, INT, INT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, INT, SMALLINT, JSONB, INT);

-- settle_queue_item_outcome: verbatim from the spec 358 form
-- (20261220170000) except the added p_publish_recheck parameter and
-- the publish_recheck writes (spec 364). Attempt-marker clearing
-- untouched.
CREATE OR REPLACE FUNCTION public.settle_queue_item_outcome(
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
  -- 20261102160000: RETAINED BUT IGNORED. Cooldown pacing was removed;
  -- this parameter no longer has any effect (no column, no write).
  -- It stays in the signature so settle calls from a worker built
  -- before this deploy do not fail during the deploy window
  -- (PostgREST rejects unknown RPC arguments); new callers omit it.
  -- A follow-up may drop it once the window has passed.
  p_destination_cooldown_seconds INT DEFAULT NULL,
  p_rate_usage_pct SMALLINT DEFAULT NULL,
  p_detail JSONB DEFAULT NULL,
  -- Spec 358: consumer-measured publish duration (attempt acquire ->
  -- outcome). NULL when no publish ran (defer / DLQ / stored-id
  -- guard) or the caller predates this migration — honest unknown,
  -- never a fabricated zero.
  p_duration_ms INT DEFAULT NULL,
  -- Spec 364: durable delayed-recheck marker. Retry/deferred settles
  -- write it verbatim (NULL clears); published/failed clear it.
  p_publish_recheck JSONB DEFAULT NULL
)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_account_id UUID;
  v_platform public.platform;
  v_result VARCHAR(20);
  v_log_message TEXT;
  v_destination_status VARCHAR(30);
  v_updated INT;
BEGIN
  SELECT qi.platform INTO v_platform
  FROM public.queue_items qi
  WHERE qi.id = p_queue_item_id;
  IF p_outcome_status = 'published' THEN
    UPDATE public.queue_items
    SET status = 'published',
        external_post_id = p_external_post_id,
        external_comment_id = p_external_comment_id,
        publish_attempt_id = NULL,
        publish_attempt_started_at = NULL,
        publish_recheck = NULL,
        error_code = NULL,
        error_subcode = NULL,
        error_message = NULL,
        updated_at = now()
    WHERE id = p_queue_item_id
      AND workspace_id = p_workspace_id
      AND status = 'publishing';

    -- [139-1] 0 rows: item is not in `publishing` (already settled,
    -- cancelled, or gone) — no-op without a publish_logs row or any
    -- destination/account side effect.
    GET DIAGNOSTICS v_updated = ROW_COUNT;
    IF v_updated = 0 THEN
      RETURN 'already_settled';
    END IF;

    v_result := 'success';
    v_log_message := p_comment_warning;

  ELSIF p_outcome_status = 'deferred' THEN
    -- [DEFER] Deferral without counting: the item returns to `queued`
    -- and becomes due after the caller's delay, exactly like the retry
    -- branch — EXCEPT that retry_count is deliberately absent from the
    -- SET list, so the stored count is unchanged whatever value the
    -- caller passed in p_retry_count. No publish attempt failed (or,
    -- for readiness/cap deferrals, was even made), so no retry budget
    -- is consumed.
    UPDATE public.queue_items
    SET status = 'queued',
        scheduled_time = CASE WHEN v_platform = 'facebook' THEN NULL ELSE now() + make_interval(secs => GREATEST(1, COALESCE(p_retry_delay_seconds, 300))) END,
        slot_id = CASE WHEN v_platform = 'facebook' THEN NULL ELSE slot_id END,
        claimed_at = NULL,
        publish_attempt_id = NULL,
        publish_attempt_started_at = NULL,
        publish_recheck = p_publish_recheck,
        error_code = p_error_code,
        error_subcode = p_error_subcode,
        error_message = p_error_message,
        updated_at = now()
    WHERE id = p_queue_item_id
      AND workspace_id = p_workspace_id
      AND status = 'publishing';

    GET DIAGNOSTICS v_updated = ROW_COUNT;
    IF v_updated = 0 THEN
      RETURN 'already_settled';
    END IF;

    v_result := 'deferred';
    v_log_message := p_error_message;

  ELSIF p_outcome_status = 'queued' OR p_outcome_status = 'retry' THEN
    UPDATE public.queue_items
    SET status = 'queued',
        retry_count = p_retry_count,
        scheduled_time = CASE WHEN v_platform = 'facebook' THEN NULL ELSE now() + make_interval(secs => GREATEST(1, COALESCE(p_retry_delay_seconds, 300))) END,
        slot_id = CASE WHEN v_platform = 'facebook' THEN NULL ELSE slot_id END,
        claimed_at = NULL,
        publish_attempt_id = NULL,
        publish_attempt_started_at = NULL,
        publish_recheck = p_publish_recheck,
        error_code = p_error_code,
        error_subcode = p_error_subcode,
        error_message = p_error_message,
        updated_at = now()
    WHERE id = p_queue_item_id
      AND workspace_id = p_workspace_id
      AND status = 'publishing';

    GET DIAGNOSTICS v_updated = ROW_COUNT;
    IF v_updated = 0 THEN
      RETURN 'already_settled';
    END IF;

    v_result := 'retry';
    v_log_message := p_error_message;

  ELSE
    UPDATE public.queue_items
    SET status = 'failed',
        retry_count = p_retry_count,
        publish_attempt_id = NULL,
        publish_attempt_started_at = NULL,
        publish_recheck = NULL,
        error_code = p_error_code,
        error_subcode = p_error_subcode,
        error_message = p_error_message,
        updated_at = now()
    WHERE id = p_queue_item_id
      AND workspace_id = p_workspace_id
      AND status = 'publishing';

    GET DIAGNOSTICS v_updated = ROW_COUNT;
    IF v_updated = 0 THEN
      RETURN 'already_settled';
    END IF;

    v_result := 'failure';
    v_log_message := p_error_message;
  END IF;

  INSERT INTO public.publish_logs (
    queue_item_id,
    destination_id,
    platform,
    attempt_no,
    result,
    external_post_id,
    response_code,
    response_message,
    duration_ms,
    detail,
    created_at
  ) VALUES (
    p_queue_item_id,
    p_destination_id,
    v_platform,
    COALESCE(p_retry_count, 0) + 1,
    v_result,
    p_external_post_id,
    CASE WHEN p_error_code ~ '^-?[0-9]+$' THEN p_error_code::INT ELSE NULL END,
    v_log_message,
    p_duration_ms,
    -- [139-3] p_detail merged under the existing error-code object (the
    -- error object wins key conflicts via `||` right-side precedence).
    -- Both sides are COALESCEd because `jsonb || NULL` is NULL: without
    -- that, a p_detail supplied on an error-free settle (the platform
    -- session-id case) would be lost. When p_detail IS NULL and there are
    -- no error codes the CASE keeps detail NULL, exactly as before.
    CASE
      WHEN p_detail IS NULL AND p_error_code IS NULL AND p_error_subcode IS NULL
        THEN NULL
      ELSE COALESCE(p_detail, '{}'::jsonb)
           || COALESCE(
                jsonb_strip_nulls(jsonb_build_object('errorCode', p_error_code, 'errorSubcode', p_error_subcode)),
                '{}'::jsonb
              )
    END,
    now()
  );

  -- Destination side effects. Target statuses are the new vocabulary;
  -- legacy Facebook names are translated explicitly so a transitional
  -- caller cannot write a value the new CHECK constraint would reject.
  v_destination_status := CASE p_target_destination_status
    WHEN 'fb_rate_limited' THEN 'rate_limited'
    WHEN 'invalid_token' THEN 'error'
    WHEN 'page_checkpoint' THEN 'error'
    WHEN 'paused' THEN 'disconnected'
    ELSE p_target_destination_status
  END;

  UPDATE public.destinations
  SET status = CASE
        WHEN v_destination_status IN ('active', 'rate_limited', 'disconnected', 'error')
          THEN v_destination_status::VARCHAR(30)
        ELSE status
      END,
      -- [20261102160000] No cooldown column anymore. Marking a
      -- destination `rate_limited` stamps the 3-day anchor instead.
      -- Re-stamping on a repeat marking restarts the window (the old
      -- extend-only semantics, without a gate column). Every other
      -- settle leaves metadata untouched.
      metadata = CASE
        WHEN v_destination_status = 'rate_limited'
          THEN jsonb_set(COALESCE(metadata, '{}'::jsonb), '{rate_limited_at}', to_jsonb(now()))
        ELSE metadata
      END,
      rate_usage_pct = COALESCE(p_rate_usage_pct, rate_usage_pct),
      updated_at = now()
  WHERE id = p_destination_id
    AND workspace_id = p_workspace_id
  RETURNING account_id INTO v_account_id;

  IF p_target_account_status = 'expired' AND v_account_id IS NOT NULL THEN
    UPDATE public.social_accounts
    SET status = 'expired',
        updated_at = now()
    WHERE id = v_account_id
      AND workspace_id = p_workspace_id;
  END IF;

  RETURN 'settled';
END;
$$;

REVOKE EXECUTE ON FUNCTION public.settle_queue_item_outcome(UUID, UUID, UUID, TEXT, TEXT, TEXT, INT, INT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, INT, SMALLINT, JSONB, INT, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.settle_queue_item_outcome(UUID, UUID, UUID, TEXT, TEXT, TEXT, INT, INT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, INT, SMALLINT, JSONB, INT, JSONB) TO service_role;

-- settle_publish_outcome: verbatim from the spec 358 form
-- (20261220170000) except the added p_publish_recheck parameter and
-- its pass-through (spec 364). Follower behaviour untouched.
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
  p_fb_status_marker TEXT DEFAULT NULL,
  -- Spec 358: consumer-measured publish duration, forwarded to
  -- settle_queue_item_outcome for publish_logs.duration_ms.
  p_duration_ms INT DEFAULT NULL,
  -- Spec 364: forwarded to settle_queue_item_outcome.
  p_publish_recheck JSONB DEFAULT NULL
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
    p_detail => p_detail,
    p_duration_ms => p_duration_ms,
    p_publish_recheck => p_publish_recheck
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


-- can_publish_for: imperative short-circuits, identical answer.
-- Equivalence with the 20261113060000 body:
--   admin OR (workspace_has_active_period AND (registered OR
--   usage_count < cap)), where workspace_has_active_period is
--   itself admin OR active-period — so admin OR (active-period AND
--   (registered OR count < cap)). Cap comes from the active period
--   with the latest ends_at, exactly as before.

REVOKE EXECUTE ON FUNCTION public.settle_publish_outcome(UUID, UUID, UUID, TEXT, TEXT, TEXT, INT, INT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, SMALLINT, JSONB, BOOLEAN, TEXT, INT, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.settle_publish_outcome(UUID, UUID, UUID, TEXT, TEXT, TEXT, INT, INT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, SMALLINT, JSONB, BOOLEAN, TEXT, INT, JSONB) TO service_role;
