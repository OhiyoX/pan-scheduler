"""Unit tests for the native Quark client surface.

``QuarkAPI._open`` is the only method that touches the network. Every test
here replaces it with a recorder, so nothing leaves the machine.
"""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock
from urllib.parse import unquote

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from adapter_quark import quark_api as quark_api_module
from adapter_quark.quark_api import QuarkAPI, _PC_BASE, _SHARE_BASE
from adapter_quark.quark_client import AdapterError

SECRET = "SECRETVALUE"


class Recorder:
    """Stands in for ``QuarkAPI._open``: records the call, replays a reply."""

    def __init__(self, reply=None, status=200, body=b"{}"):
        self.reply = reply
        self.status = status
        self.body = body
        self.calls = []

    def __call__(self, method, url, headers, body, timeout):
        self.calls.append(
            {
                "method": method,
                "url": url,
                "headers": headers,
                "body": body,
                "timeout": timeout,
            }
        )
        if callable(self.reply):
            return self.reply(method, url, headers, body, timeout)
        return self.status, self.body

    @property
    def last(self):
        return self.calls[-1]

    def query(self, index=-1):
        url = self.calls[index]["url"]
        _, _, rest = url.partition("?")
        out = {}
        for pair in rest.split("&"):
            if not pair:
                continue
            key, _, value = pair.partition("=")
            out[key] = unquote(value)
        return out

    def json_body(self, index=-1):
        return json.loads(self.calls[index]["body"].decode("utf-8"))


def payload(data=None, **extra):
    body = {"status": 200, "code": 0, "data": data or {}}
    body.update(extra)
    return body


def install(test, recorder):
    api = QuarkAPI(cookies="Cookie: __puus=" + SECRET + "; __kp=1")
    api._open = recorder
    test.addCleanup(setattr, api, "_open", QuarkAPI._open)
    return api


class TransportTest(unittest.TestCase):
    def test_cookie_prefix_is_stripped(self):
        rec = Recorder(body=json.dumps(payload({"nickname": "x"})).encode())
        api = install(self, rec)
        api._request("GET", "member")
        self.assertEqual(rec.last["headers"]["Cookie"], "__puus=" + SECRET + "; __kp=1")

    def test_a_bare_cookie_is_sent_as_is(self):
        rec = Recorder(body=json.dumps(payload()).encode())
        api = QuarkAPI(cookies="__puus=" + SECRET)
        api._open = rec
        api._request("GET", "member")
        self.assertEqual(rec.last["headers"]["Cookie"], "__puus=" + SECRET)

    def test_no_cookie_means_no_cookie_header(self):
        rec = Recorder(body=json.dumps(payload()).encode())
        api = QuarkAPI(cookies="")
        api._open = rec
        api._request("GET", "member")
        self.assertNotIn("Cookie", rec.last["headers"])

    def test_body_code_nonzero_is_an_error_that_hides_upstream_text(self):
        body = {"status": 200, "code": 31001, "message": "not login"}
        rec = Recorder(body=json.dumps(body).encode())
        api = install(self, rec)
        with self.assertRaises(AdapterError) as ctx:
            api._request("GET", "member")
        self.assertEqual(ctx.exception.code, "UPSTREAM_ERROR")
        self.assertNotIn("not login", str(ctx.exception))

    def test_http_401_maps_to_auth_expired(self):
        rec = Recorder(status=401, body=b'{"message":"bad cookie"}')
        api = install(self, rec)
        with self.assertRaises(AdapterError) as ctx:
            api._request("GET", "member")
        self.assertEqual(ctx.exception.code, "AUTH_EXPIRED")

    def test_http_403_on_a_share_endpoint_maps_to_share_invalid(self):
        rec = Recorder(status=403, body=b"{}")
        api = install(self, rec)
        with self.assertRaises(AdapterError) as ctx:
            api._request("GET", "share/sharepage/detail", base=_SHARE_BASE)
        self.assertEqual(ctx.exception.code, "SHARE_INVALID")

    def test_http_429_maps_to_rate_limited(self):
        rec = Recorder(status=429, body=b"{}")
        api = install(self, rec)
        with self.assertRaises(AdapterError) as ctx:
            api._request("GET", "member")
        self.assertEqual(ctx.exception.code, "RATE_LIMITED")

    def test_non_json_body_is_an_upstream_error(self):
        rec = Recorder(body=b"<html>gateway</html>")
        api = install(self, rec)
        with self.assertRaises(AdapterError) as ctx:
            api._request("GET", "member")
        self.assertEqual(ctx.exception.code, "UPSTREAM_ERROR")
        self.assertNotIn("gateway", str(ctx.exception))

    def test_a_transport_failure_is_an_upstream_error(self):
        def boom(*_args):
            raise OSError("timed out")

        api = install(self, boom)
        with self.assertRaises(AdapterError) as ctx:
            api._request("GET", "member")
        self.assertEqual(ctx.exception.code, "UPSTREAM_ERROR")

    def test_a_transport_failure_is_retried_once_for_get(self):
        state = {"n": 0}

        def flaky(*_args):
            state["n"] += 1
            if state["n"] == 1:
                raise OSError("connection reset")
            return 200, json.dumps(payload({})).encode()

        api = install(self, Recorder(reply=flaky))
        api._request("GET", "member")
        self.assertEqual(state["n"], 2)

    def test_a_post_is_never_retried(self):
        state = {"n": 0}

        def flaky(*_args):
            state["n"] += 1
            raise OSError("connection reset")

        api = install(self, Recorder(reply=flaky))
        with self.assertRaises(AdapterError):
            api._request("POST", "file", json_body={})
        self.assertEqual(state["n"], 1)

    def test_a_timeout_is_always_passed(self):
        rec = Recorder(body=json.dumps(payload()).encode())
        api = install(self, rec)
        api._request("GET", "member")
        self.assertIsInstance(rec.last["timeout"], (int, float))
        self.assertGreater(rec.last["timeout"], 0)

    def test_public_params_are_always_sent(self):
        rec = Recorder(body=json.dumps(payload()).encode())
        api = install(self, rec)
        api._request("GET", "member", params={"foo": "bar"})
        query = rec.query()
        self.assertEqual(query["pr"], "ucpro")
        self.assertEqual(query["fr"], "pc")
        self.assertEqual(query["__dt"], "1000")
        self.assertTrue(query["__t"].isdigit())
        self.assertEqual(query["foo"], "bar")

    def test_none_params_are_dropped(self):
        rec = Recorder(body=json.dumps(payload()).encode())
        api = install(self, rec)
        api._request("GET", "member", params={"foo": "bar", "skip": None})
        self.assertNotIn("skip", rec.query())

    def test_base_url_switches_to_the_share_host(self):
        rec = Recorder(body=json.dumps(payload()).encode())
        api = install(self, rec)
        api._request("GET", "share/sharepage/detail", base=_SHARE_BASE)
        self.assertTrue(rec.last["url"].startswith(_SHARE_BASE + "/"))
        api._request("GET", "member")
        self.assertTrue(rec.last["url"].startswith(_PC_BASE + "/"))

    def test_a_json_body_is_encoded_with_its_content_type(self):
        rec = Recorder(body=json.dumps(payload()).encode())
        api = install(self, rec)
        api._request("POST", "share/sharepage/token", json_body={"pwd_id": "abc"})
        self.assertEqual(rec.last["method"], "POST")
        self.assertEqual(rec.last["headers"]["Content-Type"], "application/json")
        self.assertEqual(rec.json_body(), {"pwd_id": "abc"})


