import json
import os
import string
import sys
import tempfile
import threading
import types
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from adapter_quark import quark_api, quark_client
from adapter_quark.quark_client import (
    AdapterError,
    HandleNotFound,
    QuarkService,
    classify_error,
)

COOKIE = "Cookie: __puus=SECRETVALUE"


def entry(fid, name, parent, is_dir=False, size=0):
    return {
        "fid": fid,
        "file_name": name,
        "pdir_fid": parent,
        "dir": is_dir,
        "size": size,
    }


def default_own_tree():
    return {
        "0": [
            entry("a1", "a.mkv", "0", size=10),
            entry("d1", "dir", "0", is_dir=True),
            entry("dst", "dst", "0", is_dir=True),
        ],
        "d1": [entry("b1", "b.mkv", "d1", size=20)],
        "dst": [],
    }


def default_share_tree():
    return {
        "0": [
            entry("s1", "Show", "0", is_dir=True),
            entry("s0", "top.txt", "0", size=5),
        ],
        "s1": [
            entry("s11", "e01.mkv", "s1", size=10),
            entry("s12", "e02.mkv", "s1", size=20),
        ],
    }


class FakeApiClient:
    """Stands in for ``QuarkClient.api_client``; serves member + share pages."""

    def __init__(self, owner):
        self.owner = owner

    def get(self, url, params=None, base_url=None):
        self.owner.api_calls.append((url, dict(params or {}), base_url))
        if url == "member":
            if self.owner.member_error:
                raise RuntimeError(self.owner.member_error)
            if self.owner.member_response is not None:
                return self.owner.member_response
            return {"status": 200, "data": {"member_info": {"nickname": "main"}}}
        if url == "share/sharepage/detail":
            return self.owner.share_page(params)
        raise AssertionError(f"unexpected GET {url}")


class FakeShares:
    """Stands in for ``QuarkClient.shares``."""

    def __init__(self, owner):
        self.owner = owner

    def get_share_token(self, share_id, password=None):
        self.owner.token_calls.append((share_id, password))
        if share_id in self.owner.invalid_shares:
            raise RuntimeError("分享链接已失效")
        return f"stoken-{share_id}"

    def save_shared_files(
        self,
        share_id,
        token,
        file_ids,
        target_folder_id="0",
        target_folder_name=None,
        pdir_fid="0",
        save_all=False,
        wait_for_completion=True,
        timeout=60,
    ):
        self.owner.save_calls.append(
            {
                "share_id": share_id,
                "token": token,
                "file_ids": list(file_ids),
                "target_folder_id": str(target_folder_id),
                "pdir_fid": str(pdir_fid),
            }
        )
        if self.owner.save_error:
            raise self.owner.save_error
        for fid in file_ids:
            self.owner.save_into(target_folder_id, share_id, fid)
        return {"status": 200, "data": {"task_id": "task", "finish": True}}

    def delete_share(self, share_id):
        self.owner.deleted_shares.append(share_id)
        self.owner.share_trees.pop(share_id, None)
        return {"status": 200}


