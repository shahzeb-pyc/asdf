-- Spec 294 — the Error tab counts what the cards show.
--
-- Until now the 'Error' group sentinel (in `adu_hub_list`) and
-- `error_pages` (in `adu_hub_stats`) counted only config-error rows:
-- one of the 11 error config statuses, or sync_status = 'error'.
-- The hub CARD reads the destination status, so a config that is
-- 'active' while its destination is in 'error' showed an error card
-- but was invisible to the Error tab — in workspace 1 the tab said 65
-- while 207 configs sat on error destinations (verified live on
-- newdb 2026-12-08; the union is 212).
--
-- Both functions now also match destination-error configs
-- (`d.status = 'error'`), so the tab, the count and the cards agree.
-- The return types do not change (still 5 stats columns), so both
-- functions stay plain CREATE OR REPLACE — no DROP, and the grants
-- below are re-issued verbatim as a belt-and-braces (they survive a
-- CREATE OR REPLACE, but the file states them explicitly, as the
-- spec-283 file did after its DROP).
--
-- The 'Error' sentinel still matches nothing bogus (fail-closed), and
-- error_pages still ignores the status filter. Destination
-- 'rate_limited' is NOT included: its card reads 'Rate limited', a
-- distinct state, and its configs already carry fb_rate_limited,
-- which is one of the 11 error statuses.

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
