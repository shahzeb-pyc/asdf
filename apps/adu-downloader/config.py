import os
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path

from dotenv import load_dotenv

# Always load downloader/.env (works for `python worker.py` and PM2 on Linux/Windows).
ENV_FILE = Path(__file__).resolve().parent / ".env"
load_dotenv(ENV_FILE, override=False)

_downloader_dir = Path(__file__).resolve().parent


def _bounded_int(name: str, default: str, *, minimum: int = 1, maximum: int | None = None) -> int:
    value = int(os.environ.get(name, default))
    if value < minimum:
        return minimum
    if maximum is not None and value > maximum:
        return maximum
    return value


SUPABASE_URL = os.environ.get("SUPABASE_URL", "").strip()
SUPABASE_SERVICE_ROLE_KEY = os.environ.get("SUPABASE_SERVICE_ROLE_KEY", "").strip()

R2_ACCOUNT_ID = os.environ.get("R2_ACCOUNT_ID", "").strip()
R2_ACCESS_KEY_ID = os.environ.get("R2_ACCESS_KEY_ID", "").strip()
R2_SECRET_ACCESS_KEY = os.environ.get("R2_SECRET_ACCESS_KEY", "").strip()
R2_BUCKET = os.environ.get("R2_ADU_BUFFER_BUCKET", "fbuploadpro-adu-buffer").strip()
# Public base URL of the buffer bucket. The downloader stores the buffer
# object under media_object_key AND the public URL under media_url: the
# new app's Facebook publisher fetches media_url at publish time (it
# does not read R2 directly, unlike the old publisher), and the worker
# intake only picks reels with a media_url set. Same value as the web
# app's R2_PUBLIC_URL.
R2_PUBLIC_URL = os.environ.get("R2_PUBLIC_URL", "").strip().rstrip("/")


@dataclass(frozen=True)
class StorageBackend:
    """Resolved S3-compatible buffer upload target (spec 270, Part B).

    `backend` is "r2" by default and "b2" when the B2 vars are set;
    the remaining fields are what boto3 gets (endpoint, credentials,
    region, bucket). R2 keeps region "auto"; B2 uses B2_REGION.
    """

    backend: str
    endpoint_url: str
    access_key_id: str
    secret_access_key: str
    region_name: str
    bucket: str


# B2 vars for the buffer upload (spec 270, Part B). The flip sets
# exactly these in the server .env; until then no B2 var is set and
# the downloader behaves exactly as today (R2). B2_ADU_BUFFER_BUCKET
# defaults to the same bucket name as the R2 buffer bucket, mirroring
# the R2_ADU_BUFFER_BUCKET default above.
_B2_SELECTOR_VARS = ("B2_APPLICATION_KEY_ID", "B2_APPLICATION_KEY", "B2_REGION")
_BUFFER_BUCKET_DEFAULT = "fbuploadpro-adu-buffer"


def resolve_storage_backend(env: Mapping[str, str] | None = None) -> StorageBackend:
    """Select the buffer upload backend from env.

    All three B2 selectors set -> B2 endpoint, region B2_REGION, bucket
    B2_ADU_BUFFER_BUCKET (or its default). None of the four B2 vars set
    -> today's R2 behaviour exactly. Anything in between is a partial
    B2 config: fail loud, naming the missing selector vars, so a
    half-configured backend can never silently upload to the wrong
    bucket. `env` is injectable for tests; defaults to os.environ.
    """
    if env is None:
        env = os.environ
    b2_values = {name: env.get(name, "").strip() for name in _B2_SELECTOR_VARS}
    b2_bucket_set = bool(env.get("B2_ADU_BUFFER_BUCKET", "").strip())
    if all(b2_values.values()):
        return StorageBackend(
            backend="b2",
            endpoint_url=f"https://s3.{b2_values['B2_REGION']}.backblazeb2.com",
            access_key_id=b2_values["B2_APPLICATION_KEY_ID"],
            secret_access_key=b2_values["B2_APPLICATION_KEY"],
            region_name=b2_values["B2_REGION"],
            bucket=env.get("B2_ADU_BUFFER_BUCKET", _BUFFER_BUCKET_DEFAULT).strip()
            or _BUFFER_BUCKET_DEFAULT,
        )
    if any(b2_values.values()) or b2_bucket_set:
        missing = [name for name, value in b2_values.items() if not value]
        raise RuntimeError(
            "Partial B2 config: set B2_APPLICATION_KEY_ID, "
            "B2_APPLICATION_KEY and B2_REGION together (or none of them); "
            f"missing: {', '.join(missing)}"
        )
    return StorageBackend(
        backend="r2",
        endpoint_url=f"https://{env.get('R2_ACCOUNT_ID', '').strip()}.r2.cloudflarestorage.com",
        access_key_id=env.get("R2_ACCESS_KEY_ID", "").strip(),
        secret_access_key=env.get("R2_SECRET_ACCESS_KEY", "").strip(),
        region_name="auto",
        bucket=env.get("R2_ADU_BUFFER_BUCKET", _BUFFER_BUCKET_DEFAULT).strip()
        or _BUFFER_BUCKET_DEFAULT,
    )


