-- Reverse of spec 355 (20261220150000_spec355_publish_db_collapse):
-- drops load_publish_context / settle_publish_outcome and the
-- can_publish_for covering indexes, and restores the pre-355
-- can_publish_for body verbatim (20261113060000 form). Rolling back
-- also requires the worker rollback: the spec 355 worker calls
-- load_publish_context / settle_publish_outcome on every publish
-- and fails loud (un-acked, queue retry) without them. The
-- can_publish_for answer is identical in both forms; the rollback
-- only restores the owner-size-scaling count cost.

DROP FUNCTION IF EXISTS public.load_publish_context(UUID);
DROP FUNCTION IF EXISTS public.settle_publish_outcome(
  UUID, UUID, UUID, TEXT, TEXT, TEXT, INT, INT, TEXT, TEXT, TEXT,
  TEXT, TEXT, TEXT, SMALLINT, JSONB, BOOLEAN, TEXT
);
DROP INDEX IF EXISTS public.idx_subscription_usage_publish_gate_registered;
DROP INDEX IF EXISTS public.idx_subscription_usage_publish_gate_count;

CREATE OR REPLACE FUNCTION public.can_publish_for(p_workspace_id uuid, p_platform text, p_destination_key text, p_at timestamp with time zone DEFAULT now(), p_section text DEFAULT NULL)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  WITH owner AS (
    SELECT w.owner_id
    FROM public.workspaces w
    WHERE w.id = p_workspace_id
  ),
  active_period AS (
    SELECT
      p.facebook_count,
      p.instagram_count,
      p.threads_count,
      p.x_count,
      p.tiktok_count,
      p.youtube_count
    FROM public.subscription_periods p
    WHERE p.user_id = (SELECT owner_id FROM owner)
      AND p.superseded_at IS NULL
      AND p.starts_at <= p_at
      AND p.ends_at > p_at
    ORDER BY p.ends_at DESC
    LIMIT 1
  ),
  disconnected AS (
    SELECT d.id, d.platform
    FROM public.destinations d
    JOIN public.workspaces w ON w.id = d.workspace_id
    WHERE w.owner_id = (SELECT owner_id FROM owner)
      AND d.status = 'disconnected'
  ),
  usage_count AS (
    SELECT count(*) AS n
    FROM public.subscription_usage u
    WHERE u.user_id = (SELECT owner_id FROM owner)
      AND u.platform = p_platform
      AND u.feature NOT IN ('publish-now', 'instagram-publish-now', 'threads-publish-now')
      AND NOT EXISTS (
        SELECT 1
        FROM disconnected d
        WHERE d.id = u.destination_id
          AND d.platform::text = u.platform
      )
  )
  SELECT COALESCE(
    EXISTS (
      SELECT 1
      FROM public.workspaces w
      JOIN public.users u ON u.id = w.owner_id
      WHERE w.id = p_workspace_id
        AND u.role = 'admin'
    )
    OR (
      public.workspace_has_active_period(p_workspace_id, p_at)
      AND (
        EXISTS (
          SELECT 1
          FROM public.subscription_usage u
          WHERE u.user_id = (SELECT owner_id FROM owner)
            AND u.platform = p_platform
            AND u.destination_key = p_destination_key
            AND (p_section IS NULL OR u.section = p_section)
            AND u.feature NOT IN ('publish-now', 'instagram-publish-now', 'threads-publish-now')
        )
        OR (SELECT n FROM usage_count) < CASE p_platform
          WHEN 'facebook' THEN COALESCE((SELECT facebook_count FROM active_period), 0)
          WHEN 'instagram' THEN COALESCE((SELECT instagram_count FROM active_period), 0)
          WHEN 'threads' THEN COALESCE((SELECT threads_count FROM active_period), 0)
          WHEN 'x' THEN COALESCE((SELECT x_count FROM active_period), 0)
          WHEN 'tiktok' THEN COALESCE((SELECT tiktok_count FROM active_period), 0)
          WHEN 'youtube' THEN COALESCE((SELECT youtube_count FROM active_period), 0)
          ELSE NULL
        END
      )
    ),
    false
  );
$function$;

REVOKE EXECUTE ON FUNCTION public.can_publish_for(uuid, text, text, timestamptz, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.can_publish_for(uuid, text, text, timestamptz, text)
  TO service_role;