class PagingTest(unittest.TestCase):
    def _api(self):
        return install(self, Recorder())

    def test_paged_stops_when_total_is_reached(self):
        pages = {
            1: [{"i": 1}, {"i": 2}, {"i": 3}],
            2: [{"i": 4}, {"i": 5}],
        }
        seen = []

        def fetch(page, size):
            seen.append(page)
            return {"data": {"list": pages.get(page, []), "_total": 5}}

        items = self._api()._paged(fetch, size=3)
        self.assertEqual(len(items), 5)
        self.assertEqual(seen, [1, 2])

    def test_paged_stops_on_an_empty_page(self):
        seen = []

        def fetch(page, size):
            seen.append(page)
            return {"data": {"list": [{"i": page}] if page < 3 else []}}

        items = self._api()._paged(fetch, size=2)
        self.assertEqual(len(items), 2)
        self.assertEqual(seen, [1, 2, 3])

    def test_paged_keeps_going_after_a_short_count(self):
        seen = []

        def fetch(page, size):
            seen.append(page)
            batch = [{"i": page * 2}, {"i": page * 2 + 1}]
            return {
                "data": {"list": batch, "_count": 2, "_total": 12 if page < 6 else 12}
            }

        items = self._api()._paged(fetch, size=10)
        self.assertEqual(seen, [1, 2, 3, 4, 5, 6])
        self.assertEqual(len(items), 12)

    def test_paged_honours_the_key(self):
        def fetch(page, size):
            return {"data": {"records": [{"i": 1}] if page == 1 else [], "_total": 1}}

        items = self._api()._paged(fetch, key="records")
        self.assertEqual(items, [{"i": 1}])

    def test_paged_refuses_a_listing_that_never_ends(self):
        def fetch(page, size):
            return {"data": {"list": [{"i": page}]}}

        with self.assertRaises(AdapterError) as ctx:
            self._api()._paged(fetch, size=1)
        self.assertEqual(ctx.exception.code, "UPSTREAM_ERROR")


if __name__ == "__main__":
    unittest.main()


def reply(obj, status=200):
    return Recorder(status=status, body=json.dumps(obj).encode())


