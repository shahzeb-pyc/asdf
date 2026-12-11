-- ADU claim rewrite (spec 312): hybrid — grouped counts + LATERAL first-pending lookup.
--
-- The problem (diagnosed 2026-12-11): spec 310 (PR #417) rewrote the two
-- claim RPCs to grouped aggregates. Live, the new claim takes 11.35s per
-- call (the min_rank pass alone 7.7s) — over the 8s PostgREST
-- statement_timeout on every call — so downloads were at ZERO from
-- 10:25 UTC until spec 311 raised the timeout to 60s as immediate
-- relief. Root cause: 99.4% of pending rows share their config's
-- maximum created_at (discovery inserts a whole sync batch with one
-- timestamp), so the grouped passes churn ~1.86M rows instead of a
-- handful. The spec 310 fixture seeded created_at spread over 2 days,
-- so it never caught this.
--
-- The fix: keep the grouped counts (failed_24h, buffer_counts — 0.1s
-- live, fine) and replace ONLY the three-step first-pending pass
-- (max_created -> min_rank -> first_pending) with a LATERAL ... LIMIT 1
-- lookup over hungry configs only. LIMIT 1 short-circuits per config;
-- MIN/MAX cannot. Each probe seeks the existing index
-- idx_adu_reels_config_status_created_at (config_id, status, created_at)
-- and scans created_at descending; the rank/id ties inside the
-- max-created_at group are resolved by a Sort + Limit. Ordering is
-- verbatim the old LIMIT 1 subquery's (created_at DESC,
-- discovery_rank ASC NULLS LAST, id ASC). Applied identically to the
-- non-TikTok twin.
--
-- The 60s SET LOCAL from spec 311 is REMOVED here (spec 312 decision):
-- the 8s budget is the fail-loud tripwire that caught 310's failure,
-- and keeping 60s would mask a slow claim. The reverse restores the
-- PRE-310 correlated definitions (from 20261117183523), NOT the 311
-- definitions: 311's 60s SET LOCAL is ineffective (proven on local
-- PostgreSQL 16 — SET LOCAL inside a function does not extend the
-- top-level statement's timeout, killed at exactly 8.000s), so
-- rolling back to 311 would leave downloads at zero; pre-310 is the
-- last working state (it limped at ~567 downloads/hour). The owner
-- authorized this re-targeting on 2026-12-11.
--
-- Semantics are UNCHANGED — this is a performance change, not a
-- behaviour change. Same eligibility, same failed-24h skip, same buffer
-- target vs posts_per_day, same min-level fairness, same first-pending
-- ordering, same retries < 3, same one row per config, same
-- FOR UPDATE SKIP LOCKED, same p_limit. The parity test
-- (supabase/migrations/tests/adu-claim-hybrid-lateral-migration.test.sh)
-- runs the 311 definitions vs these on identical seeded fixtures and
-- asserts identical claimed rows for both twins, on a fixture that
-- seeds batch-identical created_at (the spec 310 lesson) and proves
-- with a control run that the 311 definitions measure multi-second
-- on it.
--
-- Signatures are IDENTICAL (p_limit int default 10 in, same rows out),
-- so the downloader needs no change and no redeploy. No new index. No
-- VACUUM. No backlog deletion. No change to the authenticator role
-- timeout.
--
-- Grants are re-asserted after the redefinitions (CREATE OR REPLACE
-- preserves them, but the closure is the load-bearing property, so it is
-- stated here, not assumed): EXECUTE revoked from PUBLIC/anon/
-- authenticated, granted to service_role only — same as the hardening
-- migration 20261030140000.

