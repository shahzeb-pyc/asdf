-- Schedule slot batch claim (spec 353): one set-based RPC claims
-- every due posting slot; window widened by the worker (5 -> 30
-- minutes). Sized for the owner's scale requirement (2026-12-20):
-- claiming able to sustain 1M posts/day (~700/minute).
--
-- The bug (diagnosed 2026-12-20, Team X): In-App Schedule posting
-- severely under-claimed — 71 published in the last hour against
-- ~10 pages/min coming due at slot hour, Mahra's 10am slot posting
-- for 57/580 pages, Original's 9am for 0/207, with accounts, pages,
-- slots, and period all healthy and failures ~zero. Posts were
-- never claimed. Three compounding causes in the old tick:
--
--   1. Sequential round trips: the per-minute tick listed every
--      active Facebook schedule slot globally (9,986 slots / 2,066
--      destinations) and awaited one claim_posting_slot_item RPC
--      per due slot, sequentially. Throughput was bounded by RPC
--      latency, not by the claim SQL (which has a covering index).
--   2. Silent list truncation: list_active_facebook_posting_slots
--      returns ~9,986 rows, unordered and unpaginated, through
--      PostgREST (max_rows = 1000 in supabase/config.toml). The
--      tick could only ever see an arbitrary ~1,000-slot subset;
--      most pages' slots were never considered, tick after tick.
--   3. A 5-minute claim window with missed = lost silently: slots
--      the tick could not reach in time expired with no log
--      anywhere. The window was the silent-loss mechanism.
--
-- The fix: claim_due_posting_slot_items is ONE set-based statement.
-- No slot list crosses the wire (no row cap can bite), no
-- per-destination loop exists anywhere in the claim path. The due
-- set is computed in SQL; eligibility reuses the same gates as the
-- per-slot claim (active destination/account/slot, section,
-- can_publish_for entitlement, publish-now exclusion, retry-delay
-- gate, format fitting, queue order); the claim insert + queued ->
-- publishing transition are the same atomic shape, guarded by the
-- same posting_slot_claims unique constraint.
--
-- One slot per destination per call (the oldest due): a destination
-- with several due slots claims the rest on the worker's next
-- rounds in the same tick, which keeps candidate assignment exact
-- (two slots of one page can never be assigned the same queue item)
-- without a greedy matching problem in SQL. The worker runs rounds
-- of p_limit (1,000) up to 10 per tick = 10,000 claims/minute
-- ceiling, ~14x the 700/minute the 1M/day target needs; the rig
-- measures the per-round cost at 10,000 due slots.
--
-- The limit applies AFTER candidate selection, so due slots with
-- an empty queue (or no fitting post) never consume the limit or
-- starve claimable slots behind them. Ordering is oldest
-- occurrence first, so a backlog drains FIFO.
--
-- Idempotency: the unique constraint (destination, slot,
-- claim_date) + ON CONFLICT DO NOTHING is the guarantee, exactly
-- as before. Two concurrent batch calls may scan the same due
-- slot; the candidate is FOR UPDATE SKIP LOCKED and the losing
-- claim insert conflicts and updates nothing (its candidate stays
-- queued), so exactly one claim row exists and exactly one queue
-- item moves to publishing. The not-already-claimed filter in the
-- due scan is an optimisation, not the guarantee. The RPC is one
-- transaction: a tick dying mid-round rolls the whole round back
-- and the next tick retries inside the window.
--
-- Elapsed rate-limited destinations are flipped back to active
-- set-based before the scan (the per-slot claim did this per
-- destination, but the old list RPC only listed 'active'
-- destinations, so the flip could never fire from the slot tick).
-- A not-yet-elapsed destination claims nothing.
--
-- An invalid destination timezone excludes that destination from
-- the due scan (parity: it never claimed before either) and is
-- counted into a loud database warning, so one bad timezone can
-- neither error the batch nor fail silently.
--
-- Returns the claimed rows (same shape as claim_posting_slot_item)
-- plus due_slot_count, the total due slots in the window at scan
-- time, repeated on every row so the worker can log due-vs-claimed
-- every tick.
--
-- The old list/per-slot functions stay for worker-only rollback
-- safety; dropping the list function is a follow-up after the
-- batch path is proven live.
--
-- Grants: EXECUTE revoked from PUBLIC/anon/authenticated, granted
-- to service_role only — same closure as every claim RPC.