# Resolved at import: the flip is an env change + process restart, so
# import-time resolution matches how every other var in this module is
# read. A partial B2 config raises here, before any upload can run.
STORAGE_BACKEND = resolve_storage_backend()


def public_url_for_key(key: str) -> str:
    if not R2_PUBLIC_URL:
        raise RuntimeError("R2_PUBLIC_URL is required: the publisher fetches the buffer object by public URL")
    return f"{R2_PUBLIC_URL}/{key.lstrip('/')}"

# Wait for in-flight downloads before topping up claims (avoids claim spam while batch runs).
IN_FLIGHT_POLL_SECONDS = _bounded_int("ADU_DOWNLOADER_IN_FLIGHT_POLL_SECONDS", "20", minimum=1, maximum=300)
# Sleep only when no in-flight work and claim returned zero rows.
IDLE_WAIT_SECONDS = _bounded_int("ADU_DOWNLOADER_IDLE_WAIT_SECONDS", "60", minimum=1)
# Spec 212 — HARD CAP on the idle sleep: consecutive empty loops sleep
# 60s, 120s, 240s, then 300s, never longer. A newly queued reel is
# picked up at most the cap after it arrives; any claim resets to the
# base immediately. Bounded 60–600s; a cap below the base is treated
# as the base (see idle_backoff.next_idle_wait_seconds).
IDLE_WAIT_MAX_SECONDS = _bounded_int(
    "ADU_DOWNLOADER_IDLE_WAIT_MAX_SECONDS", "300", minimum=60, maximum=600
)
MAX_CONCURRENT = _bounded_int("ADU_DOWNLOADER_CONCURRENCY", "30", minimum=1, maximum=200)
# Spec 327 — share of claims reserved for non-TikTok sources
# (YouTube/Instagram/Facebook) while they are hungry, so a TikTok
# backlog can never starve them out of the claim loop. Default 25
# (1 in 4 claims); bounded 1–90 so neither side can be configured
# into starvation. See claim_fairness.py for the deficit accounting.
NON_TIKTOK_CLAIM_SHARE_PERCENT = _bounded_int(
    "ADU_DOWNLOADER_NON_TIKTOK_CLAIM_SHARE_PERCENT", "25", minimum=1, maximum=90
)
# Per-claim download attempts before mark_adu_reel_download_failed (separate from DB download_retries).
DOWNLOAD_ATTEMPT_RETRIES = _bounded_int("ADU_DOWNLOADER_ATTEMPT_RETRIES", "4", minimum=1, maximum=20)
DOWNLOAD_MAX_BYTES = _bounded_int("ADU_DOWNLOAD_MAX_BYTES", "1073741824", minimum=1)
# Reset reels stuck in processing back to pending (worker calls reset_stale_adu_reel_downloads each loop).
STALE_MINUTES = _bounded_int("ADU_DOWNLOADER_STALE_MINUTES", "40", minimum=1, maximum=24 * 60)

# Supabase RPC retries (transient httpx/network errors, especially on Windows).
RPC_MAX_RETRIES = _bounded_int("ADU_DOWNLOADER_RPC_RETRIES", "5", minimum=1, maximum=20)
RPC_BACKOFF_SECONDS = _bounded_int("ADU_DOWNLOADER_RPC_BACKOFF_SECONDS", "1", minimum=1, maximum=60)

# Local disk cache keyed by source reel_id (skip re-download when upload/DB update fails).
_cache_dir_env = os.environ.get("ADU_DOWNLOADER_CACHE_DIR", "").strip()
if _cache_dir_env:
    CACHE_DIR = Path(_cache_dir_env).expanduser()
    if not CACHE_DIR.is_absolute():
        CACHE_DIR = _downloader_dir / CACHE_DIR
else:
    CACHE_DIR = _downloader_dir / "cache"

# aria2: lower -x/-s per file so 30 parallel jobs do not open thousands of TCP connections.
ARIA2_MAX_CONNECTION = _bounded_int("ADU_ARIA2_MAX_CONNECTION", "4", minimum=1, maximum=16)
ARIA2_SPLIT = _bounded_int("ADU_ARIA2_SPLIT", "4", minimum=1, maximum=16)

# R2 upload: stream from disk in chunks (peak RAM ~ chunk size per active upload, not file size).
R2_UPLOAD_CHUNK_BYTES = _bounded_int(
    "ADU_R2_UPLOAD_CHUNK_BYTES",
    str(8 * 1024 * 1024),
    minimum=256 * 1024,
    maximum=64 * 1024 * 1024,
)

DATACENTER_PROXY = os.environ.get("DATACENTER_PROXY", "").strip() or None

# YouTube downloads: Video Download Api key (p.savenow.to). The owner
# adds it to Doppler prd as YT_VIDEO_DOWNLOAD_API_KEY; it reaches the
# VPS downloader .env at redeploy time. Empty means YouTube downloads
# fail loudly with a config error — there is no silent yt-dlp
# substitute (spec 157).
YT_VIDEO_DOWNLOAD_API_KEY = os.environ.get("YT_VIDEO_DOWNLOAD_API_KEY", "").strip() or None

