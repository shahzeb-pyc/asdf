#!/usr/bin/env python3
import json
import logging
import os
import time
from concurrent.futures import ThreadPoolExecutor, as_completed

from config import (
    ARIA2_MAX_CONNECTION,
    ARIA2_SPLIT,
    DOWNLOAD_ATTEMPT_RETRIES,
    DOWNLOAD_MAX_BYTES,
    IDLE_WAIT_MAX_SECONDS,
    IDLE_WAIT_SECONDS,
    IN_FLIGHT_POLL_SECONDS,
    MAX_CONCURRENT,
    NON_TIKTOK_CLAIM_SHARE_PERCENT,
    R2_UPLOAD_CHUNK_BYTES,
    RESOLVE_BACKOFF_SECONDS,
    RESOLVE_MIN_INTERVAL_SECONDS,
    STALE_MINUTES,
    TIKTOK_RESOLVE_PROXY_POOL,
    public_url_for_key,
)
from claim_fairness import ClaimFairnessPlanner, platform_breakdown
from idle_backoff import next_idle_wait_seconds
from caption_utils import normalize_reel_caption
from db import (
    claim_buffer_downloads,
    claim_tiktok_buffer_downloads,
    fetch_download_claimed_at,
    mark_download_failed,
    mark_downloaded,
    record_download_failure,
    reset_stale_reel_downloads,
)
from local_cache import has_cached, media_path, read_caption, remove as remove_cached, save_from_download
from logging_setup import LOGGER_NAME, configure_logging
from media_download import download_reel_media
from r2_upload import object_key, upload_file
from resolve_pacing import ResolvePacer
from sources import source_url
from tiktok_download import TikTokDeps, TikTokDownloadFailure, download_tiktok_reel
from tiktok_resolve import DownloadFailure, build_rotating_resolve_opener

log = logging.getLogger(LOGGER_NAME)

def _log_stale_reset(reset_data) -> None:
    """Log one stale_reset line naming every row the reset touched
    (spec 331: ids + platform + outcome + count). Tolerates the old
    integer return shape so worker/migration rollout in either order
    never crashes the loop; an unexpected shape is loud, not fatal."""
    if isinstance(reset_data, bool):
        log.error(json.dumps({"event": "stale_reset_unexpected_shape", "shape": "bool"}))
    elif isinstance(reset_data, int):
        if reset_data:
            log.info(
                json.dumps(
                    {
                        "event": "stale_reset",
                        "count": reset_data,
                        "stale_minutes": STALE_MINUTES,
                    }
                )
            )
    elif isinstance(reset_data, list):
        if reset_data:
            rows = [
                {
                    "reel_id": row.get("reel_id"),
                    "source_platform": row.get("source_platform"),
                    "outcome": row.get("outcome"),
                }
                if isinstance(row, dict)
                else {"reel_id": None, "source_platform": None, "outcome": None}
                for row in reset_data
            ]
            log.info(
                json.dumps(
                    {
                        "event": "stale_reset",
                        "count": len(rows),
                        "stale_minutes": STALE_MINUTES,
                        "rows": rows,
                    }
                )
            )
    elif reset_data:
        log.error(
            json.dumps(
                {
                    "event": "stale_reset_unexpected_shape",
                    "shape": type(reset_data).__name__,
                }
            )
        )


def _attach_claim_tokens(claimed: list) -> None:
    """Thread each claimed reel's download_claimed_at token into its
    job dict (spec 331). The claim RPCs do not return the token, so
    it is read back in one batched select immediately after claiming
    — long before any stale window, so it is the claim this worker
    just made. Readback failure or a missing/null token leaves the
    token None (the settle RPC's status guard still protects the
    row) and logs loudly; claiming itself never fails here."""
    if not claimed:
        return
    reel_ids = [str(row["reel_id"]) for row in claimed]
    try:
        tokens = fetch_download_claimed_at(reel_ids)
    except Exception as exc:
        log.error(
            json.dumps(
                {
                    "event": "claim_token_readback_failed",
                    "count": len(reel_ids),
                    "message": str(exc)[:500],
                }
            )
        )
        tokens = None
    for row in claimed:
        token = tokens.get(str(row["reel_id"])) if tokens is not None else None
        row["download_claimed_at"] = token
        if token is None and tokens is not None:
            log.error(
                json.dumps(
                    {
                        "event": "claim_token_missing",
                        "reel_internal_id": row["reel_id"],
                        "platform": row.get("source_platform"),
                    }
                )
            )


