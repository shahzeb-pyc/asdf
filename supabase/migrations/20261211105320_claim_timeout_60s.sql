-- Claim timeout 60s (spec 311): immediate relief for the download outage.
--
-- The problem (diagnosed 2026-12-11): spec 310 (PR #417) rewrote the two
-- claim RPCs to grouped aggregates. Live, the new claim takes 11.35s per
-- call (the min_rank pass alone 7.7s) — over the 8s PostgREST
-- statement_timeout on every call — so downloads have been at ZERO since
-- 10:25 UTC. Root cause: 99.4% of pending rows share their config's
-- maximum created_at (discovery inserts a whole sync batch with one
-- timestamp), so the grouped passes churn ~1.86M rows instead of a
-- handful. The spec 310 fixture seeded created_at spread over 2 days,
-- so it never caught this.
--
-- The fix (owner order 2026-12-11 ~15:51 PKT): SET LOCAL
-- statement_timeout = '60s' as the first statement inside both claim
-- functions. The claim takes ~11.35s, so a 60s budget lets it complete
-- and downloads resume at once. SET LOCAL applies for the transaction
-- the call runs in (a PostgREST RPC is one transaction), so it cannot
-- leak to other statements.
--
-- This is a BAND-AID, stated as one: 11s per claim (~320 MB read per
-- call) is still slow underneath. Spec 312 (hybrid rewrite) is the real
-- fix and sequences after this merges. This migration changes NOTHING
-- else — no logic, no ordering, no result changes. The function bodies
-- below are the spec 310 definitions verbatim plus the one added line
-- per function. Signatures are IDENTICAL, so the downloader needs no
-- change and no redeploy. No VACUUM. No new index. No backlog deletion.
-- No change to the `authenticator` role timeout.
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
  SET LOCAL statement_timeout = '60s';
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
  -- One grouped pass per status class over adu_reels, joined to the
  -- active configs, instead of one correlated subquery per config.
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
  -- The first pending row per config, under the same ordering the old
  -- LIMIT 1 subquery used (newest sync first, rank inside a sync,
  -- unranked last), as three plain grouped aggregates — no sort is
  -- ever needed, and no per-config probe:
  --   1. max_created: the newest pending created_at per config.
  --   2. min_rank: the smallest rank among that config's rows at its
  --      newest created_at. MIN ignores NULLs, so a NULL result means
  --      every row at that created_at is unranked — exactly the
  --      NULLS LAST rule.
  --   3. first_pending: the smallest id among the (newest, min-rank)
  --      rows. MIN(uuid) does not exist, so the id is compared as
  --      text; uuid text order is the same as uuid order (hyphens sit
  --      at fixed positions), so the picked row is identical.
  -- Earlier drafts measured slower at live shape and were replaced:
  -- the distinct-on form needed a ~2M-row sort (2.5s); the
  -- ordered-array form forced the same sorted input once joined
  -- (3.2-7.2s).
  -- This form measured ~0.7-0.8s warm on the same fixture (see the
  -- migration test). max_created deliberately has no join to
  -- active_pages: joining it forced a 2M-row hash join (1.8s); the
  -- downstream hungry_pages join discards inactive configs' rows.
  max_created as (
    select r.config_id, max(r.created_at) as mc
    from public.adu_reels r
    where r.status = 'pending'
      and r.download_retries < 3
    group by r.config_id
  ),
  min_rank as (
    select r.config_id, min(r.discovery_rank) as mr
    from public.adu_reels r
    join max_created m on m.config_id = r.config_id and r.created_at = m.mc
    where r.status = 'pending'
      and r.download_retries < 3
    group by r.config_id
  ),
  first_pending as (
    select r.config_id, min(r.id::text)::uuid as first_pending_id
    from public.adu_reels r
    join max_created m on m.config_id = r.config_id and r.created_at = m.mc
    join min_rank mr on mr.config_id = r.config_id
      and (r.discovery_rank = mr.mr or (mr.mr is null and r.discovery_rank is null))
    where r.status = 'pending'
      and r.download_retries < 3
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
      pb.buffer_filled,
      fp.first_pending_id
    from page_buffer pb
    left join first_pending fp on fp.config_id = pb.page_id
    where pb.buffer_filled < pb.buffer_target
  ),
  min_level as (
    select min(hp.buffer_filled) as level
    from hungry_pages hp
    where hp.first_pending_id is not null
  ),
  eligible_pages as (
    select hp.page_id, hp.first_pending_id
    from hungry_pages hp
    cross join min_level ml
    where hp.buffer_filled = ml.level
      and hp.first_pending_id is not null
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
  SET LOCAL statement_timeout = '60s';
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
  -- One grouped pass per status class over adu_reels, joined to the
  -- active configs, instead of one correlated subquery per config.
  -- (Same rewrite as the TikTok twin above; see its comments.)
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
  -- Three-step first-pending pass, same as the TikTok twin (see its
  -- comment): max created_at, then min rank, then min id as text.
  max_created as (
    select r.config_id, max(r.created_at) as mc
    from public.adu_reels r
    where r.status = 'pending'
      and r.download_retries < 3
    group by r.config_id
  ),
  min_rank as (
    select r.config_id, min(r.discovery_rank) as mr
    from public.adu_reels r
    join max_created m on m.config_id = r.config_id and r.created_at = m.mc
    where r.status = 'pending'
      and r.download_retries < 3
    group by r.config_id
  ),
  first_pending as (
    select r.config_id, min(r.id::text)::uuid as first_pending_id
    from public.adu_reels r
    join max_created m on m.config_id = r.config_id and r.created_at = m.mc
    join min_rank mr on mr.config_id = r.config_id
      and (r.discovery_rank = mr.mr or (mr.mr is null and r.discovery_rank is null))
    where r.status = 'pending'
      and r.download_retries < 3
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
      pb.buffer_filled,
      fp.first_pending_id
    from page_buffer pb
    left join first_pending fp on fp.config_id = pb.page_id
    where pb.buffer_filled < pb.buffer_target
  ),
  min_level as (
    select min(hp.buffer_filled) as level
    from hungry_pages hp
    where hp.first_pending_id is not null
  ),
  eligible_pages as (
    select hp.page_id, hp.first_pending_id
    from hungry_pages hp
    cross join min_level ml
    where hp.buffer_filled = ml.level
      and hp.first_pending_id is not null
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
