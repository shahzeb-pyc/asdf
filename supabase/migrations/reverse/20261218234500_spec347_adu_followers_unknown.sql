-- Reverse of spec 347 (20261218234500_spec347_adu_followers_unknown):
-- restores adu_hub_list's pre-347 gained sort and the
-- NOT NULL DEFAULT 0 follower columns. Fails while NULL follower
-- rows exist (SET NOT NULL refuses them) — resolve those rows
-- first, and only roll back with the code reverted in the same
-- change (the widened contracts/code would otherwise write NULLs
-- the database refuses).

CREATE OR REPLACE FUNCTION public.adu_hub_list(p_workspace_id uuid, p_platform text, p_search text DEFAULT NULL::text, p_status text DEFAULT NULL::text, p_sort text DEFAULT NULL::text, p_limit integer DEFAULT 9, p_offset integer DEFAULT 0)
 RETURNS TABLE(id uuid, workspace_id uuid, destination_id uuid, source_platform text, source_username text, timezone text, posts_per_day integer, schedule_type text, posting_times text[], status text, sync_status text, starting_followers integer, current_followers integer, followers_updated_at timestamp with time zone, display_name text, created_at timestamp with time zone, updated_at timestamp with time zone, total_count bigint)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
  with filtered as (
    select c.*
    from public.adu_configs c
    join public.destinations d on d.id = c.destination_id
    where c.workspace_id = p_workspace_id
      and d.platform::text = p_platform
      and d.section = 'adu'
      and (d.status <> 'disconnected' or d.metadata->>'fb_status' = 'paused')
      and (
        p_status is null or p_status = '' or c.status = p_status
        or (
          p_status = 'Error'
          and (
            c.status in ('fb_verification_required', 'fb_rate_limited', 'page_not_accessible', 'invalid_token', 'invalid_username', 'creator_suspended', '2fa_required_on_BM', 'check_developer_app', 'account_suspended', 'missing_page_access', 'missing_permission')
            or c.sync_status = 'error'
            or d.status = 'error'
          )
        )
      )
      and (
        p_search is null or p_search = ''
        or c.source_username ilike '%' || replace(replace(replace(p_search, '\', '\\'), '%', '\%'), '_', '\_') || '%' escape '\'
        or d.name ilike '%' || replace(replace(replace(p_search, '\', '\\'), '%', '\%'), '_', '\_') || '%' escape '\'
        or d.external_destination_id ilike '%' || replace(replace(replace(p_search, '\', '\\'), '%', '\%'), '_', '\_') || '%' escape '\'
      )
  )
  select
    f.id, f.workspace_id, f.destination_id, f.source_platform,
    f.source_username, f.timezone, f.posts_per_day, f.schedule_type,
    f.posting_times, f.status, f.sync_status, f.starting_followers,
    f.current_followers, f.followers_updated_at, f.display_name, f.created_at, f.updated_at,
    count(*) over () as total_count
  from filtered f
  order by
    case when p_sort = 'Most Followers' then f.current_followers end desc nulls last,
    case when p_sort = 'Most Followers Gained' then greatest(f.current_followers - f.starting_followers, 0) end desc nulls last,
    case when p_sort = 'Least Followers' then f.current_followers end asc nulls last,
    f.created_at desc
  limit least(greatest(coalesce(p_limit, 9), 1), 50)
  offset greatest(coalesce(p_offset, 0), 0);
$function$;

REVOKE EXECUTE ON FUNCTION public.adu_hub_list(uuid, text, text, text, text, integer, integer)
  FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.adu_hub_list(uuid, text, text, text, text, integer, integer)
  TO service_role;

ALTER TABLE public.adu_configs
  DROP CONSTRAINT IF EXISTS adu_configs_starting_followers_nonnegative;
ALTER TABLE public.adu_configs
  DROP CONSTRAINT IF EXISTS adu_configs_current_followers_nonnegative;

ALTER TABLE public.adu_configs
  ALTER COLUMN starting_followers SET DEFAULT 0,
  ALTER COLUMN starting_followers SET NOT NULL,
  ALTER COLUMN current_followers SET DEFAULT 0,
  ALTER COLUMN current_followers SET NOT NULL;
