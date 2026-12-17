"""Spec 331 — stale-reset logging + settle guards (worker half).

db.py / worker.py are not normally imported by this suite (they need
live Supabase credentials — see conftest.py), so both modules are
loaded here with stub dependencies and exercised against fake RPC
clients / fake settle callables. That proves the real code paths:
claim-token readback threaded through the job dict to the settles,
stale_reset log content, old integer reset-shape tolerance, and
settle-false logging without a retry loop.

The SQL half (terminal transition, token/status guards, negative
control on the old definitions) is proven by
supabase/migrations/tests/spec331-stale-reset-settle-guards-migration.test.sh.
"""

import importlib.util
import json
import logging
import sys
import types
from pathlib import Path

import pytest

DOWNLOADER_DIR = Path(__file__).resolve().parent.parent
LOGGER_NAME = "adu-downloader"


def _load_module(name, filename, stubs):
    """Load a downloader module with stub dependencies, restoring
    sys.modules afterwards so other tests keep the real modules."""
    saved = {key: sys.modules.get(key) for key in stubs}
    sys.modules.update(stubs)
    try:
        spec = importlib.util.spec_from_file_location(name, DOWNLOADER_DIR / filename)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module
    finally:
        for key, value in saved.items():
            if value is None:
                sys.modules.pop(key, None)
            else:
                sys.modules[key] = value


def _module(name, **attrs):
    module = types.ModuleType(name)
    for key, value in attrs.items():
        setattr(module, key, value)
    return module


# --- db.py under test ---------------------------------------------------------

class _FakeResult:
    def __init__(self, data):
        self.data = data


class _FakeRpcBuilder:
    def __init__(self, client, fn, params):
        self._client = client
        self._fn = fn
        self._params = params

    def execute(self):
        self._client.rpc_calls.append((self._fn, dict(self._params)))
        outcome = self._client.rpc_outcomes.pop(0)
        if isinstance(outcome, Exception):
            raise outcome
        return _FakeResult(outcome)


class _FakeTableBuilder:
    def __init__(self, client, table):
        self._client = client
        self._table = table

    def select(self, columns):
        self._client.table_calls.append(("select", self._table, columns))
        return self

    def in_(self, column, values):
        self._client.table_calls.append(("in", column, list(values)))
        return self

    def execute(self):
        outcome = self._client.table_outcome
        if isinstance(outcome, Exception):
            raise outcome
        return _FakeResult(outcome)


class _FakeClient:
    def __init__(self):
        self.rpc_calls = []
        self.rpc_outcomes = []
        self.table_calls = []
        self.table_outcome = []

    def rpc(self, fn, params):
        return _FakeRpcBuilder(self, fn, params)

    def table(self, name):
        return _FakeTableBuilder(self, name)


def _load_db():
    httpx = _module("httpx")
    for exc_name in (
        "ReadError", "ConnectError", "WriteError", "RemoteProtocolError",
        "TimeoutException", "NetworkError", "PoolTimeout",
    ):
        setattr(httpx, exc_name, type(exc_name, (Exception,), {}))
    stubs = {
        "httpx": httpx,
        "supabase": _module("supabase", create_client=lambda *a: None),
        "config": _module(
            "config",
            ENV_FILE=Path("/nonexistent/.env"),
            RPC_BACKOFF_SECONDS=0,
            RPC_MAX_RETRIES=1,
            SUPABASE_SERVICE_ROLE_KEY="test",
            SUPABASE_URL="https://example.invalid",
        ),
        "logging_setup": _module("logging_setup", LOGGER_NAME=LOGGER_NAME),
        "tiktok_resolve": _module(
            "tiktok_resolve",
            DownloadFailure=object,
            failure_record=lambda failure: {},
        ),
    }
    return _load_module("db_spec331", "db.py", stubs)


@pytest.fixture()
def db(monkeypatch):
    module = _load_db()
    client = _FakeClient()
    monkeypatch.setattr(module, "get_client", lambda: client)
    module.fake_client = client
    return module


