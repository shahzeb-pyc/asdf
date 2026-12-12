-- Spec 321: Schedule hub stats (ADU pattern).
--
-- `schedule_hub_stats` returns the four hub stats over the Schedule
-- section's Facebook destinations in one workspace — the same
-- definitions the ADU hub's `adu_hub_stats` uses, over
-- `destinations` instead of `adu_configs`:
--   * total_pages — destinations with platform 'facebook' and
--     section 'schedule', excluding 'disconnected' except paused
--     (the same visibility rule as the list query).
--   * active_pages — wire status 'active'; a rate-limited page
--     reads as active once its 3-day cooldown has passed (stale),
--     exactly as the list's 'active' tab treats it — a still-fresh
--     rate-limited page reads as needs attention, not active.
--   * followers_gained — sum of greatest(current - starting, 0)
--     over destinations.metadata, floored at 0 per page, never
--     negative.
--   * total_followers — sum of current_followers over
--     destinations.metadata.
--
-- The stats are GLOBAL (spec 296 rule): the function takes no
-- search/status arguments — the caller always asks for the
-- unfiltered workspace numbers, so typing or filtering can never
-- change them.
--
-- Plain function, NOT security definer (ADU pattern): the web calls
-- it through the service-role admin client. Grants mirror the ADU
-- hub functions — service_role only.

CREATE OR REPLACE FUNCTION public.schedule_hub_stats(p_workspace_id uuid)
RETURNS TABLE(total_pages bigint, active_pages bigint, followers_gained bigint, total_followers bigint)
LANGUAGE sql
STABLE
SET search_path TO 'public', 'pg_temp'
AS $function$
  with scoped as (
    select
      case
        when d.status = 'disconnected' and d.metadata->>'fb_status' = 'paused' then 'paused'
        when d.status = 'error' and d.metadata->>'fb_status' = 'checkpoint' then 'page_checkpoint'
        when d.status = 'error' and d.metadata->>'fb_status' in ('invalid_token', 'page_not_accessible', 'missing_page_access', 'missing_permission', 'check_developer_app', 'account_suspended', '2fa_required_on_BM') then d.metadata->>'fb_status'
        when d.status = 'active' then 'active'
        when d.status = 'rate_limited' then 'fb_rate_limited'
        when d.status = 'error' then 'invalid_token'
        else 'disconnected'
      end as wire_status,
      coalesce((d.metadata->>'current_followers')::int, 0) as current_followers,
      coalesce((d.metadata->>'starting_followers')::int, 0) as starting_followers,
      (coalesce((d.metadata->>'rate_limited_at')::timestamptz, d.updated_at) > now() - interval '3 days') as rate_limit_fresh
    from public.destinations d
    where d.workspace_id = p_workspace_id
      and d.platform = 'facebook'
      and d.section = 'schedule'
      and (d.status <> 'disconnected' or d.metadata->>'fb_status' = 'paused')
  )
  select
    count(*)::bigint,
    count(*) filter (where wire_status = 'active' or (wire_status = 'fb_rate_limited' and not rate_limit_fresh))::bigint,
    coalesce(sum(greatest(current_followers - starting_followers, 0)), 0)::bigint,
    coalesce(sum(current_followers), 0)::bigint
  from scoped;
$function$;

REVOKE EXECUTE ON FUNCTION public.schedule_hub_stats(uuid)
  FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.schedule_hub_stats(uuid)
  TO service_role;