create or replace function public.claim_tiktok_buffer_downloads(p_limit int default 10)
returns table (
  reel_id uuid,
  config_id uuid,
  source_platform text,
  source_username text,
  source_reel_id text
)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if coalesce(p_limit, 0) <= 0 then
    return;
  end if;

  return query
  with active_pages as (
    select
      c.id,
      coalesce(c.posts_per_day, 0) * 1 as buffer_target
    from public.adu_configs c
    where c.status = 'active'
      and c.sync_status = 'synced'
      and c.source_platform = 'tiktok'
      and coalesce(c.posts_per_day, 0) > 0
  ),
  -- Grouped counts, kept from 310/311 (0.1s live): one grouped pass
  -- per status class over adu_reels, joined to the active configs.
  -- failed_24h: the > 10 skip is applied in page_buffer below, exactly
  -- as the old subquery in active_pages did (count NULLs as 0).
  failed_24h as (
    select r.config_id, count(*)::int as failed_count
    from public.adu_reels r
    join active_pages ap on ap.id = r.config_id
    where r.status = 'download_failed'
      and r.download_failed_at >= now() - interval '24 hours'
    group by r.config_id
  ),
  buffer_counts as (
    select r.config_id, count(*)::int as buffer_filled
    from public.adu_reels r
    join active_pages ap on ap.id = r.config_id
    where r.status in ('downloaded', 'processing')
    group by r.config_id
  ),
  page_buffer as (
    select
      ap.id as page_id,
      ap.buffer_target,
      coalesce(bc.buffer_filled, 0) as buffer_filled
    from active_pages ap
    left join buffer_counts bc on bc.config_id = ap.id
    left join failed_24h f on f.config_id = ap.id
    where coalesce(f.failed_count, 0) <= 10
  ),
  hungry_pages as (
    select
      pb.page_id,
      pb.buffer_filled
    from page_buffer pb
    where pb.buffer_filled < pb.buffer_target
  ),
  -- The first pending row per config, as a LATERAL ... LIMIT 1 lookup
  -- over hungry configs only. This replaces 310's three-step grouped
  -- pass (max_created -> min_rank -> first_pending), which degenerated
  -- on live data shape: 99.4% of pending rows share their config's
  -- maximum created_at, so the grouped passes aggregated ~1.86M rows
  -- instead of a handful, and MIN/MAX cannot short-circuit the way
  -- LIMIT 1 does. Each probe seeks the existing index
  -- idx_adu_reels_config_status_created_at (config_id, status,
  -- created_at) and scans created_at descending; the rank/id ties
  -- inside the max-created_at group are resolved by a Sort + Limit,
  -- with a heap fetch per row for discovery_rank / download_retries
  -- (neither is in an index). Ordering is verbatim the old LIMIT 1
  -- subquery's (newest sync first, rank inside a sync, unranked
  -- last). CROSS JOIN (not left join): a hungry config with no
  -- claimable pending row returns no lateral row and drops out —
  -- exactly the configs min_level / eligible_pages excluded anyway
  -- under the old first_pending_id is not null filter.
  first_pending as (
    select hp.page_id, hp.buffer_filled, lp.reel_id as first_pending_id
    from hungry_pages hp
    cross join lateral (
      select r.id as reel_id
      from public.adu_reels r
      where r.config_id = hp.page_id
        and r.status = 'pending'
        and r.download_retries < 3
      order by r.created_at desc, r.discovery_rank asc nulls last, r.id asc
      limit 1
    ) lp
  ),
  min_level as (
    select min(fp.buffer_filled) as level
    from first_pending fp
  ),
  eligible_pages as (
    select fp.page_id, fp.first_pending_id
    from first_pending fp
    cross join min_level ml
    where fp.buffer_filled = ml.level
  ),
  one_per_page as (
    select ep.first_pending_id as id
    from eligible_pages ep
  ),
  locked as (
    select r.id
    from one_per_page opp
    join public.adu_reels r on r.id = opp.id
    order by random()
    limit p_limit
    for update of r skip locked
  )
  update public.adu_reels r
  set
    status = 'processing',
    download_retries = r.download_retries + 1,
    download_claimed_at = now()
  from locked l, public.adu_configs c
  where r.id = l.id
    and c.id = r.config_id
  -- adu_reels carries no platform/username columns (old reels did);
  -- they come from the config row, which is what the downloader
  -- needs to build the source URL.
  returning r.id, r.config_id, c.source_platform, c.source_username, r.source_reel_id;
