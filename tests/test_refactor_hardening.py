import asyncio
import pathlib
import re
import tempfile
import unittest
from unittest.mock import patch

from test_linghui_features import _load_module


ROOT = pathlib.Path(__file__).resolve().parents[1]


class _FakeChunkedContent:
    def __init__(self, chunks):
        self._chunks = list(chunks)

    async def iter_chunked(self, _size):
        for chunk in self._chunks:
            yield chunk


class _FakeResponse:
    def __init__(self, *, status=200, headers=None, chunks=None, body=b""):
        self.status = status
        self.headers = headers or {}
        self._body = body
        self.content = _FakeChunkedContent(chunks) if chunks is not None else None

    async def read(self):
        return self._body

    async def __aenter__(self):
        return self

    async def __aexit__(self, exc_type, exc, tb):
        return False


class _FakeSession:
    def __init__(self, response):
        self._response = response
        self.closed = False

    def get(self, *args, **kwargs):
        return self._response


class RefactorHardeningTest(unittest.IsolatedAsyncioTestCase):
    @classmethod
    def setUpClass(cls):
        cls.api_mod = _load_module("api_manager")
        cls.data_mod = _load_module("data_manager")

    async def test_download_rejects_cloud_metadata_and_non_http_urls(self):
        mgr = self.api_mod.ApiManager({})
        for blocked in (
            "http://169.254.169.254/latest/meta-data/",
            "http://metadata.google.internal/computeMetadata/v1/",
            "http://[fe80::1]/secret",
            "file:///etc/passwd",
        ):
            result = await mgr._download_result_image(blocked)
            self.assertIsInstance(result, str)
            self.assertIn("拒绝", result)

        # Local relay and normal public URLs must remain permitted.
        self.assertFalse(mgr._is_blocked_metadata_url("http://127.0.0.1:3000/img.png"))
        self.assertFalse(mgr._is_blocked_metadata_url("http://192.168.1.8:8080/img.png"))
        self.assertFalse(mgr._is_blocked_metadata_url("https://cdn.example.com/a.png"))

    async def test_download_enforces_content_length_and_streaming_size_limit(self):
        mgr = self.api_mod.ApiManager({"result_image_max_bytes": 1024 * 1024, "result_image_download_retries": 1})

        oversized_header_resp = _FakeResponse(
            status=200,
            headers={"Content-Length": str(2 * 1024 * 1024)},
            chunks=[b"x" * 16],
        )
        mgr._session = _FakeSession(oversized_header_resp)
        err1 = await mgr._download_result_image("https://cdn.example.com/huge.png")
        self.assertIsInstance(err1, str)
        self.assertIn("体积超过上限", err1)

        oversized_stream_resp = _FakeResponse(
            status=200,
            chunks=[b"a" * (600 * 1024), b"b" * (600 * 1024)],
        )
        mgr._session = _FakeSession(oversized_stream_resp)
        err2 = await mgr._download_result_image("https://cdn.example.com/stream.png")
        self.assertIsInstance(err2, str)
        self.assertIn("体积超过上限", err2)

        ok_resp = _FakeResponse(status=200, chunks=[b"hello", b"-image"])
        mgr._session = _FakeSession(ok_resp)
        ok_data = await mgr._download_result_image("https://cdn.example.com/ok.png")
        self.assertEqual(ok_data, b"hello-image")

    async def test_atomic_save_json_cleans_up_temp_file_on_failure(self):
        with tempfile.TemporaryDirectory() as tmp:
            dm = self.data_mod.DataManager(pathlib.Path(tmp), {})
            target = pathlib.Path(tmp) / "sample.json"
            await dm._save_json(target, {"ok": True}, strict=True)
            self.assertTrue(target.exists())
            self.assertEqual(list(pathlib.Path(tmp).glob("*.tmp")), [])

            with patch("os.replace", side_effect=OSError("disk full")):
                with self.assertRaises(OSError):
                    await dm._save_json(target, {"ok": False}, strict=True)
            self.assertEqual(list(pathlib.Path(tmp).glob("*.tmp")), [])

    def test_no_bare_except_in_plugin_source_files(self):
        bare_except = re.compile(r"^\s*except\s*:")
        offenders = []
        for path in ROOT.glob("*.py"):
            for idx, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
                if bare_except.match(line):
                    offenders.append(f"{path.name}:{idx}")
        self.assertEqual(offenders, [])
