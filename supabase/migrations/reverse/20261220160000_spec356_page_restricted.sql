-- Reverse of spec 356 (20261220160000_spec356_page_restricted):
-- restores the pre-356 value sets (constraints, marker allowlist,
-- hub RPC error lists). Fails while `page_restricted` rows exist —
-- resolve them first, and only roll back with the code reverted in
-- the same change (the 356 code writes page_restricted).

ALTER TABLE public.adu_configs DROP CONSTRAINT adu_configs_status_check;
ALTER TABLE public.adu_configs ADD CONSTRAINT adu_configs_status_check CHECK (status IN ('active', 'paused', 'completed', 'fb_verification_required', 'invalid_token', 'fb_rate_limited', 'page_not_accessible', 'invalid_username', 'creator_suspended', '2fa_required_on_BM', 'check_developer_app', 'account_suspended', 'missing_page_access', 'missing_permission'));

-- The mirrors fb_status CHECK was declared inline in 20261109160900,
-- so Postgres auto-named it mirrors_fb_status_check.
ALTER TABLE public.mirrors DROP CONSTRAINT mirrors_fb_status_check;
ALTER TABLE public.mirrors ADD CONSTRAINT mirrors_fb_status_check CHECK (fb_status IS NULL OR fb_status IN ('checkpoint', 'invalid_token', 'fb_rate_limited', 'page_not_accessible', 'missing_page_access', 'missing_permission', 'check_developer_app', 'account_suspended', '2fa_required_on_BM'));

create or replace function public.apply_destination_fb_status_marker(
  p_destination_id uuid,
  p_marker text
)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if p_marker is not null and p_marker not in (
    'checkpoint', 'paused', 'invalid_token', 'page_not_accessible',
    'missing_page_access', 'missing_permission', 'check_developer_app',
    'account_suspended', '2fa_required_on_BM'
  ) then
    raise exception 'unknown fb_status marker: %', p_marker;
  end if;

  if p_marker is null then
    update public.destinations
       set metadata = metadata - 'fb_status',
           updated_at = now()
     where id = p_destination_id;
  else
    update public.destinations
       set metadata = metadata || jsonb_build_object('fb_status', p_marker),
           updated_at = now()
     where id = p_destination_id;
  end if;
end;
$$;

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
    case when p_sort = 'Most Followers Gained' then
      case when f.current_followers is null or f.starting_followers is null then null
      else greatest(f.current_followers - f.starting_followers, 0) end
    end desc nulls last,
    case when p_sort = 'Least Followers' then f.current_followers end asc nulls last,
    f.created_at desc
  limit least(greatest(coalesce(p_limit, 9), 1), 50)
  offset greatest(coalesce(p_offset, 0), 0);
$function$;

CREATE OR REPLACE FUNCTION public.adu_hub_stats(p_workspace_id uuid, p_platform text, p_search text DEFAULT NULL::text, p_status text DEFAULT NULL::text)
 RETURNS TABLE(total_count bigint, total_followers_sum bigint, net_gained_sum bigint, active_pages bigint, error_pages bigint)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
  with searched as (
    select
      c.status,
      c.sync_status,
      c.current_followers,
      c.starting_followers,
      d.status as destination_status,
      (
        p_status is null or p_status = '' or c.status = p_status
        or (
          p_status = 'Error'
          and (
            c.status in ('fb_verification_required', 'fb_rate_limited', 'page_not_accessible', 'invalid_token', 'invalid_username', 'creator_suspended', '2fa_required_on_BM', 'check_developer_app', 'account_suspended', 'missing_page_access', 'missing_permission')
            or c.sync_status = 'error'
            or d.status = 'error'
          )
        )
      ) as status_matches
    from public.adu_configs c
    join public.destinations d on d.id = c.destination_id
    where c.workspace_id = p_workspace_id
      and d.platform::text = p_platform
      and d.section = 'adu'
      and (d.status <> 'disconnected' or d.metadata->>'fb_status' = 'paused')
      and (
        p_search is null or p_search = ''
        or c.source_username ilike '%' || replace(replace(replace(p_search, '\', '\\'), '%', '\%'), '_', '\_') || '%' escape '\'
        or d.name ilike '%' || replace(replace(replace(p_search, '\', '\\'), '%', '\%'), '_', '\_') || '%' escape '\'
        or d.external_destination_id ilike '%' || replace(replace(replace(p_search, '\', '\\'), '%', '\%'), '_', '\_') || '%' escape '\'
      )
  )
  select
    count(*) filter (where status_matches)::bigint,
    coalesce(sum(current_followers) filter (where status_matches), 0)::bigint,
    coalesce(sum(greatest(current_followers - starting_followers, 0)) filter (where status_matches), 0)::bigint,
    count(*) filter (where status_matches and status = 'active')::bigint,
    count(*) filter (where status in ('fb_verification_required', 'fb_rate_limited', 'page_not_accessible', 'invalid_token', 'invalid_username', 'creator_suspended', '2fa_required_on_BM', 'check_developer_app', 'account_suspended', 'missing_page_access', 'missing_permission') or sync_status = 'error' or destination_status = 'error')::bigint
  from searched;
$function$;

REVOKE EXECUTE ON FUNCTION public.adu_hub_list(uuid, text, text, text, text, integer, integer)
  FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.adu_hub_list(uuid, text, text, text, text, integer, integer)
  TO service_role;

REVOKE EXECUTE ON FUNCTION public.adu_hub_stats(uuid, text, text, text)
  FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.adu_hub_stats(uuid, text, text, text)
  TO service_role;

revoke execute on function public.apply_destination_fb_status_marker(uuid, text)
  from public, anon, authenticated;
grant execute on function public.apply_destination_fb_status_marker(uuid, text)
  to service_role;
