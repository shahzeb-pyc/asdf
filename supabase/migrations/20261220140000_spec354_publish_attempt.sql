-- Spec 354: durable publish-attempt ownership (1M posts/day,
-- publishing stage 1).
--
-- Why: the pre-354 publish idempotency guards are sequential only
-- (status check, stored external_post_id, conditional settle). Two
-- consumers delivered the same item concurrently can both load
-- `publishing` with no post id and both publish; a consumer dying
-- after Graph success but before persist/settle leaves an unknown
-- outcome that recover_stuck_publishing_items blindly requeues to
-- `queued` after 10 minutes — a repost. Spec 354 raises publish-heavy
-- concurrency 10 -> 40, making both windows materially more likely,
-- so ownership becomes durable:
--
-- 1. queue_items.publish_attempt_id / publish_attempt_started_at.
-- 2. begin_publish_attempt(item, workspace, attempt) -> TEXT,
--    row-locked. The consumer acquires immediately before the
--    platform publish call:
--      acquired          — this consumer owns the attempt; publish.
--      attempt_unknown   — another attempt started and may have
--                          reached the platform; NEVER republish.
--      already_published — external_post_id already stored.
--      not_publishing    — settled/cancelled/gone.
--    A marker whose claimed_at is LATER than the attempt start is
--    stale (the item settled/recovered and was re-claimed since);
--    acquiring overwrites it. Acquire stamps claimed_at = started_at
--    (one now()), so the stale test is exact. Same attempt id
--    re-acquiring is idempotent (RPC retry after a lost response).
-- 3. settle_queue_item_outcome: verbatim from 20261102160000 except
--    every outcome branch clears the attempt marker, so classified
--    retry/deferred outcomes re-claim and publish normally.
-- 4. recover_stuck_publishing_items(platform, INT): unmarked stuck
--    items requeue exactly as before; MARKED stuck items settle
--    `failed` with publish_outcome_unknown plus a publish-log
--    failure row — a loud recoverable state, never a blind repost.
--    Return value remains the total recovered count.
--
-- Trade-off (stated plainly): a consumer dying after acquire but
-- before reaching the platform loses that post to the loud failure
-- instead of risking a duplicate. Graph offers no idempotency key.
--
-- Deploy order: migration + worker ship on the same merge. A worker
-- that starts before this migration lands fails every publish loud
-- (begin_publish_attempt missing -> message un-acked -> queue retry)
-- until the migration applies; nothing publishes unguarded. An old
-- worker running after the migration ignores the marker and keeps
-- the pre-354 behaviour until it is replaced.

ALTER TABLE public.queue_items
  ADD COLUMN IF NOT EXISTS publish_attempt_id UUID NULL,
  ADD COLUMN IF NOT EXISTS publish_attempt_started_at TIMESTAMPTZ NULL;

CREATE OR REPLACE FUNCTION public.begin_publish_attempt(
  p_queue_item_id UUID,
  p_workspace_id UUID,
  p_attempt_id UUID
)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_status VARCHAR(20);
  v_external_post_id VARCHAR(255);
  v_attempt_id UUID;
  v_attempt_started_at TIMESTAMPTZ;
  v_claimed_at TIMESTAMPTZ;
  v_now TIMESTAMPTZ := now();
BEGIN
  SELECT status, external_post_id, publish_attempt_id,
         publish_attempt_started_at, claimed_at
    INTO v_status, v_external_post_id, v_attempt_id,
         v_attempt_started_at, v_claimed_at
  FROM public.queue_items
  WHERE id = p_queue_item_id
    AND workspace_id = p_workspace_id
  FOR UPDATE;

  IF NOT FOUND OR v_status <> 'publishing' THEN
    RETURN 'not_publishing';
  END IF;

  IF v_external_post_id IS NOT NULL THEN
    RETURN 'already_published';
  END IF;

  IF v_attempt_id IS NOT NULL AND v_attempt_id <> p_attempt_id
     AND v_attempt_started_at IS NOT NULL
     AND COALESCE(v_claimed_at, v_attempt_started_at) <= v_attempt_started_at THEN
    RETURN 'attempt_unknown';
  END IF;

  UPDATE public.queue_items
  SET publish_attempt_id = p_attempt_id,
      publish_attempt_started_at = v_now,
      claimed_at = v_now,
      updated_at = v_now
  WHERE id = p_queue_item_id
    AND workspace_id = p_workspace_id;

  RETURN 'acquired';
