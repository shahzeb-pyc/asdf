-- ADU claim guard (spec 329): two downloaders can never claim the
-- same reel.
--
-- The bug (diagnosed 2026-12-16): both claim RPCs pick candidate
-- reels where status = 'pending', then a locked CTE
-- (join adu_reels r on r.id = opp.id ... for update of r skip
-- locked), then one UPDATE flipping them to 'processing'. Neither
-- the locked join nor the UPDATE re-checked status = 'pending' --
-- both matched on row id only. Under READ COMMITTED, a second
-- claimant whose statement snapshot predates the first claimant's
-- commit still sees the first's reels as pending; when its locked
-- step reaches a reel the first already flipped and committed, the
-- row is unlocked and the id-only condition still matches, so it
-- locks and re-claims it. SKIP LOCKED only protects against a
-- transaction still in flight, not one that committed milliseconds
-- earlier. Safe only while a single downloader claims serially; a
-- second downloader instance (approved for server 2, whose link is
-- ~20x server 1's saturated ~10 Mbps) creates exactly this
-- concurrency. Cost per double-claim: duplicate resolve through the
-- traffic-based proxy pool, duplicate download/upload, retry
-- counter incremented twice.
--
-- The fix: `and r.status = 'pending'` on the locked CTE join and on
-- the final UPDATE's WHERE, in both twins. With the guard in the
-- join qual, READ COMMITTED re-evaluation drops any row another
-- claimant already flipped; SKIP LOCKED handles the in-flight case.
-- Bodies are otherwise identical to the spec 312 definitions
-- (20261211113711, cross-checked against live pg_get_functiondef
-- 2026-12-16): same candidate selection, same min-level fairness,
-- same one-per-page, same random pick, same p_limit, same return
-- shape -- so the downloader needs no change. The parity +
-- concurrency test
-- (supabase/migrations/tests/adu-claim-guard-migration.test.sh)
-- proves single-claimant behaviour is unchanged, reproduces the
-- overlap on the old bodies (control), and asserts disjoint claims
-- under concurrency on the new bodies.
--
-- Grants are re-asserted after the redefinitions (CREATE OR REPLACE
-- preserves them, but the closure is the load-bearing property, so
-- it is stated here, not assumed): EXECUTE revoked from
-- PUBLIC/anon/authenticated, granted to service_role only -- same
-- as the hardening migration 20261030140000 and spec 312.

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
  -- pass, which degenerated on live data shape: 99.4% of pending rows share their config's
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
    join public.adu_reels r
      on r.id = opp.id
      -- Spec 329 guard: re-check pending at lock time. Without
      -- this, a concurrent claimant that committed after this
      -- statement's snapshot has its reels re-claimed here.
      and r.status = 'pending'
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
    and r.status = 'pending'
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
    join public.adu_reels r
      on r.id = opp.id
      -- Spec 329 guard: re-check pending at lock time. Without
      -- this, a concurrent claimant that committed after this
      -- statement's snapshot has its reels re-claimed here.
      and r.status = 'pending'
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
    and r.status = 'pending'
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
