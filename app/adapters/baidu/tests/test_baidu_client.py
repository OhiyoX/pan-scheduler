import importlib
import json
import posixpath
import sys
import types
import unittest
import unittest.mock
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from adapter_baidu import baidu_client
from adapter_baidu.baidu_client import BaiduService, parse_cookies, shorturl_of


class BaiduClientTest(unittest.TestCase):
    def test_import_is_lazy(self):
        importlib.reload(baidu_client)
        self.assertNotIn("baidupcs_py", sys.modules)
        baidu_client.BaiduService()
        self.assertNotIn("baidupcs_py", sys.modules)

    def test_parse_cookies(self):
        cookies = parse_cookies("BDUSS=abc==; STOKEN=def; malformed")
        self.assertEqual(cookies, {"BDUSS": "abc==", "STOKEN": "def"})

    def test_account_check_uses_uinfo_and_quota(self):
        calls = self._web_recorder([
            {"errno": 0, "uk": 1000000001, "baidu_name": "demo-user", "netdisk_name": "主号"},
            {"errno": 0, "total": 100, "used": 40},
        ])
        info = BaiduService().account_check("BDUSS=x")
        self.assertEqual(
            info, {"name": "主号", "user_id": "1000000001", "quota_total": 100, "quota_used": 40}
        )
        self.assertEqual([call["path"] for call in calls], ["/rest/2.0/xpan/nas", "/api/quota"])
        self.assertEqual(calls[0]["params"]["method"], "uinfo")

    def test_account_check_falls_back_to_the_passport_name(self):
        self._web_recorder([
            {"errno": 0, "uk": 7, "baidu_name": "demo-user", "netdisk_name": ""},
            {"errno": 0, "total": 10, "used": 4},
        ])
        self.assertEqual(BaiduService().account_check("c")["name"], "demo-user")

    def test_account_quota_reads_the_web_quota(self):
        calls = self._web_recorder([{"errno": 0, "total": 100, "used": 40}])
        self.assertEqual(BaiduService().account_quota("c"), {"total": 100, "used": 40})
        self.assertEqual(calls[0]["path"], "/api/quota")

    def test_mkdir_posts_a_commit_per_missing_level(self):
        # mkdir lists the parent first: /api/create on an existing name does not
        # fail, it silently creates <name>_YYYYMMDD_HHmmss (measured 2026-11-01).
        calls = self._web_recorder([
            {"errno": 0, "result": {"bdstoken": "tk"}},
            {"errno": 0, "list": []},                                  # / empty
            {"errno": 0},                                              # create /a
            {"errno": 0, "list": []},                                  # /a still empty
            {"errno": 0},                                              # create /a/b
        ])
        BaiduService().mkdir("c", "/a/b")
        self.assertEqual([call["path"] for call in calls], [
            "/api/gettemplatevariable", "/api/list", "/api/create", "/api/list", "/api/create",
        ])
        self.assertEqual(calls[2]["params"]["path"], "/a")
        self.assertEqual(calls[4]["params"]["path"], "/a/b")
        self.assertEqual(calls[4]["params"]["bdstoken"], "tk")
        self.assertEqual(calls[4]["data"]["isdir"], "1")

    def test_mkdir_creates_nothing_when_the_name_already_exists(self):
        """The bug that filled the drive: a repeat mkdir must be a no-op."""
        calls = self._web_recorder([
            {"errno": 0, "result": {"bdstoken": "tk"}},
            {"errno": 0, "list": [{"server_filename": "a", "isdir": 1, "path": "/a"}]},
            {"errno": 0, "list": [{"server_filename": "b", "isdir": 1, "path": "/a/b"}]},
        ])
        BaiduService().mkdir("c", "/a/b")
        self.assertEqual([call["path"] for call in calls],
                         ["/api/gettemplatevariable", "/api/list", "/api/list"])

    def test_mkdir_treats_baidu_31061_as_benign(self):
        calls = self._web_recorder([
            {"errno": 0, "result": {"bdstoken": "tk"}},
            {"errno": 0, "list": []},
            RuntimeError("error_code: 31061, message: 文件已经存在"),
            {"errno": 0, "list": []},
            {"errno": 0},
        ])
        BaiduService().mkdir("c", "/已存在/子目录")
        creates = [call["params"].get("path") for call in calls if call["path"] == "/api/create"]
        self.assertEqual(creates, ["/已存在", "/已存在/子目录"])

    def test_mkdir_still_raises_for_a_real_failure(self):
        self._web_recorder([
            {"errno": 0, "result": {"bdstoken": "tk"}},
            {"errno": -9},                                             # list: not there
            RuntimeError("error_code: 31299, message: 目录名非法"),
        ])
        with self.assertRaises(RuntimeError):
            BaiduService().mkdir("c", "/x")

    def test_rename_posts_the_filemanager_opera(self):
        calls = self._web_recorder([
            {"errno": 0, "result": {"bdstoken": "tk"}},
            {"errno": 0},
        ])
        BaiduService().rename("c", "/a/old.mkv", "/a/new.mkv")
        self.assertEqual(calls[1]["path"], "/api/filemanager")
        self.assertEqual(calls[1]["params"]["opera"], "rename")
        self.assertEqual(
            json.loads(calls[1]["data"]["filelist"]), [{"path": "/a/old.mkv", "newname": "new.mkv"}]
        )

    def test_rename_across_directories_becomes_a_move(self):
        calls = self._web_recorder([
            {"errno": 0, "result": {"bdstoken": "tk"}},
            {"errno": 0},
        ])
        BaiduService().rename("c", "/a/x.mkv", "/b/x.mkv")
        self.assertEqual(calls[1]["params"]["opera"], "move")
        self.assertEqual(
            json.loads(calls[1]["data"]["filelist"]),
            [{"path": "/a/x.mkv", "dest": "/b", "newname": "x.mkv"}],
        )

    def test_copy_posts_the_filemanager_opera(self):
        calls = self._web_recorder([
            {"errno": 0, "result": {"bdstoken": "tk"}},
            {"errno": 0},
        ])
        BaiduService().copy("c", "/a/x.mkv", "/b/x.mkv")
        self.assertEqual(calls[1]["params"]["opera"], "copy")
        self.assertEqual(
            json.loads(calls[1]["data"]["filelist"]),
            [{"path": "/a/x.mkv", "dest": "/b", "newname": "x.mkv"}],
        )

    def _list_server(self, listings):
        """Serve /api/list from a {dir: [rows]} map, honouring start/limit."""
        calls = []

        def fake(credential, method, path, params=None, data=None, timeout=30, session=None, headers=None):
            params = dict(params or {})
            calls.append({"path": path, "params": params})
            if path == "/api/gettemplatevariable":
                return {"errno": 0, "result": {"bdstoken": "tk"}}
            if path != "/api/list":
                raise AssertionError(f"unexpected call: {path}")
            rows = listings.get(params.get("dir"), [])
            start = int(params.get("start") or 0)
            limit = int(params.get("limit") or 1000)
            return {"errno": 0, "list": rows[start:start + limit], "total": len(rows)}

        self.addCleanup(setattr, baidu_client, "_web_call", baidu_client._web_call)
        self.addCleanup(setattr, baidu_client, "_web_session", baidu_client._web_session)
        baidu_client._web_call = fake
        baidu_client._web_session = lambda credential: {"credential": credential}
        return calls

    def test_list_own_maps_remote_key_and_entry_fields(self):
        self._list_server({"/": [
            {"fs_id": 1, "path": "/a.mkv", "server_filename": "a.mkv", "size": 10, "isdir": 0, "md5": "md5", "server_mtime": 1},
            {"fs_id": 2, "path": "/dir", "server_filename": "dir", "size": 0, "isdir": 1, "server_mtime": 2},
        ]})
        result = BaiduService().list_own("c", "/")
        self.assertEqual(result["total"], 2)
        first = result["entries"][0]
        self.assertEqual(first["remote_key"], "1")
        self.assertEqual(first["name"], "a.mkv")
        self.assertEqual(first["size"], 10)
        self.assertFalse(first["is_dir"])
        self.assertTrue(result["entries"][1]["is_dir"])

    def test_list_own_pages_in_the_adapter_and_reports_the_real_total(self):
        calls = self._list_server({"/": [
            {"fs_id": 1, "path": "/a.mkv", "server_filename": "a.mkv", "size": 10, "isdir": 0},
            {"fs_id": 2, "path": "/dir", "server_filename": "dir", "size": 0, "isdir": 1},
        ]})
        result = BaiduService().list_own("c", "/", page=2, page_size=1)
        self.assertEqual(calls[0]["params"]["dir"], "/")
        self.assertEqual(calls[0]["params"]["start"], "1")
        self.assertEqual(result["total"], 2)
        self.assertEqual(result["page"], 2)
        self.assertEqual(result["page_size"], 1)
        self.assertEqual([entry["name"] for entry in result["entries"]], ["dir"])
        empty = BaiduService().list_own("c", "/", page=3, page_size=1)
        self.assertEqual(empty["entries"], [])
        self.assertEqual(empty["total"], 2)

    def test_entry_maps_the_raw_api_list_fields(self):
        entry = BaiduService._entry({
            "fs_id": 9,
            "path": "/剧集/e01.mkv",
            "server_filename": "e01.mkv",
            "server_mtime": 1_700_000_000,
            "isdir": 0,
            "size": 123,
        })
        self.assertEqual(entry["remote_key"], "9")
        self.assertEqual(entry["name"], "e01.mkv")
        self.assertFalse(entry["is_dir"])
        self.assertEqual(entry["mtime"], 1_700_000_000_000)

    def test_share_list_reads_the_native_share_record(self):
        calls = self._web_recorder([
            {
                "errno": 0,
                "count": 1,
                "list": [
                    {
                        "shareId": 7,
                        "shortlink": "https://pan.baidu.com/s/abc",
                        "shorturl": "abc",
                        "passwd": "1234",
                        "typicalPath": "/TV",
                        "ctime": 1_700_000_000,
                        "expiredType": 1,
                        "expiredTime": 604800,
                    }
                ],
            }
        ])
        shares = BaiduService().share_list("c")
        self.assertEqual(calls[0]["path"], "/share/record")
        self.assertEqual(calls[0]["params"]["channel"], "chunlei")
        self.assertEqual(len(shares), 1)
        self.assertEqual(shares[0]["share_url"], "https://pan.baidu.com/s/abc")
        self.assertEqual(shares[0]["share_id"], "7")
        self.assertEqual(shares[0]["title"], "TV")
        self.assertEqual(shares[0]["path"], "/TV")
        self.assertEqual(shares[0]["password"], "1234")
        self.assertEqual(shares[0]["period_days"], 7)
        self.assertEqual(shares[0]["created_at"], 1_700_000_000_000)

    @staticmethod
    def _share_record(index):
        return {
            "shareId": 1000 + index,
            "shortlink": f"https://pan.baidu.com/s/1x{index}",
            "passwd": "",
            "channel": 0,
            "expiredType": -1,
            "typicalPath": f"/d/{index}",
            "ctime": 1_700_000_000 + index,
        }

    def test_share_list_pages_past_the_fifth_page(self):
        responses = []
        for page in range(6):
            count = 100 if page < 5 else 20
            responses.append({
                "errno": 0,
                "list": [self._share_record(page * 100 + i) for i in range(count)],
            })
        calls = self._web_recorder(responses)
        shares = BaiduService().share_list("c")
        self.assertEqual(len(shares), 520)
        self.assertEqual([call["params"]["page"] for call in calls], ["1", "2", "3", "4", "5", "6"])

    def test_share_list_stops_when_total_is_reached(self):
        calls = self._web_recorder([
            {
                "errno": 0,
                "total": 100,
                "list": [self._share_record(i) for i in range(100)],
            }
        ])
        shares = BaiduService().share_list("c")
        self.assertEqual(len(shares), 100)
        self.assertEqual(len(calls), 1)

    def test_share_list_stops_on_a_short_page_without_a_total(self):
        calls = self._web_recorder([
            {"errno": 0, "list": [self._share_record(i) for i in range(3)]}
        ])
        shares = BaiduService().share_list("c")
        self.assertEqual(len(shares), 3)
        self.assertEqual(len(calls), 1)

    def test_share_list_has_a_hard_page_limit(self):
        responses = [
            {"errno": 0, "list": [self._share_record(page * 100 + i) for i in range(100)]}
            for page in range(3)
        ]
        calls = self._web_recorder(responses)
        with unittest.mock.patch.object(baidu_client, "MAX_SHARE_LIST_PAGES", 2):
            shares = BaiduService().share_list("c")
        self.assertEqual(len(calls), 2)
        self.assertEqual(len(shares), 200)

    def test_share_list_recovers_the_extract_code_of_a_pwd_share(self):
        calls = self._web_recorder([
            {"errno": 0, "list": [
                {"shareId": 7, "shortlink": "https://pan.baidu.com/s/1x", "passwd": "",
                 "channel": 4, "expiredType": 1, "expiredTime": 86400, "typicalPath": "/a.psd"},
                {"shareId": 8, "shortlink": "https://pan.baidu.com/s/1y", "passwd": "", "channel": 0},
            ]},
            {"errno": 0, "pwd": "p9k2"},
        ])
        shares = BaiduService().share_list("c")
        self.assertEqual(shares[0]["password"], "p9k2")
        self.assertEqual(shares[1]["password"], "", "a public share is not asked for a code")
        # Only the pwd-channel share costs a second call, signed as the web client does.
        self.assertEqual([call["path"] for call in calls], ["/share/record", "/share/surlinfoinrecord"])
        self.assertEqual(calls[1]["params"]["shareid"], "7")
        self.assertEqual(len(calls[1]["params"]["sign"]), 32)

    def test_a_missing_extract_code_does_not_break_the_list(self):
        calls = self._web_recorder([
            {"errno": 0, "list": [{"shareId": 9, "shortlink": "https://pan.baidu.com/s/1z",
                                   "channel": 4, "expiredType": -1}]},
            {"errno": 2, "show_msg": "参数错误"},
        ])
        shares = BaiduService().share_list("c")
        self.assertEqual(shares[0]["password"], "")
        self.assertEqual(len(calls), 2)

    def test_share_list_treats_a_negative_expired_type_as_permanent(self):
        calls = self._web_recorder([
            {"errno": 0, "list": [{"shareId": 8, "shortlink": "https://pan.baidu.com/s/1x",
                                    "expiredType": -1, "expiredTime": 0, "typicalPath": "分享已过期"}]}
        ])
        shares = BaiduService().share_list("c")
        self.assertEqual(calls[0]["path"], "/share/record")
        self.assertIsNone(shares[0]["period_days"])
        self.assertEqual(shares[0]["path"], "")
        self.assertEqual(shares[0]["title"], "")

    def test_share_cancel_puts_the_ids_in_the_body_and_the_token_in_the_query(self):
        calls = self._web_recorder([
            {"errno": 0, "result": {"bdstoken": "tk"}},
            {"errno": 0},
        ])
        BaiduService().share_cancel("c", ["9", 10])
        self.assertEqual(calls[1]["path"], "/share/cancel")
        self.assertEqual(calls[1]["params"]["bdstoken"], "tk")
        self.assertEqual(json.loads(calls[1]["data"]["shareid_list"]), ["9", "10"])

    def test_share_cancel_rejects_an_empty_list(self):
        with self.assertRaises(ValueError):
            BaiduService().share_cancel("c", [])

    def test_entry_normalises_seconds_and_milliseconds_to_epoch_ms(self):
        # Baidu reports `mtime` in seconds; the hub stores milliseconds.
        seconds = BaiduService._entry(
            SimpleNamespace(fs_id=1, path="/a.mkv", size=1, is_dir=False, md5=None, mtime=1_700_000_000)
        )
        self.assertEqual(seconds["mtime"], 1_700_000_000_000)
        self.assertEqual(seconds["updated_at"], 1_700_000_000_000)

        millis = BaiduService._entry(
            SimpleNamespace(fs_id=2, path="/b.mkv", size=1, is_dir=False, md5=None, mtime=1_700_000_000_123)
        )
        self.assertEqual(millis["mtime"], 1_700_000_000_123, "a millisecond value is not multiplied")
        self.assertEqual(millis["updated_at"], 1_700_000_000_123)

        missing = BaiduService._entry(
            SimpleNamespace(fs_id=3, path="/c.mkv", size=1, is_dir=False, md5=None, mtime=None)
        )
        self.assertIsNone(missing["mtime"])
        self.assertIsNone(missing["updated_at"])

    def test_meta_own_reads_parent_listing(self):
        self._list_server({
            "/dir": [{"fs_id": 3, "path": "/dir/b.mkv", "server_filename": "b.mkv", "size": 20, "isdir": 0}],
            "/": [],
        })
        entries = BaiduService().meta_own("c", ["/dir/b.mkv", "/missing"])
        self.assertEqual([entry["remote_key"] for entry in entries], ["3"])
        self.assertEqual(entries[0]["path"], "/dir/b.mkv")

    def _share_web(self):
        """Fake the web layer walk of one two-level share (Show/e01,e02)."""
        root_info = {"errno": 0, "uk": 1102542240179, "share_id": 38283739813, "title": "/Show"}
        root_entries = {
            "errno": 0,
            "list": [{"server_filename": "Show", "isdir": "1", "path": "/Show", "fs_id": "10"}],
        }
        dir_entries = {
            "errno": 0,
            "list": [
                {
                    "server_filename": "e01.mkv", "isdir": "0", "path": "/Show/e01.mkv",
                    "fs_id": "11", "size": "10", "md5": "m1", "server_mtime": "1700000000",
                },
                {
                    "server_filename": "e02.mkv", "isdir": "0", "path": "/Show/e02.mkv",
                    "fs_id": "12", "size": "20", "md5": None, "server_mtime": "1700000001",
                },
            ],
        }
        return [
            {"errno": 0},
            root_info,
            root_entries,
            dir_entries,
            {"errno": 0, "result": {"bdstoken": "tk"}},
            {"errno": 0},
            {"errno": 0},
            {"errno": 0, "info": []},
        ]

    def test_probe_flattens_share_tree(self):
        calls = self._web_recorder(self._share_web())
        items = BaiduService().probe("c", "https://pan.baidu.com/s/1abc", "abcd")
        self.assertEqual([item["remote_key"] for item in items], ["11", "12"])
        self.assertEqual(items[0]["path"], "/Show/e01.mkv")
        self.assertEqual(items[0]["name"], "e01.mkv")
        self.assertEqual(items[0]["size"], 10)
        self.assertFalse(items[0]["is_dir"])
        self.assertEqual(items[0]["mtime"], 1_700_000_000_000)
        self.assertEqual([call["path"] for call in calls], ["/share/verify", "/share/list", "/share/list", "/share/list"])
        # Root is listed with root=1, the subdirectory by its real path.
        self.assertEqual(calls[1]["params"]["shorturl"], "abc")
        self.assertEqual(calls[2]["params"]["dir"], "/")
        self.assertEqual(calls[2]["params"]["root"], "1")
        self.assertEqual(calls[2]["params"]["shareid"], "38283739813")
        self.assertEqual(calls[3]["params"]["dir"], "/Show")
        self.assertEqual(calls[3]["params"]["root"], "0")
        self.assertEqual(calls[0]["data"]["pwd"], "abcd")
    def test_probe_rejects_a_pathologically_deep_share(self):
        deep = {"errno": 0, "list": [{"server_filename": "d", "isdir": "1", "path": "/d", "fs_id": "1"}]}
        responses = [{"errno": 0, "uk": 1, "share_id": 2, "title": ""}] + [deep] * 40
        self._web_recorder(responses)
        with self.assertRaises(RuntimeError):
            BaiduService().probe("c", "https://pan.baidu.com/s/1abc")

    def test_share_create_without_a_code_invents_one_instead_of_asking_for_schannel_0(self):
        # Measured 2026-11-01: schannel=0 answers errno 115 「账号异常，禁止分享」 on
        # this account while the same call with a code works, so the adapter must
        # never send a password-less share by accident.
        calls = self._web_recorder([
            {"errno": 0, "result": {"bdstoken": "tk"}},
            {"errno": 0, "link": "https://pan.baidu.com/s/1q", "shareid": 14},
        ])
        with unittest.mock.patch.object(BaiduService, "meta_own", return_value=[{"remote_key": "7"}]):
            result = BaiduService().share_create("c", ["/a.mkv"], 7, None)
        data = calls[1]["data"]
        self.assertEqual(data["schannel"], "4")
        self.assertEqual(len(data["pwd"]), 4)
        self.assertEqual(result["password"], data["pwd"])
        self.assertTrue(all(ch in baidu_client._SHARE_PWD_ALPHABET for ch in data["pwd"]))

    def test_share_create_maps_link_and_id(self):
        calls = self._web_recorder([
            {"errno": 0, "result": {"bdstoken": "tk"}},
            {"errno": 0, "link": "https://pan.baidu.com/s/1abc", "shareid": 9},
        ])
        with unittest.mock.patch.object(BaiduService, "meta_own", return_value=[{"remote_key": "3"}]):
            result = BaiduService().share_create("c", ["/a.mkv"], 7, "abcd")
        self.assertEqual(result["share_url"], "https://pan.baidu.com/s/1abc")
        self.assertEqual(result["share_id"], "9")
        self.assertEqual(result["password"], "abcd")
        data = calls[1]["data"]
        self.assertEqual(json.loads(data["fid_list"]), ["3"])
        self.assertEqual(data["period"], "7")
        self.assertEqual(data["pwd"], "abcd")
        self.assertEqual(data["schannel"], "4")
        self.assertEqual(data["is_knowledge"], "0")

    # -- native subscriptions ------------------------------------------
    def _web_recorder(self, responses):
        """Replace ``_web_call``/``_web_session`` so native paths stay offline."""
        calls = []
        queue = list(responses)

        def fake(credential, method, path, params=None, data=None, timeout=30, session=None, headers=None):
            # Copy: share_resolve mutates `params` between the attempt and its retry.
            calls.append(
                {
                    "method": method,
                    "path": path,
                    "params": dict(params or {}),
                    "data": dict(data or {}),
                    "headers": dict(headers or {}),
                    "session": session,
                }
            )
            if not queue:
                raise AssertionError(f"unexpected call: {method} {path}")
            result = queue.pop(0)
            if isinstance(result, BaseException):
                raise result
            return result

        self.addCleanup(setattr, baidu_client, "_web_call", baidu_client._web_call)
        self.addCleanup(setattr, baidu_client, "_web_session", baidu_client._web_session)
        baidu_client._web_call = fake
        baidu_client._web_session = lambda credential: {"credential": credential}
        return calls

    def test_shorturl_of_strips_the_share_marker(self):
        self.assertEqual(shorturl_of("https://pan.baidu.com/s/1abcdEF?pwd=1234"), "1abcdEF")
        with self.assertRaises(ValueError):
            shorturl_of("https://pan.baidu.com/disk/main")

    def test_share_resolve_maps_owner_and_share_id(self):
        calls = self._web_recorder(
            [
                {"errno": 0, "uk": 3526344449, "share_id": 19602806298, "title": "/a", "expired_type": 0},
            ]
        )
        info = BaiduService().share_resolve("c", "https://pan.baidu.com/s/10w-kx?pwd=4yyv")
        self.assertEqual(info["uk"], "3526344449")
        self.assertEqual(info["share_id"], "19602806298")
        # Baidu's /share/list wants the surl without the leading marker.
        self.assertEqual(calls[0]["params"]["shorturl"], "0w-kx")

    def test_native_subscription_list_flattens_links_and_pages(self):
        def entry(share_id, surl, path, pwd):
            return {
                "share_id": share_id,
                "ctime": 1792851906,
                "last_update_time": 1793150894,
                "has_update": True,
                "auto_transfer": 0,
                "status": 0,
                "share_link_info": {
                    "short_url": surl,
                    "short_link": f"https://pan.baidu.com/s/{surl}",
                    "uk": 1102542240179,
                    "typical_path": path,
                    "expired_type": 1,
                    "status_tips": "分享有效",
                    "sharelink_command": f"链接：https://pan.baidu.com/s/{surl} 提取码：{pwd}",
                },
            }

        calls = self._web_recorder(
            [
                {"errno": 0, "data": {"count": 2, "next_page": 2, "list": [
                    entry(1, "1aaa", "/电视剧资源/幻视任务", "6666"),
                    entry(2, "1bbb", "/电影/x.mkv", "abcd"),
                ]}},
                {"errno": 0, "data": {"count": 1, "next_page": 0, "list": [entry(3, "1ccc", "/旧/有码", "")]}},
            ]
        )
        result = BaiduService().native_subscription_list("c", 0, 2)
        self.assertEqual(result["total"], 3)
        first = result["items"][0]
        self.assertEqual(first["share_url"], "https://pan.baidu.com/s/1aaa")
        self.assertEqual(first["surl"], "1aaa")
        self.assertEqual(first["title"], "幻视任务")
        self.assertEqual(first["pwd"], "6666")
        self.assertEqual(first["uk"], "1102542240179")
        self.assertEqual(first["updated_at"], 1793150894 * 1000)
        self.assertTrue(first["has_update"])
        self.assertFalse(first["auto_transfer"])
        self.assertEqual(result["items"][2]["pwd"], "")
        # The second page is requested with start/num, not a fresh listing.
        self.assertEqual(calls[1]["data"], {"start": "2", "num": "2"})
        self.assertEqual(calls[0]["params"]["method"], "list")

    def test_native_subscription_list_collapses_repeated_links(self):
        def entry(share_id, surl, updated):
            return {
                "share_id": share_id,
                "ctime": 1792851906,
                "last_update_time": updated,
                "has_update": True,
                "auto_transfer": 0,
                "status": 0,
                "share_link_info": {
                    "short_url": surl,
                    "short_link": f"https://pan.baidu.com/s/{surl}",
                    "uk": 7,
                    "typical_path": "/a/b",
                },
            }

        self._web_recorder([
            {"errno": 0, "data": {"count": 3, "next_page": 0, "list": [
                entry(1, "1same", 100),
                entry(1, "1same", 200),
                entry(2, "1other", 300),
            ]}},
        ])
        result = BaiduService().native_subscription_list("c")
        self.assertEqual(result["total"], 2)
        same = result["items"][0]
        self.assertEqual(same["duplicates"], 2)
        self.assertEqual(same["updated_at"], 200 * 1000)
        self.assertEqual(result["items"][1]["duplicates"], 1)

    def test_native_subscription_list_stops_on_an_empty_page(self):
        self._web_recorder([{"errno": 0, "data": {"count": 0, "next_page": 0, "list": []}}])
        result = BaiduService().native_subscription_list("c")
        self.assertEqual(result, {"items": [], "total": 0})

    def test_share_resolve_verifies_the_extract_code_first(self):
        calls = self._web_recorder(
            [
                {"errno": 0},
                {"errno": 0, "uk": 7, "share_id": 11, "title": ""},
            ]
        )
        BaiduService().share_resolve("c", "https://pan.baidu.com/s/1ok", pwd="4yyv")
        self.assertEqual(calls[0]["path"], "/share/verify")
        self.assertEqual(calls[0]["data"]["pwd"], "4yyv")
        self.assertEqual(calls[0]["params"]["surl"], "ok")
        self.assertEqual(calls[1]["path"], "/share/list")
        # One session per batch, so the unlock cookie reaches the listing call.
        self.assertIs(calls[0]["session"], calls[1]["session"])

    def test_native_subscription_status_accepts_pwd_dicts(self):
        calls = self._web_recorder(
            [
                {"errno": 0},
                {"errno": 0, "uk": 7, "share_id": 11, "title": ""},
                {"errno": 0, "data": {"list": [{"share_id": 11, "status": 0}]}},
            ]
        )
        result = BaiduService().native_subscription_status(
            "c", [{"share_url": "https://pan.baidu.com/s/1ok", "pwd": "4yyv"}]
        )
        self.assertTrue(result["items"][0]["subscribed"])
        self.assertEqual([call["path"] for call in calls], ["/share/verify", "/share/list", "/share/subscribe"])

    def test_recycle_list_uses_the_documented_endpoint(self):
        calls = self._web_recorder([{"errno": 0, "total": 0, "list": []}])
        BaiduService().recycle_list("c")
        self.assertEqual(calls[0]["path"], "/api/recycle/list")

    def test_recycle_mutations_do_not_echo_upstream_payloads(self):
        token = {"errno": 0, "result": {"bdstoken": "tk"}}
        calls = self._web_recorder([
            token, {"errno": 0, "request_id": "rid-1"},
            token, {"errno": 0, "request_id": "rid-2"},
            {"errno": 0, "request_id": "rid-3"},
            {"errno": 0, "request_id": "rid-4"},
        ])
        service = BaiduService()
        self.assertEqual(service.recycle_restore("c", ["1"]), {})
        self.assertEqual(service.recycle_delete("c", ["2"]), {})
        self.assertEqual(service.recycle_clear("c"), {})
        self.assertEqual(service.revision_revert("c", 1, 2, "/a"), {})
        self.assertEqual(calls[-1]["path"], "/api/revision/revert")

    def test_share_listing_continues_when_the_server_caps_the_page_size(self):
        def row(index):
            return {"fs_id": index, "path": f"/d/f{index}", "server_filename": f"f{index}", "isdir": "0", "size": "1"}

        first = [row(i) for i in range(100)]
        second = [row(100 + i) for i in range(20)]
        calls = self._web_recorder([
            {"errno": 0, "list": first},
            {"errno": 0, "list": second},
        ])
        entries = BaiduService()._share_dir(
            "c", {"share_id": 1, "uk": 2}, "/d", session=object()
        )
        self.assertEqual(len(entries), 120)
        self.assertEqual([call["params"]["page"] for call in calls], ["1", "2"])

    def test_mkdir_does_not_swallow_a_transient_list_failure(self):
        calls = self._web_recorder([
            {"errno": 0, "result": {"bdstoken": "tk"}},
            RuntimeError("error_code: -62, message: 请求过于频繁"),
        ])
        with self.assertRaises(RuntimeError):
            BaiduService().mkdir("c", "/a")
        self.assertEqual(
            [call["path"] for call in calls],
            ["/api/gettemplatevariable", "/api/list"],
        )

    def test_errno_132_is_security_verification_even_without_a_widget(self):
        class Response:
            def json(self):
                return {"errno": 132, "show_msg": "需要安全校验"}

        class Session:
            def request(self, *args, **kwargs):
                return Response()

        with self.assertRaises(baidu_client.SecurityVerification):
            baidu_client._web_call("c", "POST", "/api/filemanager", session=Session())

    def test_share_resolve_retries_with_the_raw_surl(self):
        calls = self._web_recorder(
            [
                RuntimeError("error_code: 140, message: 啊哦，链接出错了"),
                {"errno": 0, "uk": 1, "share_id": 2, "title": ""},
            ]
        )
        info = BaiduService().share_resolve("c", "https://pan.baidu.com/s/1abc")
        self.assertEqual(info["share_id"], "2")
        self.assertEqual([call["params"]["shorturl"] for call in calls], ["abc", "1abc"])

    def test_native_subscription_status_maps_update_time_and_skips_bad_links(self):
        self._web_recorder(
            [
                {"errno": 0, "uk": 7, "share_id": 11, "title": "/a"},
                {"errno": 0, "data": {"list": [{"share_id": 11, "status": 0, "ctime": 1772080018, "last_update_time": 1793340782, "notice_type": 0}]}},
            ]
        )
        result = BaiduService().native_subscription_status(
            "c", ["https://pan.baidu.com/s/1ok", "https://pan.baidu.com/disk/main"]
        )
        item = result["items"][0]
        self.assertTrue(item["subscribed"])
        self.assertEqual(item["status"], 0)
        self.assertEqual(item["subscribed_at"], 1772080018 * 1000)
        self.assertEqual(item["updated_at"], 1793340782 * 1000)
        self.assertEqual(len(result["skipped"]), 1)
        self.assertEqual(result["skipped"][0]["share_url"], "https://pan.baidu.com/disk/main")

    def test_native_subscription_status_reports_unsubscribed_links(self):
        self._web_recorder(
            [
                {"errno": 0, "uk": 7, "share_id": 11, "title": ""},
                {"errno": 0, "data": {"list": [{"share_id": 11, "status": -1, "ctime": 0, "last_update_time": 0}]}},
            ]
        )
        item = BaiduService().native_subscription_status("c", ["https://pan.baidu.com/s/1ok"])["items"][0]
        self.assertFalse(item["subscribed"])
        self.assertIsNone(item["updated_at"])

    def test_native_subscription_set_posts_the_action_method(self):
        calls = self._web_recorder(
            [
                {"errno": 0, "uk": 7, "share_id": 11, "title": ""},
                {"errno": 0, "data": {"list": [{"share_id": 11, "status": 0}]}},
            ]
        )
        result = BaiduService().native_subscription_set("c", ["https://pan.baidu.com/s/1ok"], "add")
        self.assertTrue(result["items"][0]["subscribed"])
        self.assertEqual(calls[1]["params"]["method"], "add")
        self.assertEqual(calls[1]["data"]["list"], '[{"uk": 7, "share_id": 11}]')
        with self.assertRaises(ValueError):
            BaiduService().native_subscription_set("c", ["x"], "delete")

    def test_share_create_knowledge_posts_public_permanent_share(self):
        calls = self._web_recorder([
            {"errno": 0, "result": {"bdstoken": "tk"}},
            {"errno": 0, "link": "https://pan.baidu.com/s/1kn", "shareid": 12},
        ])
        with unittest.mock.patch.object(
            BaiduService, "meta_own", return_value=[{"remote_key": "5"}, {"remote_key": "6"}]
        ):
            result = BaiduService().share_create(
                "c", ["/a", "/b"], 7, "abcd", knowledge=True, auto_transfer=True
            )
        self.assertEqual(result["share_id"], "12")
        self.assertTrue(result["is_knowledge"])
        self.assertTrue(result["auto_transfer"])
        data = calls[1]["data"]
        self.assertEqual(data["is_knowledge"], "1")
        self.assertEqual(data["auto_transfer"], "1")
        self.assertEqual(data["public"], "1")
        self.assertEqual(data["period"], "0")
        self.assertNotIn("pwd", data)
        self.assertEqual(calls[1]["params"]["bdstoken"], "tk")

    def test_share_create_without_flags_still_uses_the_native_call(self):
        calls = self._web_recorder([
            {"errno": 0, "result": {"bdstoken": "tk"}},
            {"errno": 0, "link": "https://pan.baidu.com/s/1p", "shareid": 13},
        ])
        with unittest.mock.patch.object(BaiduService, "meta_own", return_value=[{"remote_key": "4"}]):
            BaiduService().share_create("c", ["/a.mkv"], 7, "abcd", auto_transfer=False)
        data = calls[1]["data"]
        self.assertEqual(data["auto_transfer"], "0")
        self.assertEqual(data["public"], "0")
        self.assertEqual(data["period"], "7")
        self.assertEqual(data["pwd"], "abcd")

    def test_share_auto_transfer_toggles_by_share_id_and_owner(self):
        calls = self._web_recorder(
            [
                {"errno": 0, "uk": 7, "share_id": 11, "title": ""},
                {"errno": 0, "data": {"auto_transfer": 1}},
            ]
        )
        result = BaiduService().share_auto_transfer("c", "https://pan.baidu.com/s/1ok", True)
        self.assertTrue(result["auto_transfer"])
        self.assertEqual(calls[1]["path"], "/share/transfer/switch")
        self.assertEqual(calls[1]["params"]["share_id"], "11")
        self.assertEqual(calls[1]["params"]["share_uk"], "7")
        self.assertEqual(calls[1]["params"]["auto_transfer"], "1")

    def _transfer_service(self):
        """Queue for transfer: verify, share info, bdstoken, walk, copy, listing."""
        verify, info, root_entries, dir_entries = self._share_web()[:4]
        queue = [
            verify,
            info,
            {"errno": 0, "result": {"bdstoken": "tk"}},  # /api/gettemplatevariable
            root_entries,
            dir_entries,
            {"errno": 0, "result": {"bdstoken": "tk"}},  # mkdir resolves its own token
            {"errno": -9},                                # list / for mkdir's existence check
            {"errno": 0, "path": "/dst"},                # /api/create?a=commit (parent)
            {"errno": -9},                                # list /dst (not there yet)
            {"errno": 0, "path": "/dst/Show"},           # /api/create?a=commit (leaf)
            {"errno": 0, "total": 0, "list": []},        # /api/list: nothing there yet
            {"errno": 0},  # /share/transfer
            {
                "errno": 0,
                "total": 1,
                "list": [
                    {
                        "server_filename": "e01.mkv", "isdir": 0, "path": "/dst/Show/e01.mkv",
                        "fs_id": "11", "size": "10",
                    },
                    {
                        "server_filename": "e02.mkv", "isdir": 0, "path": "/dst/Show/e02.mkv",
                        "fs_id": "12", "size": "20",
                    },
                ],
            },  # /api/list of the destination directory
        ]
        calls = self._web_recorder(queue)
        return BaiduService(), calls

    @unittest.mock.patch.object(BaiduService, "exists_anywhere", return_value={"found": {}, "unknown": []})
    def test_transfer_returns_saved_paths_for_requested_keys(self, _no_search):
        service, _ = self._transfer_service()
        result = service.transfer(
            "c", "https://pan.baidu.com/s/1abc", "abcd", ["11"], "/dst"
        )
        self.assertEqual(
            result,
            {
                "saved": [{"remote_key": "11", "path": posixpath.join("/dst/Show", "e01.mkv")}],
                "skipped": [],
            },
        )

    @unittest.mock.patch.object(BaiduService, "exists_anywhere", return_value={"found": {}, "unknown": []})
    def test_transfer_skips_files_already_in_the_destination(self, _no_search):
        """A second run finds its files in the target dir and must not call
        /share/transfer at all (Baidu answers errno 4 for the whole batch)."""
        service, calls = self._transfer_service()
        result = service.transfer("c", "https://pan.baidu.com/s/1abc", "abcd", ["11"], "/dst")
        # Same fixture, but the destination listing already contains e01.mkv.
        self.assertEqual(calls[-1]["path"], "/api/list")
        self.assertEqual([item["remote_key"] for item in result["saved"]], ["11"])

    @unittest.mock.patch.object(BaiduService, "exists_anywhere", return_value={"found": {}, "unknown": []})
    def test_transfer_skips_filtered_and_unavailable_keys(self, _no_search):
        service, calls = self._transfer_service()
        result = service.transfer(
            "c",
            "https://pan.baidu.com/s/1abc",
            "abcd",
            ["11", "12", "99"],
            "/dst",
            filters={"exclude_pattern": "e02"},
        )
        self.assertEqual([item["remote_key"] for item in result["saved"]], ["11"])
        self.assertEqual(
            {item["remote_key"]: item["reason"] for item in result["skipped"]},
            {"12": "filtered", "99": "unavailable"},
        )
        filtered = next(item for item in result["skipped"] if item["remote_key"] == "12")
        self.assertEqual(filtered["path"], "/Show/e02.mkv")
        transfers = [call for call in calls if call["path"] == "/share/transfer"]
        self.assertEqual(len(transfers), 1)
        self.assertEqual(json.loads(transfers[0]["data"]["fsidlist"]), [11])
        self.assertEqual(transfers[0]["params"]["pwd"], "abcd")
        self.assertEqual(transfers[0]["params"]["shareid"], "38283739813")
        self.assertEqual(transfers[0]["params"]["from"], "1102542240179")
        self.assertEqual(transfers[0]["data"]["path"], "/dst/Show")
        self.assertEqual(transfers[0]["headers"]["Referer"], "https://pan.baidu.com/s/1abc")

    def test_transfer_all_filtered_skips_without_transferring(self):
        service, calls = self._transfer_service()
        result = service.transfer(
            "c",
            "https://pan.baidu.com/s/1abc",
            "abcd",
            ["11"],
            "/dst",
            filters={"regex_pattern": "^nomatch$"},
        )
        self.assertEqual(result["saved"], [])
        self.assertEqual(
            result["skipped"],
            [{"remote_key": "11", "path": "/Show/e01.mkv", "name": "e01.mkv", "reason": "filtered"}],
        )
        self.assertEqual([call for call in calls if call["path"] == "/share/transfer"], [])