class ReadSurfaceTest(unittest.TestCase):
    def test_storage_info_reads_member_and_flattens_capacity(self):
        rec = reply(
            payload(
                {
                    "nickname": "me",
                    "member_type": "NORMAL",
                    "use_capacity": 1024,
                    "total_capacity": 4096,
                }
            )
        )
        api = install(self, rec)
        out = api.get_storage_info()
        self.assertIn("/member", rec.last["url"])
        self.assertEqual(out["data"]["total"], 4096)
        self.assertEqual(out["data"]["used"], 1024)

    def test_storage_info_treats_an_unlimited_capacity_as_zero(self):
        rec = reply(payload({"use_capacity": 5, "total_capacity": 0}))
        api = install(self, rec)
        out = api.get_storage_info()
        self.assertEqual(out["data"]["total"], 0)
        self.assertEqual(out["data"]["used"], 5)

    def test_list_files_uses_file_sort_and_asks_for_the_total(self):
        rec = reply(payload({"list": [{"fid": "a1"}], "_total": 1}))
        api = install(self, rec)
        out = api.list_files("d1", page=2, size=10, sort_field="file_name", sort_order="desc")
        self.assertIn("/file/sort", rec.last["url"])
        query = rec.query()
        self.assertEqual(query["pdir_fid"], "d1")
        self.assertEqual(query["_page"], "2")
        self.assertEqual(query["_size"], "10")
        self.assertEqual(query["_sort"], "file_name:desc")
        self.assertEqual(query["_fetch_total"], "1")
        self.assertEqual(out["data"]["list"], [{"fid": "a1"}])

    def test_parse_share_url_extracts_the_short_id_and_passcode(self):
        api = QuarkAPI(cookies="__puus=" + SECRET)
        self.assertEqual(
            api.parse_share_url("https://pan.quark.cn/s/abc123?pwd=xyz9"),
            ("abc123", "xyz9"),
        )
        self.assertEqual(
            api.parse_share_url("https://pan.quark.cn/s/abc123"), ("abc123", None)
        )
        self.assertEqual(
            api.parse_share_url("https://pan.quark.cn/s/abc123 提取码：xyz9"),
            ("abc123", "xyz9"),
        )

    def test_parse_share_url_rejects_a_foreign_link(self):
        api = QuarkAPI(cookies="__puus=" + SECRET)
        with self.assertRaises(AdapterError) as ctx:
            api.parse_share_url("https://pan.baidu.com/s/1abc")
        self.assertEqual(ctx.exception.code, "SHARE_INVALID")
        self.assertNotIn("pan.baidu.com", str(ctx.exception))

    def test_my_shares_reads_mypage_detail(self):
        rec = reply(payload({"list": [{"share_id": "s1"}], "_total": 1}))
        api = install(self, rec)
        out = api.get_my_shares(page=1, size=50)
        self.assertIn(_SHARE_BASE, rec.last["url"])
        self.assertIn("/share/mypage/detail", rec.last["url"])
        self.assertEqual(out["data"]["_total"], 1)

    def test_search_sends_the_query(self):
        rec = reply(payload({"list": [{"fid": "a1"}], "_total": 1}))
        api = install(self, rec)
        out = api.search("movie", page=1, size=20)
        self.assertIn("/file/search", rec.last["url"])
        self.assertEqual(rec.query()["q"], "movie")
        self.assertEqual(out["data"]["list"], [{"fid": "a1"}])

    def test_file_info_sends_the_fid(self):
        rec = reply(payload({"fid": "a1", "file_name": "a.mkv"}))
        api = install(self, rec)
        out = api.file_info("a1")
        self.assertIn("/file/info", rec.last["url"])
        self.assertEqual(rec.query()["fid"], "a1")
        self.assertEqual(out["data"]["file_name"], "a.mkv")

def routed(routes):
    """``_open`` replacement answering by URL fragment, in order."""

    def reply(method, url, headers, body, timeout):
        for fragment, obj in routes:
            if fragment in url:
                return 200, json.dumps(obj).encode()
        raise AssertionError(f"unrouted url: {url.split('?')[0]}")

    return reply


