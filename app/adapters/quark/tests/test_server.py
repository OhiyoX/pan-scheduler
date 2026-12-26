import json
import sys
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from adapter_quark import server
from adapter_quark.manifest import MANIFEST
from adapter_quark.quark_client import AdapterError, HandleNotFound

TOKEN = "secret"

CAPABILITIES = [
    "account.check", "account.quota", "share.probe", "share.transfer",
    "share.subscribe", "own.list", "own.meta", "own.mkdir", "own.rename",
    "own.copy", "own.remove", "own.share", "own.upload", "own.download",
    "own.search", "own.info", "own.recycle", "own.revision",
]


class FakeService:
    """Records every call; async handles transition from running to done."""

    def __init__(self):
        self.calls = []
        self.upload = {"state": "running", "bytes_done": 1, "bytes_total": 4, "error": None}
        self.download = {"state": "running", "bytes_done": 2, "bytes_total": 8, "error": None}
        self.message = None
        self.error = None

    def _record(self, name, *args):
        self.calls.append((name,) + args)
        return name

    # native reads and recycle bin
    def native_subscription_list(self, credential, start=0, num=100):
        self._record("native_subscription_list", credential)
        return {"items": [], "total": 0}

    def native_subscription_status(self, credential, share_urls):
        self._record("native_subscription_status", credential, share_urls)
        return {"items": [], "skipped": []}

    def search(self, credential, keyword, directory="/", recursion=1, page=1, num=100, order="time", desc=1):
        self._record("search", credential, keyword)
        return {"entries": [], "total": 0}

    def file_info(self, credential, fs_ids):
        self._record("file_info", credential, fs_ids)
        return {"entries": []}

    def exists_anywhere(self, credential, items, workers=4):
        self._record("exists_anywhere", credential, items)
        return {"found": {}, "unknown": []}

    def recycle_list(self, credential, page=1, num=100, order="time", desc=1):
        self._record("recycle_list", credential)
        return {"entries": [], "total": 0}

    def recycle_restore(self, credential, fs_ids):
        self._record("recycle_restore", credential, fs_ids)
        return {"ok": True}

    def recycle_delete(self, credential, fs_ids):
        self._record("recycle_delete", credential, fs_ids)
        return {"ok": True}

    def recycle_clear(self, credential):
        self._record("recycle_clear", credential)
        return {"removed": 0}

    def revision_list(self, credential, path, fs_id, page=1, num=20):
        self._record("revision_list", credential, fs_id)
        return {"entries": [], "total": 0}

    def revision_revert(self, credential, fs_id, revision, path="/"):
        self._record("revision_revert", credential, fs_id, revision)
        return {"ok": True}

    # structured reads
    def account_info(self, credential):
        self._record("account_info", credential)
        return {"name": "main", "user_id": "", "quota_total": 100, "quota_used": 40}

    def probe(self, credential, share_url, pwd):
        self._record("probe", credential, share_url, pwd)
        if self.error:
            raise self.error
        if self.message:
            raise RuntimeError(self.message)
        return [
            {
                "remote_key": "s11",
                "path": "/Show/e01.mkv",
                "name": "e01.mkv",
                "size": 10,
                "is_dir": False,
                "md5": None,
            }
        ]

    def transfer(self, credential, share_url, pwd, remote_keys, target_dir, filters, rename):
        self._record("transfer", credential, share_url, pwd, remote_keys, target_dir, filters, rename)
        return {
            "saved": [{"remote_key": remote_keys[0], "path": f"{target_dir}/Show/e01.mkv"}],
            "skipped": [{"remote_key": "s99", "reason": "filtered"}],
        }

    def list_own(self, credential, path, page, page_size):
        self._record("list_own", credential, path, page, page_size)
        return {"entries": [], "total": 0}

    def meta_own(self, credential, paths):
        self._record("meta_own", credential, paths)
        return []

    def mkdir(self, credential, path):
        self._record("mkdir", credential, path)

    def rename(self, credential, src, dst):
        self._record("rename", credential, src, dst)

    def copy(self, credential, src, dst):
        self._record("copy", credential, src, dst)

    def remove(self, credential, paths):
        self._record("remove", credential, paths)

    def share(self, credential, paths, period_days, password):
        self._record("share", credential, paths, period_days, password)
        return {
            "share_url": "https://pan.quark.cn/s/abc",
            "share_id": "abc",
            "password": password or "",
        }

    def share_list(self, credential):
        self._record("share_list", credential)
        return [{"share_url": "https://pan.quark.cn/s/abc", "share_id": "abc"}]

    def share_cancel(self, credential, share_ids):
        self._record("share_cancel", credential, share_ids)

    # async handles
    def submit_upload(self, credential, local_path, target_path):
        self._record("submit_upload", credential, local_path, target_path)
        return "up-1"

    def upload_status(self, handle):
        self._record("upload_status", handle)
        if handle == "missing":
            raise HandleNotFound(handle)
        return self.upload

    def upload_cancel(self, handle):
        self._record("upload_cancel", handle)
        self.upload = dict(self.upload, state="canceled")

    def submit_download(self, credential, remote_path, dest_path):
        self._record("submit_download", credential, remote_path, dest_path)
        return "dl-1"

    def download_status(self, handle):
        self._record("download_status", handle)
        return self.download

    def download_cancel(self, handle):
        self._record("download_cancel", handle)
        self.download = dict(self.download, state="canceled")