if __name__ == "__main__":
    unittest.main()


class TransferAlreadyTransferredTest(unittest.TestCase):
    """Re-running a subscription that adds nothing must not fail the run.

    ``/share/transfer`` answers errno 4「文件已转存」for a file already in the
    target drive; a batch answers it as soon as *one* member is there, so the
    batch has to be retried file-by-file or the genuinely new member is lost.
    """

    def _service(self):
        service = BaiduService()
        calls = []

        def fake_transfer(credential, identity, remote_dir, fs_ids, session, pwd=None, share_url="", token=None):
            calls.append(list(fs_ids))
            if len(fs_ids) > 1 or fs_ids[0] == 11:
                raise RuntimeError("error_code: 4, message: 文件已转存")
            return {"errno": 0}

        service._share_transfer = fake_transfer
        service._apply_rename = lambda credential, saved, rename: saved
        return service, calls

    def test_single_existing_file_is_tolerated(self):
        service, calls = self._service()
        service._transfer_tolerant("c", {"share_id": 1, "uk": 2}, "/dst", [11], session=None)
        self.assertEqual(calls, [[11]])

    def test_mixed_batch_is_split_so_the_new_file_still_transfers(self):
        service, calls = self._service()
        service._transfer_tolerant("c", {"share_id": 1, "uk": 2}, "/dst", [11, 12], session=None)
        self.assertEqual(calls, [[11, 12], [11], [12]])

    def test_a_directory_batch_is_never_split(self):
        """Splitting a folder transfer would leave an empty renamed shell behind
        (Baidu renames on conflict), so such a batch must fail loudly instead."""
        service, calls = self._service()
        with self.assertRaises(RuntimeError):
            service._transfer_tolerant(
                "c", {"share_id": 1, "uk": 2}, "/dst", [11, 12], session=None, has_dirs=True,
            )
        self.assertEqual(calls, [[11, 12]], "no retry may be issued")

    def test_other_upstream_errors_still_raise(self):
        service, _ = self._service()

        def boom(*args, **kwargs):
            raise RuntimeError("error_code: 105, message: 参数错误")

        service._share_transfer = boom
        with self.assertRaises(RuntimeError):
            service._transfer_tolerant("c", {"share_id": 1, "uk": 2}, "/dst", [11, 12], session=None)