class WriteSurfaceTest(unittest.TestCase):
    def test_share_token_posts_pwd_id_on_the_share_host(self):
        rec = reply(payload({"stoken": "st1"}))
        api = install(self, rec)
        self.assertEqual(api.shares.get_share_token("abc123", "xyz9"), "st1")
        self.assertIn(_SHARE_BASE, rec.last["url"])
        self.assertIn("/share/sharepage/token", rec.last["url"])
        self.assertEqual(rec.json_body()["pwd_id"], "abc123")
        self.assertEqual(rec.json_body()["passcode"], "xyz9")

    def test_share_token_without_a_stoken_is_share_invalid(self):
        api = install(self, reply(payload({})))
        with self.assertRaises(AdapterError) as ctx:
            api.shares.get_share_token("abc123")
        self.assertEqual(ctx.exception.code, "SHARE_INVALID")

    def test_save_shared_files_sends_scene_link_then_waits(self):
        rec = Recorder(
            reply=routed(
                [
                    ("/share/sharepage/save", payload({"task_id": "t1"})),
                    ("/task", payload({"status": 2})),
                ]
            )
        )
        api = install(self, rec)
        api._sleep = lambda seconds: None
        api.shares.save_shared_files(
            "abc123", "st1", ["f1"], target_folder_id="d1", pdir_fid="s0"
        )
        body = rec.json_body(0)
        self.assertIn(_SHARE_BASE, rec.calls[0]["url"])
        self.assertIn("/share/sharepage/save", rec.calls[0]["url"])
        self.assertEqual(body["fid_list"], ["f1"])
        self.assertEqual(body["pwd_id"], "abc123")
        self.assertEqual(body["stoken"], "st1")
        self.assertEqual(body["to_pdir_fid"], "d1")
        self.assertEqual(body["pdir_fid"], "s0")
        self.assertEqual(body["scene"], "link")
        self.assertIn("/task", rec.calls[1]["url"])

    def test_save_shared_files_skips_the_wait_when_asked(self):
        rec = Recorder(reply=routed([("/sharepage/save", payload({"task_id": "t1"}))]))
        api = install(self, rec)
        api.shares.save_shared_files("abc123", "st1", ["f1"], wait_for_completion=False)
        self.assertEqual(len(rec.calls), 1)

    def test_wait_task_stops_on_status_2(self):
        api = install(self, Recorder(reply=routed([("/task", payload({"status": 2, "x": 1}))])))
        api._sleep = lambda seconds: None
        self.assertEqual(api.wait_task("t1")["x"], 1)

    def test_wait_task_keeps_polling_while_running(self):
        answers = iter([payload({"status": 1}), payload({"status": 1}), payload({"status": 2})])
        api = install(self, Recorder(reply=lambda *a: (200, json.dumps(next(answers)).encode())))
        api._sleep = lambda seconds: None
        api.wait_task("t1")
        self.assertEqual(api._open.calls[0]["url"].count("retry_index=0"), 1)
        self.assertEqual(api._open.calls[2]["url"].count("retry_index=2"), 1)

    def test_wait_task_raises_on_status_3(self):
        api = install(self, Recorder(reply=routed([("/task", payload({"status": 3}))])))
        api._sleep = lambda seconds: None
        with self.assertRaises(AdapterError) as ctx:
            api.wait_task("t1")
        self.assertEqual(ctx.exception.code, "UPSTREAM_ERROR")

    def test_wait_task_times_out(self):
        api = install(self, Recorder(reply=routed([("/task", payload({"status": 1}))])))
        api._sleep = lambda seconds: None
        with self.assertRaises(AdapterError) as ctx:
            api.wait_task("t1", timeout=0)
        self.assertEqual(ctx.exception.code, "UPSTREAM_ERROR")

    def test_copy_files_uses_the_native_copy_endpoint(self):
        rec = Recorder(
            reply=routed(
                [("/file/copy", payload({"task_id": "t1"})), ("/task", payload({"status": 2}))]
            )
        )
        api = install(self, rec)
        api._sleep = lambda seconds: None
        api.copy_files(["f1"], "dst")
        self.assertIn("/file/copy", rec.calls[0]["url"])
        body = rec.json_body(0)
        self.assertEqual(body["filelist"], ["f1"])
        self.assertEqual(body["to_pdir_fid"], "dst")
        self.assertEqual(body["copy_source"], 1)
        self.assertNotIn("share", rec.calls[0]["url"].split("?")[0])

    def test_delete_share_posts_share_delete(self):
        rec = reply(payload({}))
        api = install(self, rec)
        api.shares.delete_share("s1")
        self.assertIn("/share/delete", rec.last["url"])
        self.assertEqual(rec.json_body()["share_id"], "s1")

    def test_create_share_polls_then_reads_the_password_endpoint(self):
        rec = Recorder(
            reply=routed(
                [
                    ("/share/password", payload({"share_url": "https://pan.quark.cn/s/s1", "passcode": "abcd"})),
                    ("/task", payload({"status": 2, "share_id": "s1"})),
                    ("/clouddrive/share", payload({"task_id": "t1"})),
                ]
            )
        )
        api = install(self, rec)
        api._sleep = lambda seconds: None
        out = api.create_share(["f1"], title="t")
        self.assertEqual(out["passcode"], "abcd")
        paths = [call["url"].split("?")[0] for call in rec.calls]
        self.assertTrue(paths[0].endswith("/clouddrive/share"))
        self.assertIn("/task", paths[1])
        self.assertTrue(paths[2].endswith("/share/password"))

    def test_create_share_sends_expiry_and_passcode_when_asked(self):
        rec = Recorder(
            reply=routed(
                [
                    ("/share/password", payload({})),
                    ("/task", payload({"status": 2, "share_id": "s1"})),
                    ("/clouddrive/share", payload({"task_id": "t1"})),
                ]
            )
        )
        api = install(self, rec)
        api._sleep = lambda seconds: None
        api.create_share(["f1"], expire_days=7, password="abcd")
        body = rec.json_body(0)
        self.assertEqual(body["expired_type"], 2)
        self.assertIsInstance(body["expired_at"], int)
        self.assertEqual(body["passcode"], "abcd")

    def test_create_folder_posts_file(self):
        rec = reply(payload({"fid": "n1"}))
        api = install(self, rec)
        api.create_folder("new", "d1")
        self.assertEqual(rec.last["method"], "POST")
        self.assertTrue(rec.last["url"].split("?")[0].endswith("/clouddrive/file"))
        self.assertEqual(rec.json_body()["pdir_fid"], "d1")
        self.assertEqual(rec.json_body()["file_name"], "new")

    def test_rename_posts_file_rename(self):
        rec = reply(payload({}))
        api = install(self, rec)
        api.rename_file("f1", "b.mkv")
        self.assertIn("/file/rename", rec.last["url"])
        self.assertEqual(rec.json_body(), {"fid": "f1", "file_name": "b.mkv"})

    def test_move_posts_file_move_and_waits_when_async(self):
        rec = Recorder(
            reply=routed(
                [("/file/move", payload({"task_id": "t1", "finish": False})), ("/task", payload({"status": 2}))]
            )
        )
        api = install(self, rec)
        api._sleep = lambda seconds: None
        api.move_files(["f1"], "dst")
        self.assertIn("/file/move", rec.calls[0]["url"])
        body = rec.json_body(0)
        self.assertEqual(body["filelist"], ["f1"])
        self.assertEqual(body["to_pdir_fid"], "dst")
        self.assertIn("/task", rec.calls[1]["url"])

    def test_move_returns_at_once_when_the_task_is_already_finished(self):
        rec = reply(payload({"finish": True}))
        api = install(self, rec)
        api.move_files(["f1"], "dst")
        self.assertEqual(len(rec.calls), 1)

    def test_delete_posts_file_delete(self):
        rec = reply(payload({}))
        api = install(self, rec)
        api.delete_files(["f1", "f2"])
        self.assertIn("/file/delete", rec.last["url"])
        body = rec.json_body()
        self.assertEqual(body["filelist"], ["f1", "f2"])
        self.assertEqual(body["action_type"], 2)