def test_fetch_download_claimed_at_is_one_batched_select(db):
    db.fake_client.table_outcome = [
        {"id": "reel-1", "download_claimed_at": "2026-12-16T10:00:00+00:00"},
        {"id": "reel-2", "download_claimed_at": None},
    ]
    tokens = db.fetch_download_claimed_at(["reel-1", "reel-2", "reel-3"])
    assert tokens == {
        "reel-1": "2026-12-16T10:00:00+00:00",
        "reel-2": None,
    }
    assert db.fake_client.table_calls == [
        ("select", "adu_reels", "id,download_claimed_at"),
        ("in", "id", ["reel-1", "reel-2", "reel-3"]),
    ]


def test_fetch_download_claimed_at_empty_ids_makes_no_call(db):
    assert db.fetch_download_claimed_at([]) == {}
    assert db.fake_client.table_calls == []


def test_mark_failed_sends_token_and_returns_false(db):
    db.fake_client.rpc_outcomes = [False]
    result = db.mark_download_failed("reel-1", "2026-12-16T10:00:00+00:00")
    assert result is False
    assert db.fake_client.rpc_calls == [
        (
            "mark_adu_reel_download_failed",
            {"p_reel_id": "reel-1", "p_download_claimed_at": "2026-12-16T10:00:00+00:00"},
        )
    ]


def test_mark_failed_null_token_omits_parameter(db):
    # Null token is the RPC default; omitting it keeps the call
    # resolving against the pre-migration signature during rollout.
    db.fake_client.rpc_outcomes = [True]
    assert db.mark_download_failed("reel-1") is True
    assert db.fake_client.rpc_calls == [
        ("mark_adu_reel_download_failed", {"p_reel_id": "reel-1"})
    ]


def test_mark_downloaded_sends_token_and_returns_bool(db):
    db.fake_client.rpc_outcomes = [True]
    result = db.mark_downloaded(
        "reel-1", "key.mp4", 10, "video/mp4", "sha", "cap",
        "https://example.invalid/key.mp4", "2026-12-16T10:00:00+00:00",
    )
    assert result is True
    fn, params = db.fake_client.rpc_calls[0]
    assert fn == "mark_adu_reel_downloaded"
    assert params["p_download_claimed_at"] == "2026-12-16T10:00:00+00:00"
    assert params["p_reel_id"] == "reel-1"


def test_settle_pre_migration_void_returns_none(db):
    db.fake_client.rpc_outcomes = [None]
    assert db.mark_download_failed("reel-1", "2026-12-16T10:00:00+00:00") is None


def test_settle_missing_token_signature_retries_tokenless(db, caplog):
    # Worker deployed before the migration: PostgREST cannot find
    # the RPC with the token parameter. Retry without it, loudly.
    db.fake_client.rpc_outcomes = [
        Exception("PGRST202 Could not find the function with p_download_claimed_at"),
        None,
    ]
    with caplog.at_level(logging.ERROR, logger=LOGGER_NAME):
        result = db.mark_download_failed("reel-1", "2026-12-16T10:00:00+00:00")
    assert result is None
    assert len(db.fake_client.rpc_calls) == 2
    assert "p_download_claimed_at" in db.fake_client.rpc_calls[0][1]
    assert "p_download_claimed_at" not in db.fake_client.rpc_calls[1][1]
    events = [json.loads(r.message)["event"] for r in caplog.records]
    assert events == ["settle_token_signature_missing"]


def test_settle_other_errors_are_not_retried(db):
    db.fake_client.rpc_outcomes = [RuntimeError("boom")]
    with pytest.raises(RuntimeError, match="boom"):
        db.mark_download_failed("reel-1", "2026-12-16T10:00:00+00:00")
    assert len(db.fake_client.rpc_calls) == 1


# --- worker.py under test -----------------------------------------------------