class ListAllPagingTest(unittest.TestCase):
    """``_list_all`` must page like the server does (100 per page), not stop at
    the first short page: transfer's "already saved" lookup reads this listing,
    and truncating it made existing folders look absent -> Baidu renamed the
    re-transfer into ``<name>_YYYYMMDD_HHmmss`` shells (2026-11-01)."""

    def _client(self, pages):
        # A subclass, because BaiduClient is slotted -- attributes cannot be patched
        # onto an instance created with __new__.
        calls = []

        class StubClient(baidu_client.BaiduService):
            def __init__(self):
                pass

            def _list_page(self, credential, path, start, limit):
                calls.append((start, limit))
                index = len(calls) - 1
                return (pages[index] if index < len(pages) else []), None

        return StubClient(), calls

    def test_pages_through_a_full_hundred(self):
        first = [{"server_filename": f"d{i}"} for i in range(100)]
        second = [{"server_filename": f"d{i}"} for i in range(100, 151)]
        client, calls = self._client([first, second])
        entries = client._list_all("c", "/我的转存")
        self.assertEqual(len(entries), 151)
        self.assertEqual([c[0] for c in calls], [0, 100])
        self.assertTrue(all(c[1] == 100 for c in calls))

    def test_single_short_page_is_one_call(self):
        client, calls = self._client([[{"server_filename": "a"}]])
        entries = client._list_all("c", "/x")
        self.assertEqual(len(entries), 1)
        self.assertEqual(len(calls), 1)


