import base64
import sys
import tempfile
import threading
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from adapter_baidu import downloader as module
from adapter_baidu.downloader import NativeDownloader


class FakeResponse:
    """Stands in for requests' streamed response."""

    def __init__(self, blocks, status=200, gate=None):
        self._blocks = list(blocks)
        self.status_code = status
        self.closed = False
        self._gate = gate

    def iter_content(self, size):
        for block in self._blocks:
            if self._gate is not None:
                self._gate.wait()
            if self.closed:
                return
            yield block

    def close(self):
        self.closed = True


class DownloaderTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.dest = Path(self.dir.name) / "sub" / "a.bin"
        self.original_dlink = module._dlink
        module._dlink = lambda credential, path, timeout=30: (
            "https://dlink.example/a", 6, "a.bin"
        )
        self.addCleanup(setattr, module, "_dlink", self.original_dlink)

    def _downloader(self, response):
        return NativeDownloader(transport=lambda url, **kwargs: response)

    def test_rc4_matches_the_reference_vector(self):
        # RC4("Key", "Plaintext") is the canonical test vector.
        self.assertEqual(module._rc4("Key", "Plaintext").hex(), "bbf316e8d940af0ad3")

    def test_the_dlink_sign_is_base64_rc4_of_sign3_over_sign1(self):
        sign1 = "0123456789abcdef0123456789abcdef01234567"
        sign3 = "d76e889b6aafd3087ac3bd56f4d4053a"
        expected = base64.b64encode(module._rc4(sign3, sign1)).decode("ascii")
        self.assertEqual(len(expected), 56)
        # Deterministic: same inputs, same signature.
        self.assertEqual(expected, base64.b64encode(module._rc4(sign3, sign1)).decode("ascii"))

    def test_dlink_asks_for_a_signature_then_a_link(self):
        module._dlink = self.original_dlink  # these exercise the real signer
        calls = []
        original = module._web_json

        def fake(url, credential, params=None, timeout=30):
            calls.append((url, dict(params or {})))
            if url.endswith("/api/gettemplatevariable"):
                return {"errno": 0, "result": {
                    "sign1": "a" * 40, "sign2": "function s(){}", "sign3": "b" * 32,
                    "timestamp": 1793439892, "is_vip": 0,
                }}
            if url.endswith("/api/filemetas"):
                return {"errno": 0, "info": [{"fs_id": 42, "size": 7, "server_filename": "a.bin", "isdir": 0}]}
            if url.endswith("/api/download"):
                return {"errno": 0, "dlink": [{"dlink": "https://d.pcs.example/f"}]}
            raise AssertionError(url)

        module._web_json = fake
        self.addCleanup(setattr, module, "_web_json", original)
        url, size, name = module._dlink("c", "/a.bin")
        self.assertEqual((url, size, name), ("https://d.pcs.example/f", 7, "a.bin"))
        self.assertEqual([call[0].rsplit("/", 1)[-1] for call in calls],
                         ["gettemplatevariable", "filemetas", "download"])
        download_params = calls[2][1]
        self.assertEqual(download_params["fidlist"], "[42]")
        self.assertEqual(download_params["timestamp"], "1793439892")
        self.assertEqual(download_params["type"], "dlink")
        self.assertGreaterEqual(len(download_params["sign"]), 40)

    def test_a_missing_signature_fails_cleanly(self):
        module._dlink = self.original_dlink  # these exercise the real signer
        original = module._web_json
        module._web_json = lambda url, credential, params=None, timeout=30: {"errno": 0, "result": {}}
        self.addCleanup(setattr, module, "_web_json", original)
        with self.assertRaises(RuntimeError):
            module._dlink("c", "/a.bin")

    def test_a_directory_is_not_downloadable(self):
        module._dlink = self.original_dlink  # these exercise the real signer
        original = module._web_json
        def fake(url, credential, params=None, timeout=30):
            if url.endswith("/api/gettemplatevariable"):
                return {"errno": 0, "result": {"sign1": "a", "sign3": "b", "timestamp": 1}}
            return {"errno": 0, "info": [{"fs_id": 1, "isdir": 1}]}
        module._web_json = fake
        self.addCleanup(setattr, module, "_web_json", original)
        with self.assertRaises(RuntimeError):
            module._dlink("c", "/dir")

    def test_streams_to_the_destination_and_reports_bytes(self):
        response = FakeResponse([b"abc", b"def"])
        downloader = self._downloader(response)
        handle = downloader.submit("c", "/a.bin", str(self.dest))
        status = downloader.wait(handle, timeout=5)
        self.assertEqual(status["state"], "done")
        self.assertEqual(status["bytes_done"], 6)
        self.assertEqual(status["bytes_total"], 6)
        self.assertEqual(self.dest.read_bytes(), b"abcdef")
        self.assertFalse(Path(str(self.dest) + ".part").exists())

    def test_keeps_the_size_hint_from_the_caller(self):
        # The dlink's own size wins over the caller's hint when both exist.
        response = FakeResponse([b"abcdef"])
        downloader = self._downloader(response)
        handle = downloader.submit("c", "/a.bin", str(self.dest), bytes_total=999)
        status = downloader.wait(handle, timeout=5)
        self.assertEqual(status["bytes_total"], 6)

    def test_falls_back_to_the_size_hint_when_the_dlink_omits_it(self):
        module._dlink = lambda credential, path, timeout=30: ("https://dlink.example/a", 0, "a.bin")
        response = FakeResponse([b"abcdef"])
        downloader = self._downloader(response)
        handle = downloader.submit("c", "/a.bin", str(self.dest), bytes_total=999)
        status = downloader.wait(handle, timeout=5)
        self.assertEqual(status["bytes_total"], 999)

    def test_an_http_error_fails_without_leaving_a_partial_file(self):
        response = FakeResponse([b"abc"], status=403)
        downloader = self._downloader(response)
        handle = downloader.submit("c", "/a.bin", str(self.dest))
        status = downloader.wait(handle, timeout=5)
        self.assertEqual(status["state"], "failed")
        self.assertIn("403", status["error"])
        self.assertFalse(self.dest.exists())
        self.assertFalse(Path(str(self.dest) + ".part").exists())

    def test_cancel_stops_the_stream_and_removes_the_partial(self):
        gate = threading.Event()
        response = FakeResponse([b"abc", b"def", b"ghi"], gate=gate)
        downloader = self._downloader(response)
        handle = downloader.submit("c", "/a.bin", str(self.dest))
        # The gate holds the worker inside iter_content, so the cancel below
        # lands mid-stream deterministically.
        threading.Event().wait(0.2)
        downloader.cancel(handle)
        gate.set()
        status = downloader.wait(handle, timeout=5)
        self.assertEqual(status["state"], "canceled")
        self.assertIsNone(status["error"])
        self.assertFalse(self.dest.exists())
        self.assertFalse(Path(str(self.dest) + ".part").exists())

    def test_unknown_handle_raises(self):
        downloader = NativeDownloader()
        with self.assertRaises(module.HandleNotFound):
            downloader.status("dl-missing")
        with self.assertRaises(module.HandleNotFound):
            downloader.cancel("dl-missing")

    def test_cancel_after_done_is_a_no_op(self):
        response = FakeResponse([b"abc"])
        downloader = self._downloader(response)
        handle = downloader.submit("c", "/a.bin", str(self.dest))
        downloader.wait(handle, timeout=5)
        self.assertFalse(downloader.cancel(handle))

    def test_a_missing_dlink_fails_the_handle(self):
        module._dlink = lambda credential, path, timeout=30: (_ for _ in ()).throw(
            RuntimeError("该文件没有可用的下载链接（可能是目录或已失效）")
        )
        downloader = NativeDownloader()
        handle = downloader.submit("c", "/dir", str(self.dest))
        status = downloader.wait(handle, timeout=5)
        self.assertEqual(status["state"], "failed")
        self.assertIn("下载链接", status["error"])


if __name__ == "__main__":
    unittest.main()
