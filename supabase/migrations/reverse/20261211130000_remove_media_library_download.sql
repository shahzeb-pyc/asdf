-- =============================================================================
-- Reverse: 20261211130000_remove_media_library_download.sql (spec 314)
-- Recreates the EMPTY media download jobs schema dropped by the
-- forward migration, so a rollback restores the shape (table + enum
-- + claim RPC + heartbeat table). Data is NOT restored — the jobs
-- are gone by owner order.
-- Mirrors the definitions from 20261017000000 (table/enum/policies/
-- trigger), 20261019000000 (stuck-jobs index), 20261023120000
-- (policies TO authenticated), 20261025120000 (resolving state,
-- done rename, claim lease, heartbeat table, claim RPC) and
-- 20261030120002 (checkpoint columns) — with 'done' (not the
-- pre-rename 'completed') as the enum value, matching the state at
-- drop time. The fail_stuck_download_jobs RPC is NOT recreated: it
-- was already dropped by 20261024130000, before spec 314.
-- =============================================================================

-- 1. Enum (state at drop time: 'completed' renamed to 'done').
DO $$ BEGIN
  CREATE TYPE public.media_download_job_status AS ENUM (
    'queued',
    'downloading',
    'processing',
    'done',
    'failed',
    'cancelled',
    'resolving'
  );
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

-- 2. Table (base columns + claim lease + checkpoint columns).
CREATE TABLE IF NOT EXISTS public.media_download_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  source_url TEXT NOT NULL,
  source_platform VARCHAR(32) NOT NULL DEFAULT 'direct',
  target_folder_id UUID REFERENCES public.media_folders(id) ON DELETE SET NULL,
  custom_filename VARCHAR(255) NULL,
  status public.media_download_job_status NOT NULL DEFAULT 'queued',
  progress_percent SMALLINT NOT NULL DEFAULT 0 CHECK (progress_percent BETWEEN 0 AND 100),
  total_bytes BIGINT NULL CHECK (total_bytes IS NULL OR total_bytes >= 0),
  downloaded_bytes BIGINT NOT NULL DEFAULT 0 CHECK (downloaded_bytes >= 0),
  media_id UUID REFERENCES public.media_items(id) ON DELETE SET NULL,
  error_code VARCHAR(64) NULL,
  error_message TEXT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  attempts INT NOT NULL DEFAULT 0,
  claimed_at TIMESTAMPTZ NULL,
  claimed_by TEXT NULL,
  pending_media_id UUID NULL,
  r2_upload_id TEXT NULL,
  checkpoint_parts JSONB NOT NULL DEFAULT '[]',
  checkpoint_bytes BIGINT NOT NULL DEFAULT 0,
  checkpoint_stream_url TEXT NULL,
  last_progress_at TIMESTAMPTZ NULL
);

-- 3. Indexes (user queries, worker poll, stuck sweep, CF sweep/stale).
CREATE INDEX IF NOT EXISTS idx_media_download_jobs_user_status
  ON public.media_download_jobs(user_id, status);
CREATE INDEX IF NOT EXISTS idx_media_download_jobs_user_created_at
  ON public.media_download_jobs(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_media_download_jobs_worker_poll
  ON public.media_download_jobs (status, created_at ASC)
  WHERE status = 'queued';
CREATE INDEX IF NOT EXISTS idx_media_download_jobs_stuck
  ON public.media_download_jobs (status, updated_at ASC)
  WHERE status IN ('queued', 'downloading', 'processing');
CREATE INDEX IF NOT EXISTS idx_media_download_jobs_cf_sweep
  ON public.media_download_jobs (status, created_at ASC)
  WHERE status = 'queued';
CREATE INDEX IF NOT EXISTS idx_media_download_jobs_cf_stale
  ON public.media_download_jobs (status, last_progress_at ASC)
  WHERE status IN ('resolving', 'downloading');

-- 4. RLS + the four policies (TO authenticated, final hardened form).
ALTER TABLE public.media_download_jobs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view their own download jobs" ON public.media_download_jobs;
CREATE POLICY "Users can view their own download jobs"
  ON public.media_download_jobs
  FOR SELECT TO authenticated
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can insert their own download jobs" ON public.media_download_jobs;
CREATE POLICY "Users can insert their own download jobs"
  ON public.media_download_jobs
  FOR INSERT TO authenticated
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can update their own download jobs" ON public.media_download_jobs;
CREATE POLICY "Users can update their own download jobs"
  ON public.media_download_jobs
  FOR UPDATE TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can delete their own download jobs" ON public.media_download_jobs;
CREATE POLICY "Users can delete their own download jobs"
  ON public.media_download_jobs
  FOR DELETE TO authenticated
  USING (auth.uid() = user_id);

-- 5. updated_at trigger.
DROP TRIGGER IF EXISTS trg_media_download_jobs_updated_at ON public.media_download_jobs;
CREATE TRIGGER trg_media_download_jobs_updated_at
  BEFORE UPDATE ON public.media_download_jobs
  FOR EACH ROW
  EXECUTE FUNCTION public.set_updated_at();

-- 6. Worker heartbeat table (service-role only: RLS enabled, no policies).
CREATE TABLE IF NOT EXISTS public.download_worker_heartbeats (
  worker_id TEXT PRIMARY KEY,
  heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.download_worker_heartbeats ENABLE ROW LEVEL SECURITY;

-- 7. Atomic claim RPC (SECURITY DEFINER, service_role only).
CREATE OR REPLACE FUNCTION public.claim_download_jobs(
  p_worker_id TEXT,
  p_user_id UUID,
  p_limit INT DEFAULT 3
)
RETURNS SETOF public.media_download_jobs
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_active INT;
  v_slots INT;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext(p_user_id::text));

  SELECT count(*)::INT INTO v_active
  FROM public.media_download_jobs
  WHERE user_id = p_user_id
    AND status IN ('resolving', 'downloading', 'processing');

  v_slots := GREATEST(0, p_limit - v_active);
  IF v_slots = 0 THEN
    RETURN;
  END IF;

  RETURN QUERY
  WITH candidates AS (
    SELECT j.id
    FROM public.media_download_jobs j
    WHERE j.user_id = p_user_id
      AND j.status = 'queued'
    ORDER BY j.created_at ASC, j.id ASC
    LIMIT v_slots
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.media_download_jobs j
  SET status = 'resolving',
      claimed_at = now(),
      claimed_by = p_worker_id,
      attempts = j.attempts + 1,
      updated_at = now()
  FROM candidates c
  WHERE j.id = c.id
  RETURNING j.*;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.claim_download_jobs(TEXT, UUID, INT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_download_jobs(TEXT, UUID, INT)
  TO service_role;
