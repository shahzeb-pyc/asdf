-- Spec 332: Media upload API Phase 1 — quota RPC, collapsed auth.
--
-- The upload mint/confirm routes used to recompute storage usage by
-- paging through every media_items row a user owns (1,000 at a time,
-- serially), and agent-key auth used separate agent_keys/users/
-- workspaces selects. Both collapse to one RPC round trip each:
--
--   * media_storage_usage(user_id) — the usage SUM in one query,
--     backed by a covering (user_id, file_size) index so the sum is
--     an index-only scan whose cost no longer grows per upload in
--     network round trips.
--   * resolve_agent_key(key_hash, subdomain) — key + user +
--     workspace-ownership in one join, returning an explicit outcome
--     so the caller can keep 401 (bad/expired key, inactive user)
--     distinct from 403 (wrong role, workspace not owned) and from
--     infrastructure failure (the RPC call itself erroring → 503).
--
-- Plain functions, NOT security definer (the schedule_hub_stats
-- pattern): the web calls them through the service-role admin
-- client. Grants are service_role only — resolve_agent_key reads
-- key hashes, so it must never be callable by anon/authenticated.

CREATE INDEX IF NOT EXISTS idx_media_items_user_file_size
  ON public.media_items (user_id, file_size);

CREATE OR REPLACE FUNCTION public.media_storage_usage(p_user_id uuid)
RETURNS bigint
LANGUAGE sql
STABLE
SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT COALESCE(SUM(file_size), 0)::bigint
    FROM public.media_items
   WHERE user_id = p_user_id;
$function$;

REVOKE EXECUTE ON FUNCTION public.media_storage_usage(uuid)
  FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.media_storage_usage(uuid)
  TO service_role;

CREATE OR REPLACE FUNCTION public.resolve_agent_key(
  p_key_hash text,
  p_subdomain text
)
RETURNS TABLE (
  outcome text,
  agent_key_id uuid,
  user_id uuid,
  email text,
  role text,
  status text,
  brand text,
  last_used_at timestamptz
)
LANGUAGE sql
STABLE
SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT
    CASE
      WHEN k.id IS NULL THEN 'unauthorized'
      WHEN k.expires_at IS NOT NULL AND k.expires_at <= now()
        THEN 'unauthorized'
      WHEN u.id IS NULL OR u.status <> 'active' THEN 'unauthorized'
      WHEN u.role NOT IN ('user', 'admin') THEN 'forbidden'
      WHEN u.role <> 'admin' AND NOT EXISTS (
        SELECT 1
          FROM public.workspaces w
         WHERE w.owner_id = u.id
           AND w.subdomain = lower(p_subdomain)
      ) THEN 'forbidden'
      ELSE 'ok'
    END,
    k.id,
    k.user_id,
    u.email::text,
    u.role::text,
    u.status::text,
    u.brand,
    k.last_used_at
  FROM (SELECT 1) AS seed
  LEFT JOIN public.agent_keys k ON k.key_hash = p_key_hash
  LEFT JOIN public.users u ON u.id = k.user_id;
$function$;

REVOKE EXECUTE ON FUNCTION public.resolve_agent_key(text, text)
  FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_agent_key(text, text)
  TO service_role;