class _TikTokDownloadFailure(Exception):
    def __init__(self, failure):
        super().__init__("tiktok download failed")
        self.failure = failure


def _load_worker():
    config = _module(
        "config",
        ARIA2_MAX_CONNECTION=1,
        ARIA2_SPLIT=1,
        DOWNLOAD_ATTEMPT_RETRIES=4,
        DOWNLOAD_MAX_BYTES=10**9,
        IDLE_WAIT_MAX_SECONDS=300,
        IDLE_WAIT_SECONDS=60,
        IN_FLIGHT_POLL_SECONDS=20,
        MAX_CONCURRENT=30,
        NON_TIKTOK_CLAIM_SHARE_PERCENT=25,
        R2_UPLOAD_CHUNK_BYTES=1024,
        RESOLVE_BACKOFF_SECONDS=1,
        RESOLVE_MIN_INTERVAL_SECONDS=1,
        STALE_MINUTES=180,
        TIKTOK_RESOLVE_PROXY_POOL=[],
        public_url_for_key=lambda key: f"https://example.invalid/{key}",
    )
    stubs = {
        "config": config,
        "claim_fairness": _module(
            "claim_fairness",
            ClaimFairnessPlanner=object,
            platform_breakdown=lambda rows: {},
        ),
        "idle_backoff": _module(
            "idle_backoff", next_idle_wait_seconds=lambda *a, **k: 60
        ),
        "caption_utils": _module(
            "caption_utils",
            normalize_reel_caption=lambda caption, reel_external_id=None: caption or "cap",
        ),
        "db": _module(
            "db",
            claim_buffer_downloads=lambda limit: None,
            claim_tiktok_buffer_downloads=lambda limit: None,
            fetch_download_claimed_at=lambda ids: {},
            mark_download_failed=lambda *a: True,
            mark_downloaded=lambda *a: True,
            record_download_failure=lambda *a: None,
            reset_stale_reel_downloads=lambda minutes: None,
        ),
        "local_cache": _module(
            "local_cache",
            has_cached=lambda ext: False,
            media_path=lambda ext: Path(f"/tmp/{ext}.mp4"),
            read_caption=lambda ext: "cap",
            remove=lambda ext: None,
            save_from_download=lambda ext, path, caption: path,
        ),
        "logging_setup": _module(
            "logging_setup",
            LOGGER_NAME=LOGGER_NAME,
            configure_logging=lambda: Path("/tmp"),
        ),
        "media_download": _module(
            "media_download", download_reel_media=lambda *a, **k: ("path", "cap")
        ),
        "r2_upload": _module(
            "r2_upload",
            object_key=lambda config_id, reel_id: f"adu-buffer/{config_id}/{reel_id}.mp4",
            upload_file=lambda path, key: (10, "video/mp4", "sha"),
        ),
        "resolve_pacing": _module("resolve_pacing", ResolvePacer=object),
        "sources": _module(
            "sources", source_url=lambda platform, username, ext: f"https://example.invalid/{ext}"
        ),
        "tiktok_download": _module(
            "tiktok_download",
            TikTokDeps=object,
            TikTokDownloadFailure=_TikTokDownloadFailure,
            download_tiktok_reel=lambda *a, **k: ("path", "cap"),
        ),
        "tiktok_resolve": _module(
            "tiktok_resolve",
            DownloadFailure=lambda *a, **k: ("failure", a, k),
            build_rotating_resolve_opener=lambda pool: None,
        ),
    }
    return _load_module("worker_spec331", "worker.py", stubs)


@pytest.fixture()
def worker():
    return _load_worker()


def _events(caplog):
    return [json.loads(record.message) for record in caplog.records]