class FakeQuarkClient:
    """In-memory stand-in for ``quark_client.QuarkClient``; no network."""

    def __init__(self):
        self.init_args = None
        self.closed = 0
        self.copy_calls = []
        self.copy_error = None
        self.search_calls = []
        self.subscriptions = []
        self.recycle_items = []
        self.restore_calls = []
        self.purge_calls = []
        self.revert_calls = []
        self.tree = default_own_tree()
        self.share_trees = {"abc": default_share_tree()}
        self.invalid_shares = set()
        self.member_error = None
        self.member_response = None
        self.storage_response = None
        self.list_response = None
        self.share_response = None
        self.my_shares_response = None
        self.save_error = None
        self.create_share_error = None
        self.upload_error = None
        self.download_error = None
        self.download_block = False
        self.download_started = threading.Event()
        self.download_release = threading.Event()
        self.max_page_size = 50
        self._next_id = 0

        self.api_calls = []
        self.parse_calls = []
        self.token_calls = []
        self.save_calls = []
        self.create_share_calls = []
        self.deleted_shares = []
        self.rename_calls = []
        self.move_calls = []
        self.delete_calls = []
        self.folder_calls = []
        self.list_calls = []
        self.upload_calls = []
        self.download_calls = []

        self.shares = FakeShares(self)
        self.api_client = FakeApiClient(self)

    # -- helpers --------------------------------------------------------
    def new_id(self, prefix):
        self._next_id += 1
        return f"{prefix}{self._next_id}"

    def find(self, fid):
        for entries in self.tree.values():
            for item in entries:
                if item["fid"] == fid:
                    return item
        return None

    def pop(self, fid):
        for folder_id, entries in self.tree.items():
            for index, item in enumerate(entries):
                if item["fid"] == fid:
                    return entries.pop(index)
        return None

    def find_in_share(self, share_id, fid):
        for entries in self.share_trees.get(share_id, {}).values():
            for item in entries:
                if item["fid"] == fid:
                    return item
        return None

    # -- client API -----------------------------------------------------
    def parse_share_url(self, share_url):
        self.parse_calls.append(share_url)
        if "bad" in share_url:
            raise RuntimeError(f"无法解析分享链接: {share_url}")
        return share_url.rsplit("/", 1)[-1], None

    def get_storage_info(self):
        if self.storage_response is not None:
            return self.storage_response
        return {"status": 200, "data": {"total": 100, "used": 40}}

    def list_files(self, folder_id="0", page=1, size=50, sort_field="file_name", sort_order="asc"):
        folder_id = str(folder_id)
        self.list_calls.append((folder_id, int(page), int(size)))
        if self.list_response is not None:
            return self.list_response
        entries = self.tree.get(folder_id, [])
        limit = min(int(size), self.max_page_size)
        start = (int(page) - 1) * limit
        batch = entries[start : start + limit]
        return {
            "status": 200,
            "data": {"list": [dict(item) for item in batch]},
            "metadata": {"_total": len(entries), "_page": int(page), "_size": limit},
        }

    def create_folder(self, folder_name, parent_id="0"):
        parent_id = str(parent_id)
        self.folder_calls.append((folder_name, parent_id))
        fid = self.new_id("f")
        self.tree.setdefault(parent_id, []).append(entry(fid, folder_name, parent_id, is_dir=True))
        return {"status": 200, "data": {"fid": fid}}

    def rename_file(self, file_id, new_name):
        self.rename_calls.append((file_id, new_name))
        item = self.find(file_id)
        if item is None:
            raise RuntimeError("文件不存在")
        item["file_name"] = new_name
        return {"status": 200}

    def move_files(self, file_ids, target_folder_id, exclude_fids=None):
        target_folder_id = str(target_folder_id)
        self.move_calls.append((list(file_ids), target_folder_id))
        for fid in file_ids:
            item = self.pop(fid)
            if item is None:
                raise RuntimeError("文件不存在")
            item["pdir_fid"] = target_folder_id
            self.tree.setdefault(target_folder_id, []).append(item)
        return {"status": 200}

    def search(self, keyword, page=1, size=50):
        self.search_calls.append(keyword)
        hits = [
            entry
            for items in self.tree.values()
            for entry in items
            if keyword in str(entry.get("file_name") or "")
        ]
        return {"status": 200, "code": 0, "data": {"list": hits, "_total": len(hits)}}

    def file_info(self, fid):
        item = self.find(fid) or {}
        return {"status": 200, "code": 0, "data": dict(item)}

    def subscribe_list(self, page=1, size=50, unread_only=False):
        return {
            "items": list(self.subscriptions),
            "total": len(self.subscriptions),
            "unread": sum(1 for item in self.subscriptions if item.get("has_update")),
        }

    def recycle_list(self, page=1, size=50):
        return {"items": list(self.recycle_items), "total": len(self.recycle_items)}

    def recycle_restore(self, record_ids):
        self.restore_calls.append(list(record_ids))
        self.recycle_items = [
            item for item in self.recycle_items if item["record_id"] not in record_ids
        ]
        return {"status": 200}

    def recycle_purge(self, record_ids):
        self.purge_calls.append(list(record_ids))
        self.recycle_items = [
            item for item in self.recycle_items if item["record_id"] not in record_ids
        ]
        return {"status": 200}

    def revision_list(self, fid, page=1, size=50):
        return {"items": [], "total": 0}

    def revision_revert(self, fid, revision_id):
        self.revert_calls.append((fid, revision_id))
        return {"status": 200}

    def copy_files(self, file_ids, target_folder_id):
        target_folder_id = str(target_folder_id)
        self.copy_calls.append((list(file_ids), target_folder_id))
        if self.copy_error:
            raise self.copy_error
        for fid in file_ids:
            item = self.find(fid)
            if item is None:
                raise RuntimeError("文件不存在")
            self.tree.setdefault(target_folder_id, []).append(self._clone(item))
        return {"status": 200}

    def _clone(self, item):
        copy = dict(item)
        copy["fid"] = item["fid"] + "-copy"
        children = self.tree.get(item["fid"])
        if children is not None:
            self.tree[copy["fid"]] = [self._clone(child) for child in children]
        return copy

    def delete_files(self, file_ids):
        self.delete_calls.append(list(file_ids))
        for fid in file_ids:
            self.pop(fid)
        return {"status": 200}

    def create_share(self, file_ids, title="", expire_days=0, password=None):
        self.create_share_calls.append(
            {"file_ids": list(file_ids), "expire_days": expire_days, "password": password}
        )
        if self.create_share_error:
            raise self.create_share_error
        share_id = f"share{len(self.create_share_calls)}"
        share_tree = {}
        for fid in file_ids:
            item = self.find(fid)
            if item is None:
                raise RuntimeError("文件不存在")
            self.copy_into_share(share_tree, item, "0")
        self.share_trees[share_id] = share_tree
        return {
            "share_url": f"https://pan.quark.cn/s/{share_id}",
            "pwd_id": share_id,
            "share_id": share_id,
            "passcode": password or "",
        }

    def copy_into_share(self, share_tree, item, parent):
        copied = entry(item["fid"], item["file_name"], parent, bool(item.get("dir")), item.get("size", 0))
        share_tree.setdefault(parent, []).append(copied)
        if item.get("dir"):
            for child in self.tree.get(item["fid"], []):
                self.copy_into_share(share_tree, child, item["fid"])

    def get_my_shares(self, page=1, size=50):
        if self.my_shares_response is not None:
            return self.my_shares_response
        return {
            "status": 200,
            "data": {
                "list": [
                    {
                        "share_id": "abc",
                        "share_url": "https://pan.quark.cn/s/abc",
                        "title": "t",
                        "passcode": "",
                        "status": 1,
                        "created_at": 1,
                        "expired_at": 0,
                        "file_num": 2,
                    }
                ]
            },
            "metadata": {"_total": 1},
        }

    def upload_file(self, file_path, parent_folder_id="0", progress_callback=None):
        parent_folder_id = str(parent_folder_id)
        self.upload_calls.append((str(file_path), parent_folder_id))
        if self.upload_error:
            if progress_callback:
                progress_callback(10, "上传中")
            raise self.upload_error
        if progress_callback:
            progress_callback(0, "开始")
            progress_callback(50, "上传中")
            progress_callback(100, "完成")
        name = os.path.basename(str(file_path))
        size = os.path.getsize(file_path)
        fid = self.new_id("u")
        self.tree.setdefault(parent_folder_id, []).append(entry(fid, name, parent_folder_id, size=size))
        return {"status": "success", "file_name": name, "file_size": size}

    def download_file(self, file_id, save_path=None, chunk_size=8192, progress_callback=None):
        self.download_calls.append((str(file_id), str(save_path)))
        item = self.find(file_id)
        if item is None:
            raise RuntimeError("文件不存在")
        total = int(item.get("size") or 0)
        if progress_callback:
            progress_callback(0, total)
        if self.download_error:
            raise self.download_error
        self.download_started.set()
        self.download_release.wait(5 if self.download_block else 0.05)
        if progress_callback:
            progress_callback(total, total)
        target = Path(save_path)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(b"x" * total)
        return str(target)

    def close(self):
        self.closed += 1

    # -- share pagination ----------------------------------------------
    def share_page(self, params):
        share_id = str(params.get("pwd_id"))
        pdir = str(params.get("pdir_fid") or "0")
        page = int(params.get("_page") or 1)
        size = min(int(params.get("_size") or 50), self.max_page_size)
        if share_id in self.invalid_shares:
            raise RuntimeError("分享链接已失效")
        if self.share_response is not None:
            return self.share_response
        entries = self.share_trees.get(share_id, {}).get(pdir, [])
        start = (page - 1) * size
        batch = entries[start : start + size]
        return {
            "status": 200,
            "data": {"list": [dict(item) for item in batch]},
            "metadata": {"_total": len(entries), "_page": page, "_size": size},
        }

    def save_into(self, target_folder_id, share_id, fid):
        item = self.find_in_share(share_id, fid)
        if item is None:
            raise RuntimeError("文件不存在")
        saved = entry(
            self.new_id("saved"),
            item["file_name"],
            str(target_folder_id),
            bool(item.get("dir")),
            item.get("size", 0),
        )
        self.tree.setdefault(str(target_folder_id), []).append(saved)
        if item.get("dir"):
            # Saving a shared folder brings its children along, as Quark does.
            for child in self.share_trees.get(share_id, {}).get(str(fid), []):
                self.save_into(saved["fid"], share_id, child["fid"])