class UploadTest(unittest.TestCase):
    def _api(self, routes, puts=None):
        rec = Recorder(reply=routed(routes))
        api = install(self, rec)
        api._puts = puts if puts is not None else []
        api._put = lambda url, headers, blob: (
            api._puts.append({"url": url, "headers": headers, "blob": blob})
            or "ETAG1"
        )
        return api, rec

    def _file(self, size=32):
        import tempfile

        handle = tempfile.NamedTemporaryFile(delete=False, suffix=".txt")
        handle.write(b"x" * size)
        handle.close()
        self.addCleanup(lambda: __import__("os").unlink(handle.name))
        return handle.name

    def _routes(self, pre_extra=None, finish_extra=None):
        pre = {
            "task_id": "t1",
            "upload_id": "u1",
            "obj_key": "k1",
            "fid": "f1",
            "finish": False,
            "part_info_list": [],
        }
        pre.update(pre_extra or {})
        finish = {"fid": "f1", "size": 32, "finish": True}
        finish.update(finish_extra or {})
        return [
            (
                "/file/upload/getUploadUrls",
                payload(
                    {
                        "headers": {"X-Oss-Date": "D"},
                        "upload_urls": [
                            {
                                "part_number": 1,
                                "upload_url": "https://ul-sz.pds.quark.cn/o?partNumber=1",
                                "signature_info": {"auth_type": "header", "signature": "OSS ak:sig"},
                            }
                        ],
                    }
                ),
            ),
            ("/file/upload/finish", payload(finish)),
            ("/file/upload/pre", payload(pre)),
        ]

    def test_upload_pre_sends_one_part_with_the_file_size(self):
        api, rec = self._api(self._routes())
        api.upload_file(self._file(), "d1")
        pre_call = [c for c in rec.calls if "/file/upload/pre" in c["url"]][0]
        body = json.loads(pre_call["body"])
        self.assertEqual(body["upload_type"], "single_part")
        self.assertEqual(body["pdir_fid"], "d1")
        self.assertEqual(body["size"], 32)
        self.assertTrue(body["sha1"])
        self.assertTrue(body["md5"])
        self.assertTrue(body["format_type"])
        self.assertEqual(
            body["part_info_list"],
            [
                {
                    "content_type": "application/json",
                    "part_number": 1,
                    "part_size": 32,
                }
            ],
        )

    def test_upload_puts_to_the_url_the_server_returned(self):
        api, _rec = self._api(self._routes())
        api.upload_file(self._file(), "d1")
        self.assertEqual(api._puts[0]["url"], "https://ul-sz.pds.quark.cn/o?partNumber=1")
        self.assertEqual(api._puts[0]["headers"]["Authorization"], "OSS ak:sig")
        self.assertEqual(api._puts[0]["headers"]["X-Oss-Date"], "D")
        self.assertNotIn("Content-Type", api._puts[0]["headers"])

    def test_upload_finish_sends_the_etag_and_returns_the_fid(self):
        api, rec = self._api(self._routes())
        result = api.upload_file(self._file(), "d1")
        finish = [c for c in rec.calls if "/file/upload/finish" in c["url"]][0]
        body = json.loads(finish["body"])
        self.assertEqual(body["part_info_list"], [{"part_number": 1, "etag": "ETAG1"}])
        self.assertEqual(body["obj_key"], "k1")
        self.assertEqual(body["task_id"], "t1")
        self.assertEqual(result["fid"], "f1")

    def test_upload_reports_progress(self):
        api, _rec = self._api(self._routes())
        seen = []
        api.upload_file(self._file(), "d1", lambda percent, message=None: seen.append(percent))
        self.assertTrue(seen)
        self.assertEqual(seen[-1], 100)
        self.assertEqual(seen, sorted(seen))

    def test_upload_skips_the_body_when_the_server_already_has_the_file(self):
        api, rec = self._api(self._routes(pre_extra={"finish": True}))
        result = api.upload_file(self._file(), "d1")
        self.assertEqual(result["fid"], "f1")
        self.assertFalse(api._puts)
        self.assertFalse([c for c in rec.calls if "getUploadUrls" in c["url"]])

    def test_upload_refuses_a_file_past_the_single_part_limit(self):
        api, _rec = self._api(self._routes())
        with mock.patch.object(quark_api_module, "UPLOAD_SINGLE_PART_LIMIT", 8):
            with self.assertRaises(AdapterError) as ctx:
                api.upload_file(self._file(64), "d1")
        self.assertEqual(ctx.exception.code, "CAPABILITY_UNSUPPORTED")

    def test_upload_fails_when_the_put_is_rejected(self):
        api, _rec = self._api(self._routes())

        def reject(url, headers, blob):
            raise AdapterError("UPSTREAM_ERROR", "upstream request failed")

        api._put = reject
        with self.assertRaises(AdapterError):
            api.upload_file(self._file(), "d1")