class DirectoryTransferTest(unittest.TestCase):
    """A directory entry must be created with mkdir, never handed to
    /share/transfer: Baidu renames a conflicting folder to
    <name>_YYYYMMDD_HHmmss instead of failing, which littered the drive with
    105 empty shells before 2026-11-01."""

    def test_directory_entries_are_made_not_transferred(self):
        transfers = []
        made = []

        class Stub(baidu_client.BaiduService):
            def __init__(self):
                pass

            def share_resolve(self, credential, share_url, pwd, session=None):
                return {"uk": 7, "share_id": 11, "title": "t"}

            def _bdstoken(self, credential, session=None):
                return "tk"

            def _probe_identity(self, credential, identity, session=None):
                return [
                    {"remote_key": "100", "path": "/Show", "name": "Show", "is_dir": True},
                    {"remote_key": "11", "path": "/Show/e01.mkv", "name": "e01.mkv", "is_dir": False},
                ]

            def mkdir(self, credential, path):
                made.append(path)

            def _list_all(self, credential, path, cap=20000):
                return []

            def _share_transfer(self, credential, identity, remote_dir, fs_ids, **kwargs):
                transfers.append((remote_dir, list(fs_ids)))

            def _apply_rename(self, credential, saved, rename):
                return saved

        result = Stub().transfer("c", "u", "abcd", ["100", "11"], "/dst")
        self.assertIn("/dst/Show", made)
        self.assertEqual([fs for _dir, fs in transfers], [[11]])
        self.assertEqual(
            sorted(item["remote_key"] for item in result["saved"]), ["100", "11"],
        )