_REAL_API = quark_api.QuarkAPI


def install_fake(client):
    def factory(cookies=None, auto_login=False):
        client.init_args = (cookies, auto_login)
        return client

    quark_api.QuarkAPI = factory


def uninstall_fake():
    quark_api.QuarkAPI = _REAL_API


class QuarkClientTest(unittest.TestCase):
    def setUp(self):
        uninstall_fake()
        self.fake = FakeQuarkClient()
        install_fake(self.fake)
        self.service = QuarkService()
        self.addCleanup(uninstall_fake)

    # -- plumbing -------------------------------------------------------
    def test_constructing_the_service_builds_no_client(self):
        self.fake.init_args = None
        QuarkService()
        self.assertIsNone(self.fake.init_args)

    def test_client_is_built_from_cookie_without_auto_login(self):
        self.service.account_info(COOKIE)
        self.assertEqual(self.fake.init_args, (COOKIE, False))

    def test_empty_cookie_is_rejected_before_any_client_is_built(self):
        with self.assertRaises(AdapterError) as caught:
            self.service.account_info("")
        self.assertEqual(caught.exception.code, "AUTH_EXPIRED")
        self.assertIsNone(self.fake.init_args)

    # -- account --------------------------------------------------------
    def test_account_info_maps_storage_and_member(self):
        info = self.service.account_info(COOKIE)
        self.assertEqual(
            info,
            {"name": "main", "user_id": "", "quota_total": 100, "quota_used": 40},
        )

    def test_account_info_survives_a_missing_member_endpoint(self):
        self.fake.member_error = "boom"
        info = self.service.account_info(COOKIE)
        self.assertEqual(info["name"], "")
        self.assertEqual(info["quota_total"], 100)

    def test_account_check_rejects_a_dead_cookie(self):
        self.fake.storage_response = {"status": 401, "message": "认证失败 Cookie=SECRETVALUE"}
        with self.assertRaises(AdapterError) as caught:
            self.service.account_info(COOKIE)
        self.assertEqual(caught.exception.code, "AUTH_EXPIRED")
        self.assertEqual(str(caught.exception), "credential expired or invalid")

    def test_account_check_fails_when_only_the_member_endpoint_is_rejected(self):
        self.fake.member_response = {"status": 401, "message": "未登录"}
        with self.assertRaises(AdapterError) as caught:
            self.service.account_info(COOKIE)
        self.assertEqual(caught.exception.code, "AUTH_EXPIRED")

    def test_account_info_degrades_a_broken_member_endpoint(self):
        self.fake.member_response = {"status": 500, "message": "boom"}
        info = self.service.account_info(COOKIE)
        self.assertEqual(info["name"], "")
        self.assertEqual(info["quota_total"], 100)

    def test_account_info_surfaces_rate_limits(self):
        self.fake.storage_response = {"status": 429, "message": "请求过于频繁"}
        with self.assertRaises(AdapterError) as caught:
            self.service.account_info(COOKIE)
        self.assertEqual(caught.exception.code, "RATE_LIMITED")

    # -- share probe ----------------------------------------------------
    def test_probe_flattens_the_share_tree_with_fids_and_paths(self):
        items = self.service.probe(COOKIE, "https://pan.quark.cn/s/abc", None)
        self.assertEqual(
            [item["path"] for item in items],
            ["/Show/e01.mkv", "/Show/e02.mkv", "/top.txt"],
        )
        self.assertEqual([item["remote_key"] for item in items], ["s11", "s12", "s0"])
        self.assertEqual(items[0]["name"], "e01.mkv")
        self.assertEqual(items[0]["size"], 10)
        self.assertFalse(items[0]["is_dir"])
        for item in items:
            self.assertEqual(
                set(item), {"remote_key", "path", "name", "size", "is_dir", "md5"}
            )

    def test_probe_follows_pagination_in_share_listings(self):
        self.fake.share_trees["abc"] = {
            "0": [entry(f"p{i}", f"f{i}.mkv", "0", size=i) for i in range(5)]
        }
        self.fake.max_page_size = 2
        items = self.service.probe(COOKIE, "https://pan.quark.cn/s/abc", None)
        self.assertEqual(len(items), 5)
        pages = [
            params["_page"]
            for url, params, _ in self.fake.api_calls
            if url == "share/sharepage/detail"
        ]
        self.assertEqual(pages, [1, 2, 3])

    def test_probe_rejects_a_tree_that_is_too_deep(self):
        tree = {}
        depth = 24
        for level in range(depth):
            parent = "0" if level == 0 else f"d{level - 1}"
            tree.setdefault(parent, []).append(entry(f"d{level}", f"l{level}", parent, True))
        self.fake.share_trees["abc"] = tree
        with self.assertRaises(AdapterError) as caught:
            self.service.probe(COOKIE, "https://pan.quark.cn/s/abc", None)
        self.assertEqual(caught.exception.code, "UPSTREAM_ERROR")
        self.assertNotIn("l0", str(caught.exception))

    def test_probe_rejects_too_many_items(self):
        original = quark_client.MAX_PROBE_ITEMS
        quark_client.MAX_PROBE_ITEMS = 3
        self.addCleanup(setattr, quark_client, "MAX_PROBE_ITEMS", original)
        self.fake.share_trees["abc"] = {
            "0": [entry("d1", "A", "0", True), entry("d2", "B", "0", True)],
            "d1": [entry("a1", "a.mkv", "d1"), entry("a2", "b.mkv", "d1")],
            "d2": [entry("b1", "c.mkv", "d2"), entry("b2", "d.mkv", "d2")],
        }
        with self.assertRaises(AdapterError) as caught:
            self.service.probe(COOKIE, "https://pan.quark.cn/s/abc", None)
        self.assertEqual(caught.exception.code, "UPSTREAM_ERROR")

    def test_probe_reports_an_invalid_share_without_echoing_inputs(self):
        self.fake.invalid_shares.add("abc")
        with self.assertRaises(AdapterError) as caught:
            self.service.probe(COOKIE, "https://pan.quark.cn/s/abc", None)
        self.assertEqual(caught.exception.code, "SHARE_INVALID")
        message = str(caught.exception)
        self.assertNotIn("SECRETVALUE", message)
        self.assertNotIn("分享", message)

    def test_probe_wraps_unparsable_links(self):
        with self.assertRaises(AdapterError) as caught:
            self.service.probe(COOKIE, "bad-link", None)
        self.assertEqual(caught.exception.code, "SHARE_INVALID")

    def test_probe_surfaces_an_expired_credential(self):
        self.fake.share_response = {"status": 401, "message": "认证失败 Cookie=SECRETVALUE"}
        with self.assertRaises(AdapterError) as caught:
            self.service.probe(COOKIE, "https://pan.quark.cn/s/abc", None)
        self.assertEqual(caught.exception.code, "AUTH_EXPIRED")
        self.assertNotIn("SECRETVALUE", str(caught.exception))
        self.assertNotIn("认证", str(caught.exception))

    def test_probe_surfaces_rate_limits(self):
        self.fake.share_response = {"status": 429, "message": "请求过快，请稍后重试"}
        with self.assertRaises(AdapterError) as caught:
            self.service.probe(COOKIE, "https://pan.quark.cn/s/abc", None)
        self.assertEqual(caught.exception.code, "RATE_LIMITED")

    def test_probe_maps_a_share_level_403_to_share_invalid(self):
        # A dead/private share can answer 403 while the account cookie is fine.
        # It must not pause the account or every subscription on it.
        self.fake.share_response = {"status": 403, "message": "分享已失效 Cookie=SECRETVALUE"}
        with self.assertRaises(AdapterError) as caught:
            self.service.probe(COOKIE, "https://pan.quark.cn/s/abc", None)
        self.assertEqual(caught.exception.code, "SHARE_INVALID")
        self.assertNotIn("SECRETVALUE", str(caught.exception))

    def test_account_check_still_maps_a_body_401_to_auth_expired(self):
        self.fake.storage_response = {"status": 401, "message": "未登录"}
        with self.assertRaises(AdapterError) as caught:
            self.service.account_info(COOKIE)
        self.assertEqual(caught.exception.code, "AUTH_EXPIRED")

    # -- share transfer -------------------------------------------------
    def test_transfer_saves_selected_keys_and_preserves_share_layout(self):
        result = self.service.transfer(
            COOKIE, "https://pan.quark.cn/s/abc", None, ["s11", "s0"], "/dst"
        )
        self.assertEqual(
            result,
            {
                "saved": [
                    {"remote_key": "s11", "path": "/dst/Show/e01.mkv"},
                    {"remote_key": "s0", "path": "/dst/top.txt"},
                ],
                "skipped": [],
            },
        )
        self.assertEqual(self.fake.folder_calls, [("Show", "dst")])
        self.assertEqual(
            [(call["target_folder_id"], list(call["file_ids"])) for call in self.fake.save_calls],
            [("f1", ["s11"]), ("dst", ["s0"])],
        )
        self.assertEqual([call["pdir_fid"] for call in self.fake.save_calls], ["s1", "0"])
        show = next(item for item in self.fake.tree["dst"] if item["file_name"] == "Show")
        self.assertTrue(show["dir"])
        self.assertTrue(
            any(item["file_name"] == "e01.mkv" for item in self.fake.tree[show["fid"]])
        )

    def test_transfer_skips_filtered_and_unavailable_keys(self):
        result = self.service.transfer(
            COOKIE,
            "https://pan.quark.cn/s/abc",
            None,
            ["s11", "s12", "gone"],
            "/dst",
            filters={"exclude_pattern": "e02"},
        )
        self.assertEqual([item["remote_key"] for item in result["saved"]], ["s11"])
        self.assertEqual(
            result["skipped"],
            [
                {"remote_key": "gone", "reason": "unavailable"},
                {"remote_key": "s12", "reason": "filtered"},
            ],
        )
        for item in result["skipped"]:
            self.assertEqual(set(item), {"remote_key", "reason"})

    def test_transfer_requires_an_existing_target_directory(self):
        with self.assertRaises(AdapterError) as caught:
            self.service.transfer(COOKIE, "https://pan.quark.cn/s/abc", None, ["s11"], "/nope")
        self.assertEqual(caught.exception.code, "NOT_FOUND")
        self.assertEqual(self.fake.save_calls, [])

    def test_transfer_maps_a_save_403_to_share_invalid(self):
        self.fake.save_error = RuntimeError("403 Forbidden")
        with self.assertRaises(AdapterError) as caught:
            self.service.transfer(COOKIE, "https://pan.quark.cn/s/abc", None, ["s11"], "/dst")
        self.assertEqual(caught.exception.code, "SHARE_INVALID")

    def test_transfer_rejects_an_empty_share(self):
        self.fake.share_trees["abc"] = {"0": []}
        with self.assertRaises(AdapterError) as caught:
            self.service.transfer(COOKIE, "https://pan.quark.cn/s/abc", None, ["s11"], "/dst")
        self.assertEqual(caught.exception.code, "SHARE_INVALID")

    def test_transfer_with_only_filtered_keys_saves_nothing(self):
        result = self.service.transfer(
            COOKIE,
            "https://pan.quark.cn/s/abc",
            None,
            ["s11"],
            "/dst",
            filters={"regex_pattern": "^nomatch$"},
        )
        self.assertEqual(result["saved"], [])
        self.assertEqual(result["skipped"], [{"remote_key": "s11", "reason": "filtered"}])
        self.assertEqual(self.fake.save_calls, [])

    def test_transfer_rejects_empty_remote_keys(self):
        with self.assertRaises(AdapterError) as caught:
            self.service.transfer(COOKIE, "https://pan.quark.cn/s/abc", None, [], "/dst")
        self.assertEqual(caught.exception.code, "UPSTREAM_ERROR")
        self.assertEqual(self.fake.save_calls, [])

    def test_transfer_applies_rename_to_saved_files(self):
        result = self.service.transfer(
            COOKIE,
            "https://pan.quark.cn/s/abc",
            None,
            ["s11"],
            "/dst",
            rename={"pattern": "e0", "replace": "E0"},
        )
        show_fid = self.fake.tree["dst"][0]["fid"]
        self.assertEqual(self.fake.tree[show_fid][0]["file_name"], "E01.mkv")
        self.assertEqual(result["saved"], [{"remote_key": "s11", "path": "/dst/Show/E01.mkv"}])

    def test_transfer_passes_pwd_to_the_token_endpoint(self):
        self.service.transfer(COOKIE, "https://pan.quark.cn/s/abc", "abcd", ["s0"], "/dst")
        self.assertEqual(self.fake.token_calls, [("abc", "abcd")])

    # -- own files ------------------------------------------------------
    def test_list_own_maps_entries_and_total(self):
        result = self.service.list_own(COOKIE, "/", 1, 100)
        self.assertEqual(result["total"], 3)
        self.assertEqual(
            [item["path"] for item in result["entries"]], ["/a.mkv", "/dir", "/dst"]
        )
        first = result["entries"][0]
        self.assertEqual(first["remote_key"], "a1")
        self.assertEqual(first["name"], "a.mkv")
        self.assertEqual(first["size"], 10)
        self.assertFalse(first["is_dir"])
        self.assertTrue(result["entries"][1]["is_dir"])

    def test_list_own_reports_has_more_when_the_server_caps_the_page(self):
        self.fake.max_page_size = 2
        self.fake.tree["0"].append(entry("big", "big", "0", is_dir=True))
        self.fake.tree["big"] = [
            entry(f"f{index}", f"f{index}.mkv", "big", size=index) for index in range(5)
        ]
        first = self.service.list_own(COOKIE, "/big", 1, 100)
        self.assertEqual(len(first["entries"]), 2)
        self.assertTrue(first["has_more"])
        second = self.service.list_own(COOKIE, "/big", 2, 100)
        self.assertTrue(second["has_more"])
        last = self.service.list_own(COOKIE, "/big", 3, 100)
        self.assertEqual(len(last["entries"]), 1)
        self.assertFalse(last["has_more"])

    def test_meta_own_keeps_paging_short_pages_without_a_total(self):
        self.fake.max_page_size = 2
        self.fake.tree["0"].append(entry("big", "big", "0", is_dir=True))
        self.fake.tree["big"] = [
            entry(f"f{index}", f"f{index}.mkv", "big", size=index) for index in range(5)
        ]
        original = self.fake.list_files

        def list_files(folder_id="0", page=1, size=50, sort_field="file_name", sort_order="asc"):
            response = original(folder_id, page, size, sort_field, sort_order)
            if str(folder_id) == "big":
                response = dict(response)
                response.pop("metadata", None)
            return response

        self.fake.list_files = list_files
        out = self.service.meta_own(COOKIE, ["/big/f4.mkv"])
        self.assertEqual([item["name"] for item in out], ["f4.mkv"])

    def test_probe_keeps_paging_short_pages_without_a_total(self):
        self.fake.max_page_size = 2
        self.fake.share_trees["abc"] = {
            "0": [entry(f"s{index}", f"f{index}.mkv", "0", size=index) for index in range(5)]
        }
        original = self.fake.share_page

        def share_page(params):
            response = original(params)
            response = dict(response)
            response.pop("metadata", None)
            return response

        self.fake.share_page = share_page
        items = self.service.probe(COOKIE, "https://pan.quark.cn/s/abc", None)
        self.assertEqual(len(items), 5)

    def test_entry_normalises_updated_at_to_epoch_ms(self):
        seconds = QuarkService._entry(
            {"fid": "a1", "file_name": "a.mkv", "dir": False, "size": 1,
             "updated_at": 1_700_000_000},
            "/",
        )
        self.assertEqual(seconds["mtime"], 1_700_000_000_000)
        self.assertEqual(seconds["updated_at"], 1_700_000_000_000)

        millis = QuarkService._entry(
            {"fid": "a2", "file_name": "b.mkv", "dir": False, "size": 1,
             "updated_at": 1_700_000_000_123},
            "/",
        )
        self.assertEqual(millis["mtime"], 1_700_000_000_123, "a millisecond value is not multiplied")
        self.assertEqual(millis["updated_at"], 1_700_000_000_123)

    def test_list_own_rejects_a_missing_path(self):
        with self.assertRaises(AdapterError) as caught:
            self.service.list_own(COOKIE, "/nope", 1, 100)
        self.assertEqual(caught.exception.code, "NOT_FOUND")

    def test_meta_own_reads_the_parent_listing(self):
        entries = self.service.meta_own(COOKIE, ["/dir/b.mkv", "/missing"])
        self.assertEqual([item["remote_key"] for item in entries], ["b1"])
        self.assertEqual(entries[0]["path"], "/dir/b.mkv")

    def test_own_list_surfaces_an_expired_credential(self):
        self.fake.list_response = {"status": 401, "message": "未登录 Cookie=SECRETVALUE"}
        with self.assertRaises(AdapterError) as caught:
            self.service.list_own(COOKIE, "/", 1, 100)
        self.assertEqual(caught.exception.code, "AUTH_EXPIRED")
        self.assertNotIn("SECRETVALUE", str(caught.exception))

    def test_meta_own_surfaces_an_expired_credential(self):
        self.fake.list_response = {"status": 401, "message": "未登录"}
        with self.assertRaises(AdapterError) as caught:
            self.service.meta_own(COOKIE, ["/a.mkv"])
        self.assertEqual(caught.exception.code, "AUTH_EXPIRED")

    def test_own_meta_and_rename_resolve_a_child_in_a_huge_directory(self):
        self.fake.tree["0"].append(entry("big", "big", "0", is_dir=True))
        self.fake.tree["big"] = [entry("t1", "target.mkv", "big", size=1)] + [
            entry(f"x{index}", f"f{index:04d}.bin", "big", size=1) for index in range(5001)
        ]
        entries = self.service.meta_own(COOKIE, ["/big/target.mkv"])
        self.assertEqual([item["remote_key"] for item in entries], ["t1"])
        # Resolution stops on the page holding the target; the rest is never read.
        self.assertEqual([call[1] for call in self.fake.list_calls if call[0] == "big"], [1])

        self.service.rename(COOKIE, "/big/target.mkv", "/big/renamed.mkv")
        self.assertEqual(self.fake.rename_calls, [("t1", "renamed.mkv")])
        self.assertEqual(
            {call[1] for call in self.fake.list_calls if call[0] == "big"}, {1}
        )

    def test_own_listing_page_bound_is_a_distinct_non_retryable_error(self):
        original = quark_client.MAX_OWN_PAGES
        quark_client.MAX_OWN_PAGES = 2
        self.addCleanup(setattr, quark_client, "MAX_OWN_PAGES", original)
        self.fake.max_page_size = 2
        self.fake.tree["0"].append(entry("big", "big", "0", is_dir=True))
        self.fake.tree["big"] = [
            entry(f"x{index}", f"f{index}.bin", "big") for index in range(6)
        ]
        with self.assertRaises(AdapterError) as caught:
            self.service.meta_own(COOKIE, ["/big/missing.bin"])
        self.assertEqual(caught.exception.code, "CAPABILITY_UNSUPPORTED")
        self.assertNotEqual(caught.exception.code, "UPSTREAM_ERROR")

    def test_mkdir_creates_each_missing_level_and_is_idempotent(self):
        self.service.mkdir(COOKIE, "/dir/new/deep")
        self.assertEqual(self.fake.folder_calls, [("new", "d1"), ("deep", "f1")])
        self.service.mkdir(COOKIE, "/dir")
        self.assertEqual(len(self.fake.folder_calls), 2)

    def test_rename_within_a_directory(self):
        self.service.rename(COOKIE, "/a.mkv", "/c.mkv")
        self.assertEqual(self.fake.move_calls, [])
        self.assertEqual(self.fake.rename_calls, [("a1", "c.mkv")])

    def test_rename_moves_across_directories(self):
        self.service.rename(COOKIE, "/a.mkv", "/dir/c.mkv")
        self.assertEqual(self.fake.move_calls, [(["a1"], "d1")])
        self.assertEqual(self.fake.rename_calls, [("a1", "c.mkv")])

    def test_copy_uses_the_native_copy_endpoint(self):
        self.assertTrue(self.service.copy(COOKIE, "/a.mkv", "/dir/a2.mkv"))
        self.assertEqual(self.fake.copy_calls, [(["a1"], "d1")])
        self.assertEqual(self.fake.rename_calls, [("a1-copy", "a2.mkv")])
        saved = next(item for item in self.fake.tree["d1"] if item["file_name"] == "a2.mkv")
        self.assertEqual(saved["size"], 10)

    def test_copy_keeps_the_name_when_the_destination_matches(self):
        self.assertTrue(self.service.copy(COOKIE, "/a.mkv", "/dir/a.mkv"))
        self.assertEqual(self.fake.copy_calls, [(["a1"], "d1")])
        self.assertEqual(self.fake.rename_calls, [])

    def test_copy_of_a_directory_brings_its_children(self):
        self.assertTrue(self.service.copy(COOKIE, "/dir", "/dst/dir"))
        self.assertEqual(self.fake.copy_calls, [(["d1"], "dst")])
        copied = next(item for item in self.fake.tree["dst"] if item["file_name"] == "dir")
        self.assertTrue(copied["dir"])
        self.assertEqual(
            [item["file_name"] for item in self.fake.tree[copied["fid"]]], ["b.mkv"]
        )

    def test_copy_reports_a_copy_that_left_no_entry(self):
        self.fake.copy_error = RuntimeError("boom SECRETVALUE")
        with self.assertRaises(AdapterError) as caught:
            self.service.copy(COOKIE, "/a.mkv", "/dir/a2.mkv")
        self.assertEqual(caught.exception.code, "UPSTREAM_ERROR")
        self.assertNotIn("SECRETVALUE", str(caught.exception))

    def test_copy_refuses_identical_paths(self):
        with self.assertRaises(AdapterError):
            self.service.copy(COOKIE, "/a.mkv", "/a.mkv")
        self.assertEqual(self.fake.copy_calls, [])

    def test_remove_resolves_paths_to_fids(self):
        self.service.remove(COOKIE, ["/a.mkv", "/dir/b.mkv"])
        self.assertEqual(self.fake.delete_calls, [["a1", "b1"]])

    def test_remove_refuses_the_drive_root(self):
        with self.assertRaises(AdapterError) as caught:
            self.service.remove(COOKIE, ["/"])
        self.assertEqual(caught.exception.code, "UPSTREAM_ERROR")
        self.assertEqual(self.fake.delete_calls, [])

    # -- shares management ---------------------------------------------
    def test_share_create_maps_the_result(self):
        result = self.service.share(COOKIE, ["/a.mkv"], 7, "abcd")
        self.assertEqual(
            result,
            {
                "share_url": "https://pan.quark.cn/s/share1",
                "share_id": "share1",
                "password": "abcd",
            },
        )
        self.assertEqual(
            self.fake.create_share_calls[0],
            {"file_ids": ["a1"], "expire_days": 7, "password": "abcd"},
        )

    def test_share_list_maps_entries(self):
        shares = self.service.share_list(COOKIE)
        self.assertEqual(shares[0]["share_id"], "abc")
        self.assertEqual(shares[0]["share_url"], "https://pan.quark.cn/s/abc")
        self.assertEqual(shares[0]["title"], "t")
        self.assertEqual(shares[0]["status"], 1)

    def test_share_list_surfaces_an_expired_credential(self):
        self.fake.my_shares_response = {"status": 401, "message": "未登录"}
        with self.assertRaises(AdapterError) as caught:
            self.service.share_list(COOKIE)
        self.assertEqual(caught.exception.code, "AUTH_EXPIRED")

    def _share_page(self, share_id):
        return {
            "share_id": share_id,
            "share_url": f"https://pan.quark.cn/s/{share_id}",
            "title": f"T {share_id}",
            "passcode": "",
            "status": 1,
            "created_at": 1,
            "expired_at": 0,
            "file_num": 1,
        }

    def test_share_list_pages_through_all_metadata_total(self):
        pages = {
            1: [self._share_page("s1"), self._share_page("s2")],
            2: [self._share_page("s3"), self._share_page("s4")],
            3: [self._share_page("s5")],
        }
        calls = []

        def get_my_shares(page=1, size=50):
            calls.append((page, size))
            return {
                "status": 200,
                "data": {"list": pages.get(page, [])},
                "metadata": {"_total": 5, "_size": 2, "_page": page},
            }

        self.fake.get_my_shares = get_my_shares
        shares = self.service.share_list(COOKIE)
        self.assertEqual([share["share_id"] for share in shares], ["s1", "s2", "s3", "s4", "s5"])
        self.assertEqual(calls, [(1, 100), (2, 100), (3, 100)])

    def test_share_list_keeps_paging_short_pages_without_a_total(self):
        pages = {
            1: [self._share_page("s1"), self._share_page("s2")],
            2: [self._share_page("s3")],
            3: [],
        }
        calls = []

        def get_my_shares(page=1, size=50):
            calls.append(page)
            return {"status": 200, "data": {"list": pages.get(page, [])}}

        self.fake.get_my_shares = get_my_shares
        shares = self.service.share_list(COOKIE)
        self.assertEqual([share["share_id"] for share in shares], ["s1", "s2", "s3"])
        self.assertEqual(calls, [1, 2, 3])

    def test_share_list_stops_when_a_page_adds_no_new_share(self):
        calls = []
        items = [self._share_page("s1"), self._share_page("s2")]

        def get_my_shares(page=1, size=50):
            calls.append(page)
            return {
                "status": 200,
                "data": {"list": items},
                "metadata": {"_total": 10, "_size": 2},
            }

        self.fake.get_my_shares = get_my_shares
        shares = self.service.share_list(COOKIE)
        self.assertEqual([share["share_id"] for share in shares], ["s1", "s2"])
        self.assertEqual(calls, [1, 2])

    def test_share_cancel_deletes_each_share(self):
        self.service.share_cancel(COOKIE, ["abc", "def"])
        self.assertEqual(self.fake.deleted_shares, ["abc", "def"])

    # -- upload ---------------------------------------------------------
    def test_upload_handle_runs_to_completion_and_renames(self):
        with tempfile.TemporaryDirectory() as tmp:
            local = Path(tmp) / "local.bin"
            local.write_bytes(b"x" * 12)
            handle = self.service.submit_upload(COOKIE, str(local), "/dst/remote.bin")
            status = self.service.wait(handle, timeout=5)
        self.assertEqual(status, {"state": "done", "bytes_done": 12, "bytes_total": 12, "error": None})
        self.assertEqual(self.fake.upload_calls, [(str(local), "dst")])
        self.assertEqual(self.fake.rename_calls, [("u1", "remote.bin")])
        self.assertTrue(any(item["file_name"] == "remote.bin" for item in self.fake.tree["dst"]))

    def test_upload_failure_is_sanitized(self):
        self.fake.upload_error = RuntimeError("boom Cookie=SECRETVALUE")
        with tempfile.TemporaryDirectory() as tmp:
            local = Path(tmp) / "local.bin"
            local.write_bytes(b"x")
            handle = self.service.submit_upload(COOKIE, str(local), "/dst/remote.bin")
            status = self.service.wait(handle, timeout=5)
        self.assertEqual(status["state"], "failed")
        self.assertTrue(status["error"])
        self.assertNotIn("SECRETVALUE", status["error"])
        self.assertNotIn("boom", status["error"])

    def test_upload_creates_missing_target_directories(self):
        with tempfile.TemporaryDirectory() as tmp:
            local = Path(tmp) / "local.bin"
            local.write_bytes(b"x")
            handle = self.service.submit_upload(COOKIE, str(local), "/dst/new/remote.bin")
            self.service.wait(handle, timeout=5)
        self.assertIn(("new", "dst"), self.fake.folder_calls)

    # -- download -------------------------------------------------------
    def test_download_handle_runs_to_completion(self):
        with tempfile.TemporaryDirectory() as tmp:
            dest = Path(tmp) / "a.mkv"
            handle = self.service.submit_download(COOKIE, "/a.mkv", str(dest))
            status = self.service.wait(handle, timeout=5)
            self.assertEqual(dest.read_bytes(), b"x" * 10)
        self.assertEqual(status, {"state": "done", "bytes_done": 10, "bytes_total": 10, "error": None})
        self.assertEqual(self.fake.download_calls, [("a1", str(dest))])

    def test_download_cancel_flips_the_handle_and_stops_the_worker(self):
        self.fake.download_block = True
        with tempfile.TemporaryDirectory() as tmp:
            dest = Path(tmp) / "a.mkv"
            handle = self.service.submit_download(COOKIE, "/a.mkv", str(dest))
            self.assertTrue(self.fake.download_started.wait(5))
            self.assertEqual(self.service.status(handle)["state"], "running")
            self.assertTrue(self.service.cancel(handle))
            self.fake.download_release.set()
            status = self.service.wait(handle, timeout=5)
            self.assertFalse(self.service.cancel(handle))
        self.assertEqual(status["state"], "canceled")
        self.assertIsNone(status["error"])

    def test_unknown_handles_are_not_found(self):
        with self.assertRaises(HandleNotFound):
            self.service.status("up-nope")
        with self.assertRaises(HandleNotFound):
            self.service.cancel("dl-nope")
        self.assertEqual(classify_error(HandleNotFound("x")), ("NOT_FOUND", "handle not found"))

    def test_classify_error_does_not_treat_forbidden_as_expired_auth(self):
        for message in ("403 Forbidden", "forbidden"):
            code, _ = classify_error(RuntimeError(message))
            self.assertNotEqual(code, "AUTH_EXPIRED", message)
        self.assertEqual(classify_error(RuntimeError("forbidden"))[0], "UPSTREAM_ERROR")

    def test_terminal_handles_are_trimmed(self):
        self.service.MAX_TERMINAL_HANDLES = 2
        with tempfile.TemporaryDirectory() as tmp:
            local = Path(tmp) / "local.bin"
            local.write_bytes(b"x")
            handles = []
            for index in range(5):
                handle = self.service.submit_upload(COOKIE, str(local), f"/dst/f{index}.bin")
                handles.append(handle)
                self.service.wait(handle, timeout=5)
        self.assertIn(handles[-1], self.service._handles)
        self.assertLessEqual(len(self.service._handles), 3)

    # -- endpoint contract ----------------------------------------------
    def test_dead_credential_fails_every_endpoint_with_auth_expired(self):
        from adapter_quark import server

        rejected = {"status": 401, "message": "认证失败 Cookie=SECRETVALUE"}
        self.fake.storage_response = rejected
        self.fake.member_response = rejected
        self.fake.list_response = rejected
        self.fake.share_response = rejected
        headers = {"x-adapter-token": "t"}
        requests = [
            ("/v1/account/check", {"credential": COOKIE}),
            ("/v1/share/probe", {"credential": COOKIE, "share_url": "https://pan.quark.cn/s/abc"}),
            ("/v1/own/list", {"credential": COOKIE, "path": "/"}),
        ]
        for path, payload in requests:
            with self.subTest(path=path):
                status, body = server.dispatch(
                    self.service, "t", "POST", path, payload, headers
                )
                self.assertEqual(status, 200)
                self.assertFalse(body["ok"])
                self.assertEqual(body["code"], "AUTH_EXPIRED")
                self.assertNotIn("SECRETVALUE", json.dumps(body, ensure_ascii=False))


