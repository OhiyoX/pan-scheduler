"""A WsgiDAV provider that maps WebDAV paths to pan-scheduler's adapters."""
from __future__ import annotations

import mimetypes
import os
import posixpath
import threading
import time
import uuid

import requests
from wsgidav.dav_error import (
    DAVError,
    HTTP_BAD_REQUEST,
    HTTP_FORBIDDEN,
    HTTP_INSUFFICIENT_STORAGE,
    HTTP_NOT_FOUND,
    HTTP_REQUEST_ENTITY_TOO_LARGE,
)
from wsgidav.dav_provider import DAVCollection, DAVNonCollection, DAVProvider

#: How long a fetched file may live before its path is unlinked. A backstop for
#: a handle nobody closed: the response closes the handle, and its `close()`
#: removes the copy. The timer never closes a handle a live response may read.
FETCH_TTL = 3600.0

#: Body limit for one PUT (`DAV_MAX_UPLOAD_BYTES`), 2 GiB: the same number the
#: core's `UPLOAD_MAX_BYTES` uses.
MAX_UPLOAD_BYTES = 2 * 1024 ** 3

#: The core holds one request for a whole transfer, whose hard cap is 6 h
#: (`WEBDAV_TRANSFER_TIMEOUT_MS`). This HTTP client must outwait it.
CORE_TIMEOUT = 7 * 60 * 60

#: A directory the core cannot enumerate completely is refused, not truncated.
LIST_TOO_LARGE_MESSAGE = "目录项过多，WebDAV 无法完整列举；请在网盘侧拆分该目录"


def _root(record: dict) -> str:
    """The credential root as an absolute, normalised remote path."""
    root = str(record.get("root") or "/").strip()
    root = "/" + root.lstrip("/")
    return posixpath.normpath(root)


def _is_all(record: dict) -> bool:
    """True for a credential that reaches every account through a virtual root."""
    return str(record.get("scope") or "") == "all"


def _prefix_parts(record: dict) -> list[str]:
    """The URL segments a record owns: [user] or [user, account folder]."""
    raw = record.get("_prefix_parts")
    if isinstance(raw, (list, tuple)):
        parts = [str(part) for part in raw if str(part)]
        if parts:
            return parts
    name = str(record.get("username") or "")
    return [name] if name else []


def _within_root(remote: str, root: str) -> bool:
    """True when `remote` is `root` itself or below it."""
    if root == "/":
        return remote.startswith("/")
    return remote == root or remote.startswith(root + "/")