class ListOwnContractTest(unittest.TestCase):
    """The contract the UI's save-dir picker depends on: page size clamped to
    Baidu's real 100, has_more derived from it, dirs_only filters."""

    def _client(self, page, total=500):
        class Stub(baidu_client.BaiduService):
            def __init__(self):
                pass

            def _list_page(self, credential, path, start, limit):
                return page, total

        return Stub()

    def test_page_size_is_clamped_to_the_server_cap(self):
        # A full page of 100 is the only evidence that more rows exist.
        full = [{"server_filename": f"d{i}", "isdir": 1, "path": f"/d{i}"} for i in range(100)]
        client = self._client(full)
        result = client.list_own("c", "/", 1, 1000)
        self.assertEqual(result["page_size"], 100)
        self.assertEqual(len(result["entries"]), 100)
        self.assertTrue(result["has_more"])

    def test_short_page_has_no_more(self):
        # total 未知时，短页就是唯一判据。
        client = self._client([{"server_filename": "a", "isdir": 1, "path": "/a"}], total=None)
        self.assertFalse(client.list_own("c", "/", 1, 100)["has_more"])

    def test_dirs_only_drops_files(self):
        client = self._client([
            {"server_filename": "dir", "isdir": 1, "path": "/dir"},
            {"server_filename": "f.mkv", "isdir": 0, "path": "/f.mkv"},
        ])
        rows = client.list_own("c", "/", 1, 100, dirs_only=True)["entries"]
        self.assertEqual([row["name"] for row in rows], ["dir"])


