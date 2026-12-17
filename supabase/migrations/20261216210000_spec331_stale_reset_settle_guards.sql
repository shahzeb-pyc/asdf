-- Spec 331 — stale-reset terminal transition + settle guards +
-- stale-reset logging.
--
-- Problem (investigation 2026-12-16): reset_stale_adu_reel_downloads
-- only reset processing rows with download_retries < 3. A processing
-- row at retries >= 3 with an old claim was excluded forever — never
-- reset, never marked failed, counting as buffer-filled (14 rows
-- stuck, oldest claimed ~41 days). The settle RPCs had no claim
-- identity: mark_adu_reel_downloaded accepted pending/processing and
-- mark_adu_reel_download_failed had no status guard at all, so a late
-- settle from a stale-reset thread could flip an already-downloaded
-- row back to pending/download_failed (358 stale resets in ~21h;
-- 145 duplicate YouTube completions). The stale_reset log carried
-- only a count — no ids, no platform.
--
-- Changes (based on the latest definitions: reset + mark_failed from
-- 20261030130000, mark_downloaded from 20261113120000; grants from
-- 20261030140000):
--   1. reset_stale_adu_reel_downloads returns
--      table(reel_id, source_platform, outcome) instead of integer.
--      retries < 3 -> pending / outcome 'reset' (as before);
--      retries >= 3 -> download_failed + download_failed_at = now()
--      / outcome 'failed' (closes the terminal hole; unsticks the
--      stuck rows on first run). Fresh processing rows and null
--      download_claimed_at rows are untouched (existing semantics).
--   2. mark_adu_reel_downloaded / mark_adu_reel_download_failed gain
--      p_download_claimed_at timestamptz default null (the claim
--      token the worker read back right after claiming) and return
--      boolean (true iff a row was updated). Guard:
--      status = 'processing' AND (token is null OR
--      download_claimed_at = token). Deliberate change:
--      mark_downloaded no longer accepts 'pending' — a stale-reset
--      thread finishing late no longer settles a re-queued row; the
--      re-claim downloads again (deterministic B2 key overwrites).
--      The null-token path (old worker during rollout / token
--      readback miss) still gains the status guard, so a late
--      failure can never flip a downloaded row. The defaulted token
--      keeps old worker calls (named args without it) resolving.
--      mark_failed's failed-count tail (>50 download_failed rows
--      suspends the config) is preserved verbatim.
--   3. Grants/security definer/search_path match the existing
--      definitions; drop + recreate (return-type and signature
--      changes cannot use CREATE OR REPLACE), so grants are
--      re-applied explicitly below.
--
-- Claim functions are NOT touched (spec 329 owns claim safety).

drop function if exists public.reset_stale_adu_reel_downloads(integer);

create or replace function public.reset_stale_adu_reel_downloads(p_stale_minutes int default 40)
returns table (
  reel_id uuid,
  source_platform text,
  outcome text
)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  return query
  with updated as (
    update public.adu_reels r
    set
      status = case
        when r.download_retries < 3 then 'pending'
        else 'download_failed'
      end,
      download_failed_at = case
        when r.download_retries >= 3 then now()
        else r.download_failed_at
      end,
      download_claimed_at = null
    where r.status = 'processing'
      and r.download_claimed_at is not null
      and r.download_claimed_at < now() - make_interval(mins => p_stale_minutes)
    returning r.id, r.config_id, r.status
  )
  select
    u.id,
    c.source_platform,
    case when u.status = 'pending' then 'reset' else 'failed' end
  from updated u
  left join public.adu_configs c on c.id = u.config_id;
end;
$$;

revoke execute on function public.reset_stale_adu_reel_downloads(integer)
  from public, anon, authenticated;
grant execute on function public.reset_stale_adu_reel_downloads(integer)
  to service_role;

drop function if exists public.mark_adu_reel_downloaded(uuid, text, bigint, text, text, text, text);

create or replace function public.mark_adu_reel_downloaded(
  p_reel_id uuid,
  p_media_object_key text,
  p_media_size_bytes bigint,
  p_media_content_type text,
  p_media_sha256 text,
  p_reel_caption text,
  p_media_url text default null,
  p_download_claimed_at timestamptz default null
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_reel_id uuid;
begin
  update public.adu_reels
  set
    status = 'downloaded',
    media_object_key = p_media_object_key,
    media_size_bytes = p_media_size_bytes,
    media_content_type = p_media_content_type,
    media_sha256 = p_media_sha256,
    media_url = coalesce(p_media_url, media_url),
    caption = coalesce(nullif(trim(p_reel_caption), ''), caption, '...'),
    downloaded_at = now(),
    download_retries = 0,
    download_claimed_at = null
  where id = p_reel_id
    and status = 'processing'
    and (
      p_download_claimed_at is null
      or download_claimed_at = p_download_claimed_at
    )
  returning id into v_reel_id;

  return v_reel_id is not null;
end;
$$;

revoke execute on function public.mark_adu_reel_downloaded(uuid, text, bigint, text, text, text, text, timestamptz)
  from public, anon, authenticated;
grant execute on function public.mark_adu_reel_downloaded(uuid, text, bigint, text, text, text, text, timestamptz)
  to service_role;

drop function if exists public.mark_adu_reel_download_failed(uuid);

create or replace function public.mark_adu_reel_download_failed(
  p_reel_id uuid,
  p_download_claimed_at timestamptz default null
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_reel_id uuid;
  v_config_id uuid;
  v_failed_count int;
  v_new_status text;
begin
  update public.adu_reels
  set
    status = case
      when download_retries >= 3 then 'download_failed'
      else 'pending'
    end,
    download_failed_at = case
      when download_retries >= 3 then now()
      else null
    end,
    download_claimed_at = null
  where id = p_reel_id
    and status = 'processing'
    and (
      p_download_claimed_at is null
      or download_claimed_at = p_download_claimed_at
    )
  returning id, config_id, status into v_reel_id, v_config_id, v_new_status;

  -- If this reel just transitioned to 'download_failed'
  if v_config_id is not null and v_new_status = 'download_failed' then
    select count(*)::int into v_failed_count
    from public.adu_reels r
    where r.config_id = v_config_id
      and r.status = 'download_failed';

    if v_failed_count > 50 then
      update public.adu_configs c
      set
        status = 'creator_suspended',
        updated_at = now()
      where c.id = v_config_id
        and c.status = 'active';
    end if;
  end if;

  return v_reel_id is not null;
end;
$$;

revoke execute on function public.mark_adu_reel_download_failed(uuid, timestamptz)
  from public, anon, authenticated;
grant execute on function public.mark_adu_reel_download_failed(uuid, timestamptz)
  to service_role;