def test_stale_reset_log_carries_ids_platform_outcome(worker, caplog):
    with caplog.at_level(logging.INFO, logger=LOGGER_NAME):
        worker._log_stale_reset(
            [
                {"reel_id": "reel-1", "source_platform": "tiktok", "outcome": "failed"},
                {"reel_id": "reel-2", "source_platform": "youtube", "outcome": "reset"},
            ]
        )
    (event,) = _events(caplog)
    assert event["event"] == "stale_reset"
    assert event["count"] == 2
    assert event["stale_minutes"] == 180
    assert event["rows"] == [
        {"reel_id": "reel-1", "source_platform": "tiktok", "outcome": "failed"},
        {"reel_id": "reel-2", "source_platform": "youtube", "outcome": "reset"},
    ]


def test_stale_reset_log_tolerates_old_integer_shape(worker, caplog):
    with caplog.at_level(logging.INFO, logger=LOGGER_NAME):
        worker._log_stale_reset(3)
        worker._log_stale_reset(0)
        worker._log_stale_reset([])
        worker._log_stale_reset(None)
    (event,) = _events(caplog)
    assert event == {"event": "stale_reset", "count": 3, "stale_minutes": 180}


def test_stale_reset_log_unexpected_shape_is_loud_not_fatal(worker, caplog):
    with caplog.at_level(logging.INFO, logger=LOGGER_NAME):
        worker._log_stale_reset({"unexpected": True})
    (event,) = _events(caplog)
    assert event["event"] == "stale_reset_unexpected_shape"


def test_attach_claim_tokens_threads_tokens(worker, monkeypatch):
    monkeypatch.setattr(
        worker,
        "fetch_download_claimed_at",
        lambda ids: {"reel-1": "2026-12-16T10:00:00+00:00", "reel-2": "2026-12-16T10:01:00+00:00"},
    )
    claimed = [
        {"reel_id": "reel-1", "source_platform": "youtube"},
        {"reel_id": "reel-2", "source_platform": "tiktok"},
    ]
    worker._attach_claim_tokens(claimed)
    assert claimed[0]["download_claimed_at"] == "2026-12-16T10:00:00+00:00"
    assert claimed[1]["download_claimed_at"] == "2026-12-16T10:01:00+00:00"


def test_attach_claim_tokens_missing_row_nulls_and_logs(worker, monkeypatch, caplog):
    monkeypatch.setattr(worker, "fetch_download_claimed_at", lambda ids: {})
    claimed = [{"reel_id": "reel-1", "source_platform": "youtube"}]
    with caplog.at_level(logging.INFO, logger=LOGGER_NAME):
        worker._attach_claim_tokens(claimed)
    assert claimed[0]["download_claimed_at"] is None
    (event,) = _events(caplog)
    assert event["event"] == "claim_token_missing"
    assert event["reel_internal_id"] == "reel-1"
    assert event["platform"] == "youtube"


def test_attach_claim_tokens_readback_failure_nulls_and_logs(worker, monkeypatch, caplog):
    def boom(ids):
        raise RuntimeError("readback down")

    monkeypatch.setattr(worker, "fetch_download_claimed_at", boom)
    claimed = [
        {"reel_id": "reel-1", "source_platform": "youtube"},
        {"reel_id": "reel-2", "source_platform": "tiktok"},
    ]
    with caplog.at_level(logging.INFO, logger=LOGGER_NAME):
        worker._attach_claim_tokens(claimed)  # must not raise
    assert [row["download_claimed_at"] for row in claimed] == [None, None]
    (event,) = _events(caplog)
    assert event["event"] == "claim_token_readback_failed"
    assert event["count"] == 2


def _youtube_row():
    return {
        "reel_id": "reel-1",
        "config_id": "config-1",
        "source_platform": "youtube",
        "source_username": "chan",
        "source_reel_id": "ext-1",
        "download_claimed_at": "2026-12-16T10:00:00+00:00",
    }