class DownloadTest(unittest.TestCase):
    def _api(self, routes):
        rec = Recorder(reply=routed(routes))
        api = install(self, rec)
        return api, rec

    def _dest(self):
        import tempfile

        folder = tempfile.mkdtemp()
        self.addCleanup(lambda: __import__("shutil").rmtree(folder, True))
        return folder + "/out.bin"

    def test_download_asks_for_the_link_then_streams_it(self):
        api, rec = self._api(
            [
                (
                    "/file/download",
                    payload([{"fid": "f1", "download_url": "https://dl.example/f1"}]),
                )
            ]
        )
        seen = []

        def stream(url, sink, progress=None, chunk_size=8192):
            seen.append(url)
            sink(b"abc")
            if progress:
                progress(3, 3)
            return 3

        api._stream = stream
        dest = self._dest()
        produced = api.download_file("f1", save_path=dest)
        self.assertEqual(produced, dest)
        self.assertIn("/file/download", rec.last["url"])
        self.assertEqual(rec.json_body()["fids"], ["f1"])
        self.assertEqual(seen, ["https://dl.example/f1"])
        with open(dest, "rb") as handle:
            self.assertEqual(handle.read(), b"abc")

    def test_download_reports_bytes_to_the_caller(self):
        api, _rec = self._api(
            [("/file/download", payload([{"fid": "f1", "download_url": "https://dl.example/f1"}]))]
        )
        seen = []

        def stream(url, sink, progress=None, chunk_size=8192):
            sink(b"12345")
            progress(1, 5)
            return 5

        api._stream = stream
        api.download_file("f1", save_path=self._dest(), progress_callback=lambda d, t=None: seen.append((d, t)))
        self.assertEqual(seen, [(1, 5)])

    def test_download_leaves_no_partial_file_behind_on_failure(self):
        import os

        api, _rec = self._api(
            [("/file/download", payload([{"fid": "f1", "download_url": "https://dl.example/f1"}]))]
        )

        def stream(url, sink, progress=None, chunk_size=8192):
            sink(b"partial")
            raise AdapterError("UPSTREAM_ERROR", "upstream request failed")

        api._stream = stream
        dest = self._dest()
        with self.assertRaises(AdapterError):
            api.download_file("f1", save_path=dest)
        self.assertFalse(os.path.exists(dest))

    def test_download_rejects_a_missing_link(self):
        api, _rec = self._api([("/file/download", payload([]))])
        with self.assertRaises(AdapterError) as ctx:
            api.download_file("f1", save_path=self._dest())
        self.assertEqual(ctx.exception.code, "NOT_FOUND")


def update_record(pwd_id, read_status=0):
    return {
        "share_id": "s-" + pwd_id,
        "pwd_id": pwd_id,
        "title": "T " + pwd_id,
        "share_url": "https://pan.quark.cn/s/" + pwd_id,
        "stoken": "st-" + pwd_id,
        "read_status": read_status,
        "file_update_at": 1700000000000,
        "created_at": 1690000000000,
        "size": 42,
        "update_files": [{"fid": "f1"}],
    }