if __name__ == "__main__":
    unittest.main()


class NativeExtrasTest(unittest.TestCase):
    def setUp(self):
        uninstall_fake()
        self.fake = FakeQuarkClient()
        install_fake(self.fake)
        self.service = QuarkService()
        self.addCleanup(uninstall_fake)

    def test_exists_anywhere_matches_a_name_and_size(self):
        out = self.service.exists_anywhere(
            COOKIE, [{"name": "a.mkv", "size": 10}, {"name": "a.mkv", "size": 99}]
        )
        self.assertEqual(out["found"], {"a.mkv": "/a.mkv"})
        self.assertEqual(out["unknown"], ["a.mkv"])
        self.assertEqual(self.fake.search_calls, ["a.mkv", "a.mkv"])

    def test_exists_anywhere_returns_the_full_path_of_a_nested_file(self):
        out = self.service.exists_anywhere(COOKIE, [{"name": "b.mkv", "size": 20}])
        self.assertEqual(out["found"], {"b.mkv": "/dir/b.mkv"})

    def test_exists_anywhere_ignores_directories_and_md5_mismatches(self):
        self.fake.tree["0"].append(entry("d-dup", "c.mkv", "0", is_dir=True, size=10))
        out = self.service.exists_anywhere(COOKIE, [{"name": "c.mkv", "size": 10}])
        self.assertEqual(out["found"], {})
        self.assertEqual(out["unknown"], ["c.mkv"])

        self.fake.tree["d1"][0]["md5"] = "aa"
        out = self.service.exists_anywhere(
            COOKIE, [{"name": "b.mkv", "size": 20, "md5": "bb"}]
        )
        self.assertEqual(out["found"], {})
        self.assertEqual(out["unknown"], ["b.mkv"])

    def test_recycle_clear_keeps_paging_when_the_server_caps_the_page(self):
        self.fake.recycle_items = [{"record_id": f"r{index}"} for index in range(120)]

        def recycle_list(page=1, size=50):
            limit = min(int(size), 50)
            start = (int(page) - 1) * limit
            return {
                "items": [dict(item) for item in self.fake.recycle_items[start : start + limit]],
                "total": len(self.fake.recycle_items),
            }

        self.fake.recycle_list = recycle_list
        out = self.service.recycle_clear(COOKIE)
        self.assertEqual(out["removed"], 120)
        self.assertEqual(self.fake.recycle_items, [])

    def test_exists_anywhere_reports_an_unknown_name(self):
        out = self.service.exists_anywhere(COOKIE, [{"name": "nope.mkv"}])
        self.assertEqual(out["found"], {})
        self.assertEqual(out["unknown"], ["nope.mkv"])

    def test_recycle_clear_removes_every_record(self):
        self.fake.recycle_items = [{"record_id": "r1"}, {"record_id": "r2"}]
        out = self.service.recycle_clear(COOKIE)
        self.assertEqual(out["removed"], 2)
        self.assertEqual(self.fake.purge_calls, [["r1", "r2"]])
        self.assertEqual(self.fake.recycle_items, [])

    def test_recycle_restore_and_delete_pass_record_ids(self):
        self.service.recycle_restore(COOKIE, ["r1"])
        self.service.recycle_delete(COOKIE, ["r2"])
        self.assertEqual(self.fake.restore_calls, [["r1"]])
        self.assertEqual(self.fake.purge_calls, [["r2"]])

    def test_recycle_list_maps_records_with_their_delete_time(self):
        self.fake.recycle_items = [
            {"record_id": "r1", "file_name": "x.mkv", "size": 5, "move_recycle_at": 1700000000000}
        ]
        out = self.service.recycle_list(COOKIE)
        entry = out["entries"][0]
        self.assertEqual(entry["remote_key"], "r1")
        self.assertEqual(entry["name"], "x.mkv")
        self.assertEqual(entry["deleted_at"], 1700000000000)

    def test_native_subscription_list_maps_followed_shares(self):
        self.fake.subscriptions = [
            {
                "share_id": "s-1",
                "pwd_id": "abc",
                "title": "Show",
                "share_url": "https://pan.quark.cn/s/abc",
                "status": 1,
                "has_update": True,
                "file_update_at": 1700000000000,
                "created_at": 1690000000000,
            }
        ]
        out = self.service.native_subscription_list(COOKIE)
        item = out["items"][0]
        self.assertEqual(item["surl"], "abc")
        self.assertEqual(item["share_id"], "s-1")
        self.assertEqual(item["share_url"], "https://pan.quark.cn/s/abc")
        self.assertTrue(item["has_update"])
        self.assertEqual(item["updated_at"], 1700000000000)
        self.assertEqual(item["status"], 1)
        self.assertEqual(out["total"], 1)

    def test_native_subscription_status_marks_followed_and_skips_junk(self):
        self.fake.subscriptions = [{"pwd_id": "abc", "has_update": False}]
        out = self.service.native_subscription_status(
            COOKIE, ["https://pan.quark.cn/s/abc", "https://pan.baidu.com/s/1x", "https://pan.quark.cn/s/zzz"]
        )
        self.assertEqual([item["subscribed"] for item in out["items"]], [True, False])
        self.assertEqual(out["skipped"], ["https://pan.baidu.com/s/1x"])

    def test_search_returns_entries_and_total(self):
        out = self.service.search(COOKIE, "a.mkv")
        self.assertEqual(out["entries"][0]["name"], "a.mkv")
        self.assertEqual(out["total"], 1)

    def test_search_rejects_an_empty_keyword(self):
        with self.assertRaises(AdapterError):
            self.service.search(COOKIE, "   ")

    def test_revision_revert_passes_the_revision(self):
        self.service.revision_revert(COOKIE, "a1", "v9", "/a.mkv")
        self.assertEqual(self.fake.revert_calls, [("a1", "v9")])


