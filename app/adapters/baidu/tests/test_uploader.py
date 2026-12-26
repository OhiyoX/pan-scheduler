import json
import sys
import tempfile
import threading
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from adapter_baidu import uploader as module
from adapter_baidu.uploader import NativeUploader


class FakeResponse:
    def __init__(self, payload):
        self._payload = payload

    def json(self):
        return self._payload


class FakeSession:
    """Records the precreate/part/commit calls a real upload would make."""

    def __init__(self, precreate, parts=None, commit=None):
        self.precreate = precreate
        self.parts = parts or {}
        self.commit = commit or {"errno": 0}
        self.calls = []
        self.tokens = []
        self.lock = threading.Lock()

    def get(self, url, **kwargs):
        self.tokens.append(dict(kwargs.get("params") or {}))
        return FakeResponse({"errno": 0, "result": {"bdstoken": "tk"}})

    def post(self, url, **kwargs):
        params = dict(kwargs.get("params") or {})
        data = dict(kwargs.get("data") or {})
        files = kwargs.get("files") or {}
        with self.lock:
            self.calls.append({"url": url, "params": params, "data": data, "files": files})
        if url.endswith("/api/precreate"):
            return FakeResponse(self.precreate)
        if url.endswith("/api/create"):
            return FakeResponse(self.commit)
        seq = int(params.get("partseq") or 0)
        return FakeResponse(self.parts.get(seq, {"md5": "m", "partseq": str(seq)}))


class UploaderTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.source = Path(self.dir.name) / "a.txt"
        self.source.write_bytes(b"hello")

    def _uploader(self, session, block=module.BLOCK):
        uploader = NativeUploader(transport=session, block=block)
        self.addCleanup(uploader.shutdown)
        return uploader

    def test_uploads_one_block_then_commits(self):
        session = FakeSession(precreate={"errno": 0, "uploadid": "up-1", "block_list": [0]})
        uploader = self._uploader(session)
        handle = uploader.submit("c", str(self.source), "/dir/a.txt")
        status = uploader.wait(handle, timeout=10)
        self.assertEqual(status["state"], "done", status)
        self.assertEqual(status["bytes_done"], 5)
        self.assertEqual(status["bytes_total"], 5)

        precreate, part, commit = session.calls[0], session.calls[1], session.calls[2]
        self.assertTrue(precreate["url"].endswith("/api/precreate"))
        self.assertEqual(precreate["data"]["path"], "/dir")
        self.assertEqual(precreate["data"]["target_path"], "/dir/a.txt")
        self.assertEqual(json.loads(precreate["data"]["block_list"]),
                         ["5d41402abc4b2a76b9719d911017c592"])
        self.assertEqual(precreate["params"]["bdstoken"], "tk")

        self.assertTrue(part["url"].startswith("https://d.pcs.baidu.com/rest/2.0/pcs/superfile2"))
        self.assertEqual((part["params"]["uploadid"], part["params"]["partseq"], part["params"]["partoffset"]),
                         ("up-1", "0", "0"))
        self.assertEqual(part["files"]["file"][0], "a.txt")

        self.assertTrue(commit["url"].endswith("/api/create"))
        self.assertEqual(commit["params"]["a"], "commit")
        self.assertEqual(commit["data"]["uploadid"], "up-1")
        self.assertEqual(commit["data"]["size"], "5")

    def test_a_large_file_is_split_into_block_sized_parts(self):
        self.source.write_bytes(b"x" * 10)
        session = FakeSession(precreate={"errno": 0, "uploadid": "up-2"})
        uploader = self._uploader(session, block=4)
        status = uploader.wait(uploader.submit("c", str(self.source), "/d/a.txt"), timeout=10)
        self.assertEqual(status["state"], "done", status)
        parts = [call for call in session.calls if call["url"].startswith("https://d.pcs")]
        self.assertEqual([p["params"]["partseq"] for p in parts], ["0", "1", "2"])
        self.assertEqual([p["params"]["partoffset"] for p in parts], ["0", "4", "8"])
        self.assertEqual(len(json.loads(session.calls[0]["data"]["block_list"])), 3)
        self.assertEqual(status["bytes_done"], 10)

    def test_an_empty_file_still_commits(self):
        self.source.write_bytes(b"")
        session = FakeSession(precreate={"errno": 0, "uploadid": "up-3"})
        uploader = self._uploader(session)
        status = uploader.wait(uploader.submit("c", str(self.source), "/d/empty.txt"), timeout=10)
        self.assertEqual(status["state"], "done", status)
        self.assertEqual(json.loads(session.calls[0]["data"]["block_list"]), [])
        self.assertEqual(len(session.calls), 2)  # precreate + commit, no part

    def test_a_missing_local_file_fails_before_a_handle_exists(self):
        with self.assertRaises(RuntimeError):
            self._uploader(FakeSession(precreate={})).submit("c", "/nope", "/d/x")

    def test_a_rejected_precreate_fails_the_handle(self):
        session = FakeSession(precreate={"errno": 110, "show_msg": "文件名包含非法字符"})
        uploader = self._uploader(session)
        status = uploader.wait(uploader.submit("c", str(self.source), "/d/a.txt"), timeout=10)
        self.assertEqual(status["state"], "failed")
        self.assertIn("预上传", status["error"])

    def test_a_missing_uploadid_fails_the_handle(self):
        uploader = self._uploader(FakeSession(precreate={"errno": 0}))
        status = uploader.wait(uploader.submit("c", str(self.source), "/d/a.txt"), timeout=10)
        self.assertEqual(status["state"], "failed")
        self.assertIn("uploadid", status["error"])

    def test_a_failed_commit_fails_the_handle(self):
        session = FakeSession(precreate={"errno": 0, "uploadid": "up-4"},
                              commit={"errno": 12, "show_msg": "上传失败"})
        uploader = self._uploader(session)
        status = uploader.wait(uploader.submit("c", str(self.source), "/d/a.txt"), timeout=10)
        self.assertEqual(status["state"], "failed")
        self.assertIn("创建文件", status["error"])

    def test_cancel_is_reported_and_not_retried(self):
        uploader = self._uploader(FakeSession(precreate={"errno": 0, "uploadid": "up-5"}))
        handle = uploader.submit("c", str(self.source), "/d/a.txt")
        uploader.wait(handle, timeout=10)
        self.assertFalse(uploader.cancel(handle))
        with self.assertRaises(LookupError):
            uploader.status("up-unknown")