def _log_settle_rejected(reel_id, platform, settle: str) -> None:
    """A settle RPC returned false: the row was no longer this
    claim's to settle (stale-reset and re-claimed, or already
    settled). Expected occasionally for stale threads — loud log
    with reel id + platform, never a crash, never a retry loop."""
    log.error(
        json.dumps(
            {
                "event": "settle_rejected",
                "settle": settle,
                "reel_internal_id": reel_id,
                "platform": platform,
            }
        )
    )


def _mark_download_failed(row: dict) -> None:
    if mark_download_failed(row["reel_id"], row.get("download_claimed_at")) is False:
        _log_settle_rejected(row["reel_id"], row.get("source_platform"), "mark_download_failed")


def _mark_downloaded(row: dict, key, size_bytes, content_type, sha256, caption) -> bool:
    """Settle a successful download. Returns False only when the RPC
    explicitly rejected the settle (stale claim); True otherwise,
    including the pre-migration void return (None)."""
    result = mark_downloaded(
        row["reel_id"],
        key,
        size_bytes,
        content_type,
        sha256,
        caption,
        public_url_for_key(key),
        row.get("download_claimed_at"),
    )
    if result is False:
        _log_settle_rejected(row["reel_id"], row.get("source_platform"), "mark_downloaded")
        return False
    return True



def _build_tiktok_deps():
    """Build the TikTok resolve opener + pacer once. The opener rotates
    round-robin across the residential proxy pool (owner order
    2026-12-10: the rotating DataImpulse proxy is out of traffic).
    Returns None (and logs loudly) when the pool is empty: TikTok
    claiming is then disabled and the non-TikTok service keeps running."""
    if not TIKTOK_RESOLVE_PROXY_POOL:
        log.error(
            json.dumps(
                {
                    "event": "tiktok_resolve_pool_missing",
                    "message": "INSTAGRAM_PROXIES is empty; TikTok claiming disabled",
                }
            )
        )
        return None
    try:
        return TikTokDeps(
            opener=build_rotating_resolve_opener(TIKTOK_RESOLVE_PROXY_POOL),
            pacer=ResolvePacer(RESOLVE_MIN_INTERVAL_SECONDS, RESOLVE_BACKOFF_SECONDS),
        )
    except Exception:
        log.exception(json.dumps({"event": "tiktok_deps_error"}))
        return None


def _record_tiktok_failure(reel_id, failure: DownloadFailure) -> None:
    # Record first: the reason must survive even if the retry-accounting
    # call itself fails. A record failure is loud but never blocks the
    # status transition (Worker parity).
    try:
        record_download_failure(reel_id, failure)
    except Exception as exc:
        log.error(
            json.dumps(
                {
                    "event": "record_failure_failed",
                    "reel_internal_id": reel_id,
                    "message": str(exc)[:500],
                }
            )
        )


def _ensure_media(reel_external_id: str, platform: str, url: str) -> tuple[str, str] | None:
    if has_cached(reel_external_id):
        path = str(media_path(reel_external_id))
        log.info(
            json.dumps(
                {
                    "event": "cache_hit",
                    "reel_id": reel_external_id,
                    "path": path,
                }
            )
        )
        return path, normalize_reel_caption(read_caption(reel_external_id), reel_external_id=reel_external_id)

    last_error: Exception | None = None
    for attempt in range(1, DOWNLOAD_ATTEMPT_RETRIES + 1):
        try:
            local_path, caption = download_reel_media(platform, url, reel_external_id=reel_external_id)
            caption = normalize_reel_caption(caption, reel_external_id=reel_external_id)
            cached_path = save_from_download(reel_external_id, local_path, caption)
            log.info(
                json.dumps(
                    {
                        "event": "download_cached",
                        "reel_id": reel_external_id,
                        "path": cached_path,
                        "attempt": attempt,
                    }
                )
            )
            return cached_path, caption
        except Exception as exc:
            last_error = exc
            log.warning(
                json.dumps(
                    {
                        "event": "download_attempt_failed",
                        "reel_id": reel_external_id,
                        "platform": platform,
                        "attempt": attempt,
                        "max_attempts": DOWNLOAD_ATTEMPT_RETRIES,
                        "message": str(exc)[:500],
                    }
                )
            )

    log.error(
        json.dumps(
            {
                "event": "download_error",
                "reel_id": reel_external_id,
                "platform": platform,
                "message": str(last_error)[:500] if last_error else "unknown",
            }
        )
    )
    return None