class ExistsAnywhereTest(unittest.TestCase):
    """搜索只当候选发现器：实测它是分词模糊匹配、page/num 无效、窗口 500，
    所以必须自己按同名+同大小精确过滤，窗口打满时答案是「不知道」而不是「没有」。"""

    def _service(self, results, totals=None):
        calls = []
        totals = totals or {}

        class Stub(baidu_client.BaiduService):
            def __init__(self):
                pass

            def search(self, credential, keyword, num=100):
                calls.append(keyword)
                entries = results.get(keyword, [])
                return {"entries": entries, "total": totals.get(keyword, len(entries))}

        return Stub(), calls

    def test_exact_name_and_size_only(self):
        service, _ = self._service({"a.mkv": [
            {"name": "a.mkv", "path": "/别处/a.mkv", "size": 10, "is_dir": False},
            {"name": "a.mkv", "path": "/别处/小/a.mkv", "size": 1, "is_dir": False},
            {"name": "a2.mkv", "path": "/x/a2.mkv", "size": 10, "is_dir": False},
        ]})
        result = service.exists_anywhere("c", [{"name": "a.mkv", "size": 10}])
        self.assertEqual(result["found"], {"a.mkv": "/别处/a.mkv"})
        self.assertEqual(result["unknown"], [])

    def test_md5_disagreement_is_not_a_match(self):
        service, _ = self._service({"a.mkv": [
            {"name": "a.mkv", "path": "/p/a.mkv", "size": 10, "md5": "ff", "is_dir": False},
        ]})
        result = service.exists_anywhere("c", [{"name": "a.mkv", "size": 10, "md5": "aa"}])
        self.assertEqual(result["found"], {})

    def test_full_window_without_match_means_unknown(self):
        service, _ = self._service({"common": []}, totals={"common": 500})
        result = service.exists_anywhere("c", [{"name": "common", "size": 1}])
        self.assertEqual(result["found"], {})
        self.assertEqual(result["unknown"], ["common"])

    def test_small_result_set_without_match_means_absent(self):
        service, _ = self._service({"rare": []}, totals={"rare": 3})
        result = service.exists_anywhere("c", [{"name": "rare", "size": 1}])
        self.assertEqual(result["found"], {})
        self.assertEqual(result["unknown"], [])

    def test_each_name_is_searched_once(self):
        service, calls = self._service({})
        service.exists_anywhere("c", [{"name": "a"}, {"name": "a"}, {"name": "b"}])
        self.assertEqual(sorted(calls), ["a", "b"])

    def test_search_failure_is_unknown_not_fatal(self):
        class Boom(baidu_client.BaiduService):
            def __init__(self):
                pass

            def search(self, credential, keyword, num=100):
                raise RuntimeError("error_code: -62, message: 请求过于频繁")

        result = Boom().exists_anywhere("c", [{"name": "a"}])
        self.assertEqual(result["found"], {})
        self.assertEqual(result["unknown"], ["a"])

    def test_a_directory_hit_is_not_a_file_match(self):
        service, _ = self._service({"a.mkv": [
            {"name": "a.mkv", "path": "/a.mkv", "size": 10, "is_dir": True},
        ]})
        result = service.exists_anywhere("c", [{"name": "a.mkv", "size": 10}])
        self.assertEqual(result["found"], {})
        self.assertEqual(result["unknown"], [])

    def test_a_full_window_with_a_stale_total_is_still_unknown(self):
        entries = [
            {"name": f"x{i}", "path": f"/x{i}", "size": 1, "is_dir": False}
            for i in range(500)
        ]
        service, _ = self._service({"common": entries}, totals={"common": 10})
        result = service.exists_anywhere("c", [{"name": "common", "size": 1}])
        self.assertEqual(result["found"], {})
        self.assertEqual(result["unknown"], ["common"])


