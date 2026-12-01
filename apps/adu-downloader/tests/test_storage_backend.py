"""Buffer upload backend selection (spec 270, Part B).

Client construction only: boto3.client is stubbed, so no network and
no credentials are needed. Env is passed explicitly to
config.resolve_storage_backend; the import-time fail-loud is covered
by a subprocess that really imports config with a partial env.
"""

import hashlib
import os
import subprocess
import sys
from pathlib import Path

import pytest

import config
import r2_upload
from config import StorageBackend, resolve_storage_backend


def test_r2_default_when_no_b2_vars():
    backend = resolve_storage_backend(
        {
            "R2_ACCOUNT_ID": "acct123",
            "R2_ACCESS_KEY_ID": "r2key",
            "R2_SECRET_ACCESS_KEY": "r2secret",
        }
    )
    assert backend.backend == "r2"
    assert backend.endpoint_url == "https://acct123.r2.cloudflarestorage.com"
    assert backend.region_name == "auto"
    assert backend.access_key_id == "r2key"
    assert backend.secret_access_key == "r2secret"
    assert backend.bucket == "fbuploadpro-adu-buffer"


def test_r2_bucket_comes_from_env_when_set():
    backend = resolve_storage_backend(
        {"R2_ACCOUNT_ID": "acct123", "R2_ADU_BUFFER_BUCKET": "custom-buffer"}
    )
    assert backend.backend == "r2"
    assert backend.bucket == "custom-buffer"


def test_b2_selected_when_all_four_set():
    backend = resolve_storage_backend(
        {
            "B2_APPLICATION_KEY_ID": "b2keyid",
            "B2_APPLICATION_KEY": "b2key",
            "B2_REGION": "eu-central-003",
            "B2_ADU_BUFFER_BUCKET": "fbuploadpro-adu-buffer",
        }
    )
    assert backend.backend == "b2"
    assert backend.endpoint_url == "https://s3.eu-central-003.backblazeb2.com"
    assert backend.region_name == "eu-central-003"
    assert backend.bucket == "fbuploadpro-adu-buffer"
    assert backend.access_key_id == "b2keyid"
    assert backend.secret_access_key == "b2key"


def test_b2_bucket_defaults_when_only_selectors_set():
    # B2_ADU_BUFFER_BUCKET mirrors the R2 default: the three selectors
    # select B2, the bucket falls back to fbuploadpro-adu-buffer.
    backend = resolve_storage_backend(
        {
            "B2_APPLICATION_KEY_ID": "b2keyid",
            "B2_APPLICATION_KEY": "b2key",
            "B2_REGION": "eu-central-003",
        }
    )
    assert backend.backend == "b2"
    assert backend.bucket == "fbuploadpro-adu-buffer"


@pytest.mark.parametrize(
    "env",
    [
        {"B2_APPLICATION_KEY_ID": "x"},
        {"B2_APPLICATION_KEY": "x"},
        {"B2_REGION": "eu-central-003"},
        {"B2_APPLICATION_KEY_ID": "x", "B2_APPLICATION_KEY": "y"},
        {"B2_APPLICATION_KEY_ID": "x", "B2_REGION": "eu-central-003"},
        {"B2_ADU_BUFFER_BUCKET": "some-bucket"},
        {"B2_ADU_BUFFER_BUCKET": "some-bucket", "B2_APPLICATION_KEY_ID": "x"},
    ],
)
def test_partial_b2_config_fails_loud_naming_missing_vars(env):
    with pytest.raises(RuntimeError) as excinfo:
        resolve_storage_backend(env)
    missing_part = str(excinfo.value).split("missing: ")[1]
    for var in ("B2_APPLICATION_KEY_ID", "B2_APPLICATION_KEY", "B2_REGION"):
        if var not in env:
            assert var in missing_part


def test_partial_b2_config_fails_at_import():
    # Real import, not a reload: a half-configured backend must die
    # before any upload can run. The subprocess env carries only PATH
    # plus one B2 var (no .env file ships in the repo checkout).
    downloader_dir = Path(r2_upload.__file__).resolve().parent
    result = subprocess.run(
        [sys.executable, "-c", "import config"],
        cwd=downloader_dir,
        env={"PATH": os.environ.get("PATH", ""), "B2_APPLICATION_KEY_ID": "only-one-set"},
        capture_output=True,
        text=True,
    )
    assert result.returncode != 0
    assert "B2_APPLICATION_KEY" in result.stderr
    assert "B2_REGION" in result.stderr