def _process_one_tiktok(row: dict, tiktok_deps) -> None:
    """TikTok rows: resolve via the resolve proxy, download direct, settle
    with the Worker's semantics. One attempt per claim (no 4-attempt
    loop): the claim budget (3) is the retry mechanism, exactly like the
    Worker. A `mark_downloaded` throw after a successful R2 put leaves
    the row `processing` (loud log, stale reset recovers it) — never
    mark it failed: the download itself succeeded."""
    reel_id = row["reel_id"]
    page_id = row["config_id"]
    platform = row["source_platform"]
    username = row["source_username"]
    reel_external_id = row["source_reel_id"]
    url = source_url(platform, username, reel_external_id)
    key = object_key(str(page_id), reel_id)

    log.info(
        json.dumps(
            {
                "event": "download_begin",
                "reel_internal_id": reel_id,
                "reel_id": reel_external_id,
                "page_id": str(page_id),
                "platform": platform,
                "attempt_retries": 1,
            }
        )
    )

    if tiktok_deps is None:
        # The loop claims zero TikTok rows without the resolve pool, so
        # this should not happen; if it does, leave the row `processing`
        # (stale reset returns it) rather than burning a retry.
        log.error(
            json.dumps(
                {
                    "event": "tiktok_resolve_pool_missing",
                    "reel_internal_id": reel_id,
                    "reel_id": reel_external_id,
                }
            )
        )
        return

    if has_cached(reel_external_id):
        local_path = str(media_path(reel_external_id))
        caption = normalize_reel_caption(
            read_caption(reel_external_id), reel_external_id=reel_external_id
        )
        log.info(
            json.dumps(
                {
                    "event": "cache_hit",
                    "reel_id": reel_external_id,
                    "path": local_path,
                }
            )
        )
    else:
        try:
            local_path, caption = download_tiktok_reel(
                url,
                reel_external_id=reel_external_id,
                opener=tiktok_deps.opener,
                pacer=tiktok_deps.pacer,
            )
            local_path = save_from_download(reel_external_id, local_path, caption)
            log.info(
                json.dumps(
                    {
                        "event": "download_cached",
                        "reel_id": reel_external_id,
                        "path": local_path,
                    }
                )
            )
        except TikTokDownloadFailure as exc:
            _record_tiktok_failure(reel_id, exc.failure)
            _mark_download_failed(row)
            return
        except Exception as exc:
            log.error(
                json.dumps(
                    {
                        "event": "download_unexpected_error",
                        "reel_id": reel_external_id,
                        "platform": platform,
                        "message": str(exc)[:500],
                    }
                )
            )
            _record_tiktok_failure(
                reel_id,
                DownloadFailure("pipeline", "unexpected_error", detail=str(exc)[:200]),
            )
            _mark_download_failed(row)
            return

    caption = normalize_reel_caption(caption, reel_external_id=reel_external_id)
    size = os.path.getsize(local_path)
    if size > DOWNLOAD_MAX_BYTES:
        _record_tiktok_failure(
            reel_id,
            DownloadFailure(
                "stream_upload", "file_too_large", detail=f"cap_bytes={DOWNLOAD_MAX_BYTES}"
            ),
        )
        _mark_download_failed(row)
        return
    try:
        size_bytes, content_type, sha256 = upload_file(local_path, key)
    except Exception as exc:
        log.error(
            json.dumps(
                {
                    "event": "upload_error",
                    "reel_internal_id": reel_id,
                    "reel_id": reel_external_id,
                    "platform": platform,
                    "message": str(exc)[:500],
                }
            )
        )
        _record_tiktok_failure(
            reel_id,
            DownloadFailure("stream_upload", "r2_put_error", detail=str(exc)[:200]),
        )
        _mark_download_failed(row)
        return
    try:
        settled = _mark_downloaded(row, key, size_bytes, content_type, sha256, caption)
    except Exception as exc:
        # The bytes are already in R2 under a deterministic key, so a later
        # re-download overwrites them; leave the row `processing` and let
        # the stale reset return it to `pending`. Never mark it failed
        # here: the download itself succeeded.
        log.error(
            json.dumps(
                {
                    "event": "settle_downloaded_failed",
                    "reel_internal_id": reel_id,
                    "reel_id": reel_external_id,
                    "message": str(exc)[:500],
                }
            )
        )
        return
    if not settled:
        # Stale claim: another claim owns the row now. Keep the cache
        # for the re-claim; do not claim a download_ok we did not settle.
        return
    remove_cached(reel_external_id)
    log.info(
        json.dumps(
            {
                "event": "download_ok",
                "reel_internal_id": reel_id,
                "reel_id": reel_external_id,
                "platform": platform,
                "media_object_key": key,
                "size_bytes": size_bytes,
            }
        )
    )


