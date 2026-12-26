"""Basic Auth against the core's derived `users.json`.

The hash format is the one `src/auth/crypto.mjs` writes:
`scrypt$N$r$p$<salt base64url>$<hash base64url>` (16-byte salt, 64-byte digest).
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from auth import DavDomainController  # noqa: E402


SALT = b"0123456789abcdef"


def _b64url(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def node_hash(password: str, salt: bytes = SALT, n: int = 16384, r: int = 8, p: int = 1) -> str:
    """Mirror `hashPassword()` in src/auth/crypto.mjs."""
    digest = hashlib.scrypt(password.encode("utf-8"), salt=salt, n=n, r=r, p=p, dklen=64)
    return f"scrypt${n}${r}${p}${_b64url(salt)}${_b64url(digest)}"


class AuthTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="webdav-auth-")
        self.users_file = os.path.join(self.tmp, "users.json")
        self.write_users(
            {
                "alice": {"username": "alice", "hash": node_hash("s3cret"), "root": "/", "readOnly": False, "enabled": True},
                "carol": {"username": "carol", "hash": node_hash("readonly"), "root": "/TV", "readOnly": True, "enabled": True},
                "dave": {"username": "dave", "hash": node_hash("off"), "root": "/", "readOnly": False, "enabled": False},
            }
        )
        self.dc = DavDomainController(None, {"dav_users_file": self.users_file})

    def tearDown(self):
        for name in os.listdir(self.tmp):
            os.remove(os.path.join(self.tmp, name))
        os.rmdir(self.tmp)

    def write_users(self, users):
        with open(self.users_file, "w", encoding="utf-8") as handle:
            json.dump({"users": users}, handle)

    def environ(self, path="/alice/file.txt"):
        return {"PATH_INFO": path, "REQUEST_METHOD": "GET"}

    def test_basic_auth_accepts_the_node_scrypt_format(self):
        environ = self.environ()
        self.assertTrue(self.dc.basic_auth_user("/", "alice", "s3cret", environ))
        self.assertEqual(environ["wsgidav.auth.user_name"], "alice")
        self.assertEqual(environ["wsgidav.auth.roles"], ("editor",))

    def test_basic_auth_rejects_a_wrong_password(self):
        environ = self.environ()
        self.assertFalse(self.dc.basic_auth_user("/", "alice", "s3creT", environ))
        self.assertNotIn("wsgidav.auth.user_name", environ)

    def test_basic_auth_rejects_an_unknown_user(self):
        self.assertFalse(self.dc.basic_auth_user("/", "mallory", "s3cret", self.environ("/mallory/x")))

    def test_basic_auth_rejects_a_disabled_user(self):
        self.assertFalse(self.dc.basic_auth_user("/", "dave", "off", self.environ("/dave/x")))

    def test_basic_auth_rejects_another_users_root(self):
        environ = self.environ("/bob/file.txt")
        self.assertFalse(self.dc.basic_auth_user("/", "alice", "s3cret", environ))
        self.assertNotIn("wsgidav.auth.user_name", environ)

    def test_basic_auth_rejects_a_sibling_with_the_same_prefix(self):
        # "/alice2/..." must not be treated as "/alice".
        self.assertFalse(self.dc.basic_auth_user("/", "alice", "s3cret", self.environ("/alice2/file.txt")))

    def test_basic_auth_uses_the_decoded_first_segment(self):
        environ = self.environ("/alice/file.txt")
        self.assertTrue(self.dc.basic_auth_user("/", "alice", "s3cret", environ))

    def test_basic_auth_does_not_decode_percent_again(self):
        # PATH_INFO is already decoded once by the server; %61 is literal.
        environ = self.environ("/%61lice/file.txt")
        self.assertFalse(self.dc.basic_auth_user("/", "alice", "s3cret", environ))

    def test_read_only_sets_the_reader_role(self):
        environ = self.environ("/carol/x")
        self.assertTrue(self.dc.basic_auth_user("/", "carol", "readonly", environ))
        self.assertEqual(environ["wsgidav.auth.roles"], ("reader",))

    def pin_mtime(self, stamp_ns):
        os.utime(self.users_file, ns=(stamp_ns, stamp_ns))

    def wrote_users(self, stamp_ns, users):
        self.write_users(users)
        self.pin_mtime(stamp_ns)

    def test_a_rotation_inside_the_same_second_is_picked_up(self):
        # st_mtime (a float) cannot tell these two mtimes apart; st_mtime_ns can.
        # The exporter rewrites users.json after every create and rotate, so a
        # seconds-only cache serves a revoked password.
        stamp = 1_700_000_000_000_000_000
        self.pin_mtime(stamp)
        self.assertTrue(self.dc.basic_auth_user("/", "alice", "s3cret", self.environ()))
        self.wrote_users(
            stamp + 100,
            {
                "alice": {"username": "alice", "hash": node_hash("rotated"), "root": "/", "readOnly": False, "enabled": True},
            },
        )
        self.assertFalse(self.dc.basic_auth_user("/", "alice", "s3cret", self.environ()))
        self.assertTrue(self.dc.basic_auth_user("/", "alice", "rotated", self.environ()))

    def test_a_deleted_user_file_drops_every_user(self):
        self.assertTrue(self.dc.basic_auth_user("/", "alice", "s3cret", self.environ()))
        os.remove(self.users_file)
        self.assertFalse(self.dc.basic_auth_user("/", "alice", "s3cret", self.environ()))

    def test_a_recreated_user_file_is_not_answered_from_the_old_cache(self):
        # Same mtime as the deleted file (a restore from backup does this):
        # the cached set must not survive the file being gone.
        stamp = 1_700_000_100_000_000_000
        self.pin_mtime(stamp)
        self.assertTrue(self.dc.basic_auth_user("/", "alice", "s3cret", self.environ()))
        os.remove(self.users_file)
        self.assertFalse(self.dc.basic_auth_user("/", "alice", "s3cret", self.environ()))
        self.wrote_users(
            stamp,
            {
                "alice": {"username": "alice", "hash": node_hash("restored"), "root": "/", "readOnly": False, "enabled": True},
            },
        )
        self.assertFalse(self.dc.basic_auth_user("/", "alice", "s3cret", self.environ()))
        self.assertTrue(self.dc.basic_auth_user("/", "alice", "restored", self.environ()))


if __name__ == "__main__":
    unittest.main()
