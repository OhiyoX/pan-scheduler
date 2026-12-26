"""PanProvider against an in-memory fake core: no network, no real adapters."""
from __future__ import annotations

import hashlib
import os
import posixpath
import shutil
import sys
import tempfile
import time
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import pan_provider  # noqa: E402
from pan_provider import CoreError, PanProvider, _within_root  # noqa: E402
from wsgidav.dav_error import DAVError  # noqa: E402

MTIME = 1700000000123


def record(username="alice", root="/", read_only=False):
    return {
        "username": username,
        "provider": "baidu",
        "accountId": 1,
        "root": root,
        "readOnly": read_only,
        "enabled": True,
    }


class FakeUsers:
    def __init__(self, records):
        self.records = records

    def get(self, name):
        return self.records.get(name)


class FakeCore:
    """A tiny drive (dirs + files) behind the same `post()` the real Core has."""

    def __init__(self, spool, quota=(1000, 250)):
        self.spool = spool
        self.quota_total, self.quota_used = quota
        self.calls = []
        self.failures = {}
        self.dirs = {"/"}
        self.files = {}
        self.mounts = []
        self.auth = []
        self.uploads = []
        self.fetched = 0
        # Set by a test that wants the core to answer a cut-off listing.
        self.list_truncated = False

    # --- fixture helpers --------------------------------------------------

    def add_file(self, path, data=b"payload", mtime=MTIME):
        self.add_dir(posixpath.dirname(path) or "/")
        self.files[path] = {"data": data, "mtime": mtime}

    def add_dir(self, path):
        parts = [part for part in path.split("/") if part]
        for index in range(1, len(parts) + 1):
            self.dirs.add("/" + "/".join(parts[:index]))

    def entry(self, path):
        if path in self.dirs:
            return {
                "name": posixpath.basename(path) or "/",
                "path": path,
                "isDir": True,
                "size": 0,
                "mtime": None,
                "md5": None,
                "remoteKey": f"dir:{path}",
            }
        if path in self.files:
            item = self.files[path]
            return {
                "name": posixpath.basename(path),
                "path": path,
                "isDir": False,
                "size": len(item["data"]),
                "mtime": item["mtime"],
                "md5": hashlib.md5(item["data"]).hexdigest(),
                "remoteKey": None,
            }
        return None

    def children(self, path):
        prefix = path.rstrip("/") + "/"
        found = []
        for candidate in list(self.dirs) + list(self.files):
            if candidate == path or not candidate.startswith(prefix):
                continue
            if "/" in candidate[len(prefix):]:
                continue
            found.append(candidate)
        return sorted(found)

    def ops(self):
        return [op for op, _fields in self.calls]

    def fields_for(self, op):
        return [fields for called, fields in self.calls if called == op]

    # --- the Core interface ----------------------------------------------

    def post(self, credential, op, **fields):
        self.calls.append((op, dict(fields)))
        self.auth.append((op, dict(credential)))
        if op in self.failures:
            raise self.failures[op]
        path = fields.get("path")
        if op == "stat":
            entry = self.entry(path)
            if entry is None:
                raise CoreError(404, "NOT_FOUND", "no such path")
            return {"entry": entry}
        if op == "list":
            if path not in self.dirs:
                raise CoreError(404, "NOT_FOUND", "no such collection")
            return {
                "entries": [self.entry(child) for child in self.children(path)],
                "truncated": self.list_truncated,
            }
        if op == "roots":
            return {"accounts": list(self.mounts)}
        if op == "quota":
            return {"total": self.quota_total, "used": self.quota_used}
        if op == "mkdir":
            if path in self.dirs or path in self.files:
                raise CoreError(409, "CONFLICT", "already exists")
            self.add_dir(path)
            return {"entry": self.entry(path)}
        if op == "delete":
            if path in self.dirs:
                self.dirs = {item for item in self.dirs if not (item == path or item.startswith(path + "/"))}
                self.files = {
                    name: value
                    for name, value in self.files.items()
                    if not (name == path or name.startswith(path + "/"))
                }
            elif path in self.files:
                del self.files[path]
            else:
                raise CoreError(404, "NOT_FOUND", "no such path")
            return {}
        if op == "move":
            self._copy(path, fields["to"])
            self._delete_local(path)
            return {}
        if op == "copy":
            self._copy(path, fields["to"])
            return {}
        if op == "fetch":
            if path not in self.files:
                raise CoreError(404, "NOT_FOUND", "no such file")
            self.fetched += 1
            local = os.path.join(self.spool, f"fetch-{self.fetched}")
            with open(local, "wb") as handle:
                handle.write(self.files[path]["data"])
            return {"file": local, "size": len(self.files[path]["data"]), "etag": "fake"}
        if op == "upload":
            name = fields["spool"]
            local = os.path.join(self.spool, name)
            existed = os.path.isfile(local)
            data = open(local, "rb").read() if existed else None
            self.uploads.append({"path": path, "spool": name, "existed": existed, "data": data})
            if not existed:
                raise CoreError(502, "UPSTREAM_ERROR", "spool file missing")
            self.files[path] = {"data": data, "mtime": MTIME}
            self.add_dir(posixpath.dirname(path) or "/")
            return {"entry": self.entry(path)}
        raise AssertionError(f"unexpected op {op!r}")

    def _copy(self, source, target):
        self.add_dir(posixpath.dirname(target) or "/")
        if source in self.dirs:
            self.add_dir(target)
            for name in [item for item in self.dirs if item.startswith(source + "/")]:
                self.add_dir(target + name[len(source):])
            for name, value in [(n, v) for n, v in self.files.items() if n.startswith(source + "/")]:
                self.add_file(target + name[len(source):], value["data"], value["mtime"])
        elif source in self.files:
            self.add_file(target, self.files[source]["data"], self.files[source]["mtime"])
        else:
            raise CoreError(404, "NOT_FOUND", "no such source")

    def _delete_local(self, path):
        self.dirs = {item for item in self.dirs if not (item == path or item.startswith(path + "/"))}
        self.files = {
            name: value
            for name, value in self.files.items()
            if not (name == path or name.startswith(path + "/"))
        }


