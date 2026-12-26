import hashlib
import json
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from adapter_baidu import server
from adapter_baidu.manifest import MANIFEST

TOKEN = "secret"


class FakeService:
    """Records every call; async handles transition from running to done."""

    def __init__(self):
        self.calls = []
        self.upload = {"state": "running", "bytes_done": 1, "bytes_total": 4, "error": None}
        self.download = {"state": "running", "bytes_done": 2, "bytes_total": 8, "error": None}
        self.message = None

    def _record(self, name, *args):
        self.calls.append((name,) + args)
        return name

    # structured reads
    def account_check(self, credential):
        self._record("account_check", credential)
        return {"name": "main", "user_id": "1", "quota_total": 10, "quota_used": 2}

    def account_quota(self, credential):
        self._record("account_quota", credential)
        return {"total": 10, "used": 2}

    def probe(self, credential, share_url, pwd):
        self._record("probe", credential, share_url, pwd)
        if self.message:
            raise RuntimeError(self.message)
        return [
            {"remote_key": "1", "path": "/Show/e01.mkv", "name": "e01.mkv", "size": 10, "is_dir": False}
        ]

    def transfer(self, credential, share_url, pwd, remote_keys, target_dir, filters, rename):
        self._record("transfer", credential, share_url, pwd, remote_keys, target_dir, filters, rename)
        return {
            "saved": [{"remote_key": remote_keys[0], "path": f"{target_dir}/Show/e01.mkv"}],
            "skipped": [{"remote_key": "9", "reason": "filtered"}],
        }

    def search(self, credential, keyword, directory, recursion, page, num, order, desc):
        self._record("search", credential, keyword, directory, recursion, page, num, order, desc)
        return {"entries": [], "total": 0}

    def file_info(self, credential, fs_ids):
        self._record("file_info", credential, fs_ids)
        return {"entries": []}

    def recycle_list(self, credential, page, num, order, desc):
        self._record("recycle_list", credential, page, num, order, desc)
        return {"entries": [{"remote_key": "9", "name": "gone.pdf"}], "total": 1}

    def recycle_restore(self, credential, fs_ids):
        self._record("recycle_restore", credential, fs_ids)
        return {}

    def recycle_delete(self, credential, fs_ids):
        self._record("recycle_delete", credential, fs_ids)
        return {}

    def recycle_clear(self, credential):
        self._record("recycle_clear", credential)
        return {}

    def revision_list(self, credential, path, fs_id, page, num):
        self._record("revision_list", credential, path, fs_id, page, num)
        return {"entries": [], "total": 0}

    def revision_revert(self, credential, fs_id, revision, path):
        self._record("revision_revert", credential, fs_id, revision, path)
        return {}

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

    # 2026-10-31：旧的 recycle_* 桩（只为断言「未声明」而存在）已被真实的
    # list/restore/delete/clear 取代，见上方 query 方法组。

    def share_create(self, credential, paths, period_days, password, **flags):
        self._record("share_create", credential, paths, period_days, password, flags)
        return {
            "share_url": "https://pan.baidu.com/s/x",
            "share_id": "1",
            "password": password,
            "is_knowledge": bool(flags.get("knowledge")),
            "auto_transfer": bool(flags.get("auto_transfer")),
        }

    def native_subscription_status(self, credential, share_urls):
        self._record("native_subscription_status", credential, share_urls)
        return {
            "items": [
                {
                    "share_url": url,
                    "uk": "u",
                    "share_id": "9",
                    "title": "t",
                    "status": 0,
                    "subscribed": True,
                    "subscribed_at": 1_700_000_000_000,
                    "updated_at": 1_700_000_100_000,
                    "notice_type": 0,
                }
                for url in share_urls
            ],
            "skipped": [{"share_url": "/bad", "reason": "no surl"}],
        }

    def native_subscription_set(self, credential, share_urls, action):
        self._record("native_subscription_set", credential, share_urls, action)
        return {"items": [{"share_url": share_urls[0], "subscribed": action == "add", "status": 0 if action == "add" else -1}], "skipped": []}

    def share_auto_transfer(self, credential, share_url, enabled):
        self._record("share_auto_transfer", credential, share_url, enabled)
        return {"auto_transfer": bool(enabled)}

    def share_list(self, credential):
        self._record("share_list", credential)
        return [{"share_url": "https://pan.baidu.com/s/x", "share_id": "1"}]

    def share_cancel(self, credential, share_ids):
        self._record("share_cancel", credential, share_ids)

    # async handles
    def submit_upload(self, credential, local_path, target_path):
        self._record("submit_upload", credential, local_path, target_path)
        return "up-1"

    def upload_status(self, handle):
        self._record("upload_status", handle)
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
        self.assertEqual(body["provider"], "baidu")
        for capability in MANIFEST["capabilities"]:
            self.assertIn(capability, body["capabilities"])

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
        self.assertEqual(body["quota_used"], 2)

        status, body = self.call("POST", "/v1/account/quota", {"credential": "c"})
        self.assertEqual((status, body["total"], body["used"]), (200, 10, 2))

    def test_probe_returns_remote_key_items(self):
        status, body = self.call(
            "POST", "/v1/share/probe", {"credential": "c", "share_url": "u", "pwd": "p"}
        )
        self.assertEqual(status, 200)
        self.assertEqual(body["items"][0]["remote_key"], "1")
        self.assertEqual(body["items"][0]["path"], "/Show/e01.mkv")

    def test_transfer_returns_saved_and_skipped(self):
        status, body = self.call(
            "POST",
            "/v1/share/transfer",
            {
                "credential": "c",
                "share_url": "u",
                "remote_keys": ["1"],
                "target_dir": "/dst",
                "filters": {"regex_pattern": "e0"},
                "rename": {"pattern": "e", "replace": "E"},
            },
        )
        self.assertEqual(status, 200)
        self.assertEqual(body["saved"][0]["path"], "/dst/Show/e01.mkv")
        self.assertEqual(body["skipped"], [{"remote_key": "9", "reason": "filtered"}])
        call = self.service.calls[-1]
        self.assertEqual(call[4], ["1"])
        self.assertEqual(call[5], "/dst")

    def test_own_mkdir_rename_copy(self):
        payloads = [
            ("/v1/own/mkdir", {"credential": "c", "path": "/a/b"}),
            ("/v1/own/rename", {"credential": "c", "from": "/a", "to": "/b"}),
            ("/v1/own/copy", {"credential": "c", "from": "/a", "to": "/b"}),
        ]
        for path, payload in payloads:
            with self.subTest(path=path):
                status, body = self.call("POST", path, payload)
                self.assertEqual(status, 200)
                self.assertTrue(body["ok"])
        self.assertIn(("mkdir", "c", "/a/b"), self.service.calls)

    def test_remove_and_recycle_are_served(self):
        status, body = self.call("POST", "/v1/own/remove", {"credential": "c", "paths": ["/a"]})
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])
        self.assertIn(("remove", "c", ["/a"]), self.service.calls)

        # 2026-10-31：回收站端点已逆出来并落地（list/restore/delete/clear）。
        # 它们仍可能回答 errno 132，但那由 SECURITY_VERIFICATION 表达，不影响声明。
        status, body = self.call("POST", "/v1/own/recycle/list", {"credential": "c"})
        self.assertEqual(status, 200)
        self.assertEqual(len(body["entries"]), 1)
        self.assertIn("own.recycle", MANIFEST["capabilities"])

    def test_search_round_trip(self):
        status, body = self.call("POST", "/v1/own/search", {"credential": "c", "keyword": "sample"})
        self.assertEqual(status, 200)
        self.assertEqual(body["total"], 0)
        self.assertIn(("search", "c", "sample", "/", 1, 1, 100, "time", 1), self.service.calls)

    def test_revision_endpoints_require_declared_capability(self):
        status, body = self.call("POST", "/v1/own/revision/list", {"credential": "c", "path": "/a.pdf", "fs_id": 7})
        self.assertEqual(status, 200)
        self.assertIn(("revision_list", "c", "/a.pdf", 7, 1, 20), self.service.calls)

    def test_share_subscription_endpoints(self):
        status, body = self.call(
            "POST",
            "/v1/share/subscribe",
            {"credential": "c", "action": "query", "share_urls": ["https://pan.baidu.com/s/1a"]},
        )
        self.assertEqual(status, 200)
        self.assertTrue(body["items"][0]["subscribed"])
        self.assertEqual(body["skipped"][0]["share_url"], "/bad")
        self.assertEqual(self.service.calls[-1][0], "native_subscription_status")

        status, body = self.call(
            "POST",
            "/v1/share/subscribe",
            {"credential": "c", "action": "cancel", "share_urls": ["https://pan.baidu.com/s/1a"]},
        )
        self.assertEqual(body["items"][0]["subscribed"], False)
        self.assertEqual(self.service.calls[-1][0], "native_subscription_set")
        self.assertEqual(self.service.calls[-1][3], "cancel")

        status, body = self.call(
            "POST",
            "/v1/share/auto-transfer",
            {"credential": "c", "share_url": "https://pan.baidu.com/s/1a", "enabled": True},
        )
        self.assertEqual(body["auto_transfer"], True)
        self.assertEqual(self.service.calls[-1][0], "share_auto_transfer")

    def test_share_subscription_needs_the_declared_capability(self):
        manifest = dict(MANIFEST)
        manifest["capabilities"] = [cap for cap in MANIFEST["capabilities"] if cap != "share.subscribe"]
        status, body = self.call(
            "POST",
            "/v1/share/subscribe",
            {"credential": "c", "share_urls": ["x"]},
            manifest=manifest,
        )
        self.assertEqual(body["code"], "CAPABILITY_UNSUPPORTED")

    def test_share_endpoints(self):
        status, body = self.call(
            "POST",
            "/v1/own/share/create",
            {"credential": "c", "paths": ["/a"], "period_days": 3, "password": "abcd"},
        )
        self.assertEqual(status, 200)
        self.assertEqual(body["share_url"], "https://pan.baidu.com/s/x")
        self.assertEqual(self.service.calls[-1][3], 3)
        # The native flags travel through to the service, and default to off.
        self.assertEqual(
            self.service.calls[-1][5],
            {"knowledge": False, "auto_transfer": False, "view_limit": 0},
        )

        status, body = self.call(
            "POST",
            "/v1/own/share/create",
            {"credential": "c", "paths": ["/a"], "knowledge": True, "auto_transfer": True},
        )
        self.assertEqual(body["is_knowledge"], True)
        self.assertEqual(
            self.service.calls[-1][5],
            {"knowledge": True, "auto_transfer": True, "view_limit": 0},
        )

        status, body = self.call("POST", "/v1/own/share/list", {"credential": "c"})
        self.assertEqual(body["shares"][0]["share_id"], "1")

        self.call("POST", "/v1/own/share/cancel", {"credential": "c", "share_ids": ["1"]})
        self.assertIn(("share_cancel", "c", ["1"]), self.service.calls)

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

    # -- capability gating and errors -----------------------------------
    def test_undeclared_capability_is_rejected(self):
        manifest = dict(MANIFEST)
        manifest["capabilities"] = [
            capability for capability in MANIFEST["capabilities"] if capability != "own.share"
        ]
        status, body = self.call(
            "POST", "/v1/own/share/list", {"credential": "c"}, manifest=manifest
        )
        self.assertEqual(status, 200)
        self.assertEqual(body["code"], "CAPABILITY_UNSUPPORTED")
        self.assertEqual(self.service.calls, [])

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

    def test_mapped_errors_use_authored_messages(self):
        code, message = server.map_exception(
            RuntimeError("error_code: 1, message: 用户未登录或登录失败")
        )
        self.assertEqual(code, "AUTH_EXPIRED")
        self.assertNotIn("error_code", message)
        self.assertIn("登录", message)

    def test_error_codes_are_mapped(self):
        cases = [
            ("cookies 无效，请重新登录", "AUTH_EXPIRED"),
            ("用户未登录或登录失败，请更换账号或重试", "AUTH_EXPIRED"),
            ("账号无效", "AUTH_EXPIRED"),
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

    def test_aggregate_errors_keep_fixed_codes(self):
        class CodedError(RuntimeError):
            code = "CAPABILITY_UNSUPPORTED"

        self.service.probe = lambda *args: (_ for _ in ()).throw(CodedError("nope"))
        status, body = self.call("POST", "/v1/share/probe", {"credential": "c", "share_url": "u"})
        self.assertEqual(body["code"], "CAPABILITY_UNSUPPORTED")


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
        self.assertIn("own.upload", body["capabilities"])
        self.assertIn("own.remove", body["capabilities"])
        self.assertIn("own.recycle", body["capabilities"], "recycle endpoints are implemented")

    def test_token_is_enforced_over_http(self):
        with self.assertRaises(urllib.error.HTTPError) as caught:
            self.request("POST", "/v1/account/check", {"credential": "c"}, token=None)
        self.assertEqual(caught.exception.code, 401)
        payload = json.loads(caught.exception.read().decode("utf-8"))
        self.assertEqual(payload["code"], "UNAUTHORIZED")


class UpstreamDetailTest(unittest.TestCase):
    def test_upstream_error_carries_the_baidu_error_code(self):
        """A generic upstream failure must still name the errno, otherwise a
        failed run only reads「网盘接口返回异常」with nothing to act on."""
        code, message = server.map_exception(RuntimeError("error_code: 2, message: 参数错误"))
        self.assertEqual(code, "UPSTREAM_ERROR")
        self.assertIn("网盘接口返回异常", message)
        self.assertIn("error_code: 2", message)
        self.assertIn("参数错误", message)

    def test_dead_share_link_is_share_invalid_not_upstream(self):
        """errno 140 is a dead link; without this the hub re-runs it forever."""
        code, message = server.map_exception(
            RuntimeError("error_code: 140, message: 啊哦，链接出错了")
        )
        self.assertEqual(code, "SHARE_INVALID")

    def test_upstream_error_never_echoes_a_request_url(self):
        # Raw exception text can carry a signed URL, so only the errno pattern
        # is quoted back to the client.
        _, message = server.map_exception(RuntimeError("GET https://pan.baidu.com/api/x?bduss=SECRET&sign=1 failed"))
        self.assertNotIn("SECRET", message)


if __name__ == "__main__":
    unittest.main()


class NetworkFailureMappingTest(unittest.TestCase):
    """DNS/连接层失败必须与内容和分享错误区分开：它该等几分钟重试，不该报成异常。"""

    def test_errno_minus_9_maps_to_not_found(self):
        code, message = server.map_exception(RuntimeError("error_code: -9, message: "))
        self.assertEqual(code, "NOT_FOUND")

    def test_invalid_bduss_maps_to_auth_expired(self):
        code, _ = server.map_exception(RuntimeError("error_code: -6, message: Invalid Bduss"))
        self.assertEqual(code, "AUTH_EXPIRED")

    def test_dns_failure_maps_to_network_error(self):
        exc = RuntimeError(
            "HTTPSConnectionPool(host='pan.baidu.com', port=443): Max retries exceeded with url: "
            "/share/verify?surl=x (Caused by NameResolutionError(\"Failed to resolve 'pan.baidu.com'\"))"
        )
        code, message = server.map_exception(exc)
        self.assertEqual(code, "NETWORK_ERROR")
        self.assertIn("无法连接网盘服务", message)
        # 不该把带签名/surl 的原始异常回显出去。
        self.assertNotIn("surl", message)

    def test_timeout_maps_to_network_error(self):
        code, _ = server.map_exception(RuntimeError("HTTPSConnectionPool: Read timed out. (read timeout=20)"))
        self.assertEqual(code, "NETWORK_ERROR")


class NetworkMessageAccuracyTest(unittest.TestCase):
    """A TLS failure must not be reported as a DNS failure: on 2026-11-01 the
    log said "DNS 或网络不通" while the real exception was SSLError, and the
    wrong label sends the next person debugging the resolver."""

    def test_ssl_failure_says_tls(self):
        exc = RuntimeError("HTTPSConnectionPool: Max retries exceeded with url: /api/list (Caused by SSLError(...))")
        code, message = server.map_exception(exc)
        self.assertEqual(code, "NETWORK_ERROR")
        self.assertIn("TLS", message)
        self.assertNotIn("DNS", message)

    def test_dns_failure_says_dns(self):
        exc = RuntimeError("Failed to resolve 'pan.baidu.com'")
        code, message = server.map_exception(exc)
        self.assertEqual(code, "NETWORK_ERROR")
        self.assertIn("DNS", message)

    def test_read_timeout_says_timeout(self):
        code, message = server.map_exception(RuntimeError("Read timed out. (read timeout=20)"))
        self.assertEqual(code, "NETWORK_ERROR")
        self.assertIn("超时", message)


class UploadParentDirectoryTest(unittest.TestCase):
    def test_upload_creates_the_missing_parent_directory_first(self):
        order = []
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        local = Path(tmp.name) / "a.bin"
        local.write_bytes(b"x")

        class Client:
            def mkdir(self, credential, path):
                order.append(("mkdir", credential, path))
                return True

        class Uploader:
            def submit(self, credential, local_path, target_path):
                order.append(("submit", credential, target_path))
                return "up-1"

            def shutdown(self):
                pass

        adapter = server.BaiduAdapter(Client(), uploader=Uploader())
        handle = adapter.submit_upload("c", str(local), "/new/sub/a.bin")
        self.assertEqual(handle, "up-1")
        self.assertEqual(
            order,
            [("mkdir", "c", "/new/sub"), ("submit", "c", "/new/sub/a.bin")],
        )

    def test_upload_to_the_root_needs_no_mkdir(self):
        order = []
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        local = Path(tmp.name) / "a.bin"
        local.write_bytes(b"x")

        class Client:
            def mkdir(self, credential, path):
                order.append("mkdir")
                return True

        class Uploader:
            def submit(self, credential, local_path, target_path):
                order.append("submit")
                return "up-1"

            def shutdown(self):
                pass

        server.BaiduAdapter(Client(), uploader=Uploader()).submit_upload(
            "c", str(local), "/a.bin"
        )
        self.assertEqual(order, ["submit"])


class AdapterDelegationTest(unittest.TestCase):
    """The BaiduAdapter wrapper spells out each signature. Passing a new kwarg to
    the service without updating it becomes a TypeError that the server reports as
    a generic UPSTREAM_ERROR -- that is exactly how /files went 502 on 2026-11-01
    after list_own grew a dirs_only argument."""

    def test_list_own_forwards_dirs_only(self):
        seen = {}

        class Client:
            def list_own(self, credential, path, page=1, page_size=100, dirs_only=False):
                seen.update({"path": path, "page": page, "page_size": page_size, "dirs_only": dirs_only})
                return {"entries": [], "total": 0, "page": page, "page_size": page_size, "has_more": False}

        adapter = server.BaiduAdapter(Client())
        adapter.list_own("c", "/我的转存", 2, 100, True)
        self.assertEqual(seen, {"path": "/我的转存", "page": 2, "page_size": 100, "dirs_only": True})