class ExtrasTest(unittest.TestCase):
    def test_subscribe_list_maps_the_record_shape(self):
        api = install(self, reply(
            {"status": 200, "code": 0, "data": {"list": [update_record("a1")], "_total": 1}, "metadata": {"_total": 1}}
        ))
        out = api.subscribe_list()
        self.assertEqual(out["total"], 1)
        self.assertEqual(out["unread"], 1)
        item = out["items"][0]
        self.assertEqual(item["pwd_id"], "a1")
        self.assertEqual(item["share_url"], "https://pan.quark.cn/s/a1")
        self.assertEqual(item["stoken"], "st-a1")
        self.assertTrue(item["has_update"])
        self.assertEqual(item["file_update_at"], 1700000000000)

    def test_subscribe_list_uses_metadata_detail_unread_count(self):
        api = install(self, reply(
            {"status": 200, "code": 0, "data": {"list": [update_record("a1", 1)], "_total": 1},
             "metadata": {"_total": 1, "detail_unread_count": 7}}
        ))
        out = api.subscribe_list()
        self.assertEqual(out["unread"], 7)

    def test_subscribe_list_falls_back_to_update_score_for_updated_at(self):
        record = update_record("a1")
        record.pop("file_update_at", None)
        record["update_score"] = 1700000000123
        api = install(self, reply(
            {"status": 200, "code": 0, "data": {"list": [record], "_total": 1},
             "metadata": {"_total": 1}}
        ))
        out = api.subscribe_list()
        self.assertEqual(out["items"][0]["file_update_at"], 1700000000123)

    def test_subscribe_list_treats_a_read_record_as_no_update(self):
        api = install(self, reply(
            {"status": 200, "code": 0, "data": {"list": [update_record("a1", 1)], "_total": 1}, "metadata": {"_total": 1}}
        ))
        out = api.subscribe_list()
        self.assertFalse(out["items"][0]["has_update"])
        self.assertEqual(out["unread"], 0)

    def test_subscribe_list_pages_to_total(self):
        pages = {
            1: {"list": [update_record("a1"), update_record("a2")], "_total": 3},
            2: {"list": [update_record("a3")], "_total": 3},
        }
        calls = []

        def responder(*_args):
            page = len(calls) + 1
            calls.append(page)
            return 200, json.dumps({"status": 200, "code": 0, "data": pages.get(page, {"list": [], "_total": 3})}).encode()

        api = install(self, Recorder(reply=responder))
        out = api.subscribe_list(size=2)
        self.assertEqual(len(out["items"]), 3)
        self.assertEqual(len(calls), 2)

    def test_subscribe_list_asks_for_unread_only(self):
        rec = reply({"status": 200, "code": 0, "data": {"list": [update_record("a1")], "_total": 1}})
        api = install(self, rec)
        api.subscribe_list(unread_only=True)
        self.assertEqual(rec.json_body()["share_read_statues"], [0])

    def test_subscribe_list_asks_for_all_when_not_unread_only(self):
        rec = reply({"status": 200, "code": 0, "data": {"list": [], "_total": 0}})
        api = install(self, rec)
        api.subscribe_list()
        self.assertEqual(rec.json_body()["share_read_statues"], [0, 1])

    def test_subscribe_status_finds_a_listed_share(self):
        api = install(self, reply(
            {"status": 200, "code": 0, "data": {"list": [update_record("a1")], "_total": 1}, "metadata": {"_total": 1}}
        ))
        self.assertTrue(api.subscribe_status("https://pan.quark.cn/s/a1")["subscribed"])

    def test_subscribe_status_is_false_for_an_unknown_share(self):
        api = install(self, reply({"status": 200, "code": 0, "data": {"list": [], "_total": 0}}))
        self.assertFalse(api.subscribe_status("https://pan.quark.cn/s/zzz")["subscribed"])

    def test_recycle_list_returns_records(self):
        rec = reply({"status": 200, "code": 0, "data": {"list": [{"record_id": "r1", "file_name": "x"}], "_total": 1}})
        api = install(self, rec)
        out = api.recycle_list()
        self.assertIn("/file/recycle/list", rec.last["url"])
        self.assertEqual(out["items"][0]["record_id"], "r1")
        self.assertEqual(out["total"], 1)

    def test_recycle_restore_posts_the_record_ids(self):
        rec = reply({"status": 200, "code": 0, "data": {}})
        api = install(self, rec)
        api.recycle_restore(["r1", "r2"])
        self.assertIn("/file/recycle/recover", rec.last["url"])
        body = rec.json_body()
        self.assertEqual(body["record_ids"], ["r1", "r2"])
        # Without select_mode the endpoint answers 14001 "select_mode should not be null".
        self.assertEqual(body["select_mode"], 1)

    def test_recycle_purge_posts_the_record_ids(self):
        rec = reply({"status": 200, "code": 0, "data": {}})
        api = install(self, rec)
        api.recycle_purge(["r1"])
        self.assertIn("/file/recycle/remove", rec.last["url"])
        body = rec.json_body()
        self.assertEqual(body["record_ids"], ["r1"])
        self.assertEqual(body["select_mode"], 1)

    def test_revision_list_sends_the_fid(self):
        rec = reply({"status": 200, "code": 0, "data": {"list": [{"revision_id": "v1"}], "_total": 1}})
        api = install(self, rec)
        out = api.revision_list("f1")
        self.assertIn("/file/revision/list", rec.last["url"])
        self.assertEqual(rec.query()["fid"], "f1")
        self.assertEqual(out["items"][0]["revision_id"], "v1")

    def test_revision_revert_posts_the_revision(self):
        rec = reply({"status": 200, "code": 0, "data": {}})
        api = install(self, rec)
        api.revision_revert("f1", "v1")
        self.assertIn("/file/revision/revert", rec.last["url"])
        body = rec.json_body()
        self.assertEqual(body["fid"], "f1")
        self.assertEqual(body["revision_id"], "v1")