_PROXY_ENV_VARS = (
    "http_proxy",
    "https_proxy",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "all_proxy",
    "ALL_PROXY",
)


def direct_env() -> dict:
    """Environment for download subprocesses: proxy variables are
    stripped out, so no download tool can pick a proxy up from the
    ambient environment. (The VPS sets no proxy vars today; this is
    the explicit guarantee, not a reliance on that.) The identical
    helper in tiktok_download.py is deliberately left alone — the
    TikTok path is untouched by spec 157; a later cleanup may unify
    the two."""
    env = dict(os.environ)
    for var in _PROXY_ENV_VARS:
        env.pop(var, None)
    return env

# Owner-supplied rotating residential proxy (DataImpulse). TikTok
# resolve + Countik NO LONGER use it (owner order 2026-12-10: the
# tunnel is out of traffic) — they rotate across
# TIKTOK_RESOLVE_PROXY_POOL below. The value stays in the server .env
# (mode 600), untouched, and is never recorded anywhere else: it
# remains the Instagram metadata fallback when INSTAGRAM_PROXY_POOL
# is empty (spec 194 behaviour); with a pool configured, Instagram
# metadata never touches this proxy.
RESOLVE_PROXY_URL = os.environ.get("RESOLVE_PROXY_URL", "").strip() or None

# Residential proxy pool: owner-supplied proxies (Doppler secret
# INSTAGRAM_PROXIES in prd, comma-separated proxy URLs). Shared by
# Instagram metadata AND TikTok resolve + Countik (owner order
# 2026-12-10): TikTok rotates round-robin across the full pool, never
# a single IP. The value lives in the server .env (mode 600) and is
# never recorded anywhere else. Unset -> empty pool: the Instagram
# branch falls back to RESOLVE_PROXY_URL (spec 194) and TikTok
# claiming is disabled (the worker logs loudly).
def parse_instagram_proxy_pool(raw: str) -> list[str]:
    """Parse the INSTAGRAM_PROXIES value: split on commas, strip
    whitespace, drop empties. A value that is set but parses to
    nothing is a config error — fail loud, naming the variable."""
    pool = [part.strip() for part in raw.split(",") if part.strip()]
    if raw and not pool:
        raise RuntimeError(
            "INSTAGRAM_PROXIES is set but contains no usable proxy URLs: "
            "use comma-separated http://user:pass@host:port values, or unset it"
        )
    return pool


INSTAGRAM_PROXY_POOL = parse_instagram_proxy_pool(os.environ.get("INSTAGRAM_PROXIES", ""))

# TikTok resolve + Countik rotate across this pool (same list object
# as INSTAGRAM_PROXY_POOL — one pool, shared, never a single IP).
TIKTOK_RESOLVE_PROXY_POOL = INSTAGRAM_PROXY_POOL

# Resolve pacing (shared across all TikTok worker threads): minimum
# interval between resolve API calls, and the backoff armed after a 429.
# Defaults match the Cloudflare Worker's proven pacing values.
RESOLVE_MIN_INTERVAL_SECONDS = _bounded_int(
    "ADU_RESOLVE_MIN_INTERVAL_SECONDS", "2", minimum=0, maximum=60
)
RESOLVE_BACKOFF_SECONDS = _bounded_int(
    "ADU_RESOLVE_BACKOFF_SECONDS", "120", minimum=0, maximum=3600
)

# yt-dlp EJS: YouTube (and some other extractors) need a JS runtime on PATH.
# Format: RUNTIME or RUNTIME:/path/to/binary (see yt-dlp --help).
YT_DLP_JS_RUNTIME = os.environ.get("ADU_DOWNLOADER_JS_RUNTIME", "node").strip()

# Rotating log files (default: downloader/logs/). Relative paths resolve under downloader/.
_log_dir_env = os.environ.get("ADU_DOWNLOADER_LOG_DIR", "").strip()
if _log_dir_env:
    LOG_DIR = Path(_log_dir_env).expanduser()
    if not LOG_DIR.is_absolute():
        LOG_DIR = _downloader_dir / LOG_DIR
else:
    LOG_DIR = _downloader_dir / "logs"
LOG_MAX_BYTES = _bounded_int("ADU_DOWNLOADER_LOG_MAX_BYTES", str(10 * 1024 * 1024), minimum=256 * 1024)
LOG_BACKUP_COUNT = _bounded_int("ADU_DOWNLOADER_LOG_BACKUP_COUNT", "5", minimum=1, maximum=50)


def aria2_cli_args() -> list[str]:
    return ["-x", str(ARIA2_MAX_CONNECTION), "-s", str(ARIA2_SPLIT), "-k1M"]


def yt_dlp_aria2_downloader_args() -> str:
    return (
        f"aria2c:--summary-interval=0 -x{ARIA2_MAX_CONNECTION} "
        f"-s{ARIA2_SPLIT} -k1M"
    )


def yt_dlp_js_runtime_args() -> list[str]:
    if not YT_DLP_JS_RUNTIME:
        return []
    return ["--js-runtimes", YT_DLP_JS_RUNTIME]