class ReviewFixTest(unittest.TestCase):
    def setUp(self):
        uninstall_fake()
        self.fake = FakeQuarkClient()
        install_fake(self.fake)
        self.service = QuarkService()
        self.addCleanup(uninstall_fake)

    def test_search_entries_carry_their_real_parent_path(self):
        out = self.service.search(COOKIE, "b.mkv")
        self.assertEqual(out["entries"][0]["path"], "/dir/b.mkv")

    def test_search_resolves_a_deep_folder_once_per_level(self):
        self.fake.tree["sub"] = [entry("c1", "deep.mkv", "sub", size=1)]
        self.fake.tree["d1"][0]["pdir_fid"] = "d1"
        self.fake.tree.setdefault("d1", []).append(entry("sub", "sub", "d1", is_dir=True))
        self.fake.tree["sub"][0]["pdir_fid"] = "sub"
        self.fake.tree["d1"][-1]["pdir_fid"] = "d1"
        out = self.service.search(COOKIE, "deep.mkv")
        self.assertEqual(out["entries"][0]["path"], "/dir/sub/deep.mkv")

    def test_file_info_reports_the_real_parent_path(self):
        out = self.service.file_info(COOKIE, ["b1"])
        self.assertEqual(out["entries"][0]["path"], "/dir/b.mkv")

    def test_recycle_restore_reports_a_count_not_the_upstream_payload(self):
        out = self.service.recycle_restore(COOKIE, ["r1", "r2"])
        self.assertEqual(out, {"restored": 2})

    def test_recycle_delete_reports_a_count(self):
        self.assertEqual(self.service.recycle_delete(COOKIE, ["r1"]), {"deleted": 1})

    def test_revision_revert_reports_a_count(self):
        self.assertEqual(self.service.revision_revert(COOKIE, "a1", "v9", "/a.mkv"), {"reverted": 1})
