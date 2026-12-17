import json
import logging
import threading
import time
from datetime import datetime, timezone

import httpx
from supabase import create_client

from config import (
    ENV_FILE,
    RPC_BACKOFF_SECONDS,
    RPC_MAX_RETRIES,
    SUPABASE_SERVICE_ROLE_KEY,
    SUPABASE_URL,
)
from logging_setup import LOGGER_NAME
from tiktok_resolve import DownloadFailure, failure_record

log = logging.getLogger(LOGGER_NAME)

_thread_local = threading.local()

_RETRYABLE_EXCEPTIONS = (
    httpx.ReadError,
    httpx.ConnectError,
    httpx.WriteError,
    httpx.RemoteProtocolError,
    httpx.TimeoutException,
    httpx.NetworkError,
    httpx.PoolTimeout,
    ConnectionError,
    TimeoutError,
    OSError,
)


def get_client():
    client = getattr(_thread_local, "client", None)
    if client is None:
        if not SUPABASE_URL or not SUPABASE_SERVICE_ROLE_KEY:
            raise RuntimeError(
                f"SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required; "
                f"set them in {ENV_FILE} (file exists: {ENV_FILE.is_file()})"
            )
        _thread_local.client = create_client(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY)
        client = _thread_local.client
    return client


def _rpc_execute(build_call):
    last_exc: Exception | None = None
    for attempt in range(1, RPC_MAX_RETRIES + 1):
        try:
            return build_call()
        except _RETRYABLE_EXCEPTIONS as exc:
            last_exc = exc
            if attempt >= RPC_MAX_RETRIES:
                break
            delay = RPC_BACKOFF_SECONDS * (2 ** (attempt - 1))
            time.sleep(delay)
    assert last_exc is not None
    raise last_exc


def reset_stale_reel_downloads(stale_minutes: int):
    return _rpc_execute(
        lambda: get_client()
        .rpc("reset_stale_adu_reel_downloads", {"p_stale_minutes": stale_minutes})
        .execute()
    )


def claim_buffer_downloads(limit: int):
    # TikTok rows are claimed by THIS service (claim_tiktok_buffer_downloads
    # below) since the Cloudflare Worker stopped claiming them (its cron
    # was disabled when TikTok downloads moved to the VPS); this function
    # claims everything else, so the two claim paths never race over the
    # same reel. See migration 20261103150000.
    return _rpc_execute(
        lambda: get_client().rpc("claim_non_tiktok_buffer_downloads", {"p_limit": limit}).execute()
    )


def claim_tiktok_buffer_downloads(limit: int):
    # TikTok rows ONLY — the VPS downloader is the only TikTok claimant
    # now (the Cloudflare Worker's cron is disabled). Refuses nothing
    # itself: the RPC enforces active+synced configs, posts_per_day > 0,
    # buffer headroom, the failed24<=10 skip, one reel per config, and
    # the 3-claim budget (claim consumes one retry).
    return _rpc_execute(
        lambda: get_client().rpc("claim_tiktok_buffer_downloads", {"p_limit": limit}).execute()
    )


def record_download_failure(reel_id: str, failure: DownloadFailure):
    # Records the exact failure on the reel row (stage + reason + detail
    # + attempt time, Worker shape) via the dedicated record RPC. Called
    # BEFORE mark_download_failed on each TikTok failure, so the reason
    # survives even if the retry-accounting call itself fails.
    payload = failure_record(failure)
    payload["at"] = datetime.now(timezone.utc).isoformat()
    return _rpc_execute(
        lambda: get_client()
        .rpc(
            "record_adu_reel_download_failure",
            {"p_reel_id": reel_id, "p_failure": payload},
        )
        .execute()
    )


def fetch_download_claimed_at(reel_ids: list[str]) -> dict[str, str | None]:
    """Claim-token readback (spec 331): the claim RPCs do not return
    download_claimed_at (claim functions are spec 329's, untouched
    here), so right after a claim batch the worker reads the tokens
    back in one batched select and threads each token to that reel's
    settle call. The settle guard then only accepts the claim this
    worker actually made — a stale-reset thread settling late cannot
    flip a row another claim has since downloaded. Returns
    {reel_id: download_claimed_at} for the rows found; a missing row
    is the caller's loud-log + null-token path."""
    if not reel_ids:
        return {}
    result = _rpc_execute(
        lambda: get_client()
        .table("adu_reels")
        .select("id,download_claimed_at")
        .in_("id", reel_ids)
        .execute()
    )
    tokens: dict[str, str | None] = {}
    for row in result.data or []:
        if isinstance(row, dict) and row.get("id") is not None:
            tokens[str(row["id"])] = row.get("download_claimed_at")
    return tokens


def _is_missing_token_signature(exc: Exception) -> bool:
    """True when PostgREST cannot find the settle RPC with the token
    parameter — i.e. this worker deployed before the spec 331
    migration applied. Only then is a tokenless retry correct: the
    old RPC has no guard to bypass, and the status guard arrives
    with the migration."""
    text = f"{getattr(exc, 'code', '')} {exc}"
    return "PGRST202" in text or "p_download_claimed_at" in text


def _settle_rpc(fn: str, params: dict, download_claimed_at: str | None):
    """Call a settle RPC, returning True/False for whether a row was
    updated, or None when the RPC predates the boolean return
    (pre-migration void). The token parameter is only sent when a
    token exists: a null token is the RPC default, and omitting it
    keeps the call resolving against the old signature during
    rollout in either order."""
    if download_claimed_at is None:
        result = _rpc_execute(lambda: get_client().rpc(fn, params).execute())
    else:
        token_params = {**params, "p_download_claimed_at": download_claimed_at}
        try:
            result = _rpc_execute(lambda: get_client().rpc(fn, token_params).execute())
        except Exception as exc:
            if not _is_missing_token_signature(exc):
                raise
            log.error(
                json.dumps(
                    {
                        "event": "settle_token_signature_missing",
                        "rpc": fn,
                        "reel_internal_id": params.get("p_reel_id"),
                        "message": str(exc)[:500],
                    }
                )
            )
            result = _rpc_execute(lambda: get_client().rpc(fn, params).execute())
    data = getattr(result, "data", None)
    return data if isinstance(data, bool) else None


def mark_downloaded(
    reel_id: str,
    object_key: str,
    size_bytes: int,
    content_type: str,
    sha256: str,
    caption: str,
    media_url: str,
    download_claimed_at: str | None = None,
):
    # New ADU tables: reel ids are uuids (not old bigint), and the RPC
    # also records the public media_url the publisher fetches.
    # Returns True/False (row updated?) or None pre-migration.
    return _settle_rpc(
        "mark_adu_reel_downloaded",
        {
            "p_reel_id": reel_id,
            "p_media_object_key": object_key,
            "p_media_size_bytes": size_bytes,
            "p_media_content_type": content_type,
            "p_media_sha256": sha256,
            "p_reel_caption": caption,
            "p_media_url": media_url,
        },
        download_claimed_at,
    )


def mark_download_failed(reel_id: str, download_claimed_at: str | None = None):
    # Returns True/False (row updated?) or None pre-migration.
    return _settle_rpc(
        "mark_adu_reel_download_failed",
        {"p_reel_id": reel_id},
        download_claimed_at,
    )