END;
$$;

REVOKE EXECUTE ON FUNCTION public.begin_publish_attempt(UUID, UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.begin_publish_attempt(UUID, UUID, UUID) TO service_role;

-- settle_queue_item_outcome: verbatim from 20261102160000 except the
-- attempt-marker clearing in each outcome branch (spec 354).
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
  p_detail JSONB DEFAULT NULL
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
    NULL,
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

REVOKE EXECUTE ON FUNCTION public.settle_queue_item_outcome(UUID, UUID, UUID, TEXT, TEXT, TEXT, INT, INT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, INT, SMALLINT, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.settle_queue_item_outcome(UUID, UUID, UUID, TEXT, TEXT, TEXT, INT, INT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, INT, SMALLINT, JSONB) TO service_role;

-- recover_stuck_publishing_items(platform, INT): spec 354 form.
-- Unmarked stuck items requeue as before; marked stuck items (an
-- attempt started, outcome unknown) settle failed loud instead of
-- requeueing into a possible duplicate post.
CREATE OR REPLACE FUNCTION public.recover_stuck_publishing_items(
  p_platform public.platform,
  p_timeout_minutes INT DEFAULT 10
)
RETURNS INT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_requeued_count INT;
  v_failed_count INT;
BEGIN
  WITH recovered AS (
    UPDATE public.queue_items
    SET status = 'queued',
        claimed_at = NULL,
        updated_at = now()
    WHERE status = 'publishing'
      AND platform = p_platform
      AND publish_attempt_id IS NULL
      AND COALESCE(claimed_at, updated_at) <= now() - make_interval(mins => GREATEST(1, p_timeout_minutes))
    RETURNING id
  )
  SELECT count(*)::INT INTO v_requeued_count FROM recovered;

  WITH unknown AS (
    UPDATE public.queue_items
    SET status = 'failed',
        retry_count = retry_count + 1,
        claimed_at = NULL,
        error_code = 'publish_outcome_unknown',
        error_subcode = NULL,
        error_message = 'Publish attempt outcome unknown (consumer died or '
          || 'settle was lost after the attempt started); failed loud '
          || 'instead of republishing a possible duplicate post.',
        updated_at = now()
    WHERE status = 'publishing'
      AND platform = p_platform
      AND publish_attempt_id IS NOT NULL
      AND COALESCE(publish_attempt_started_at, claimed_at, updated_at)
            <= now() - make_interval(mins => GREATEST(1, p_timeout_minutes))
    RETURNING id, destination_id, platform, retry_count
  ), logged AS (
    INSERT INTO public.publish_logs (
      queue_item_id, destination_id, platform, attempt_no, result,
      external_post_id, response_code, response_message, duration_ms,
      detail, created_at
    )
    SELECT id, destination_id, platform, retry_count, 'failure',
           NULL, NULL,
           'Publish attempt outcome unknown; failed loud instead of republishing.',
           NULL,
           jsonb_build_object('errorCode', 'publish_outcome_unknown'),
           now()
    FROM unknown
    RETURNING queue_item_id
  )
  SELECT count(*)::INT INTO v_failed_count FROM logged;

  RETURN COALESCE(v_requeued_count, 0) + COALESCE(v_failed_count, 0);
END;
$$;

REVOKE EXECUTE ON FUNCTION public.recover_stuck_publishing_items(public.platform, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.recover_stuck_publishing_items(public.platform, INT) TO service_role;