def _b2_backend() -> StorageBackend:
    return StorageBackend(
        backend="b2",
        endpoint_url="https://s3.eu-central-003.backblazeb2.com",
        access_key_id="b2keyid",
        secret_access_key="b2key",
        region_name="eu-central-003",
        bucket="fbuploadpro-adu-buffer",
    )


def test_get_s3_client_uses_b2_endpoint_and_region(monkeypatch):
    calls = {}

    def fake_client(service, **kwargs):
        calls["service"] = service
        calls.update(kwargs)
        return object()

    monkeypatch.setattr(r2_upload.boto3, "client", fake_client)
    monkeypatch.setattr(config, "STORAGE_BACKEND", _b2_backend())
    r2_upload.get_s3_client()
    assert calls["service"] == "s3"
    assert calls["endpoint_url"] == "https://s3.eu-central-003.backblazeb2.com"
    assert calls["region_name"] == "eu-central-003"
    assert calls["aws_access_key_id"] == "b2keyid"
    assert calls["aws_secret_access_key"] == "b2key"


def test_get_s3_client_uses_r2_endpoint_by_default(monkeypatch):
    calls = {}

    def fake_client(service, **kwargs):
        calls["service"] = service
        calls.update(kwargs)
        return object()

    monkeypatch.setattr(r2_upload.boto3, "client", fake_client)
    monkeypatch.setattr(
        config,
        "STORAGE_BACKEND",
        StorageBackend(
            backend="r2",
            endpoint_url="https://acct123.r2.cloudflarestorage.com",
            access_key_id="r2key",
            secret_access_key="r2secret",
            region_name="auto",
            bucket="fbuploadpro-adu-buffer",
        ),
    )
    monkeypatch.setattr(r2_upload, "R2_ACCOUNT_ID", "acct123")
    r2_upload.get_s3_client()
    assert calls["service"] == "s3"
    assert calls["endpoint_url"] == "https://acct123.r2.cloudflarestorage.com"
    assert calls["region_name"] == "auto"


def test_get_s3_client_fails_loud_without_r2_credentials(monkeypatch):
    monkeypatch.setattr(
        config,
        "STORAGE_BACKEND",
        StorageBackend(
            backend="r2",
            endpoint_url="https://acct123.r2.cloudflarestorage.com",
            access_key_id="",
            secret_access_key="",
            region_name="auto",
            bucket="fbuploadpro-adu-buffer",
        ),
    )
    monkeypatch.setattr(r2_upload, "R2_ACCOUNT_ID", "acct123")
    with pytest.raises(RuntimeError, match="R2 credentials are required"):
        r2_upload.get_s3_client()


def test_upload_file_uses_resolved_bucket(monkeypatch, tmp_path):
    # Fake S3 client: records the bucket/key and drains the reader, so
    # the SHA-256 path is exercised with no network.
    seen = {}
    content = b"fake-video-bytes"

    class FakeClient:
        def upload_fileobj(self, reader, bucket, key, ExtraArgs=None, Config=None):
            seen["bucket"] = bucket
            seen["key"] = key
            seen["content_type"] = (ExtraArgs or {}).get("ContentType")
            while reader.read():
                pass

    monkeypatch.setattr(config, "STORAGE_BACKEND", _b2_backend())
    monkeypatch.setattr(r2_upload, "get_s3_client", lambda: FakeClient())
    video = tmp_path / "reel.mp4"
    video.write_bytes(content)
    file_size, content_type, sha256 = r2_upload.upload_file(
        str(video), "adu-buffer/cfg/reel.mp4"
    )
    assert file_size == len(content)
    assert content_type == "video/mp4"
    assert sha256 == hashlib.sha256(content).hexdigest()
    assert seen["bucket"] == "fbuploadpro-adu-buffer"
    assert seen["key"] == "adu-buffer/cfg/reel.mp4"
    assert seen["content_type"] == "video/mp4"