class CookieRefreshTest(unittest.TestCase):
    def test_refresh_replaces_the_stale_puus_and_keeps_the_rest(self):
        api = QuarkAPI(cookies="__puus=OLD; __kp=1; __uid=7")
        api._flush = lambda: ["__puus=NEW; Path=/; HttpOnly", "__puus=NEW2; Path=/"]
        api.refresh_cookies()
        self.assertIn("__puus=NEW2", api.cookies)
        self.assertNotIn("OLD", api.cookies)
        self.assertIn("__kp=1", api.cookies)
        self.assertIn("__uid=7", api.cookies)

    def test_refresh_appends_a_pair_the_cookie_lacks(self):
        api = QuarkAPI(cookies="__kp=1")
        api._flush = lambda: ["__puus=NEW; Path=/"]
        api.refresh_cookies()
        self.assertIn("__puus=NEW", api.cookies)
        self.assertIn("__kp=1", api.cookies)

    def test_the_download_request_carries_the_cookie_and_no_content_type(self):
        api = QuarkAPI(cookies="__puus=NEW; __kp=1")
        headers = api._stream_headers()
        self.assertEqual(headers["Cookie"], "__puus=NEW; __kp=1")
        self.assertNotIn("Content-Type", headers)

    def test_the_download_request_omits_an_empty_cookie(self):
        api = QuarkAPI(cookies="")
        self.assertNotIn("Cookie", api._stream_headers())

    def test_refresh_keeps_the_cookie_when_the_call_fails(self):
        api = QuarkAPI(cookies="__puus=OLD; __kp=1")

        def boom():
            raise AdapterError("UPSTREAM_ERROR", "upstream request failed")

        api._flush = boom
        self.assertEqual(api.refresh_cookies(), "__puus=OLD; __kp=1")

    def test_download_refreshes_the_cookie_and_retries_after_a_403(self):
        import urllib.error

        api, rec = DownloadTest._api(
            self,
            [("/file/download", payload([{"fid": "f1", "download_url": "https://dl.example/f1"}]))],
        )
        attempts = []

        def stream(url, sink, progress=None, chunk_size=8192):
            attempts.append(url)
            if len(attempts) == 1:
                raise urllib.error.HTTPError(url, 403, "Forbidden", {}, None)
            sink(b"ok")
            return 2

        refreshed = []
        api._stream = stream
        api._flush = lambda: refreshed.append(True) or ["__puus=NEW; Path=/"]
        dest = tempfile.mktemp()
        self.addCleanup(lambda: os.path.exists(dest) and os.unlink(dest))
        produced = api.download_file("f1", save_path=dest)
        self.assertEqual(produced, dest)
        self.assertEqual(len(refreshed), 1)
        self.assertEqual(len(attempts), 2)
        self.assertEqual(len([c for c in rec.calls if "/file/download" in c["url"]]), 2)
        with open(dest, "rb") as handle:
            self.assertEqual(handle.read(), b"ok")

    def test_download_gives_up_after_one_refresh(self):
        import urllib.error

        api, _rec = DownloadTest._api(
            self,
            [("/file/download", payload([{"fid": "f1", "download_url": "https://dl.example/f1"}]))],
        )

        def stream(url, sink, progress=None, chunk_size=8192):
            raise urllib.error.HTTPError(url, 403, "Forbidden", {}, None)

        refreshed = []
        api._stream = stream
        api._flush = lambda: refreshed.append(True) or ["__puus=NEW; Path=/"]
        dest = tempfile.mktemp()
        with self.assertRaises(urllib.error.HTTPError):
            api.download_file("f1", save_path=dest)
        self.assertEqual(len(refreshed), 1)
        self.assertFalse(os.path.exists(dest))


class ReviewFixTest(unittest.TestCase):
    def test_subscribe_list_keeps_paging_short_pages_without_a_total(self):
        pages = {
            1: [update_record("a1"), update_record("a2")],
            2: [update_record("a3"), update_record("a4")],
            3: [update_record("a5")],
            4: [],
        }
        calls = []

        def responder(*_args):
            number = len(calls) + 1
            calls.append(number)
            return 200, json.dumps({
                "status": 200, "code": 0, "data": {"list": pages[number]},
            }).encode()

        api = install(self, Recorder(reply=responder))
        out = api.subscribe_list(size=50)
        self.assertEqual(len(out["items"]), 5)
        self.assertEqual(calls, [1, 2, 3, 4])

    def test_subscribe_list_keeps_paging_while_the_total_says_more(self):
        pages = {
            1: [update_record("a1"), update_record("a2"), update_record("a3"), update_record("a4"), update_record("a5")],
            2: [update_record("a6"), update_record("a7"), update_record("a8"), update_record("a9"), update_record("a10")],
            3: [update_record("a11"), update_record("a12"), update_record("a13"), update_record("a14")],
        }
        calls = []

        def responder(*_args):
            number = len(calls) + 1
            calls.append(number)
            entry = {
                "status": 200,
                "code": 0,
                "data": {"list": pages.get(number, [])},
                "metadata": {"_total": 14},
            }
            return 200, json.dumps(entry).encode()

        api = install(self, Recorder(reply=responder))
        out = api.subscribe_list(size=50)
        self.assertEqual(len(out["items"]), 14)
        self.assertEqual(calls, [1, 2, 3])

    def test_a_body_status_of_429_is_rate_limited(self):
        api = install(self, reply({"status": 429, "code": 41004, "message": ""}))
        with self.assertRaises(AdapterError) as ctx:
            api._request("GET", "member")
        self.assertEqual(ctx.exception.code, "RATE_LIMITED")

    def test_a_body_status_of_401_is_auth_expired(self):
        api = install(self, reply({"status": 401, "code": 31001, "message": ""}))
        with self.assertRaises(AdapterError) as ctx:
            api._request("GET", "member")
        self.assertEqual(ctx.exception.code, "AUTH_EXPIRED")

    def test_a_body_code_of_200_is_not_success(self):
        # Quark says 0 for success; a 200 in `code` is a bogus reply.
        api = install(self, reply({"status": 200, "code": 200, "data": {}}))
        with self.assertRaises(AdapterError) as ctx:
            api._request("GET", "member")
        self.assertEqual(ctx.exception.code, "UPSTREAM_ERROR")