class ManifestTest(unittest.TestCase):
    def test_manifest_identity_and_capabilities(self):
        self.assertEqual(MANIFEST["provider"], "quark")
        self.assertEqual(MANIFEST["display_name"], "夸克网盘")
        self.assertEqual(MANIFEST["version"], "1")
        self.assertEqual(MANIFEST["auth_modes"], ["cookie"])
        self.assertEqual(MANIFEST["capabilities"], CAPABILITIES)

    def test_manifest_does_not_declare_auto_transfer(self):
        # Quark has no "transfer new files automatically" endpoint.
        self.assertNotIn("share.auto_transfer", MANIFEST["capabilities"])
        self.assertEqual(len(MANIFEST["capabilities"]), 18)


class DispatchTest(unittest.TestCase):
    def setUp(self):
        self.service = FakeService()

    def call(self, method, path, payload=None, token=TOKEN, manifest=None):
        headers = {} if token is None else {"x-adapter-token": token}
        return server.dispatch(
            self.service, TOKEN, method, path, payload or {}, headers, manifest
        )

    # -- transport ------------------------------------------------------
    def test_healthz_needs_no_token(self):
        status, body = self.call("GET", "/healthz", token=None)
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])

    def test_missing_or_wrong_token_is_rejected_without_touching_the_service(self):
        for token in (None, "wrong"):
            status, body = self.call("POST", "/v1/account/check", {}, token=token)
            self.assertEqual(status, 401)
            self.assertEqual(body["code"], "UNAUTHORIZED")
        self.assertEqual(self.service.calls, [])

    def test_manifest_lists_every_capability(self):
        status, body = self.call("GET", "/v1/manifest")
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])
        self.assertEqual(body["provider"], "quark")
        self.assertEqual(body["capabilities"], CAPABILITIES)
        self.assertIn("own.recycle", body["capabilities"])

    def test_unknown_endpoint_and_wrong_method(self):
        status, body = self.call("POST", "/v1/nope")
        self.assertEqual(status, 404)
        self.assertEqual(body["code"], "NOT_FOUND")

        status, body = self.call("GET", "/v1/own/list")
        self.assertEqual(status, 405)
        self.assertEqual(body["code"], "METHOD_NOT_ALLOWED")

    # -- structured endpoints ------------------------------------------
    def test_account_check_and_quota(self):
        status, body = self.call("POST", "/v1/account/check", {"credential": "c"})
        self.assertEqual(status, 200)
        self.assertEqual(body["name"], "main")
        self.assertEqual(body["quota_total"], 100)
        self.assertEqual(body["quota_used"], 40)

        status, body = self.call("POST", "/v1/account/quota", {"credential": "c"})
        self.assertEqual((status, body["total"], body["used"]), (200, 100, 40))

    def test_probe_returns_remote_key_items(self):
        status, body = self.call(
            "POST", "/v1/share/probe", {"credential": "c", "share_url": "u", "pwd": "p"}
        )
        self.assertEqual(status, 200)
        self.assertEqual(body["items"][0]["remote_key"], "s11")
        self.assertEqual(body["items"][0]["path"], "/Show/e01.mkv")
        self.assertIn(("probe", "c", "u", "p"), self.service.calls)

    def test_transfer_returns_saved_and_skipped(self):
        status, body = self.call(
            "POST",
            "/v1/share/transfer",
            {
                "credential": "c",
                "share_url": "u",
                "remote_keys": ["s11"],
                "target_dir": "/dst",
                "filters": {"regex_pattern": "e0"},
                "rename": {"pattern": "e", "replace": "E"},
            },
        )
        self.assertEqual(status, 200)
        self.assertEqual(body["saved"], [{"remote_key": "s11", "path": "/dst/Show/e01.mkv"}])
        self.assertEqual(body["skipped"], [{"remote_key": "s99", "reason": "filtered"}])
        call = self.service.calls[-1]
        self.assertEqual(call[4], ["s11"])
        self.assertEqual(call[5], "/dst")

    def test_own_mkdir_rename_copy_remove(self):
        payloads = [
            ("/v1/own/mkdir", {"credential": "c", "path": "/a/b"}),
            ("/v1/own/rename", {"credential": "c", "from": "/a", "to": "/b"}),
            ("/v1/own/copy", {"credential": "c", "from": "/a", "to": "/b"}),
            ("/v1/own/remove", {"credential": "c", "paths": ["/a", "/b"]}),
        ]
        for path, payload in payloads:
            with self.subTest(path=path):
                status, body = self.call("POST", path, payload)
                self.assertEqual(status, 200)
                self.assertTrue(body["ok"])
        self.assertIn(("mkdir", "c", "/a/b"), self.service.calls)
        self.assertIn(("rename", "c", "/a", "/b"), self.service.calls)
        self.assertIn(("copy", "c", "/a", "/b"), self.service.calls)
        self.assertIn(("remove", "c", ["/a", "/b"]), self.service.calls)

    def test_own_list_and_meta(self):
        status, body = self.call(
            "POST", "/v1/own/list", {"credential": "c", "path": "/dir", "page": 2, "page_size": 10}
        )
        self.assertEqual(status, 200)
        self.assertEqual(body["entries"], [])
        self.assertIn(("list_own", "c", "/dir", 2, 10), self.service.calls)

        status, body = self.call("POST", "/v1/own/meta", {"credential": "c", "paths": ["/a"]})
        self.assertEqual(body["entries"], [])
        self.assertIn(("meta_own", "c", ["/a"]), self.service.calls)

    def test_share_endpoints(self):
        status, body = self.call(
            "POST",
            "/v1/own/share/create",
            {"credential": "c", "paths": ["/a"], "period_days": 3, "password": "abcd"},
        )
        self.assertEqual(status, 200)
        self.assertEqual(body["share_url"], "https://pan.quark.cn/s/abc")
        self.assertIn(("share", "c", ["/a"], 3, "abcd"), self.service.calls)

        status, body = self.call("POST", "/v1/own/share/list", {"credential": "c"})
        self.assertEqual(body["shares"][0]["share_id"], "abc")

        self.call("POST", "/v1/own/share/cancel", {"credential": "c", "share_ids": ["abc"]})
        self.assertIn(("share_cancel", "c", ["abc"]), self.service.calls)

    # -- async handles --------------------------------------------------
    def test_upload_handle_lifecycle(self):
        status, body = self.call(
            "POST",
            "/v1/own/upload",
            {"credential": "c", "local_path": "/uploads/a.bin", "target_path": "/dst/a.bin"},
        )
        self.assertEqual((status, body["handle"]), (200, "up-1"))
        self.assertIn(("submit_upload", "c", "/uploads/a.bin", "/dst/a.bin"), self.service.calls)

        status, body = self.call("GET", "/v1/own/upload/up-1")
        self.assertEqual(status, 200)
        self.assertEqual(body["state"], "running")
        self.assertEqual(body["bytes_total"], 4)

        self.service.upload = dict(self.service.upload, state="done", bytes_done=4)
        status, body = self.call("GET", "/v1/own/upload/up-1")
        self.assertEqual(body["state"], "done")
        self.assertEqual(body["bytes_done"], 4)

        status, body = self.call("POST", "/v1/own/upload/up-1/cancel")
        self.assertEqual((status, body["ok"]), (200, True))
        self.assertIn(("upload_cancel", "up-1"), self.service.calls)

    def test_download_handle_lifecycle(self):
        status, body = self.call(
            "POST",
            "/v1/own/download",
            {"credential": "c", "remote_path": "/a.mkv", "dest_path": "/downloads/a.mkv"},
        )
        self.assertEqual((status, body["handle"]), (200, "dl-1"))

        status, body = self.call("GET", "/v1/own/download/dl-1")
        self.assertEqual(body["state"], "running")
        self.assertEqual(body["bytes_total"], 8)

        self.call("POST", "/v1/own/download/dl-1/cancel")
        self.assertIn(("download_cancel", "dl-1"), self.service.calls)

    def test_unknown_handle_is_not_found(self):
        status, body = self.call("GET", "/v1/own/upload/missing")
        self.assertEqual(status, 200)
        self.assertFalse(body["ok"])
        self.assertEqual(body["code"], "NOT_FOUND")

    # -- capability gating and errors -----------------------------------
    def test_recycle_routes_are_gated_by_the_declared_capability(self):
        manifest = dict(MANIFEST)
        manifest["capabilities"] = [
            capability
            for capability in MANIFEST["capabilities"]
            if capability != "own.recycle"
        ]
        for path, payload in [
            ("/v1/own/recycle/list", {"credential": "c"}),
            ("/v1/own/recycle/restore", {"credential": "c", "fs_ids": ["1"]}),
            ("/v1/own/recycle/delete", {"credential": "c", "fs_ids": ["1"]}),
            ("/v1/own/recycle/clear", {"credential": "c"}),
        ]:
            with self.subTest(path=path):
                status, body = self.call("POST", path, payload, manifest=manifest)
                self.assertEqual(status, 200)
                self.assertFalse(body["ok"])
                self.assertEqual(body["code"], "CAPABILITY_UNSUPPORTED")
        self.assertEqual(self.service.calls, [])

    def test_recycle_routes_reach_the_service(self):
        status, body = self.call("POST", "/v1/own/recycle/list", {"credential": "c"})
        self.assertEqual((status, body["ok"]), (200, True))
        status, body = self.call(
            "POST", "/v1/own/recycle/restore", {"credential": "c", "fs_ids": ["r1"]}
        )
        self.assertEqual((status, body["ok"]), (200, True))
        self.assertTrue([c for c in self.service.calls if c[0] == "recycle_restore"])

    def test_subscribe_route_refuses_a_write_action(self):
        status, body = self.call(
            "POST", "/v1/share/subscribe", {"credential": "c", "share_urls": [], "action": "cancel"}
        )
        self.assertEqual(status, 200)
        self.assertFalse(body["ok"])
        self.assertEqual(body["code"], "CAPABILITY_UNSUPPORTED")
        self.assertEqual(self.service.calls, [])

    def test_subscription_and_search_routes_reach_the_service(self):
        for path, payload, name in [
            ("/v1/share/subscribe/list", {"credential": "c"}, "native_subscription_list"),
            ("/v1/share/subscribe", {"credential": "c", "share_urls": []}, "native_subscription_status"),
            ("/v1/own/search", {"credential": "c", "keyword": "x"}, "search"),
            ("/v1/own/info", {"credential": "c", "fs_ids": ["f1"]}, "file_info"),
            ("/v1/own/exists", {"credential": "c", "items": [{"name": "x"}]}, "exists_anywhere"),
            ("/v1/own/revision/list", {"credential": "c", "fs_id": "f1"}, "revision_list"),
            (
                "/v1/own/revision/revert",
                {"credential": "c", "fs_id": "f1", "revision": "v1"},
                "revision_revert",
            ),
        ]:
            with self.subTest(path=path):
                status, body = self.call("POST", path, payload)
                self.assertEqual((status, body["ok"]), (200, True))
        called = {call[0] for call in self.service.calls}
        for name in (
            "native_subscription_list",
            "native_subscription_status",
            "search",
            "file_info",
            "exists_anywhere",
            "revision_list",
            "revision_revert",
        ):
            self.assertIn(name, called)

    def test_undeclared_upload_capability_blocks_handles(self):
        manifest = dict(MANIFEST)
        manifest["capabilities"] = [
            capability for capability in MANIFEST["capabilities"] if capability != "own.upload"
        ]
        for method, path in [
            ("POST", "/v1/own/upload"),
            ("GET", "/v1/own/upload/up-1"),
            ("POST", "/v1/own/upload/up-1/cancel"),
        ]:
            with self.subTest(path=path):
                status, body = self.call(
                    method,
                    path,
                    {"credential": "c", "local_path": "l", "target_path": "/t"},
                    manifest=manifest,
                )
                self.assertEqual(body["code"], "CAPABILITY_UNSUPPORTED")
        self.assertEqual(self.service.calls, [])

    def test_error_codes_are_mapped(self):
        cases = [
            ("认证失败，请重新登录", "AUTH_EXPIRED"),
            ("分享链接已失效", "SHARE_INVALID"),
            ("请求过于频繁，请稍后再试", "RATE_LIMITED"),
            ("文件不存在", "NOT_FOUND"),
            ("boom", "UPSTREAM_ERROR"),
        ]
        for message, expected in cases:
            with self.subTest(message=message):
                self.service.message = message
                status, body = self.call(
                    "POST", "/v1/share/probe", {"credential": "c", "share_url": "u"}
                )
                self.assertEqual(status, 200)
                self.assertFalse(body["ok"])
                self.assertEqual(body["code"], expected)

    def test_coded_errors_keep_their_code(self):
        self.service.error = AdapterError("CAPABILITY_UNSUPPORTED", "not supported here")
        status, body = self.call("POST", "/v1/share/probe", {"credential": "c", "share_url": "u"})
        self.assertEqual(body["code"], "CAPABILITY_UNSUPPORTED")
        self.assertEqual(body["message"], "not supported here")

    def test_upstream_details_and_credentials_never_reach_the_response(self):
        self.service.message = (
            "认证失败 Cookie=SECRETVALUE;" " response={'data': 'RAWPAYLOAD'}"
        )
        status, body = self.call("POST", "/v1/share/probe", {"credential": "c", "share_url": "u"})
        encoded = json.dumps(body, ensure_ascii=False)
        self.assertEqual(body["code"], "AUTH_EXPIRED")
        for secret in ("SECRETVALUE", "RAWPAYLOAD", "Cookie=", "认证失败"):
            self.assertNotIn(secret, encoded)