def process_one(row: dict, tiktok_deps=None) -> None:
    if row.get("source_platform") == "tiktok":
        _process_one_tiktok(row, tiktok_deps)
        return
    # New claim RPC returns the new ADU shape: reel_id is the adu_reels
    # uuid (old: reel_internal_id bigint), config_id replaces page_id,
    # source_platform / source_username / source_reel_id replace
    # platform / username / reel_id. Object key keeps the old pattern
    # adu-buffer/<config_id>/<reel_id>.mp4.
    reel_id = row["reel_id"]
    page_id = row["config_id"]
    platform = row["source_platform"]
    username = row["source_username"]
    reel_external_id = row["source_reel_id"]
    url = source_url(platform, username, reel_external_id)
    key = object_key(str(page_id), reel_id)

    log.info(
        json.dumps(
            {
                "event": "download_begin",
                "reel_internal_id": reel_id,
                "reel_id": reel_external_id,
                "page_id": str(page_id),
                "platform": platform,
                "attempt_retries": DOWNLOAD_ATTEMPT_RETRIES,
            }
        )
    )

    media = _ensure_media(reel_external_id, platform, url)
    if media is None:
        _mark_download_failed(row)
        return

    local_path, caption = media
    caption = normalize_reel_caption(caption, reel_external_id=reel_external_id)
    last_error: Exception | None = None

    for attempt in range(1, DOWNLOAD_ATTEMPT_RETRIES + 1):
        try:
            size = os.path.getsize(local_path)
            if size > DOWNLOAD_MAX_BYTES:
                raise RuntimeError("media_too_large")

            size_bytes, content_type, sha256 = upload_file(local_path, key)
            # The publisher fetches the buffer object by public URL, so
            # record media_url alongside the object key (old publisher
            # read R2 directly and had no media_url).
            settled = _mark_downloaded(row, key, size_bytes, content_type, sha256, caption)
            if not settled:
                # Stale claim: another claim owns the row now. Keep
                # the cache, stop — retrying the upload cannot win
                # the settle back.
                return
            remove_cached(reel_external_id)
            log.info(
                json.dumps(
                    {
                        "event": "download_ok",
                        "reel_internal_id": reel_id,
                        "reel_id": reel_external_id,
                        "platform": platform,
                        "media_object_key": key,
                        "size_bytes": size_bytes,
                        "attempt": attempt,
                    }
                )
            )
            return
        except Exception as exc:
            last_error = exc
            log.warning(
                json.dumps(
                    {
                        "event": "upload_attempt_failed",
                        "reel_internal_id": reel_id,
                        "reel_id": reel_external_id,
                        "platform": platform,
                        "attempt": attempt,
                        "max_attempts": DOWNLOAD_ATTEMPT_RETRIES,
                        "message": str(exc)[:500],
                    }
                )
            )

    log.error(
        json.dumps(
            {
                "event": "upload_error",
                "reel_internal_id": reel_id,
                "reel_id": reel_external_id,
                "platform": platform,
                "message": str(last_error)[:500] if last_error else "unknown",
                "cache_retained": True,
            }
        )
    )
    _mark_download_failed(row)


def _drain_completed(in_flight: set) -> None:
    done = {future for future in in_flight if future.done()}
    for future in done:
        try:
            future.result()
        except Exception as exc:
            log.exception(
                json.dumps(
                    {
                        "event": "worker_task_error",
                        "message": str(exc)[:500],
                    }
                )
            )
        in_flight.discard(future)


def _wait_for_in_flight(in_flight: set, timeout_seconds: int) -> None:
    """Block up to timeout_seconds for at least one download to finish (no exception on timeout)."""
    if not in_flight:
        return
    if any(future.done() for future in in_flight):
        return
    try:
        next(as_completed(in_flight, timeout=timeout_seconds))
    except TimeoutError:
        pass


def _log_claim_outcome(outcome) -> None:
    """One claim_ok per side actually called (even when it claimed
    zero, so a called-but-empty RPC is distinguishable from a side
    that was never called), one loud claim_error per failed side.
    Both events carry the reserve and free_slots so the non-TikTok
    share is observable from the logs alone (spec 327)."""
    for side in (outcome.non_tiktok, outcome.tiktok):
        if side.error is not None:
            log.error(
                json.dumps(
                    {
                        "event": "claim_error",
                        "platform": side.platform,
                        "requested": side.requested,
                        "reserved": outcome.reserved,
                        "free_slots": outcome.free_slots,
                        "duration_seconds": round(side.duration_seconds, 3),
                        "message": str(side.error)[:500],
                    }
                )
            )
        elif side.requested > 0:
            event = {
                "event": "claim_ok",
                "platform": side.platform,
                "count": side.count,
                "requested": side.requested,
                "reserved": outcome.reserved,
                "free_slots": outcome.free_slots,
                "duration_seconds": round(side.duration_seconds, 3),
            }
            if side.platform == "non_tiktok":
                event["platform_breakdown"] = platform_breakdown(side.rows)
            log.info(json.dumps(event))


