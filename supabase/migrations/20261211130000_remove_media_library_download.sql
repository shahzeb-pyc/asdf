-- =============================================================================
-- Migration: 20261211130000_remove_media_library_download.sql (spec 314)
-- Purpose: remove the Media Library Download feature entirely (owner
--   order 2026-12-11 ~17:50-17:55 PKT, scope = everything, running
--   downloads CANCELLED now, not drained).
--   1. Cancel every open media_download_jobs row (queued / resolving /
--      downloading / processing — 'processing' is the legacy active
--      value still in the enum) and report the count via NOTICE.
--   2. Fail loud if any open row survives the cancel.
--   3. Drop the SECURITY DEFINER claim RPC, the worker heartbeat
--      table, the jobs table, and the enum.
--   Files already downloaded are ordinary media_items rows; this
--   migration deletes NO library file and NO R2 object — the jobs
--   table only ever referenced media_items via media_id
--   ON DELETE SET NULL, so dropping it cannot touch library rows.
--   No IF EXISTS on the drops: a missing object aborts the migration
--   instead of silently skipping (spec 314 guardrail 6).
-- =============================================================================

-- 1. Cancel open jobs (owner decision: cancel now, no drain).
DO $$
DECLARE
  v_cancelled INT;
BEGIN
  UPDATE public.media_download_jobs
     SET status = 'cancelled',
         updated_at = now()
   WHERE status IN ('queued', 'resolving', 'downloading', 'processing');
  GET DIAGNOSTICS v_cancelled = ROW_COUNT;
  RAISE NOTICE 'spec314: cancelled % open media download jobs', v_cancelled;
END $$;

-- 2. Fail loud if any open job survived the cancel (unexpected state).
DO $$
DECLARE
  v_open INT;
BEGIN
  SELECT count(*) INTO v_open
    FROM public.media_download_jobs
   WHERE status IN ('queued', 'resolving', 'downloading', 'processing');
  IF v_open > 0 THEN
    RAISE EXCEPTION 'spec314: % media download jobs still open after cancel — drop aborted', v_open;
  END IF;
END $$;

-- 3. Drops, dependents first. The claim RPC returns SETOF the jobs
-- table; the trigger, policies and indexes die with the table.
-- Nothing else references the table or the enum (verified by grep at
-- build time: no inbound FKs, no other function signatures, the
-- checkpoint columns live on this table only).
DROP FUNCTION public.claim_download_jobs(TEXT, UUID, INT);
DROP TABLE public.download_worker_heartbeats;
DROP TABLE public.media_download_jobs;
DROP TYPE public.media_download_job_status;