def test_process_one_threads_token_to_mark_downloaded(worker, monkeypatch, tmp_path, caplog):
    media = tmp_path / "ext-1.mp4"
    media.write_bytes(b"x" * 10)
    monkeypatch.setattr(worker, "_ensure_media", lambda *a: (str(media), "cap"))
    settle_calls = []
    monkeypatch.setattr(
        worker, "mark_downloaded", lambda *a: settle_calls.append(a) or True
    )
    removed = []
    monkeypatch.setattr(worker, "remove_cached", lambda ext: removed.append(ext))
    with caplog.at_level(logging.INFO, logger=LOGGER_NAME):
        worker.process_one(_youtube_row())
    assert len(settle_calls) == 1
    # Token is the last positional argument to the db settle call.
    assert settle_calls[0][-1] == "2026-12-16T10:00:00+00:00"
    assert removed == ["ext-1"]
    assert "download_ok" in [event["event"] for event in _events(caplog)]


def test_process_one_settle_false_logs_and_does_not_retry(worker, monkeypatch, tmp_path, caplog):
    media = tmp_path / "ext-1.mp4"
    media.write_bytes(b"x" * 10)
    monkeypatch.setattr(worker, "_ensure_media", lambda *a: (str(media), "cap"))
    uploads = []
    monkeypatch.setattr(
        worker,
        "upload_file",
        lambda path, key: uploads.append(key) or (10, "video/mp4", "sha"),
    )
    monkeypatch.setattr(worker, "mark_downloaded", lambda *a: False)
    failed_calls = []
    monkeypatch.setattr(
        worker, "mark_download_failed", lambda *a: failed_calls.append(a) or True
    )
    removed = []
    monkeypatch.setattr(worker, "remove_cached", lambda ext: removed.append(ext))
    with caplog.at_level(logging.INFO, logger=LOGGER_NAME):
        worker.process_one(_youtube_row())
    events = _events(caplog)
    rejected = [event for event in events if event["event"] == "settle_rejected"]
    assert len(rejected) == 1
    assert rejected[0]["reel_internal_id"] == "reel-1"
    assert rejected[0]["platform"] == "youtube"
    assert rejected[0]["settle"] == "mark_downloaded"
    assert "download_ok" not in [event["event"] for event in events]
    assert len(uploads) == 1  # no upload/settle retry loop
    assert failed_calls == []  # a rejected success is never marked failed
    assert removed == []  # cache kept for the re-claim


def test_process_one_download_failure_threads_token_and_logs_rejection(
    worker, monkeypatch, caplog
):
    monkeypatch.setattr(worker, "_ensure_media", lambda *a: None)
    failed_calls = []
    monkeypatch.setattr(
        worker, "mark_download_failed", lambda *a: failed_calls.append(a) or False
    )
    with caplog.at_level(logging.INFO, logger=LOGGER_NAME):
        worker.process_one(_youtube_row())
    assert failed_calls == [("reel-1", "2026-12-16T10:00:00+00:00")]
    rejected = [e for e in _events(caplog) if e["event"] == "settle_rejected"]
    assert len(rejected) == 1
    assert rejected[0]["settle"] == "mark_download_failed"
    assert rejected[0]["platform"] == "youtube"


def test_tiktok_failure_threads_token_to_mark_failed(worker, monkeypatch, caplog):
    row = {
        "reel_id": "reel-9",
        "config_id": "config-9",
        "source_platform": "tiktok",
        "source_username": "user",
        "source_reel_id": "ext-9",
        "download_claimed_at": "2026-12-16T11:00:00+00:00",
    }

    def fail_download(*args, **kwargs):
        raise _TikTokDownloadFailure("failure-record")

    monkeypatch.setattr(worker, "download_tiktok_reel", fail_download)
    monkeypatch.setattr(worker, "_record_tiktok_failure", lambda *a: None)
    failed_calls = []
    monkeypatch.setattr(
        worker, "mark_download_failed", lambda *a: failed_calls.append(a) or True
    )
    deps = types.SimpleNamespace(opener=None, pacer=None)
    with caplog.at_level(logging.INFO, logger=LOGGER_NAME):
        worker.process_one(row, deps)
    assert failed_calls == [("reel-9", "2026-12-16T11:00:00+00:00")]