class FakeLockManager:
    """Only what the provider asks a lock manager: is this URL locked?"""

    def __init__(self, locked=True):
        self.locked = locked
        self.asked = []

    # `DAVProvider.set_lock_manager` checks for this method.
    def check_write_permission(self, **_kwargs):
        return None

    def is_url_locked(self, url):
        self.asked.append(url)
        return self.locked


class ProviderTest(unittest.TestCase):
    read_only = False

    def setUp(self):
        self.spool = tempfile.mkdtemp(prefix="webdav-provider-")
        self.core = FakeCore(self.spool)
        self.core.add_file("/hello.txt", b"hello world")
        self.core.add_dir("/media")
        self.core.add_file("/media/e01.mkv", b"0123456789")
        self.users = FakeUsers({"alice": record(read_only=self.read_only)})
        self.provider = PanProvider(self.core, self.users, self.spool)
        self.environ = {
            "wsgidav.provider": self.provider,
            "wsgidav.config": {},
            "wsgidav.auth.user_name": "alice",
        }

    def tearDown(self):
        shutil.rmtree(self.spool, ignore_errors=True)

    def resource(self, path):
        return self.provider.get_resource_inst(path, self.environ)

    def limited_root(self, limit, **environ_extra):
        """A provider whose PUT limit is `limit`, for the size-cap tests."""
        provider = PanProvider(self.core, self.users, self.spool, max_upload_bytes=limit)
        environ = {**self.environ, "wsgidav.provider": provider, **environ_extra}
        return provider.get_resource_inst("/alice", environ)

    def spool_files(self):
        return sorted(os.listdir(self.spool))

    def write(self, resource, data=b"new content"):
        stream = resource.begin_write()
        stream.write(data)
        stream.close()
        return stream

    # --- read -------------------------------------------------------------

    def test_the_credential_root_is_synthetic_and_needs_no_core_call(self):
        root = self.resource("/alice")
        self.assertTrue(root.is_collection)
        self.assertEqual(root.name, "alice")
        self.assertEqual(self.core.calls, [])

    def test_list_returns_member_names(self):
        self.assertEqual(self.resource("/alice").get_member_names(), ["hello.txt", "media"])
        self.assertEqual(self.core.fields_for("list"), [{"path": "/"}])

    def test_listing_returns_resources_with_their_own_paths(self):
        members = self.resource("/alice").get_member_list()
        by_name = {member.name: member for member in members}
        self.assertEqual(sorted(by_name), ["hello.txt", "media"])
        self.assertTrue(by_name["media"].is_collection)
        self.assertFalse(by_name["hello.txt"].is_collection)
        self.assertEqual(by_name["hello.txt"].path, "/alice/hello.txt")
        self.assertEqual(by_name["hello.txt"].remote, "/hello.txt")

    def test_stat_returns_a_file_with_size_type_etag_and_mtime(self):
        item = self.resource("/alice/hello.txt")
        self.assertFalse(item.is_collection)
        self.assertEqual(item.get_content_length(), 11)
        self.assertEqual(item.get_content_type(), "text/plain")
        self.assertAlmostEqual(item.get_last_modified(), MTIME / 1000.0)
        self.assertTrue(item.support_etag())
        self.assertEqual(
            item.get_etag(),
            f"{hashlib.md5(b'hello world').hexdigest()}-11-{MTIME}",
        )

    def test_a_directory_has_no_etag(self):
        folder = self.resource("/alice/media")
        self.assertIsNone(folder.get_etag())
        self.assertFalse(folder.support_etag())

    def test_stat_of_a_missing_path_is_none(self):
        self.assertIsNone(self.resource("/alice/nope.txt"))

    def test_get_content_returns_the_fetched_bytes(self):
        handle = self.resource("/alice/hello.txt").get_content()
        try:
            self.assertEqual(handle.read(), b"hello world")
        finally:
            handle.close()
        self.assertEqual(self.core.fields_for("fetch"), [{"path": "/hello.txt"}])

    def test_closing_a_fetched_file_removes_it_at_once(self):
        # WsgiDAV closes the handle when the response is done, so the copy must
        # not wait for the TTL timer: that was the leak (one copy per seek).
        handle = self.resource("/alice/hello.txt").get_content()
        local = handle.name
        self.assertEqual(handle.read(), b"hello world")
        self.assertTrue(os.path.isfile(local))
        handle.close()
        self.assertFalse(os.path.exists(local), "close() owns the staged copy")
        handle.close()  # idempotent: a second close must not raise

    def test_the_fetch_timer_only_unlinks_and_never_closes_a_live_handle(self):
        # A long read outlives the backstop timer, so the timer must not close
        # the handle it is streaming from.
        with mock.patch.object(pan_provider, "FETCH_TTL", 0.05):
            handle = self.resource("/alice/hello.txt").get_content()
            local = handle.name
            deadline = time.time() + 5
            while os.path.exists(local) and time.time() < deadline:
                time.sleep(0.02)
            self.assertFalse(os.path.exists(local), "the backstop unlinks the staged copy")
            self.assertEqual(handle.read(), b"hello world", "a live handle stays readable")
            handle.close()

    def test_listing_skips_member_names_that_could_escape_the_root(self):
        self.core.files["/.."] = {"data": b"x", "mtime": MTIME}
        self.core.files["/a\\b"] = {"data": b"x", "mtime": MTIME}
        root = self.resource("/alice")
        self.assertNotIn("..", root.get_member_names())
        self.assertNotIn("a\\b", root.get_member_names())
        for member in root.get_member_list():
            self.assertNotIn(member.name, ("..", "a\\b"))
            self.assertTrue(_within_root(member.remote, "/"))

    def test_a_truncated_listing_is_refused_instead_of_returned(self):
        # A cut-off listing would look to a sync client like deletions.
        self.core.list_truncated = True
        for call in (
            self.resource("/alice").get_member_names,
            self.resource("/alice").get_member_list,
        ):
            with self.assertRaises(DAVError) as caught:
                call()
            self.assertEqual(caught.exception.value, 507)
            self.assertIn("拆分", str(caught.exception.context_info))

    def test_the_fetch_cleanup_timer_is_a_daemon(self):
        # A non-daemon timer would keep a test run (or a container exit) alive
        # for the whole TTL.
        timers = []
        real_timer = pan_provider.threading.Timer

        def fake_timer(interval, function, args=None, kwargs=None):
            timer = real_timer(interval, function, args=args or (), kwargs=kwargs or {})
            timers.append(timer)
            return timer

        with mock.patch.object(pan_provider.threading, "Timer", fake_timer):
            handle = self.resource("/alice/hello.txt").get_content()
        try:
            self.assertEqual(len(timers), 1)
            self.assertTrue(timers[0].daemon)
        finally:
            handle.close()

    # --- placeholders for LOCK on a missing path --------------------------

    def test_a_placeholder_survives_a_second_lookup_and_is_not_listed(self):
        # WsgiDAV 4.4 do_LOCK: create_empty_resource(), then look the same URL
        # up again for {DAV:}lockdiscovery. A None there raised AttributeError
        # ('NoneType' has no attribute 'get_href') and the LOCK answered 500.
        self.provider.set_lock_manager(FakeLockManager(locked=True))
        root = self.resource("/alice")
        created = root.create_empty_resource("new.txt")
        self.assertFalse(created.exists)

        again = self.resource("/alice/new.txt")
        self.assertIsNotNone(again, "the placeholder must survive a second lookup")
        self.assertFalse(again.exists)
        self.assertEqual(again.get_content_length(), 0)
        self.assertEqual(again.name, "new.txt")
        # The lock root is what WsgiDAV's get_href() needs.
        self.assertEqual(again.get_ref_url(), created.get_ref_url())

        # A placeholder is not a directory entry: a listing is the netdisk.
        self.assertNotIn("new.txt", self.resource("/alice").get_member_names())
        self.assertNotIn("new.txt", [member.name for member in self.resource("/alice").get_member_list()])

    def test_a_placeholder_without_a_live_lock_is_gone(self):
        manager = FakeLockManager(locked=True)
        self.provider.set_lock_manager(manager)
        self.resource("/alice").create_empty_resource("new.txt")
        self.assertIsNotNone(self.resource("/alice/new.txt"))

        # UNLOCK (or an expired lock): the netdisk still has no such file, so
        # the placeholder must not keep inventing one.
        manager.locked = False
        self.assertIsNone(self.resource("/alice/new.txt"))
        self.assertEqual(self.provider._virtual, set(), "the stale marker is dropped")

    def test_a_put_clears_the_placeholder(self):
        self.provider.set_lock_manager(FakeLockManager(locked=True))
        fresh = self.resource("/alice").create_empty_resource("new.txt")
        self.assertEqual(len(self.provider._virtual), 1)
        self.write(fresh, b"written")
        fresh.end_write()
        self.assertEqual(self.provider._virtual, set(), "the write ends the placeholder")
        # FakeCore stored the file, so the path is a netdisk entry now.
        self.assertTrue(self.resource("/alice/new.txt").exists)

    def test_a_failed_put_clears_the_placeholder_too(self):
        self.provider.set_lock_manager(FakeLockManager(locked=True))
        self.core.failures["upload"] = CoreError(503, "ADAPTER_UNAVAILABLE", "adapter down")
        fresh = self.resource("/alice").create_empty_resource("new.txt")
        self.write(fresh, b"half")
        with self.assertRaises(DAVError):
            fresh.end_write()
        self.assertEqual(self.provider._virtual, set())

    def test_delete_clears_the_placeholder(self):
        self.provider.set_lock_manager(FakeLockManager(locked=True))
        self.resource("/alice").create_empty_resource("new.txt")
        placeholder = self.resource("/alice/new.txt")
        self.assertIsNotNone(placeholder)
        # Nothing exists on the netdisk, so the delete fails (404) - the marker
        # must still go, or the URL would answer forever.
        with self.assertRaises(DAVError):
            placeholder.delete()
        self.assertEqual(self.provider._virtual, set())

    # --- write ------------------------------------------------------------

    def test_mkcol_sends_mkdir(self):
        created = self.resource("/alice").create_collection("shows")
        self.assertTrue(created.is_collection)
        self.assertEqual(created.remote, "/shows")
        self.assertEqual(self.core.fields_for("mkdir"), [{"path": "/shows"}])

    def test_put_uploads_the_spool_file_and_removes_it(self):
        fresh = self.resource("/alice").create_empty_resource("upload.txt")
        self.write(fresh, b"new content")
        fresh.end_write()
        self.assertEqual(self.core.fields_for("upload"), [{"path": "/upload.txt", "spool": mock.ANY}])
        self.assertTrue(self.core.uploads[0]["existed"], "the spool must still exist at upload time")
        self.assertEqual(self.core.uploads[0]["data"], b"new content")
        self.assertEqual(self.spool_files(), [])

    def test_put_fsyncs_the_spool_before_the_upload(self):
        fresh = self.resource("/alice").create_empty_resource("upload.txt")
        self.write(fresh, b"new content")
        order = []
        real_post = self.core.post

        def post(credential, op, **fields):
            order.append(op)
            return real_post(credential, op, **fields)

        self.core.post = post
        with mock.patch("os.fsync", side_effect=lambda fd: order.append("fsync")) as fsync:
            fresh.end_write()
        self.assertEqual(order, ["fsync", "upload"])
        self.assertIsInstance(fsync.call_args[0][0], int)

    def test_begin_write_creates_a_private_spool_file(self):
        fresh = self.resource("/alice").create_empty_resource("upload.txt")
        stream = fresh.begin_write()
        try:
            mode = os.stat(fresh._write_path).st_mode & 0o777
            self.assertEqual(oct(mode), oct(0o600))
        finally:
            stream.close()
        second = self.resource("/alice").create_empty_resource("upload.txt")
        second.begin_write().close()
        self.assertNotEqual(fresh._write_path, second._write_path)
        fresh.end_write(with_errors=True)
        second.end_write(with_errors=True)

    def test_put_refuses_a_declared_body_over_the_limit(self):
        # The core only sees a finished file, so a client that declares 40 GiB
        # must be refused before the spool fills up.
        root = self.limited_root(4, CONTENT_LENGTH="10")
        fresh = root.create_empty_resource("upload.txt")
        with self.assertRaises(DAVError) as caught:
            fresh.begin_write()
        self.assertEqual(caught.exception.value, 413)
        self.assertEqual(self.spool_files(), [], "a refused body creates no spool file")
        self.assertEqual(self.core.fields_for("upload"), [])

    def test_a_chunked_body_over_the_limit_is_cut_off_while_writing(self):
        # No CONTENT_LENGTH: only counting the bytes can enforce the cap.
        root = self.limited_root(4)
        fresh = root.create_empty_resource("upload.txt")
        stream = fresh.begin_write()
        with self.assertRaises(DAVError) as caught:
            stream.write(b"12345")
        self.assertEqual(caught.exception.value, 413)
        # WsgiDAV calls end_write(with_errors=True) after a failed body copy.
        fresh.end_write(with_errors=True)
        self.assertEqual(self.spool_files(), [])
        self.assertEqual(self.core.fields_for("upload"), [])

    def test_a_chunked_body_within_the_limit_still_uploads(self):
        root = self.limited_root(8)
        fresh = root.create_empty_resource("upload.txt")
        stream = fresh.begin_write()
        stream.write(b"1234")
        stream.write(b"5678")
        stream.close()
        fresh.end_write()
        self.assertEqual(self.core.uploads[0]["data"], b"12345678")
        self.assertEqual(self.spool_files(), [])

    def test_the_upload_limit_parses_the_environment_and_keeps_a_sane_default(self):
        self.assertEqual(pan_provider.MAX_UPLOAD_BYTES, 2 * 1024 ** 3)
        self.assertEqual(self.provider.max_upload_bytes, pan_provider.MAX_UPLOAD_BYTES)
        for unparsable in (None, "", "nope", "0", "-4"):
            self.assertEqual(
                pan_provider.parse_max_upload_bytes(unparsable), pan_provider.MAX_UPLOAD_BYTES
            )
        self.assertEqual(pan_provider.parse_max_upload_bytes("1048576"), 1048576)

    def test_the_core_timeout_outwaits_the_transfer_hard_cap(self):
        # The core's hard cap is 6 h (WEBDAV_TRANSFER_TIMEOUT_MS); this HTTP
        # client must not give up first, or every long transfer turns into 502.
        self.assertGreater(pan_provider.CORE_TIMEOUT, 6 * 60 * 60)

    def test_put_cleans_the_spool_when_the_core_fails(self):
        self.core.failures["upload"] = CoreError(503, "ADAPTER_UNAVAILABLE", "adapter down")
        fresh = self.resource("/alice").create_empty_resource("upload.txt")
        self.write(fresh, b"new content")
        with self.assertRaises(DAVError) as caught:
            fresh.end_write()
        self.assertEqual(caught.exception.value, 503)
        self.assertEqual(self.spool_files(), [])

    def test_put_with_errors_skips_the_upload_and_cleans_up(self):
        fresh = self.resource("/alice").create_empty_resource("upload.txt")
        self.write(fresh, b"half")
        fresh.end_write(with_errors=True)
        self.assertEqual(self.core.fields_for("upload"), [])
        self.assertEqual(self.spool_files(), [])

    def test_delete_sends_delete(self):
        self.resource("/alice/hello.txt").delete()
        self.assertEqual(self.core.fields_for("delete"), [{"path": "/hello.txt"}])
        self.assertNotIn("/hello.txt", self.core.files)

    def test_move_sends_move_with_the_remote_destination(self):
        moved = self.resource("/alice/hello.txt").handle_move("/alice/hi.txt")
        self.assertTrue(moved)
        self.assertEqual(
            self.core.fields_for("move"),
            [{"path": "/hello.txt", "to": "/hi.txt"}],
        )

    def test_copy_sends_copy_with_the_remote_destination(self):
        copied = self.resource("/alice/hello.txt").handle_copy("/alice/copy.txt", depth_infinity=False)
        self.assertTrue(copied)
        self.assertEqual(
            self.core.fields_for("copy"),
            [{"path": "/hello.txt", "to": "/copy.txt"}],
        )

    def test_move_into_another_users_root_is_forbidden(self):
        with self.assertRaises(DAVError) as caught:
            self.resource("/alice/hello.txt").handle_move("/bob/hello.txt")
        self.assertEqual(caught.exception.value, 403)
        self.assertEqual(self.core.fields_for("move"), [])

    def test_a_core_error_maps_to_its_dav_status(self):
        self.core.failures["list"] = CoreError(503, "ADAPTER_UNAVAILABLE", "adapter down")
        with self.assertRaises(DAVError) as caught:
            self.resource("/alice").get_member_names()
        self.assertEqual(caught.exception.value, 503)

    def test_an_error_status_outside_http_4xx_5xx_becomes_502(self):
        self.assertEqual(pan_provider._dav_error(CoreError(0, "UPSTREAM_ERROR", "x")).value, 502)
        self.assertEqual(pan_provider._dav_error(CoreError(404, "NOT_FOUND", "x")).value, 404)

    def test_a_core_error_on_stat_is_not_swallowed(self):
        self.core.failures["stat"] = CoreError(429, "RATE_LIMITED", "slow down")
        with self.assertRaises(DAVError) as caught:
            self.resource("/alice/hello.txt")
        self.assertEqual(caught.exception.value, 429)

    def test_a_missing_stat_is_not_found(self):
        self.core.failures["stat"] = CoreError(404, "NOT_FOUND", "gone")
        self.assertIsNone(self.resource("/alice/hello.txt"))

    # --- quota ------------------------------------------------------------

    def test_quota_properties_on_the_credential_root(self):
        root = self.resource("/alice")
        self.assertEqual(root.get_property_value("{DAV:}quota-available-bytes"), "750")
        self.assertEqual(root.get_property_value("{DAV:}quota-used-bytes"), "250")
        self.assertIn("quota", self.core.ops())

    def test_quota_is_absent_below_the_root(self):
        self.assertIsNone(self.resource("/alice/media").get_property_value("{DAV:}quota-used-bytes"))
        self.assertNotIn("quota", self.core.ops())


