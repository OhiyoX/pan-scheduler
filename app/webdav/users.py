"""Read the core's derived WebDAV users file (never the database)."""
from __future__ import annotations

import hashlib
import hmac
import json
import os
import threading
from typing import Any


class Users:
    def __init__(self, path: str):
        self.path = path
        self._lock = threading.Lock()
        self._mtime: int | None = None
        self._users: dict[str, dict[str, Any]] = {}

    def _load(self) -> dict[str, dict[str, Any]]:
        with self._lock:
            try:
                mtime = os.stat(self.path).st_mtime_ns
            except OSError:
                # A missing file means no credentials at all; keep no stale set
                # after a revoke of the last credential.
                self._users = {}
                self._mtime = None
                return self._users
            if self._mtime == mtime:
                return self._users
            try:
                with open(self.path, "r", encoding="utf-8") as handle:
                    data = json.load(handle)
                users = data.get("users") if isinstance(data, dict) else {}
                self._users = users if isinstance(users, dict) else {}
                self._mtime = mtime
            except (OSError, ValueError):
                # Keep the previous known-good set; a half-written file must not
                # silently turn every client into an anonymous user.
                pass
            return self._users

    def get(self, username: str) -> dict[str, Any] | None:
        record = self._load().get(username)
        return record if isinstance(record, dict) and record.get("enabled", True) else None

    def verify(self, username: str, password: str) -> dict[str, Any] | None:
        record = self.get(username)
        if not record:
            return None
        stored = str(record.get("hash") or "")
        try:
            kind, n, r, p, salt, digest = stored.split("$")
            if kind != "scrypt":
                return None
            actual = hashlib.scrypt(
                password.encode("utf-8"),
                salt=bytes.fromhex(salt) if _is_hex(salt) else _b64(salt),
                n=int(n), r=int(r), p=int(p), dklen=len(_b64(digest)),
            )
            expected = bytes.fromhex(digest) if _is_hex(digest) else _b64(digest)
            if hmac.compare_digest(actual, expected):
                return record
        except (ValueError, TypeError):
            return None
        return None


def _is_hex(value: str) -> bool:
    try:
        bytes.fromhex(value)
        return len(value) % 2 == 0
    except ValueError:
        return False


def _b64(value: str) -> bytes:
    import base64

    raw = value.replace("-", "+").replace("_", "/")
    raw += "=" * (-len(raw) % 4)
    return base64.b64decode(raw)
