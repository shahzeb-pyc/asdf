-- Spec 283 — ADU top section remake: 'Most Followers Gained' sort +
-- per-group stats for the Overview row and the Error tab.
--
-- 1. `adu_hub_list` gains one sort case: 'Most Followers Gained'
--    orders by net growth per config, `greatest(current_followers -
--    starting_followers, 0)` desc nulls last — the same expression
--    `adu_hub_stats` already uses for net gained, so no new data and
--    no schema change.
--
-- 2. `adu_hub_stats` gains two columns:
--    - `active_pages`: configs with status 'active' inside the SAME
--      filtered set as the other three stats (search + status filter),
--      so the Overview row's Active Pages stays consistent with
--      Total Pages when a filter is active.
--    - `error_pages`: configs in an error state inside the search
--      set IGNORING the status filter — a tab count must stay
--      meaningful while a status is selected (with the filter
--      applied it would read 0 whenever any non-error status is
--      chosen). Error state = one of the 11 error config statuses
--      (the `statusFilterToValue` map) OR sync_status = 'error'
--      (the source-not-found display state, whose config status is
--      otherwise healthy).
--    The status predicate moves from the WHERE clause into a
--    `status_matches` column on the searched CTE so the two
--    aggregates can differ only in that one respect; the first
--    three aggregates are bit-identical to the previous definition.
--
-- 3. Both functions accept the 'Error' group sentinel as p_status:
--    the status tabs and the status dropdown share one filter state,
--    and 'Error' has no single config status — it is the group of
--    the 11 error statuses plus sync errors. The route passes the
--    client's 'Error' label straight through as p_status (it never
--    reaches `statusFilterToValue`, which maps single labels only).
--    A bogus p_status still matches nothing (fail-closed, as before).
--
-- Grants are re-issued verbatim after both functions: the stats DROP
-- destroys its ACLs, so the explicit statements are load-bearing,
-- not just self-describing (as in 20261113170000).
--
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

-- The stats return type grows (3 -> 5 columns), so CREATE OR REPLACE
-- cannot do it ("cannot change return type of existing function"):
-- drop the old signature first, exactly as 20261113170000 did when
-- it replaced the old pairs. The grants below re-issue the ACLs the
-- DROP destroys. `adu_hub_list` keeps its shape, so it stays a plain
-- CREATE OR REPLACE.
DROP FUNCTION IF EXISTS public.adu_hub_stats(uuid, text, text, text);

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
      (
        p_status is null or p_status = '' or c.status = p_status
        or (
          p_status = 'Error'
          and (
            c.status in ('fb_verification_required', 'fb_rate_limited', 'page_not_accessible', 'invalid_token', 'invalid_username', 'creator_suspended', '2fa_required_on_BM', 'check_developer_app', 'account_suspended', 'missing_page_access', 'missing_permission')
            or c.sync_status = 'error'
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
    count(*) filter (where status in ('fb_verification_required', 'fb_rate_limited', 'page_not_accessible', 'invalid_token', 'invalid_username', 'creator_suspended', '2fa_required_on_BM', 'check_developer_app', 'account_suspended', 'missing_page_access', 'missing_permission') or sync_status = 'error')::bigint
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