class ReadOnlyProviderTest(ProviderTest):
    """Same suite, a read-only credential: every write is refused at the provider."""

    read_only = True

    def test_mkcol_sends_mkdir(self):
        self.assert_read_only(lambda: self.resource("/alice").create_collection("shows"))
        self.assertEqual(self.core.fields_for("mkdir"), [])

    def test_mkcol_is_refused_before_the_core_is_called(self):
        self.assert_read_only(lambda: self.resource("/alice").create_collection("shows"))
        self.assertEqual(self.core.ops(), [])

    def test_delete_sends_delete(self):
        self.assert_read_only(lambda: self.resource("/alice/hello.txt").delete())
        self.assertEqual(self.core.fields_for("delete"), [])

    def test_move_sends_move_with_the_remote_destination(self):
        self.assert_read_only(lambda: self.resource("/alice/hello.txt").handle_move("/alice/hi.txt"))
        self.assertEqual(self.core.fields_for("move"), [])

    def test_move_into_another_users_root_is_forbidden(self):
        self.assert_read_only(lambda: self.resource("/alice/hello.txt").handle_move("/bob/hello.txt"))

    def test_copy_sends_copy_with_the_remote_destination(self):
        self.assert_read_only(
            lambda: self.resource("/alice/hello.txt").handle_copy("/alice/copy.txt", depth_infinity=False)
        )
        self.assertEqual(self.core.fields_for("copy"), [])

    def test_put_uploads_the_spool_file_and_removes_it(self):
        self.assert_read_only(lambda: self.resource("/alice").create_empty_resource("upload.txt"))

    def test_put_fsyncs_the_spool_before_the_upload(self):
        self.assert_read_only(lambda: self.resource("/alice").create_empty_resource("upload.txt"))

    def test_put_cleans_the_spool_when_the_core_fails(self):
        self.assert_read_only(lambda: self.resource("/alice").create_empty_resource("upload.txt"))

    def test_put_with_errors_skips_the_upload_and_cleans_up(self):
        self.assert_read_only(lambda: self.resource("/alice").create_empty_resource("upload.txt"))

    def test_begin_write_creates_a_private_spool_file(self):
        self.assert_read_only(lambda: self.resource("/alice").create_empty_resource("upload.txt"))

    def test_begin_write_is_refused(self):
        fresh = self.resource("/alice")
        self.assert_read_only(lambda: fresh.create_empty_resource("upload.txt").begin_write())

    def test_put_refuses_a_declared_body_over_the_limit(self):
        # Read-only wins over the size check: the refusal happens first.
        root = self.limited_root(4, CONTENT_LENGTH="10")
        self.assert_read_only(lambda: root.create_empty_resource("upload.txt").begin_write())

    def test_a_chunked_body_over_the_limit_is_cut_off_while_writing(self):
        root = self.limited_root(4)
        self.assert_read_only(lambda: root.create_empty_resource("upload.txt").begin_write())

    # LOCK on a missing path creates the placeholder through the same
    # create_empty_resource(), so a read-only credential never gets one.
    def test_a_placeholder_survives_a_second_lookup_and_is_not_listed(self):
        self.assert_read_only(lambda: self.resource("/alice").create_empty_resource("new.txt"))

    def test_a_placeholder_without_a_live_lock_is_gone(self):
        self.assert_read_only(lambda: self.resource("/alice").create_empty_resource("new.txt"))

    def test_a_put_clears_the_placeholder(self):
        self.assert_read_only(lambda: self.resource("/alice").create_empty_resource("new.txt"))

    def test_a_failed_put_clears_the_placeholder_too(self):
        self.assert_read_only(lambda: self.resource("/alice").create_empty_resource("new.txt"))

    def test_delete_clears_the_placeholder(self):
        self.assert_read_only(lambda: self.resource("/alice").create_empty_resource("new.txt"))

    def test_a_lock_placeholder_is_refused_and_never_registered(self):
        # LOCK on a missing URL goes through create_empty_resource(); a read-only
        # credential must not get a placeholder there.
        self.assert_read_only(lambda: self.resource("/alice").create_empty_resource("new.txt"))
        self.assertEqual(self.provider._virtual, set())

    def test_a_chunked_body_within_the_limit_still_uploads(self):
        root = self.limited_root(8)
        self.assert_read_only(lambda: root.create_empty_resource("upload.txt").begin_write())

    def test_proppatch_is_refused(self):
        self.assert_read_only(
            lambda: self.resource("/alice/media").set_property_value("{DAV:}displayname", "x")
        )

    def test_remove_property_is_refused(self):
        self.assert_read_only(lambda: self.resource("/alice/media").remove_property("{DAV:}displayname"))

    # --- inherited read behaviour, re-asserted on a read-only credential ---

    def assert_read_only(self, call):
        with self.assertRaises(DAVError) as caught:
            call()
        self.assertEqual(caught.exception.value, 403)
        return caught.exception