CREATE OR REPLACE FUNCTION public.claim_due_posting_slot_items(
  p_now TIMESTAMPTZ,
  p_window_minutes INT DEFAULT 30,
  p_section TEXT DEFAULT 'schedule',
  p_limit INT DEFAULT 1000
)
RETURNS TABLE(
  id UUID,
  kind VARCHAR,
  platform_format VARCHAR,
  destination_id UUID,
  due_slot_count INT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
#variable_conflict use_column
DECLARE
  v_limit INT := GREATEST(COALESCE(p_limit, 0), 0);
  v_window INT := GREATEST(COALESCE(p_window_minutes, 0), 0);
  v_invalid_tz INT := 0;
BEGIN
  IF v_limit = 0 OR p_now IS NULL THEN
    RETURN;
  END IF;

  -- Elapsed rate-limited destinations return to active (set-based
  -- form of the per-slot claim's flip; anchor is
  -- metadata.rate_limited_at, updated_at legacy fallback).
  UPDATE public.destinations d
  SET status = 'active',
      metadata = d.metadata - 'rate_limited_at',
      updated_at = now()
  WHERE d.platform = 'facebook'
    AND d.status = 'rate_limited'
    AND (p_section IS NULL OR d.section = p_section)
    AND COALESCE((d.metadata->>'rate_limited_at')::timestamptz, d.updated_at)
        <= now() - interval '3 days';

  -- Fail loud on invalid timezones instead of silently never
  -- claiming those pages.
  SELECT count(*) INTO v_invalid_tz
  FROM public.destinations d
  LEFT JOIN pg_timezone_names vtz ON vtz.name = d.timezone
  WHERE d.platform = 'facebook'
    AND d.status = 'active'
    AND (p_section IS NULL OR d.section = p_section)
    AND vtz.name IS NULL;
  IF v_invalid_tz > 0 THEN
    RAISE WARNING '[slot-batch] % active destination(s) have an invalid timezone and cannot claim', v_invalid_tz;
  END IF;

  RETURN QUERY
  WITH due_raw AS (
    SELECT
      d.id AS destination_id,
      s.id AS slot_id,
      s.kind AS slot_kind,
      d.workspace_id,
      COALESCE(d.external_destination_id, d.id::text) AS destination_key,
      -- CASE-guarded: the planner may evaluate these expressions
      -- before the pg_timezone_names join filters invalid zones.
      CASE WHEN vtz.name IS NULL THEN NULL
           ELSE (p_now AT TIME ZONE vtz.name)::date END AS claim_date,
      CASE WHEN vtz.name IS NULL THEN NULL
           ELSE (((p_now AT TIME ZONE vtz.name)::date)::timestamp
             + s.time_of_day) AT TIME ZONE vtz.name END AS occurrence
    FROM public.destinations d
    JOIN public.posting_slots s ON s.destination_id = d.id
    JOIN public.social_accounts sa ON sa.id = d.account_id
    LEFT JOIN pg_timezone_names vtz ON vtz.name = d.timezone
    WHERE vtz.name IS NOT NULL
      AND d.platform = 'facebook'
      AND d.status = 'active'
      AND sa.status = 'active'
      AND s.is_active = true
      AND (p_section IS NULL OR d.section = p_section)
  ),
  due AS (
    SELECT
      due_raw.*,
      COUNT(*) OVER ()::int AS due_total,
      ROW_NUMBER() OVER (
        PARTITION BY due_raw.destination_id
        ORDER BY due_raw.occurrence ASC, due_raw.slot_id ASC
      ) AS dest_rn
    FROM due_raw
    WHERE due_raw.occurrence <= p_now
      AND due_raw.occurrence > p_now - make_interval(mins => v_window)
      AND NOT EXISTS (
        SELECT 1
        FROM public.posting_slot_claims c
        WHERE c.destination_id = due_raw.destination_id
          AND c.slot_id = due_raw.slot_id
          AND c.claim_date = due_raw.claim_date
      )
  ),
  eligible AS (
    SELECT due.*
    FROM due
    WHERE due.dest_rn = 1
      AND public.can_publish_for(
        due.workspace_id, 'facebook', due.destination_key, p_now, p_section
      )
  ),
  candidate AS (
    SELECT
      eligible.destination_id,
      eligible.slot_id,
      eligible.claim_date,
      eligible.occurrence,
      eligible.due_total,
      qi.id AS queue_item_id,
      qi.kind AS item_kind,
      qi.platform_format AS item_platform_format
    FROM eligible
    CROSS JOIN LATERAL (
      SELECT qi.id, qi.kind, qi.platform_format
      FROM public.queue_items qi
      WHERE qi.destination_id = eligible.destination_id
        AND qi.status = 'queued'
        -- Publish-now rows are claimed by the immediate tick only
        -- and must never consume a slot.
        AND qi.publish_now_requested_at IS NULL
        -- Retry-delay gate: a deferred/retried row is not due
        -- until its scheduled_time arrives.
        AND (qi.scheduled_time IS NULL OR qi.scheduled_time <= p_now)
        AND (
          CASE
            WHEN qi.platform_format IN ('reel', 'text', 'story') THEN qi.platform_format
            WHEN qi.kind = 'image' THEN 'image'
            WHEN qi.kind = 'video' THEN 'video'
            ELSE qi.kind
          END
        ) = ANY (eligible.slot_kind)
      ORDER BY qi.queue_seq ASC NULLS LAST, qi.created_at ASC, qi.id ASC
      LIMIT 1
      FOR UPDATE OF qi SKIP LOCKED
    ) qi
  ),
  limited AS (
    SELECT candidate.*
    FROM candidate
    ORDER BY candidate.occurrence ASC, candidate.destination_id ASC, candidate.slot_id ASC
    LIMIT v_limit
  ),
  ins AS (
    INSERT INTO public.posting_slot_claims
      (destination_id, slot_id, claim_date, queue_item_id)
    SELECT limited.destination_id, limited.slot_id, limited.claim_date, limited.queue_item_id
    FROM limited
    ON CONFLICT (destination_id, slot_id, claim_date) DO NOTHING
    RETURNING destination_id, slot_id, claim_date, queue_item_id
  ),
  upd AS (
    UPDATE public.queue_items qi
    SET status = 'publishing', updated_at = now()
    FROM ins
    WHERE qi.id = ins.queue_item_id
      AND qi.status = 'queued'
    RETURNING qi.id, qi.kind, qi.platform_format, qi.destination_id
  )
  SELECT upd.id, upd.kind, upd.platform_format, upd.destination_id, limited.due_total
  FROM upd
  JOIN limited ON limited.queue_item_id = upd.id;
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.claim_due_posting_slot_items(TIMESTAMPTZ, INT, TEXT, INT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_due_posting_slot_items(TIMESTAMPTZ, INT, TEXT, INT)
  TO service_role;