class HasMoreTest(unittest.TestCase):
    """整页整除时 len==page_size 但已经到底：有 total 就必须说 has_more=false，
    否则客户端会多打一次空请求（UI 侧按契约只用 has_more 判末页）。"""

    def _client(self, page, total):
        class Stub(baidu_client.BaiduService):
            def __init__(self):
                pass

            def _list_page(self, credential, path, start, limit):
                return page, total

        return Stub()

    def test_full_last_page_reports_no_more_when_total_is_known(self):
        page = [{"server_filename": f"d{i}", "isdir": 1, "path": f"/d{i}"} for i in range(100)]
        self.assertFalse(self._client(page, 100).list_own("c", "/", 1, 100)["has_more"])

    def test_full_page_with_more_reports_true(self):
        page = [{"server_filename": f"d{i}", "isdir": 1, "path": f"/d{i}"} for i in range(100)]
        self.assertTrue(self._client(page, 250).list_own("c", "/", 1, 100)["has_more"])

    def test_missing_total_falls_back_to_page_length(self):
        page = [{"server_filename": f"d{i}", "isdir": 1, "path": f"/d{i}"} for i in range(100)]
        self.assertTrue(self._client(page, None).list_own("c", "/", 1, 100)["has_more"])


class TransferUsesSearchTest(unittest.TestCase):
    """目的目录里没有 ≠ 盘里没有：别处已有同一份内容时不该再存一份。"""

    def _service(self, hits):
        saved_calls = []

        class Stub(baidu_client.BaiduService):
            def __init__(self):
                pass

            def share_resolve(self, credential, share_url, pwd, session=None):
                return {"uk": 7, "share_id": 11, "title": "t"}

            def _bdstoken(self, credential, session=None):
                return "tk"

            def _probe_identity(self, credential, identity, session=None):
                return [
                    {"remote_key": "11", "path": "/Show/a.mkv", "name": "a.mkv", "is_dir": False},
                    {"remote_key": "12", "path": "/Show/b.mkv", "name": "b.mkv", "is_dir": False},
                ]

            def mkdir(self, credential, path):
                return True

            def _list_all(self, credential, path, cap=20000):
                return []

            def exists_anywhere(self, credential, items, workers=4):
                return {"found": hits, "unknown": []}

            def _share_transfer(self, credential, identity, remote_dir, fs_ids, **kwargs):
                saved_calls.append(list(fs_ids))

            def _apply_rename(self, credential, saved, rename):
                return saved

        return Stub(), saved_calls

    def test_file_already_elsewhere_is_not_transferred_again(self):
        service, saved_calls = self._service({"a.mkv": "/别的目录/a.mkv"})
        result = service.transfer("c", "u", "abcd", ["11", "12"], "/dst")
        paths = {item["remote_key"]: item["path"] for item in result["saved"]}
        self.assertEqual(paths["11"], "/别的目录/a.mkv")
        # 只有没命中的 b.mkv 进了 /share/transfer
        self.assertEqual(saved_calls, [[12]])

    def test_everything_found_means_no_transfer_call_at_all(self):
        service, saved_calls = self._service({"a.mkv": "/x/a.mkv", "b.mkv": "/x/b.mkv"})
        result = service.transfer("c", "u", "abcd", ["11", "12"], "/dst")
        self.assertEqual(len(result["saved"]), 2)
        self.assertEqual(saved_calls, [])


class RecycleDeletedAtTest(unittest.TestCase):
    """「删除于」列原来整列是「—」：adapter 只回了 mtime，而回收站里 mtime 就是删除
    时间（实测三条刚删的条目 mtime 相同且等于删除那一刻）。"""

    def test_deleted_at_comes_from_mtime(self):
        payload = {"total": 1, "list": [{
            "server_filename": "a.pdf", "path": "/x/a.pdf", "fs_id": "1",
            "isdir": 0, "size": "10", "server_mtime": 1793530299, "md5": "abc",
        }]}
        with unittest.mock.patch.object(baidu_client, "_web_call", return_value=payload):
            entry = baidu_client.BaiduService().recycle_list("c")["entries"][0]
        self.assertEqual(entry["deleted_at"], entry["mtime"])
        self.assertGreater(entry["deleted_at"], 1_700_000_000_000)