end;
$$;

create or replace function public.claim_non_tiktok_buffer_downloads(p_limit int default 10)
returns table (
  reel_id uuid,
  config_id uuid,
  source_platform text,
  source_username text,
  source_reel_id text
)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if coalesce(p_limit, 0) <= 0 then
    return;
  end if;

  return query
  with active_pages as (
    select
      c.id,
      coalesce(c.posts_per_day, 0) * 1 as buffer_target
    from public.adu_configs c
    where c.status = 'active'
      and c.sync_status = 'synced'
      and c.source_platform <> 'tiktok'
      and coalesce(c.posts_per_day, 0) > 0
  ),
  -- Grouped counts, kept from 310/311 (same as the TikTok twin above).
  failed_24h as (
    select r.config_id, count(*)::int as failed_count
    from public.adu_reels r
    join active_pages ap on ap.id = r.config_id
    where r.status = 'download_failed'
      and r.download_failed_at >= now() - interval '24 hours'
    group by r.config_id
  ),
  buffer_counts as (
    select r.config_id, count(*)::int as buffer_filled
    from public.adu_reels r
    join active_pages ap on ap.id = r.config_id
    where r.status in ('downloaded', 'processing')
    group by r.config_id
  ),
  page_buffer as (
    select
      ap.id as page_id,
      ap.buffer_target,
      coalesce(bc.buffer_filled, 0) as buffer_filled
    from active_pages ap
    left join buffer_counts bc on bc.config_id = ap.id
    left join failed_24h f on f.config_id = ap.id
    where coalesce(f.failed_count, 0) <= 10
  ),
  hungry_pages as (
    select
      pb.page_id,
      pb.buffer_filled
    from page_buffer pb
    where pb.buffer_filled < pb.buffer_target
  ),
  -- LATERAL ... LIMIT 1 first-pending lookup over hungry configs
  -- only, same as the TikTok twin (see its comment): replaces the
  -- three-step grouped pass; ordering verbatim
  -- (created_at DESC, discovery_rank ASC NULLS LAST, id ASC).
  first_pending as (
    select hp.page_id, hp.buffer_filled, lp.reel_id as first_pending_id
    from hungry_pages hp
    cross join lateral (
      select r.id as reel_id
      from public.adu_reels r
      where r.config_id = hp.page_id
        and r.status = 'pending'
        and r.download_retries < 3
      order by r.created_at desc, r.discovery_rank asc nulls last, r.id asc
      limit 1
    ) lp
  ),
  min_level as (
    select min(fp.buffer_filled) as level
    from first_pending fp
  ),
  eligible_pages as (
    select fp.page_id, fp.first_pending_id
    from first_pending fp
    cross join min_level ml
    where fp.buffer_filled = ml.level
  ),
  one_per_page as (
    select ep.first_pending_id as id
    from eligible_pages ep
  ),
  locked as (
    select r.id
    from one_per_page opp
    join public.adu_reels r on r.id = opp.id
    order by random()
    limit p_limit
    for update of r skip locked
  )
  update public.adu_reels r
  set
    status = 'processing',
    download_retries = r.download_retries + 1,
    download_claimed_at = now()
  from locked l, public.adu_configs c
  where r.id = l.id
    and c.id = r.config_id
  -- adu_reels carries no platform/username columns (old reels did);
  -- they come from the config row, which is what the downloader
  -- needs to build the source URL.
  returning r.id, r.config_id, c.source_platform, c.source_username, r.source_reel_id;
end;
$$;

revoke execute on function public.claim_tiktok_buffer_downloads(integer)
  from public, anon, authenticated;
grant execute on function public.claim_tiktok_buffer_downloads(integer)
  to service_role;

revoke execute on function public.claim_non_tiktok_buffer_downloads(integer)
  from public, anon, authenticated;
grant execute on function public.claim_non_tiktok_buffer_downloads(integer)
  to service_role;