def run_loop() -> None:
    tiktok_deps = _build_tiktok_deps()
    # Spec 327: deficit state lives across loops, so the planner is
    # created once here, not per iteration.
    claim_planner = ClaimFairnessPlanner(
        share_percent=NON_TIKTOK_CLAIM_SHARE_PERCENT,
        max_concurrent=MAX_CONCURRENT,
    )
    with ThreadPoolExecutor(max_workers=MAX_CONCURRENT) as pool:
        in_flight: set = set()
        # Spec 212: consecutive loops that claimed nothing. The idle
        # sleep grows with the streak (60s → 120s → 240s → 300s cap)
        # so an idle downloader stops firing the stale-reset + claim
        # RPCs every minute; any claim or in-flight work resets it.
        consecutive_empty = 0
        while True:
            try:
                reset_result = reset_stale_reel_downloads(STALE_MINUTES)
                _log_stale_reset(reset_result.data)

                if in_flight:
                    _wait_for_in_flight(in_flight, IN_FLIGHT_POLL_SECONDS)
                    _drain_completed(in_flight)

                free_slots = MAX_CONCURRENT - len(in_flight)
                claimed = []
                if free_slots > 0:
                    # Spec 327 claim fairness: non-TikTok claims its
                    # reserved share first, TikTok takes the rest, and
                    # a same-loop top-up fills any slot TikTok could
                    # not use — a TikTok backlog can no longer starve
                    # YouTube/Instagram/Facebook, and no slot idles
                    # while either side is hungry. Claim errors are
                    # isolated per side inside the planner, so one
                    # failing RPC never blocks the other side.
                    outcome = claim_planner.claim(
                        free_slots,
                        claim_non_tiktok=lambda limit: (
                            claim_buffer_downloads(limit).data or []
                        ),
                        claim_tiktok=lambda limit: (
                            claim_tiktok_buffer_downloads(limit).data or []
                        ),
                        tiktok_enabled=tiktok_deps is not None,
                    )
                    _log_claim_outcome(outcome)
                    claimed = outcome.rows
                    _attach_claim_tokens(claimed)
                    if not claimed and not in_flight:
                        log.info(json.dumps({"event": "claim_empty"}))

                for row in claimed:
                    in_flight.add(pool.submit(process_one, row, tiktok_deps))

                if not in_flight and not claimed:
                    idle_wait = next_idle_wait_seconds(
                        consecutive_empty,
                        base_seconds=IDLE_WAIT_SECONDS,
                        max_seconds=IDLE_WAIT_MAX_SECONDS,
                    )
                    consecutive_empty += 1
                    log.info(
                        json.dumps(
                            {
                                "event": "idle_backoff",
                                "idle_wait_seconds": idle_wait,
                                "consecutive_empty": consecutive_empty,
                            }
                        )
                    )
                    time.sleep(idle_wait)
                else:
                    consecutive_empty = 0
            except Exception:
                log.exception(json.dumps({"event": "loop_error"}))
                time.sleep(IDLE_WAIT_SECONDS)


def main() -> None:
    log_dir = configure_logging()
    log.info(
        json.dumps(
            {
                "event": "loop_start",
                "log_dir": str(log_dir),
                "idle_wait_seconds": IDLE_WAIT_SECONDS,
                "idle_wait_max_seconds": IDLE_WAIT_MAX_SECONDS,
                "in_flight_poll_seconds": IN_FLIGHT_POLL_SECONDS,
                "concurrency": MAX_CONCURRENT,
                "non_tiktok_claim_share_percent": NON_TIKTOK_CLAIM_SHARE_PERCENT,
                "stale_minutes": STALE_MINUTES,
                "download_attempt_retries": DOWNLOAD_ATTEMPT_RETRIES,
                "aria2_max_connection": ARIA2_MAX_CONNECTION,
                "aria2_split": ARIA2_SPLIT,
                "r2_upload_chunk_bytes": R2_UPLOAD_CHUNK_BYTES,
                "tiktok_resolve_pool_size": len(TIKTOK_RESOLVE_PROXY_POOL),
                "resolve_min_interval_seconds": RESOLVE_MIN_INTERVAL_SECONDS,
                "resolve_backoff_seconds": RESOLVE_BACKOFF_SECONDS,
            }
        )
    )
    run_loop()


if __name__ == "__main__":
    main()