def all_record(username="alice", read_only=False):
    return {
        "username": username, "scope": "all", "root": "/",
        "readOnly": read_only, "enabled": True,
    }


class AllAccountsTest(unittest.TestCase):
    def setUp(self):
        self.spool = tempfile.mkdtemp(prefix="webdav-all-")
        self.core = FakeCore(self.spool)
        self.core.add_file("/hello.txt", b"hello world")
        self.core.add_dir("/media")
        self.core.add_file("/media/e01.mkv", b"0123456789")
        self.core.mounts = [
            {"folder": "main", "name": "主号", "provider": "baidu", "accountId": 1, "status": "ok"},
            {"folder": "backup", "name": "备份", "provider": "quark", "accountId": 2, "status": "ok"},
        ]
        self.users = FakeUsers({"alice": all_record()})
        self.provider = PanProvider(self.core, self.users, self.spool)
        self.environ = {
            "wsgidav.provider": self.provider,
            "wsgidav.config": {},
            "wsgidav.auth.user_name": "alice",
        }

    def tearDown(self):
        shutil.rmtree(self.spool, ignore_errors=True)

    def resource(self, path):
        return self.provider.get_resource_inst(path, self.environ)

    def test_root_lists_account_folders_and_maps_each_account(self):
        root = self.resource("/alice")
        self.assertEqual(root.get_member_names(), ["main", "backup"])
        main = self.resource("/alice/main")
        self.assertEqual(main.get_member_names(), ["hello.txt", "media"])
        self.assertEqual(self.core.fields_for("list")[-1]["path"], "/")
        self.resource("/alice/backup").get_member_names()
        self.assertEqual(self.core.fields_for("list")[-1]["path"], "/")

    def test_an_unknown_account_folder_is_404(self):
        self.assertIsNone(self.resource("/alice/nope"))

    def test_a_write_uses_the_selected_account(self):
        created = self.resource("/alice/main").create_collection("shows")
        self.assertEqual(created.remote, "/shows")
        self.assertEqual(self.core.fields_for("mkdir")[-1]["path"], "/shows")
        self.assertEqual(self.core.auth[-1][1]["accountId"], 1)
        self.assertEqual(self.core.auth[-1][1]["provider"], "baidu")

    def test_the_account_list_is_cached(self):
        self.resource("/alice").get_member_names()
        self.resource("/alice").get_member_names()
        self.assertEqual(self.core.ops().count("roots"), 1, "the root metadata is cached")

    def test_a_lock_placeholder_in_one_account_does_not_exist_in_another(self):
        self.resource("/alice/main").create_empty_resource("new.txt")
        self.assertIsNotNone(self.resource("/alice/main/new.txt"))
        self.assertIsNone(self.resource("/alice/backup/new.txt"))

    def test_cross_account_move_is_forbidden(self):
        with self.assertRaises(DAVError) as caught:
            self.resource("/alice/main/hello.txt").handle_move("/alice/backup/hi.txt")
        self.assertEqual(caught.exception.value, 403)
        self.assertEqual(self.core.fields_for("move"), [])

    def test_the_virtual_root_and_account_root_are_not_writable(self):
        with self.assertRaises(DAVError):
            self.resource("/alice").create_collection("new")
        with self.assertRaises(DAVError):
            self.resource("/alice/main").delete()


if __name__ == "__main__":
    unittest.main()
