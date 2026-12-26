"""`PanProvider._remote()`: the only place a WebDAV path becomes a remote path."""
from __future__ import annotations

import os
import shutil
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from pan_provider import PanProvider, _root, _within_root  # noqa: E402
from wsgidav.dav_error import DAVError  # noqa: E402


class DummyUsers:
    def __init__(self, records):
        self.records = records

    def get(self, name):
        return self.records.get(name)


def record(username="alice", root="/", read_only=False):
    return {
        "username": username,
        "provider": "baidu",
        "accountId": 1,
        "root": root,
        "readOnly": read_only,
        "enabled": True,
    }


class RemotePathTest(unittest.TestCase):
    def setUp(self):
        self.spool = tempfile.mkdtemp(prefix="webdav-paths-")
        users = DummyUsers({"alice": record()})
        self.provider = PanProvider(core=object(), users=users, spool=self.spool)

    def tearDown(self):
        shutil.rmtree(self.spool, ignore_errors=True)

    def remote(self, path, rec=None):
        return self.provider._remote(path, rec or record())

    def assert_status(self, status, path, rec=None):
        with self.assertRaises(DAVError) as caught:
            self.remote(path, rec)
        self.assertEqual(caught.exception.value, status, f"{path!r}")

    # --- accepted ---------------------------------------------------------

    def test_accepts_the_credential_root(self):
        self.assertEqual(self.remote("/alice"), ("/alice", "/"))

    def test_accepts_a_trailing_slash_on_the_root(self):
        self.assertEqual(self.remote("/alice/"), ("/alice", "/"))

    def test_accepts_a_nested_file(self):
        self.assertEqual(self.remote("/alice/TV/e01.mkv"), ("/alice/TV/e01.mkv", "/TV/e01.mkv"))

    def test_accepts_a_decoded_space_name(self):
        self.assertEqual(
            self.remote("/alice/TV/a b.txt"),
            ("/alice/TV/a b.txt", "/TV/a b.txt"),
        )

    def test_does_not_decode_a_literal_percent_name_twice(self):
        self.assertEqual(
            self.remote("/alice/TV/a%20b.txt"),
            ("/alice/TV/a%20b.txt", "/TV/a%20b.txt"),
        )

    def test_accepts_repeated_slashes(self):
        self.assertEqual(self.remote("//alice//TV///e.txt"), ("/alice/TV/e.txt", "/TV/e.txt"))

    def test_joins_a_non_root_credential_root(self):
        rec = record(root="/TV")
        self.assertEqual(self.remote("/alice", rec), ("/alice", "/TV"))
        self.assertEqual(self.remote("/alice/shows/e01.mkv", rec), ("/alice/shows/e01.mkv", "/TV/shows/e01.mkv"))

    def test_normalises_a_root_with_a_trailing_slash(self):
        # Before the fix "/TV/" made every child fail the root check with 403.
        rec = record(root="/TV/")
        self.assertEqual(self.remote("/alice/shows/e01.mkv", rec), ("/alice/shows/e01.mkv", "/TV/shows/e01.mkv"))

    def test_adds_a_missing_leading_slash_to_the_root(self):
        rec = record(root="TV")
        self.assertEqual(self.remote("/alice/x", rec), ("/alice/x", "/TV/x"))

    # --- rejected ---------------------------------------------------------

    def test_rejects_dotdot(self):
        self.assert_status(403, "/alice/../bob/x")
        self.assert_status(403, "/alice/TV/../../etc/passwd")

    def test_literal_percent_dotdot_is_not_decoded_again(self):
        # PATH_INFO is decoded once by the server; provider only validates.
        dav_path, remote = self.remote("/alice/%2e%2e/bob/x")
        self.assertEqual(dav_path, "/alice/%2e%2e/bob/x")
        self.assertEqual(remote, "/%2e%2e/bob/x")
        self.assertTrue(_within_root(remote, "/"))
        rec = record(root="/TV")
        self.assertEqual(self.remote("/alice/%2e%2e/bob/x", rec)[1], "/TV/%2e%2e/bob/x")

    def test_rejects_a_backslash(self):
        self.assert_status(400, "/alice/TV\\..\\bob")

    def test_rejects_nul(self):
        self.assert_status(400, "/alice/TV/e\x00.txt")
        self.assertEqual(self.remote("/alice/TV/e%00.txt")[1], "/TV/e%00.txt")

    def test_rejects_another_users_root(self):
        self.assert_status(403, "/bob/x")
        self.assert_status(403, "/bob")

    def test_rejects_an_empty_path(self):
        self.assert_status(404, "/")
        self.assert_status(404, "")


class RootGuardTest(unittest.TestCase):
    def test_normalises_the_root(self):
        self.assertEqual(_root({"root": "/"}), "/")
        self.assertEqual(_root({"root": ""}), "/")
        self.assertEqual(_root({"root": "TV"}), "/TV")
        self.assertEqual(_root({"root": "/TV/"}), "/TV")
        self.assertEqual(_root({"root": "/TV/../etc"}), "/etc")

    def test_inside_a_root(self):
        self.assertTrue(_within_root("/TV", "/TV"))
        self.assertTrue(_within_root("/TV/e01.mkv", "/TV"))

    def test_outside_a_root(self):
        self.assertFalse(_within_root("/TV2/e01.mkv", "/TV"))
        self.assertFalse(_within_root("/", "/TV"))
        self.assertFalse(_within_root("/etc/passwd", "/TV"))

    def test_root_slash_contains_everything(self):
        self.assertTrue(_within_root("/anything", "/"))


if __name__ == "__main__":
    unittest.main()