class HandlerTest(unittest.TestCase):
    def setUp(self):
        self.service = FakeService()
        self.httpd = server.make_server("127.0.0.1", 0, self.service, TOKEN)
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()
        self.base = f"http://127.0.0.1:{self.httpd.server_address[1]}"

    def tearDown(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=5)

    def request(self, method, path, payload=None, token=TOKEN):
        data = json.dumps(payload).encode("utf-8") if payload is not None else None
        headers = {"content-type": "application/json"}
        if token:
            headers["x-adapter-token"] = token
        request = urllib.request.Request(self.base + path, data=data, headers=headers, method=method)
        with urllib.request.urlopen(request, timeout=5) as response:
            return response.status, json.loads(response.read().decode("utf-8"))

    def test_healthz_and_manifest_over_http(self):
        status, body = self.request("GET", "/healthz")
        self.assertEqual((status, body["ok"]), (200, True))

        status, body = self.request("GET", "/v1/manifest")
        self.assertEqual(status, 200)
        self.assertEqual(body["provider"], "quark")
        self.assertIn("own.recycle", body["capabilities"])

    def test_token_is_enforced_over_http(self):
        with self.assertRaises(urllib.error.HTTPError) as caught:
            self.request("POST", "/v1/account/check", {"credential": "c"}, token=None)
        self.assertEqual(caught.exception.code, 401)
        payload = json.loads(caught.exception.read().decode("utf-8"))
        self.assertEqual(payload["code"], "UNAUTHORIZED")


if __name__ == "__main__":
    unittest.main()