def _fsync_file(path: str) -> None:
    """Flush a finished spool file to disk before the core starts reading it."""
    fd = os.open(path, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _remove_quietly(path: str) -> None:
    try:
        os.remove(path)
    except OSError:
        pass


def _content_length(environ: dict) -> int | None:
    """The declared body size, or None when the request is chunked."""
    raw = str((environ or {}).get("CONTENT_LENGTH") or "").strip()
    if not raw:
        return None
    try:
        value = int(raw)
    except ValueError:
        return None
    return value if value >= 0 else None


def parse_max_upload_bytes(value, default: int = MAX_UPLOAD_BYTES) -> int:
    """`DAV_MAX_UPLOAD_BYTES`; an unparsable or non-positive value keeps the default."""
    try:
        parsed = int(str(value).strip())
    except (TypeError, ValueError):
        return default
    return parsed if parsed > 0 else default


def _content_length_refusal(limit: int) -> DAVError:
    return DAVError(
        HTTP_REQUEST_ENTITY_TOO_LARGE,
        f"上传文件超过上限 {limit} 字节（DAV_MAX_UPLOAD_BYTES）",
    )


class _CountingWriter:
    """A spool file that refuses to grow past the upload limit.

    `Content-Length` is a claim, and a chunked PUT carries none, so the body is
    measured while it arrives instead of being checked only after the whole file
    is on disk. The wrapper stays transparent for the file API (`close`, `tell`,
    `fileno`, …) because the caller may use any of it.
    """

    def __init__(self, handle, limit: int):
        self._handle = handle
        self._limit = int(limit or 0)
        self._written = 0

    @property
    def written(self) -> int:
        return self._written

    def write(self, data) -> int:
        self._written += len(data)
        if self._limit > 0 and self._written > self._limit:
            raise _content_length_refusal(self._limit)
        return self._handle.write(data)

    def writelines(self, lines) -> None:
        for line in lines:
            self.write(line)

    def close(self) -> None:
        self._handle.close()

    def __getattr__(self, name):
        handle = self.__dict__.get("_handle")
        if handle is None:
            raise AttributeError(name)
        return getattr(handle, name)


class CoreError(Exception):
    def __init__(self, status: int, code: str, message: str):
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message


class Core:
    def __init__(self, url: str, token: str, timeout: int):
        self.url = url.rstrip("/") + "/internal/dav"
        self.token = token
        self.timeout = timeout

    def post(self, credential: dict, op: str, **fields) -> dict:
        body = {"credential": credential, "op": op, **fields}
        try:
            response = requests.post(
                self.url, json=body, headers={"x-dav-token": self.token}, timeout=self.timeout,
            )
        except requests.RequestException as exc:
            raise CoreError(502, "UPSTREAM_ERROR", f"核心不可达：{exc}") from exc
        try:
            data = response.json()
        except ValueError:
            data = {}
        if response.status_code >= 400 or not data.get("ok"):
            raise CoreError(
                response.status_code,
                str(data.get("error") or "UPSTREAM_ERROR"),
                str(data.get("message") or f"核心返回 {response.status_code}"),
            )
        return data


class PanProvider(DAVProvider):
    def __init__(self, core: Core, users, spool: str, max_upload_bytes: int = MAX_UPLOAD_BYTES):
        super().__init__()
        self.core = core
        self.users = users
        self.spool = spool
        # 0 (or negative) disables the check; parsing `DAV_MAX_UPLOAD_BYTES`
        # never produces it, so only a deliberate test gets that behaviour.
        self.max_upload_bytes = int(max_upload_bytes or 0)
        self.share_path = "/"
        # Set by build_config from DAV_PREFIX; prefixed onto generated hrefs.
        self.href_prefix = ""
        # URLs that exist as a WebDAV placeholder only. `LOCK` on a path with no
        # netdisk file creates an empty resource, and WsgiDAV looks that URL up
        # again before anything was written (`{DAV:}lockdiscovery` asks for the
        # lock root). A second lookup that answered None made that raise
        # AttributeError -> 500. The key is (username, remote path): one
        # credential's placeholder must not exist for another credential.
        self._virtual: set[tuple[str, str]] = set()
        # The account folders of an all-accounts credential change only when an
        # account is added, renamed or removed. A short cache keeps a PROPFIND
        # burst from asking the core once per member resource.
        self._account_cache: tuple[float, list[dict]] | None = None
        self._account_lock = threading.Lock()
        os.makedirs(self.spool, exist_ok=True)

    # --- placeholders for unmapped URLs (LOCK) ----------------------------

    @staticmethod
    def _virtual_key(record: dict, remote: str) -> tuple[str, str]:
        # The account folder is part of the identity: two accounts can both have
        # /new.txt, and a LOCK placeholder for one must not exist for the other.
        return ("/".join(_prefix_parts(record)), remote)

    def mark_virtual(self, record: dict, remote: str) -> None:
        """Remember that `remote` is a placeholder until it is written."""
        self._virtual.add(self._virtual_key(record, remote))

    def clear_virtual(self, record: dict, remote: str) -> None:
        self._virtual.discard(self._virtual_key(record, remote))

    def _virtual_resource(self, record: dict, dav_path: str, remote: str, environ):
        """The empty file for a placeholder URL, or None when it is gone.

        The placeholder is only real while the lock that created it exists: once
        `UNLOCK` ran (or the lock expired) the netdisk still has no such file, so
        answering with a zero-byte resource would invent one.
        """
        key = self._virtual_key(record, remote)
        if key not in self._virtual:
            return None
        entry = {
            "name": posixpath.basename(remote) or record["username"],
            "path": remote, "isDir": False, "size": 0, "mtime": None,
            "md5": None, "remoteKey": None,
        }
        resource = PanFile(self, dav_path, remote, entry, record, environ, exists=False)
        # WsgiDAV always installs a lock manager before it serves LOCK; a plain
        # provider object (unit tests) has none, and then the marker is the only
        # evidence there is.
        if self.lock_manager is None or resource.is_locked():
            return resource
        self._virtual.discard(key)
        return None

    def _user(self, environ) -> dict:
        name = str(environ.get("wsgidav.auth.user_name") or "")
        record = self.users.get(name)
        if not record:
            raise DAVError(HTTP_FORBIDDEN, "凭据不可用")
        return record

    def _parts(self, path: str) -> list[str]:
        """Validate a URL path, before any prefix is removed.

        PATH_INFO has already been percent-decoded exactly once by the HTTP
        server; decoding here again would corrupt literal `%XX` filenames.
        """
        clean = str(path or "/")
        if "\x00" in clean:
            raise DAVError(HTTP_BAD_REQUEST, "路径不能包含 NUL")
        if "\\" in clean:
            raise DAVError(HTTP_BAD_REQUEST, "路径不能包含反斜杠")
        parts = [part for part in clean.split("/") if part not in ("", ".")]
        if any(part == ".." for part in parts):
            raise DAVError(HTTP_FORBIDDEN, "路径不允许包含 ..")
        return parts

    def _remote(self, path: str, record: dict) -> tuple[str, str]:
        parts = self._parts(path)
        if not parts:
            raise DAVError(HTTP_NOT_FOUND, "缺少凭据路径")
        prefix = _prefix_parts(record)
        if not prefix or parts[:len(prefix)] != prefix:
            raise DAVError(HTTP_FORBIDDEN, "不能访问该凭据的根以外的路径")
        root = _root(record)
        relative = "/".join(parts[len(prefix):])
        remote = posixpath.normpath(posixpath.join(root, relative)) if relative else root
        if not _within_root(remote, root):
            raise DAVError(HTTP_FORBIDDEN, "路径越界")
        return "/" + "/".join(parts), remote

    def credential(self, record: dict) -> dict:
        return {
            "username": record["username"], "scope": record.get("scope") or "account",
            "provider": record["provider"], "accountId": record["accountId"],
            "root": record.get("root") or "/",
        }

    def accounts(self, record: dict) -> list[dict]:
        """The virtual root's account folders, cached for ten seconds."""
        now = time.monotonic()
        with self._account_lock:
            cached = self._account_cache
            if cached and now - cached[0] < 10.0:
                return cached[1]
        try:
            data = self.core.post(
                {"username": str(record.get("username") or ""), "scope": "all"}, "roots",
            )
        except CoreError as exc:
            raise _dav_error(exc) from None
        rows = []
        for row in data.get("accounts") or []:
            if not isinstance(row, dict):
                continue
            folder = str(row.get("folder") or "")
            if not folder:
                continue
            rows.append({
                "folder": folder,
                "name": str(row.get("name") or folder),
                "provider": str(row.get("provider") or ""),
                "accountId": int(row.get("accountId") or 0),
                "status": str(row.get("status") or ""),
            })
        with self._account_lock:
            self._account_cache = (now, rows)
        return rows

    def account_record(self, record: dict, folder: str) -> dict | None:
        """A per-account record whose URL prefix is [username, folder]."""
        for account in self.accounts(record):
            if account["folder"] != folder:
                continue
            if not account["provider"] or account["accountId"] <= 0:
                continue
            username = str(record.get("username") or "")
            return {
                **record,
                "scope": "account",
                "provider": account["provider"],
                "accountId": account["accountId"],
                "root": "/",
                "_prefix_parts": [username, folder],
                "_display_name": folder,
            }
        return None

    def entry_for(self, record: dict, remote: str) -> dict | None:
        if remote == _root(record):
            return {
                "name": record.get("_display_name") or record["username"],
                "path": remote, "isDir": True, "size": 0, "mtime": None,
                "md5": None, "remoteKey": None,
            }
        try:
            data = self.core.post(self.credential(record), "stat", path=remote)
            return data.get("entry")
        except CoreError as exc:
            if exc.status == 404:
                return None
            raise _dav_error(exc) from None

    def get_resource_inst(self, path, environ):
        try:
            record = self._user(environ)
            if _is_all(record):
                parts = self._parts(path)
                username = str(record.get("username") or "")
                if not parts or parts[0] != username:
                    raise DAVError(HTTP_FORBIDDEN, "不能访问其他凭据的根")
                if len(parts) == 1:
                    return PanRoot(self, "/" + "/".join(parts), record, environ)
                account = self.account_record(record, parts[1])
                if account is None:
                    return None
                if len(parts) == 2:
                    entry = {
                        "name": parts[1], "path": "/", "isDir": True, "size": 0,
                        "mtime": None, "md5": None, "remoteKey": None,
                    }
                    return PanDir(self, "/" + "/".join(parts), "/", entry, account, environ)
                dav_path, remote = self._remote(path, account)
                entry = self.entry_for(account, remote)
                if not entry:
                    return self._virtual_resource(account, dav_path, remote, environ)
                self.clear_virtual(account, remote)
                return resource_for(self, dav_path, remote, entry, account, environ)

            dav_path, remote = self._remote(path, record)
            entry = self.entry_for(record, remote)
            if not entry:
                return self._virtual_resource(record, dav_path, remote, environ)
            # The netdisk file exists now (a PUT of the locked path landed), so
            # any placeholder for it is stale.
            self.clear_virtual(record, remote)
            return resource_for(self, dav_path, remote, entry, record, environ)
        except DAVError:
            raise
        except CoreError as exc:
            if exc.status == 404:
                return None
            raise _dav_error(exc) from None


def _prefixed_href(provider, href: str) -> str:
    prefix = str(getattr(provider, "href_prefix", "") or "")
    if prefix and href.startswith("/"):
        return prefix + href
    return href


class PanRoot(DAVCollection):
    """The virtual root of an all-accounts credential: folders only, no writes."""

    def __init__(self, provider, dav_path, record, environ):
        self.provider = provider
        self.record = record
        super().__init__(dav_path, environ)
        self.name = str(record.get("username") or "")

    def get_display_name(self):
        return self.name

    def get_creation_date(self):
        return self.get_last_modified()

    def get_last_modified(self):
        return None

    def get_etag(self):
        return None

    def support_etag(self):
        return False

    def get_href(self):
        return _prefixed_href(self.provider, super().get_href())

    def get_member_names(self):
        return [str(account["folder"]) for account in self.provider.accounts(self.record)]

    def get_member(self, name):
        return self.provider.get_resource_inst(posixpath.join(self.path, str(name)), self.environ)

    def get_member_list(self):
        out = []
        for account in self.provider.accounts(self.record):
            folder = str(account["folder"])
            resource = self.provider.get_resource_inst(posixpath.join(self.path, folder), self.environ)
            if resource is not None:
                out.append(resource)
        return out

    @staticmethod
    def _refuse():
        raise DAVError(HTTP_FORBIDDEN, "虚拟根目录不可写")

    def create_collection(self, name):
        self._refuse()

    def create_empty_resource(self, name):
        self._refuse()

    def delete(self):
        self._refuse()

    def handle_move(self, dest_path):
        self._refuse()

    def handle_copy(self, dest_path, *, depth_infinity):
        self._refuse()


class PanBase:
    def __init__(self, provider, dav_path, remote, entry, record, environ, *, exists=True):
        self.provider = provider
        self.remote = remote
        self.entry = entry
        self.record = record
        self.exists = exists
        self._write_path = None
        self._write_name = None
        self._write_stream = None
        super().__init__(dav_path, environ)
        self.name = str(self.entry.get("name") or posixpath.basename(self.remote) or self.record["username"])

    def get_creation_date(self):
        return self.get_last_modified()

    def get_last_modified(self):
        value = self.entry.get("mtime")
        return float(value) / 1000.0 if value else None

    def get_etag(self):
        if self.is_collection:
            return None
        key = self.entry.get("md5") or self.entry.get("remoteKey") or self.remote
        return f"{key}-{self.entry.get('size') or 0}-{self.entry.get('mtime') or 0}"

    def support_etag(self):
        return not self.is_collection

    def get_display_name(self):
        return self.name

    def get_href(self):
        return _prefixed_href(self.provider, super().get_href())

    def _guard_write(self):
        if self.record.get("readOnly"):
            raise DAVError(HTTP_FORBIDDEN, "该凭据是只读的")

    def _guard_mount_root(self):
        # The root is the mount point, not a netdisk folder: deleting or moving
        # it would reach above what the credential was created for. Core checks
        # this too, but a virtual account root must fail before any adapter call.
        if self.remote == _root(self.record):
            raise DAVError(HTTP_FORBIDDEN, "不能删除、移动或复制凭据根目录")

    def delete(self):
        self._guard_write()
        self._guard_mount_root()
        try:
            self.provider.core.post(self.provider.credential(self.record), "delete", path=self.remote)
        except CoreError as exc:
            raise _dav_error(exc) from None
        finally:
            # A deleted path is not a placeholder any more, whether the netdisk
            # delete worked or not.
            self.provider.clear_virtual(self.record, self.remote)

    def support_recursive_delete(self):
        return True

    def support_recursive_move(self, dest_path):
        return True

    def _dest_remote(self, dest_path: str) -> str:
        _dav, remote = self.provider._remote(dest_path, self.record)
        return remote

    def handle_move(self, dest_path):
        self._guard_write()
        self._guard_mount_root()
        dest = self._dest_remote(dest_path)
        try:
            self.provider.core.post(self.provider.credential(self.record), "move", path=self.remote, to=dest)
        except CoreError as exc:
            raise _dav_error(exc) from None
        return True

    def handle_copy(self, dest_path, *, depth_infinity):
        self._guard_write()
        self._guard_mount_root()
        dest = self._dest_remote(dest_path)
        try:
            self.provider.core.post(self.provider.credential(self.record), "copy", path=self.remote, to=dest)
        except CoreError as exc:
            raise _dav_error(exc) from None
        return True

    def set_property_value(self, name, value, dry_run=False):
        self._guard_write()
        return super().set_property_value(name, value, dry_run=dry_run)

    def remove_property(self, name):
        self._guard_write()
        return super().remove_property(name)

    def get_property_value(self, name):
        if self.remote == _root(self.record) and name in (
            "{DAV:}quota-available-bytes", "{DAV:}quota-used-bytes",
        ):
            try:
                quota = self.provider.core.post(self.provider.credential(self.record), "quota")
            except CoreError:
                return None
            total = int(quota.get("total") or 0)
            used = int(quota.get("used") or 0)
            return str(max(0, total - used) if name.endswith("available-bytes") else used)
        return super().get_property_value(name)


class PanFile(PanBase, DAVNonCollection):
    def get_content_length(self):
        return int(self.entry.get("size") or 0)

    def get_content_type(self):
        return mimetypes.guess_type(self.name)[0] or "application/octet-stream"

    def support_ranges(self):
        return True

    def get_content(self):
        try:
            data = self.provider.core.post(self.provider.credential(self.record), "fetch", path=self.remote)
            return _open_fetched(str(data.get("file") or ""))
        except CoreError as exc:
            raise _dav_error(exc) from None

    def begin_write(self, *, content_type=None):
        self._guard_write()
        limit = int(getattr(self.provider, "max_upload_bytes", 0) or 0)
        declared = _content_length(self.environ)
        # Refuse an oversized body before a byte is written: the core only sees
        # the finished file, so a client that declares 40 GiB must not fill the
        # spool first. No spool file exists yet, so there is nothing to clean up.
        if limit > 0 and declared is not None and declared > limit:
            raise _content_length_refusal(limit)
        name = uuid.uuid4().hex
        path = os.path.join(self.provider.spool, name)
        # O_EXCL: never follow or reuse something already sitting at that name.
        handle = os.fdopen(os.open(path, os.O_CREAT | os.O_EXCL | os.O_RDWR, 0o600), "w+b")
        self._write_path = path
        self._write_name = name
        # A chunked body declares no size, so the writer counts instead.
        self._write_stream = _CountingWriter(handle, limit)
        return self._write_stream

    def end_write(self, *, with_errors=False):
        path, name = self._write_path, self._write_name
        stream, self._write_stream = self._write_stream, None
        self._write_path = None
        self._write_name = None
        if not path:
            return
        try:
            if with_errors or not os.path.exists(path):
                return
            # The core reads this file from its side of the shared spool, so the
            # bytes must be on disk before it is told about them.
            if stream is not None:
                stream.close()
            _fsync_file(path)
            try:
                self.provider.core.post(
                    self.provider.credential(self.record), "upload",
                    path=self.remote, spool=name,
                )
            except CoreError as exc:
                raise _dav_error(exc) from None
        finally:
            # A refused body leaves the handle open on purpose (WsgiDAV skips
            # the close on error), so end_write closes it and then unlinks.
            if stream is not None:
                stream.close()
            _remove_quietly(path)
            # The write is over, so a LOCK placeholder for this URL must not
            # outlive it: the file either exists now or the PUT failed.
            self.provider.clear_virtual(self.record, self.remote)


class PanDir(PanBase, DAVCollection):
    def _listing(self) -> list:
        """One complete member list, or a visible error — never a partial one.

        A cut-off listing looks to a sync client like "the missing children were
        deleted", and it propagates those deletions. The core refuses such a
        directory itself (507); this check keeps the promise when an older core
        answers 200 with `truncated: true`.
        """
        try:
            data = self.provider.core.post(self.provider.credential(self.record), "list", path=self.remote)
        except CoreError as exc:
            raise _dav_error(exc) from None
        if data.get("truncated"):
            raise DAVError(HTTP_INSUFFICIENT_STORAGE, LIST_TOO_LARGE_MESSAGE)
        entries = data.get("entries")
        return entries if isinstance(entries, list) else []

    @staticmethod
    def _safe_member_name(entry) -> str:
        name = str(entry.get("name") or "")
        if not name or name in (".", "..") or any(ch in name for ch in ("/", "\\", "\x00")):
            return ""
        return name

    def get_member_names(self):
        return [
            name
            for entry in self._listing()
            if (name := self._safe_member_name(entry))
        ]

    def get_member(self, name):
        return self.provider.get_resource_inst(posixpath.join(self.path, str(name)), self.environ)

    def get_member_list(self):
        out = []
        for entry in self._listing():
            name = self._safe_member_name(entry)
            if not name:
                continue
            out.append(resource_for(
                self.provider, posixpath.join(self.path, name), posixpath.join(self.remote, name),
                entry, self.record, self.environ,
            ))
        return out

    def create_collection(self, name):
        self._guard_write()
        if not self._safe_member_name({"name": name}):
            raise DAVError(HTTP_BAD_REQUEST, "非法目录名")
        remote = posixpath.join(self.remote, str(name))
        try:
            self.provider.core.post(self.provider.credential(self.record), "mkdir", path=remote)
        except CoreError as exc:
            raise _dav_error(exc) from None
        return PanDir(self.provider, posixpath.join(self.path, str(name)), remote,
                      {"name": str(name), "path": remote, "isDir": True, "size": 0, "mtime": None, "md5": None, "remoteKey": None},
                      self.record, self.environ)

    def create_empty_resource(self, name):
        self._guard_write()
        if not self._safe_member_name({"name": name}):
            raise DAVError(HTTP_BAD_REQUEST, "非法文件名")
        remote = posixpath.join(self.remote, str(name))
        # `LOCK` on a missing URL calls this and then looks the URL up again
        # before anything was written; the marker keeps that lookup from
        # answering None (which WsgiDAV turns into a 500). `end_write` and
        # `delete` remove it again, and it is never added to a listing.
        self.provider.mark_virtual(self.record, remote)
        return PanFile(self.provider, posixpath.join(self.path, str(name)), remote,
                       {"name": str(name), "path": remote, "isDir": False, "size": 0, "mtime": None, "md5": None, "remoteKey": None},
                       self.record, self.environ, exists=False)

    def get_etag(self):
        return None

    def support_etag(self):
        return False


def resource_for(provider, dav_path, remote, entry, record, environ):
    if entry.get("isDir"):
        return PanDir(provider, dav_path, remote, entry, record, environ)
    return PanFile(provider, dav_path, remote, entry, record, environ)


def _open_fetched(path: str):
    if not path or not os.path.isfile(path):
        raise DAVError(HTTP_NOT_FOUND, "下载文件不存在")
    staged = _FetchedFile(open(path, "rb"), path)
    timer = threading.Timer(FETCH_TTL, _expire_fetched, args=(staged,))
    # A daemon timer must never keep the process (or a test run) alive.
    timer.daemon = True
    timer.start()
    return staged


class _FetchedFile:
    """A staged download body that deletes its copy when the response closes.

    WsgiDAV closes the handle in a `finally` once the bytes are written (or the
    client hung up), so the copy lives exactly as long as the response instead
    of for a fixed hour. The `FETCH_TTL` timer is only a backstop for a handle
    nobody closed: it unlinks the path and leaves the open handle readable,
    because a long read may still be streaming from it.
    """

    def __init__(self, handle, path: str):
        self._handle = handle
        self._path = path
        self._lock = threading.Lock()

    def close(self) -> None:
        with self._lock:
            handle, self._handle = self._handle, None
        if handle is None:
            return
        try:
            handle.close()
        finally:
            _remove_quietly(self._path)

    def expire(self) -> None:
        """Drop the copy after `FETCH_TTL`, but never close a live handle."""
        with self._lock:
            if self._handle is None:
                return
        _remove_quietly(self._path)

    @property
    def closed(self) -> bool:
        return self._handle is None

    def __getattr__(self, name):
        handle = self.__dict__.get("_handle")
        if handle is None:
            raise AttributeError(name)
        return getattr(handle, name)


def _expire_fetched(staged: _FetchedFile) -> None:
    try:
        staged.expire()
    except Exception:  # a daemon timer thread must not die loudly
        pass


def _dav_error(exc: CoreError) -> DAVError:
    status = exc.status if 400 <= exc.status <= 599 else 502
    return DAVError(status, exc.message)
