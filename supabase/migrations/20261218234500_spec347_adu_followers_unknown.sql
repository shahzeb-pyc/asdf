-- Spec 347 — ADU unknown followers stay unknown.
--
-- Facebook sometimes returns no followers_count for a page. Absent
-- means unknown, not zero; a real 0 stays 0. Until now
-- adu_configs.starting_followers / current_followers were
-- NOT NULL DEFAULT 0, so an unknown count was seeded as 0/0 and the
-- first real reading showed the page's whole count as "followers
-- gained", permanently.
--
-- This migration lets both columns hold unknown (NULL):
--   * drop NOT NULL and the DEFAULT 0 that fabricated a count;
--   * add >= 0 checks (they pass on NULL) so negative garbage
--     still fails loud;
--   * recreate adu_hub_list with the gained-sort null case: a
--     config with either number unknown sorts LAST in
--     "Most Followers Gained" (greatest(NULL - x, 0) is 0 in
--     Postgres, which would rank unknown as zero gained instead).
--     Most/Least Followers already sort NULL current last.
--     Grants re-issued verbatim.
-- adu_hub_stats is unchanged: sum() ignores NULLs, so totals sum
-- known values only, and greatest(NULL - x, 0) contributes 0
-- gained for an unknown pair — honest aggregation already.
--
-- Existing rows are untouched: already-seeded 0 baselines cannot
-- be told from genuine growth from 0, and repair is a separate
-- owner decision.
--
-- Safe to apply before the code deploys: existing rows stay valid,
-- and the old code keeps writing numbers. The reverse migration
-- restores NOT NULL DEFAULT 0 and therefore fails while NULL rows
-- exist — resolve them first if rolling back, and only roll back
-- with the code reverted in the same change.

ALTER TABLE public.adu_configs
  ALTER COLUMN starting_followers DROP NOT NULL,
  ALTER COLUMN starting_followers DROP DEFAULT,
  ALTER COLUMN current_followers DROP NOT NULL,
  ALTER COLUMN current_followers DROP DEFAULT;

ALTER TABLE public.adu_configs
  DROP CONSTRAINT IF EXISTS adu_configs_starting_followers_nonnegative;
ALTER TABLE public.adu_configs
  ADD CONSTRAINT adu_configs_starting_followers_nonnegative
  CHECK (starting_followers >= 0);

ALTER TABLE public.adu_configs
  DROP CONSTRAINT IF EXISTS adu_configs_current_followers_nonnegative;
ALTER TABLE public.adu_configs
  ADD CONSTRAINT adu_configs_current_followers_nonnegative
  CHECK (current_followers >= 0);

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

REVOKE EXECUTE ON FUNCTION public.adu_hub_list(uuid, text, text, text, text, integer, integer)
  FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.adu_hub_list(uuid, text, text, text, text, integer, integer)
  TO service_role;
