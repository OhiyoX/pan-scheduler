"""Quark Drive operations backed by the native client in ``quark_api``.

``quark_client`` is imported lazily inside :meth:`QuarkService._client`: the
adapter has to be importable, and its tests runnable, on machines where the
library is not installed.

Error policy
------------
Every failure surfaced to the transport is either an :class:`AdapterError`
carrying one of the contract codes and a fixed, hand-written message, or an
upstream exception that :func:`classify_error` maps to a generic message.
Cookie values and raw upstream payloads never reach an exception, an HTTP
response or a handle's ``error`` field.
"""
from __future__ import annotations

import hashlib
import os
import posixpath
import re
import shutil
import threading
import uuid
from collections import OrderedDict
from contextlib import contextmanager
from pathlib import Path

#: A share with more files than this is refused before it exhausts adapter
#: memory (the same bound the Baidu adapter applies). Applies to ``share.probe``
#: (and the share walk behind ``share.transfer``) only: own-drive listings are
#: resolved entry by entry and must not inherit this cap.
MAX_PROBE_ITEMS = 5000

#: Guards against a pathological share tree that only contains directories.
MAX_SHARE_DEPTH = 20

#: Page size requested from Quark's listings; the API may return less.
MAX_PAGE_SIZE = 100

#: Page bound for enumerating one own-drive directory. Listings are cursorless,
#: so an API that keeps returning full pages would otherwise be paged forever.
#: This is a page count, not an item count: a folder holding more than
#: ``MAX_PROBE_ITEMS`` entries still resolves normally, and only a listing that
#: never terminates is refused - with a distinct, non-retryable code so the
#: caller does not retry it as a transient ``UPSTREAM_ERROR``.
MAX_OWN_PAGES = 200

#: Hard bound on one own-share listing (100 rows per page).
MAX_SHARE_LIST_PAGES = 50


#: Share endpoints live on a different host than the drive endpoints.
_SHARE_BASE_URL = "https://drive.quark.cn/1/clouddrive"

_STATE_RUNNING = "running"
_STATE_DONE = "done"
_STATE_FAILED = "failed"
_STATE_CANCELED = "canceled"
_TERMINAL_STATES = frozenset({_STATE_DONE, _STATE_FAILED, _STATE_CANCELED})

#: Fixed messages returned for each contract code. Upstream text is never
#: forwarded: it can carry cookies, tokens and account details.
GENERIC_MESSAGES = {
    "AUTH_EXPIRED": "credential expired or invalid",
    "SHARE_INVALID": "share link is invalid or expired",
    "RATE_LIMITED": "upstream rate limit reached",
    "NOT_FOUND": "remote item not found",
    "CAPABILITY_UNSUPPORTED": "capability is not supported by this provider",
    "UPSTREAM_ERROR": "upstream request failed",
}

# Bare HTTP statuses are deliberately absent: a share-level 403 is not an
# expired account cookie, and ``_body_failure`` classifies statuses by endpoint.
_AUTH_MARKERS = (
    "认证", "登录", "未登录", "cookie", "unauthorized", "credential",
)
_RATE_MARKERS = ("限流", "频繁", "429", "too many", "rate limit", "请求过快")
_SHARE_HINTS = ("分享", "share", "提取码", "passcode", "链接")
_SHARE_INVALID_MARKERS = (
    "失效", "不存在", "取消", "invalid", "expired", "错误", "无法解析",
)
_NOT_FOUND_MARKERS = ("不存在", "not found", "no such file", "404")


class AdapterError(RuntimeError):
    """Contract error with a fixed code and a safe, caller-facing message."""

    def __init__(self, code, message):
        self.code = code
        super().__init__(message)


class HandleNotFound(LookupError):
    """Unknown handle: never submitted, or the adapter restarted."""


class _Canceled(Exception):
    """Raised inside a worker when its handle has been canceled."""


def classify_error(exc):
    """Map any exception to ``(contract code, generic message)``.

    Only :class:`AdapterError` messages are forwarded; they are written by
    this module and therefore safe. Everything else is classified from its
    text and replaced by the fixed message for the code.
    """
    if isinstance(exc, AdapterError):
        return exc.code, str(exc)
    if isinstance(exc, HandleNotFound):
        return "NOT_FOUND", "handle not found"
    text = str(exc)
    lowered = text.lower()
    if any(marker in text or marker in lowered for marker in _AUTH_MARKERS):
        code = "AUTH_EXPIRED"
    elif any(marker in text or marker in lowered for marker in _RATE_MARKERS):
        code = "RATE_LIMITED"
    elif any(hint in text or hint in lowered for hint in _SHARE_HINTS) and any(
        marker in text or marker in lowered for marker in _SHARE_INVALID_MARKERS
    ):
        code = "SHARE_INVALID"
    elif any(marker in text or marker in lowered for marker in _NOT_FOUND_MARKERS):
        code = "NOT_FOUND"
    else:
        code = "UPSTREAM_ERROR"
    return code, GENERIC_MESSAGES[code]


def _share_failure(exc):
    """Classify a share-opening/save failure; a share-level 403 is invalid."""
    if isinstance(exc, AdapterError):
        return exc
    text = str(exc).lower()
    if "403" in text or "forbidden" in text:
        return AdapterError("SHARE_INVALID", GENERIC_MESSAGES["SHARE_INVALID"])
    code, _ = classify_error(exc)
    if code not in ("AUTH_EXPIRED", "RATE_LIMITED", "UPSTREAM_ERROR"):
        code = "SHARE_INVALID"
    return AdapterError(code, GENERIC_MESSAGES[code])


#: HTTP statuses with one unambiguous contract code. Other statuses fall back
#: to the text markers, because the upstream message is all we have.
_STATUS_CODES = {
    401: "AUTH_EXPIRED",
    429: "RATE_LIMITED",
    404: "NOT_FOUND",
}


def _body_failure(response, *, share=False):
    """``AdapterError`` for a payload whose ``status`` is not 200, else ``None``.

    Quark answers with ``{"status": 401, "message": ...}`` rather than raising,
    so a bare ``response.get("data")`` would turn a dead cookie or a rate limit
    into an empty-but-successful result. The payload's ``status`` and
    ``message`` are only used to pick the code through :func:`classify_error`;
    the message returned is the fixed one, so upstream text (which may echo a
    cookie or a raw payload) never reaches the caller.

    The status wins over the text: a share page can answer 403 for a dead or
    private share while the account cookie is perfectly valid. ``share=True``
    therefore maps 403 to SHARE_INVALID instead of pausing the whole account.
    """
    if not isinstance(response, dict):
        return AdapterError("UPSTREAM_ERROR", GENERIC_MESSAGES["UPSTREAM_ERROR"])
    status = response.get("status")
    if status is None or str(status) == "200":
        return None
    try:
        status_code = int(status)
    except (TypeError, ValueError):
        status_code = None
    if status_code == 403:
        code = "SHARE_INVALID" if share else "UPSTREAM_ERROR"
    elif status_code in _STATUS_CODES:
        code = _STATUS_CODES[status_code]
    else:
        detail = f"{status} {response.get('message') or response.get('error') or ''}".strip()
        code, _ = classify_error(RuntimeError(detail))
    return AdapterError(code, GENERIC_MESSAGES[code])


def remote_key(entry, path=""):
    """Provider-wide file id: Quark ``fid``, SHA-1 of the path as fallback."""
    value = str(entry.get("fid") or "")
    if value:
        return value
    return hashlib.sha1(str(path or "").encode("utf-8")).hexdigest()


def _normalize(path) -> str:
    value = str(path or "/").strip() or "/"
    if not value.startswith("/"):
        value = "/" + value
    normalized = posixpath.normpath(value)
    return "/" if normalized == "." else normalized


def _as_list(value):
    """Accept one id or a list of ids; the wire sends either."""
    if value in (None, ""):
        return []
    if isinstance(value, (list, tuple, set)):
        return list(value)
    return [value]


def _parse_share_url(share_url):
    """``(short_id, passcode)`` without opening a session."""
    from .quark_api import parse_share_url as parse

    return parse(share_url)


#: Quark's `updated_at` is milliseconds today but the field has been observed in
#: seconds; the hub normalises every timestamp to epoch milliseconds.
_EPOCH_MS_LIMIT = 1_000_000_000_000


def _epoch_ms(value):
    """Normalise a provider timestamp to epoch milliseconds."""
    if value in (None, ""):
        return None
    try:
        number = int(value)
    except (TypeError, ValueError):
        return None
    if number <= 0:
        return None
    return number * 1000 if number < _EPOCH_MS_LIMIT else number


def _as_items(value) -> list:
    """Normalise a scalar-or-list payload without iterating strings char-wise."""
    if value is None:
        return []
    if isinstance(value, str):
        return [value] if value.strip() else []
    return [item for item in value if str(item).strip()]


def _rename_parts(spec):
    """Accept ``{regex_pattern,regex_replace}``/``{pattern,replace}``/``[p,r]``."""
    if isinstance(spec, dict):
        return (
            spec.get("regex_pattern") or spec.get("pattern") or spec.get("from"),
            spec.get("regex_replace") or spec.get("replace") or spec.get("to") or "",
        )
    if isinstance(spec, (list, tuple)) and len(spec) == 2:
        return str(spec[0]), str(spec[1])
    return None, ""


def _passes_filters(item: dict, filters) -> bool:
    if not filters:
        return True
    name = item.get("name") or ""
    include = filters.get("regex_pattern") or filters.get("include")
    exclude = filters.get("exclude_pattern") or filters.get("exclude")
    try:
        if include and not re.search(include, name):
            return False
        if exclude and re.search(exclude, name):
            return False
    except re.error:
        return True
    return True


class QuarkService:
    """Thin wrapper over ``quark_client.QuarkClient`` plus IO handles."""

    #: Finished handles kept for polling; oldest are dropped first.
    MAX_TERMINAL_HANDLES = 200

    def __init__(self):
        self._lock = threading.Lock()
        self._handles = OrderedDict()

    # -- client ---------------------------------------------------------
    def _client(self, credential):
        if not str(credential or "").strip():
            raise AdapterError("AUTH_EXPIRED", "credential is empty")
        # Lazy import: ``quark_api`` imports this module for its error types.
        from .quark_api import QuarkAPI

        return QuarkAPI(cookies=credential, auto_login=False)

    @contextmanager
    def _session(self, credential):
        client = self._client(credential)
        try:
            yield client
        finally:
            closer = getattr(client, "close", None)
            if callable(closer):
                try:
                    closer()
                except Exception:  # noqa: BLE001 - closing must never mask results
                    pass

    # -- account --------------------------------------------------------
    def account_info(self, credential):
        with self._session(credential) as client:
            response = client.get_storage_info() or {}
            # A rejected cookie comes back as a non-200 payload, not a raise;
            # without this check a dead credential would validate as an empty
            # account with zero quota.
            error = _body_failure(response)
            if error is not None:
                raise error
            data = response.get("data") or {}
            return {
                "name": self._account_name(client),
                "user_id": "",
                "quota_total": int(data.get("total") or 0),
                "quota_used": int(data.get("used") or 0),
            }

    @staticmethod
    def _account_name(client):
        """Best-effort nickname; an authentication failure is never swallowed.

        The account check must not depend on a display name (an endpoint that
        is missing or broken degrades to ``""``), but a credential the upstream
        rejects must still fail the check.
        """
        try:
            response = client.api_client.get("member") or {}
        except Exception as exc:  # noqa: BLE001 - display-only lookup
            code, _ = classify_error(exc)
            if code == "AUTH_EXPIRED":
                raise AdapterError("AUTH_EXPIRED", GENERIC_MESSAGES["AUTH_EXPIRED"]) from None
            return ""
        error = _body_failure(response)
        if error is not None:
            if error.code == "AUTH_EXPIRED":
                raise error
            return ""
        data = response.get("data") or {}
        member = data.get("member_info") or {}
        return str(member.get("nickname") or "")

    # -- shares ---------------------------------------------------------
    def _open_share(self, client, share_url, pwd=None):
        """Resolve a share link to ``(share_id, stoken)``."""
        try:
            share_id, embedded = client.parse_share_url(share_url)
            token = client.shares.get_share_token(share_id, pwd or embedded)
        except Exception as exc:  # noqa: BLE001 - mapped to a contract code
            raise _share_failure(exc) from None
        if not token:
            raise AdapterError("SHARE_INVALID", GENERIC_MESSAGES["SHARE_INVALID"])
        return str(share_id), str(token)

    def probe(self, credential, share_url, pwd=None):
        with self._session(credential) as client:
            share_id, token = self._open_share(client, share_url, pwd)
            return [self._public_item(item) for item in self._walk_share(client, share_id, token)]

    @staticmethod
    def _public_item(item):
        return {
            "remote_key": item["remote_key"],
            "path": item["path"],
            "name": item["name"],
            "size": item["size"],
            "is_dir": item["is_dir"],
            "md5": item["md5"],
        }

    def _walk_share(self, client, share_id, token):
        """Flatten the whole share tree, bounded by depth and item count."""
        items = []

        def walk(pdir_fid, prefix, depth):
            if depth > MAX_SHARE_DEPTH:
                raise AdapterError("UPSTREAM_ERROR", "share tree exceeds the supported depth")
            for raw in self._share_entries(client, share_id, token, pdir_fid):
                name = str(raw.get("file_name") or "").strip()
                fid = str(raw.get("fid") or "")
                if not name or not fid:
                    continue
                path = posixpath.join(prefix, name)
                if raw.get("dir"):
                    walk(fid, path, depth + 1)
                    continue
                items.append(
                    {
                        "remote_key": remote_key(raw, path),
                        "path": path,
                        "name": name,
                        "size": int(raw.get("size") or 0),
                        "is_dir": False,
                        "md5": raw.get("md5"),
                        "_source_fid": str(pdir_fid),
                    }
                )
                if len(items) > MAX_PROBE_ITEMS:
                    raise AdapterError("UPSTREAM_ERROR", "share exceeds the supported item count")

        walk("0", "/", 0)
        return items

    def transfer(self, credential, share_url, pwd, remote_keys, target_dir, filters=None, rename=None):
        """Transfer the requested share entries; a subset never aborts a run.

        Returns ``{"saved": [{remote_key, path}], "skipped": [{remote_key,
        reason}]}`` where ``reason`` is ``filtered`` or ``unavailable``. Only an
        unusable share (no files at all) or a missing ``target_dir`` raises.
        """
        wanted = list(dict.fromkeys(str(key) for key in _as_items(remote_keys)))
        if not wanted:
            raise AdapterError("UPSTREAM_ERROR", "remote_keys is empty")
        wanted_set = set(wanted)

        with self._session(credential) as client:
            share_id, token = self._open_share(client, share_url, pwd)
            items = self._walk_share(client, share_id, token)
            if not items:
                raise AdapterError("SHARE_INVALID", GENERIC_MESSAGES["SHARE_INVALID"])
            target_fid = self._resolve_folder(client, target_dir)
            target_root = _normalize(target_dir)

            by_key = {}
            for item in items:
                if item["remote_key"] in wanted_set:
                    by_key.setdefault(item["remote_key"], item)

            skipped = [
                {"remote_key": key, "reason": "unavailable"}
                for key in sorted(wanted_set - set(by_key))
            ]
            selected = []
            for key in wanted:
                item = by_key.get(key)
                if item is None:
                    continue
                if not _passes_filters(item, filters):
                    skipped.append({"remote_key": key, "reason": "filtered"})
                    continue
                selected.append(item)

            groups = OrderedDict()
            for item in selected:
                groups.setdefault(posixpath.dirname(item["path"]) or "/", []).append(item)

            saved = []
            for relative_dir, group in groups.items():
                if relative_dir == "/":
                    dest_path, dest_fid = target_root, target_fid
                else:
                    dest_path = posixpath.join(target_root, relative_dir.lstrip("/"))
                    dest_fid = self._ensure_folder(client, dest_path)
                names = {item["name"] for item in group}
                before = {
                    str(raw.get("fid") or "")
                    for raw in self._own_entries(client, dest_fid)
                    if str(raw.get("file_name") or "") in names
                }
                try:
                    client.shares.save_shared_files(
                        share_id,
                        token,
                        [item["remote_key"] for item in group],
                        target_folder_id=dest_fid,
                        pdir_fid=group[0]["_source_fid"],
                        save_all=False,
                        wait_for_completion=True,
                    )
                except AdapterError:
                    raise
                except Exception as exc:  # noqa: BLE001 - a save 403 is share-level
                    raise _share_failure(exc) from None
                listing = self._own_entries(client, dest_fid)
                for item in group:
                    match = self._match_saved(listing, item["name"], before)
                    name = str(match.get("file_name")) if match else item["name"]
                    saved.append(
                        {
                            "remote_key": item["remote_key"],
                            "path": posixpath.join(dest_path, name),
                            "_fid": str(match.get("fid") or "") if match else "",
                        }
                    )

            self._apply_rename(client, saved, rename)
            for entry in saved:
                entry.pop("_fid", None)
            return {"saved": saved, "skipped": skipped}

    @staticmethod
    def _apply_rename(client, saved, rename):
        pattern, replacement = _rename_parts(rename)
        if not pattern:
            return
        try:
            compiled = re.compile(pattern)
        except re.error:
            return
        for entry in saved:
            base = posixpath.basename(entry["path"])
            renamed = compiled.sub(replacement, base)
            fid = entry.get("_fid") or ""
            if not renamed or renamed == base or not fid:
                continue
            client.rename_file(fid, renamed)
            entry["path"] = posixpath.join(posixpath.dirname(entry["path"]), renamed)

    # -- own files ------------------------------------------------------
    def list_own(self, credential, path, page=1, page_size=100):
        page_no = max(1, int(page or 1))
        size = max(1, int(page_size or 100))
        with self._session(credential) as client:
            folder_id = self._resolve_folder(client, path)
            batch, total, effective = self._own_page(client, folder_id, page_no, size)
            normalized = _normalize(path)
            entries = [self._entry(item, normalized) for item in batch]
        step = effective or size
        if batch:
            if total is not None:
                has_more = (page_no - 1) * step + len(batch) < total
            else:
                has_more = len(batch) >= step
        else:
            has_more = False
        return {
            "entries": entries,
            "total": len(batch) if total is None else total,
            "page": page_no,
            "page_size": size,
            "has_more": has_more,
        }

    def meta_own(self, credential, paths):
        entries = []
        with self._session(credential) as client:
            for path in _as_items(paths):
                normalized = _normalize(path)
                parent = posixpath.dirname(normalized) or "/"
                try:
                    folder_id = self._resolve_folder(client, parent)
                except AdapterError as exc:
                    if exc.code == "NOT_FOUND":
                        continue
                    raise
                found = self._find_child(client, folder_id, posixpath.basename(normalized))
                if found is not None:
                    entries.append(self._entry(found, parent))
        return entries

    def mkdir(self, credential, path):
        """Create ``path`` and every missing ancestor (idempotent)."""
        with self._session(credential) as client:
            self._ensure_folder(client, path)
        return True

    def rename(self, credential, src, dst):
        src_norm, dst_norm = _normalize(src), _normalize(dst)
        if src_norm == "/" or dst_norm == "/":
            raise AdapterError("UPSTREAM_ERROR", "cannot rename the drive root")
        if src_norm == dst_norm:
            return True
        with self._session(credential) as client:
            item = self._resolve(client, src_norm)
            fid = str(item.get("fid") or "")
            src_parent = self._resolve_folder(client, posixpath.dirname(src_norm) or "/")
            dst_parent = self._resolve_folder(client, posixpath.dirname(dst_norm) or "/")
            if src_parent != dst_parent:
                client.move_files([fid], dst_parent)
            new_name = posixpath.basename(dst_norm)
            if new_name and new_name != str(item.get("file_name") or ""):
                client.rename_file(fid, new_name)
        return True

    def copy(self, credential, src, dst):
        """Copy with Quark's native ``file/copy`` job.

        The copy lands in a folder under the source name, so a different
        destination name is a rename afterwards. The task status is the only
        completion signal, so the destination listing is checked once.
        """
        src_norm, dst_norm = _normalize(src), _normalize(dst)
        if src_norm == "/" or dst_norm == "/":
            raise AdapterError("UPSTREAM_ERROR", "cannot copy the drive root")
        if src_norm == dst_norm:
            raise AdapterError("UPSTREAM_ERROR", "source and destination are identical")
        with self._session(credential) as client:
            try:
                item = self._resolve(client, src_norm)
                fid = str(item.get("fid") or "")
                name = str(item.get("file_name") or "")
                dst_parent_fid = self._resolve_folder(client, posixpath.dirname(dst_norm) or "/")
                new_name = posixpath.basename(dst_norm)
                before = {
                    str(raw.get("fid") or "")
                    for raw in self._own_entries(client, dst_parent_fid)
                    if str(raw.get("file_name") or "") == name
                }
                client.copy_files([fid], dst_parent_fid)
                saved = self._match_saved(
                    self._own_entries(client, dst_parent_fid), name, before
                )
                if saved is None:
                    raise AdapterError(
                        "UPSTREAM_ERROR", "copy finished but the new item is missing"
                    )
                if new_name and new_name != name:
                    client.rename_file(str(saved.get("fid") or ""), new_name)
            except AdapterError:
                raise
            except Exception as exc:  # noqa: BLE001 - mapped to a contract code
                code, message = classify_error(exc)
                raise AdapterError(code, message) from None
        return True

    def remove(self, credential, paths):
        targets = [_normalize(path) for path in _as_items(paths)]
        if not targets:
            return True
        if "/" in targets:
            raise AdapterError("UPSTREAM_ERROR", "refusing to remove the drive root")
        with self._session(credential) as client:
            fids = [str(self._resolve(client, target).get("fid") or "") for target in targets]
            if fids:
                client.delete_files(fids)
        return True

    def share(self, credential, paths, period_days=7, password=None):
        items = _as_items(paths)
        if not items:
            raise AdapterError("UPSTREAM_ERROR", "paths is empty")
        with self._session(credential) as client:
            fids = [str(self._resolve(client, path).get("fid") or "") for path in items]
            result = client.create_share(
                fids,
                title="",
                expire_days=int(period_days or 0),
                password=password or None,
            ) or {}
            error = _body_failure(result)
            if error is not None:
                raise error
            share_id = str(result.get("pwd_id") or result.get("share_id") or "")
            share_url = str(result.get("share_url") or "")
            if share_id and not share_url:
                share_url = f"https://pan.quark.cn/s/{share_id}"
            return {
                "share_url": share_url,
                "share_id": share_id,
                "password": str(result.get("passcode") or password or ""),
            }

    def share_list(self, credential):
        shares = []
        seen_ids = set()
        seen = 0
        with self._session(credential) as client:
            for page in range(1, MAX_SHARE_LIST_PAGES + 1):
                response = client.get_my_shares(page=page, size=100) or {}
                batch, total, _effective = self._page_meta(response)
                if not batch:
                    break
                added = 0
                for item in batch:
                    share_id = str(item.get("share_id") or item.get("pwd_id") or "")
                    key = share_id or str(item.get("share_url") or "")
                    if key and key in seen_ids:
                        continue
                    if key:
                        seen_ids.add(key)
                    shares.append(
                        {
                            "share_url": item.get("share_url")
                            or (f"https://pan.quark.cn/s/{share_id}" if share_id else ""),
                            "share_id": share_id,
                            "title": item.get("title") or "",
                            "password": item.get("passcode") or "",
                            "status": item.get("status"),
                            "created_at": item.get("created_at"),
                            "expired_at": item.get("expired_at"),
                            "file_num": item.get("file_num"),
                        }
                    )
                    added += 1
                seen += len(batch)
                if added == 0:
                    break
                if total is not None and seen >= total:
                    break
        return shares

    def share_cancel(self, credential, share_ids):
        ids = [str(share_id) for share_id in _as_items(share_ids)]
        if not ids:
            return True
        with self._session(credential) as client:
            for share_id in ids:
                client.shares.delete_share(share_id)
        return True

    # -- path resolution ------------------------------------------------
    def _resolve(self, client, path):
        """Resolve an absolute path to its listing entry (``NOT_FOUND`` if absent)."""
        normalized = _normalize(path)
        if normalized == "/":
            return {"fid": "0", "file_name": "", "dir": True, "size": 0}
        parts = [part for part in normalized.split("/") if part]
        parent = "0"
        current = None
        for index, part in enumerate(parts):
            current = self._find_child(client, parent, part)
            if current is None:
                raise AdapterError("NOT_FOUND", GENERIC_MESSAGES["NOT_FOUND"])
            if index < len(parts) - 1 and not current.get("dir"):
                raise AdapterError("NOT_FOUND", GENERIC_MESSAGES["NOT_FOUND"])
            parent = str(current.get("fid") or "")
            if not parent:
                raise AdapterError("NOT_FOUND", GENERIC_MESSAGES["NOT_FOUND"])
        return current

    def _resolve_folder(self, client, path):
        entry = self._resolve(client, path)
        if not entry.get("dir"):
            raise AdapterError("NOT_FOUND", GENERIC_MESSAGES["NOT_FOUND"])
        return str(entry.get("fid") or "0")

    def _ensure_folder(self, client, path):
        """Create every missing level of ``path``; return its fid."""
        normalized = _normalize(path)
        if normalized == "/":
            return "0"
        parent = "0"
        for part in [part for part in normalized.split("/") if part]:
            child = self._find_child(client, parent, part)
            if child is not None:
                if not child.get("dir"):
                    raise AdapterError("UPSTREAM_ERROR", "a file blocks the target directory")
                parent = str(child.get("fid") or "")
                continue
            parent = self._create_folder(client, parent, part)
        return parent

    def _create_folder(self, client, parent, name):
        try:
            response = client.create_folder(name, parent) or {}
        except Exception:  # noqa: BLE001 - a concurrent create may have won
            existing = self._find_child(client, parent, name)
            if existing is not None and existing.get("dir"):
                return str(existing.get("fid") or "")
            raise
        error = _body_failure(response)
        if error is not None:
            raise error
        data = response.get("data") or {}
        fid = data.get("fid")
        if fid:
            return str(fid)
        existing = self._find_child(client, parent, name)
        if existing is None:
            raise AdapterError("UPSTREAM_ERROR", "failed to create a directory")
        return str(existing.get("fid") or "")

    def _find_child(self, client, folder_id, name):
        """Resolve one entry by name, stopping as soon as a page contains it."""
        for item in self._iter_own_entries(client, folder_id):
            if str(item.get("file_name") or "") == name:
                return item
        return None

    @staticmethod
    def _match_saved(listing, name, before):
        """Prefer the entry that appeared during this operation, not an older twin."""
        candidates = [raw for raw in listing if str(raw.get("file_name") or "") == name]
        if before:
            fresh = [
                raw for raw in candidates if str(raw.get("fid") or "") not in before
            ]
            if fresh:
                return fresh[0]
        return candidates[0] if candidates else None

    @staticmethod
    def _entry(item, parent):
        name = str(item.get("file_name") or "")
        path = posixpath.join(_normalize(parent), name)
        mtime = _epoch_ms(item.get("updated_at"))
        return {
            "remote_key": remote_key(item, path),
            "path": path,
            "name": name,
            "size": int(item.get("size") or 0),
            "is_dir": bool(item.get("dir")),
            "md5": item.get("md5"),
            "mtime": mtime,
            "updated_at": mtime,
        }

    # -- listing pages --------------------------------------------------
    @staticmethod
    def _page(response, *, share=False):
        batch, total, _size = QuarkService._page_meta(response, share=share)
        return batch, total

    def _collect(self, fetch):
        """Every page of a *share* listing, bounded by ``MAX_PROBE_ITEMS``.

        Probe-only: own-drive listings use :meth:`_iter_own_entries`, which
        must be able to resolve a child in a folder larger than the probe cap.
        """
        entries = []
        page = 1
        while True:
            batch, total = fetch(page, MAX_PAGE_SIZE)
            entries.extend(batch)
            if len(entries) > MAX_PROBE_ITEMS:
                raise AdapterError("UPSTREAM_ERROR", "listing exceeds the supported item count")
            if not batch:
                break
            if total is not None and len(entries) >= total:
                break
            page += 1
            if page > MAX_PROBE_ITEMS:
                raise AdapterError("UPSTREAM_ERROR", "listing exceeds the supported item count")
        return entries

    def _own_page(self, client, folder_id, page, size):
        response = client.list_files(str(folder_id), page=int(page), size=int(size))
        return self._page_meta(response)

    @staticmethod
    def _page_meta(response, *, share=False):
        error = _body_failure(response, share=share)
        if error is not None:
            raise error
        data = response.get("data") or {}
        batch = [item for item in (data.get("list") or []) if isinstance(item, dict)]
        metadata = response.get("metadata") or {}
        total = metadata.get("_total", data.get("_total", data.get("total")))
        if isinstance(total, str) and total.isdigit():
            total = int(total)
        size = metadata.get("_size", data.get("_size"))
        if isinstance(size, str) and size.isdigit():
            size = int(size)
        return (
            batch,
            total if isinstance(total, int) else None,
            size if isinstance(size, int) and size > 0 else None,
        )

    def _iter_own_entries(self, client, folder_id):
        """Stream one own-drive folder page by page.

        No item cap: a folder with more than ``MAX_PROBE_ITEMS`` entries is
        legal and every path operation has to resolve inside it. Only an
        unbounded listing is refused, by page count, with a non-retryable code
        so the caller does not keep retrying a deterministic limit.
        """
        page = 1
        seen = 0
        while True:
            if page > MAX_OWN_PAGES:
                raise AdapterError(
                    "CAPABILITY_UNSUPPORTED", "directory listing is too large to enumerate"
                )
            batch, total, _size = self._own_page(client, folder_id, page, MAX_PAGE_SIZE)
            for item in batch:
                yield item
            seen += len(batch)
            if not batch:
                return
            if total is not None and seen >= total:
                return
            page += 1

    def _own_entries(self, client, folder_id):
        return list(self._iter_own_entries(client, folder_id))

    def _share_page(self, client, share_id, token, pdir_fid, page, size):
        # quarkpan 1.0.5's ShareService.get_share_info reads only the first
        # page (50 entries), so page through the same endpoint directly.
        params = {
            "pwd_id": share_id,
            "stoken": token,
            "pdir_fid": str(pdir_fid),
            "force": "0",
            "_page": page,
            "_size": size,
            "_fetch_banner": "1",
            "_fetch_share": "1",
            "_fetch_total": "1",
            "_sort": "file_type:asc,file_name:asc",
        }
        response = client.api_client.get(
            "share/sharepage/detail", params=params, base_url=_SHARE_BASE_URL
        )
        return self._page(response, share=True)

    def _share_entries(self, client, share_id, token, pdir_fid):
        return self._collect(
            lambda page, size: self._share_page(client, share_id, token, pdir_fid, page, size)
        )

    def _find_share_entry(self, client, share_id, token, name):
        for item in self._share_entries(client, share_id, token, "0"):
            if str(item.get("file_name") or "") == name:
                return item
        return None

    # -- native subscriptions, search, recycle bin, revisions -----------
    @staticmethod
    def _subscription_entry(item):
        """One followed share, in the shape the hub's subscription list reads."""
        return {
            "share_url": str(item.get("share_url") or ""),
            "uk": "",
            "share_id": str(item.get("share_id") or ""),
            "surl": str(item.get("pwd_id") or ""),
            "title": str(item.get("title") or ""),
            # Quark never echoes a followed share's passcode, so it stays empty
            # until the user types it in when a transfer needs it.
            "pwd": "",
            "status": item.get("status") if item.get("status") is not None else 0,
            "status_tips": "",
            "expired_type": None,
            "auto_transfer": False,
            "has_update": bool(item.get("has_update")),
            "updated_at": int(item.get("file_update_at") or 0),
            "subscribed_at": int(item.get("created_at") or 0),
        }

    def native_subscription_list(self, credential, start=0, num=100):
        with self._session(credential) as client:
            listed = client.subscribe_list()
        items = [self._subscription_entry(item) for item in listed.get("items") or []]
        return {"items": items, "total": len(items)}

    def native_subscription_status(self, credential, share_urls):
        """Whether this account follows each share link."""
        wanted, skipped = [], []
        for raw in share_urls or []:
            url = str((raw or {}).get("share_url") if isinstance(raw, dict) else raw or "")
            try:
                short_id, _ = _parse_share_url(url)
            except AdapterError:
                skipped.append(url)
                continue
            wanted.append((url, short_id))
        with self._session(credential) as client:
            listed = client.subscribe_list()
        by_short_id = {item.get("pwd_id"): item for item in listed.get("items") or []}
        items = []
        for url, short_id in wanted:
            found = by_short_id.get(short_id)
            entry = self._subscription_entry(found or {"share_url": url, "pwd_id": short_id})
            entry["subscribed"] = found is not None
            entry["status"] = 0 if found else -1
            items.append(entry)
        return {"items": items, "skipped": skipped}

    def search(self, credential, keyword, directory="/", recursion=1, page=1, num=100, order="time", desc=1):
        keyword = str(keyword or "").strip()
        if not keyword:
            raise AdapterError("UPSTREAM_ERROR", "search keyword is empty")
        with self._session(credential) as client:
            response = client.search(keyword, max(1, int(page or 1)), max(1, min(int(num or 100), 100)))
            data = response.get("data") or {}
            # A search hit's real location matters: the entry path is what later
            # operations resolve, and a bare name would point at the root.
            cache = {}
            entries = [
                self._entry(item, self._folder_path(client, item.get("pdir_fid"), cache))
                for item in data.get("list") or []
            ]
        return {"entries": entries, "total": int(data.get("total") or len(entries))}

    def _folder_path(self, client, fid, cache, guard=None):
        """Resolve a folder fid to its path, caching every level it walks."""
        value = str(fid or "0")
        if value in ("", "0"):
            return "/"
        if value in cache:
            return cache[value] or "/"
        seen = guard if guard is not None else set()
        if value in seen or len(seen) > 64:
            # A cycle must not become a wrong path.
            return "/"
        seen.add(value)
        item = (client.file_info(value) or {}).get("data") or {}
        name = str(item.get("file_name") or "")
        parent = self._folder_path(client, item.get("pdir_fid"), cache, seen)
        path = posixpath.join(parent, name) if name else parent
        cache[value] = path
        return path

    def file_info(self, credential, fs_ids):
        fids = [str(key) for key in _as_list(fs_ids) if str(key).strip()]
        if not fids:
            raise AdapterError("UPSTREAM_ERROR", "fs_ids is empty")
        entries = []
        with self._session(credential) as client:
            cache = {}
            for fid in fids:
                item = (client.file_info(fid) or {}).get("data") or {}
                if item:
                    entries.append(
                        self._entry(item, self._folder_path(client, item.get("pdir_fid"), cache))
                    )
        return {"entries": entries}

    def exists_anywhere(self, credential, items, workers=4):
        """Whether each wanted name+size is already somewhere in the drive."""
        found, unknown = {}, []
        with self._session(credential) as client:
            cache = {}
            for raw in items or []:
                target = raw if isinstance(raw, dict) else {"name": str(raw)}
                name = str(target.get("name") or "")
                if not name:
                    continue
                size = int(target.get("size") or 0)
                want_md5 = str(target.get("md5") or "").lower()
                hits = (client.search(name, 1, 50).get("data") or {}).get("list") or []
                match = None
                for hit in hits:
                    if hit.get("dir"):
                        continue
                    if str(hit.get("file_name") or "") != name:
                        continue
                    if size and int(hit.get("size") or 0) != size:
                        continue
                    hit_md5 = str(hit.get("md5") or "").lower()
                    if want_md5 and hit_md5 and hit_md5 != want_md5:
                        continue
                    match = hit
                    break
                if match is not None:
                    parent = self._folder_path(client, match.get("pdir_fid"), cache)
                    found[name] = posixpath.join(parent, name)
                else:
                    unknown.append(name)
        return {"found": found, "unknown": unknown}

    @staticmethod
    def _recycle_entry(item):
        entry = QuarkService._entry(item, "")
        entry["deleted_at"] = _epoch_ms(item.get("move_recycle_at") or item.get("updated_at"))
        entry["remote_key"] = str(item.get("record_id") or entry["remote_key"])
        return entry

    def recycle_list(self, credential, page=1, num=100, order="time", desc=1):
        with self._session(credential) as client:
            listed = client.recycle_list(page=max(1, int(page or 1)), size=max(1, min(int(num or 100), 100)))
        entries = [self._recycle_entry(item) for item in listed.get("items") or []]
        return {"entries": entries, "total": int(listed.get("total") or len(entries))}

    @staticmethod
    def _record_ids(fs_ids):
        ids = [str(key) for key in _as_list(fs_ids) if str(key).strip()]
        if not ids:
            raise AdapterError("UPSTREAM_ERROR", "fs_ids is empty")
        return ids

    def recycle_restore(self, credential, fs_ids):
        ids = self._record_ids(fs_ids)
        with self._session(credential) as client:
            client.recycle_restore(ids)
        return {"restored": len(ids)}

    def recycle_delete(self, credential, fs_ids):
        ids = self._record_ids(fs_ids)
        with self._session(credential) as client:
            client.recycle_purge(ids)
        return {"deleted": len(ids)}

    def recycle_clear(self, credential):
        with self._session(credential) as client:
            removed = 0
            for _ in range(1000):
                listed = client.recycle_list(page=1, size=100)
                ids = [str(item.get("record_id")) for item in listed.get("items") or [] if item.get("record_id")]
                if not ids:
                    return {"removed": removed}
                client.recycle_purge(ids)
                removed += len(ids)
        raise AdapterError("UPSTREAM_ERROR", "recycle bin did not empty")

    def revision_list(self, credential, path, fs_id, page=1, num=20):
        with self._session(credential) as client:
            listed = client.revision_list(str(fs_id), page=max(1, int(page or 1)), size=max(1, int(num or 20)))
        entries = []
        for item in listed.get("items") or []:
            entry = self._entry(item, "")
            entry["remote_key"] = str(item.get("revision_id") or entry["remote_key"])
            entries.append(entry)
        return {"entries": entries, "total": int(listed.get("total") or len(entries))}

    def revision_revert(self, credential, fs_id, revision, path):
        with self._session(credential) as client:
            client.revision_revert(str(fs_id), str(revision))
        return {"reverted": 1}

    # -- asynchronous upload/download ----------------------------------
    def submit_upload(self, credential, local_path, target_path):
        try:
            total = os.path.getsize(local_path)
        except OSError:
            total = 0
        return self._submit(
            "upload",
            self.upload,
            (credential, local_path, target_path),
            bytes_total=total,
        )

    def submit_download(self, credential, remote_path, dest_path):
        return self._submit(
            "download",
            self.download,
            (credential, remote_path, dest_path),
            bytes_total=0,
        )

    def _submit(self, kind, worker, args, bytes_total):
        handle = f"{'up' if kind == 'upload' else 'dl'}-{uuid.uuid4().hex[:12]}"
        entry = {
            "kind": kind,
            "state": _STATE_RUNNING,
            "bytes_done": 0,
            "bytes_total": int(bytes_total or 0),
            "error": None,
            "canceled": False,
            "thread": None,
        }
        thread = threading.Thread(target=worker, args=(*args, handle), daemon=True)
        entry["thread"] = thread
        with self._lock:
            self._handles[handle] = entry
            self._trim_locked()
        thread.start()
        return handle

    @staticmethod
    def _result_fid(result):
        """Best-effort fid of a freshly uploaded file from the library result."""
        for candidate in (result.get("finish_result"), result.get("upload_result"), result):
            if isinstance(candidate, dict) and candidate.get("fid"):
                return str(candidate["fid"])
        return ""

    def upload(self, credential, local_path, target_path, handle):
        """Upload ``local_path`` to the full path ``target_path`` (worker)."""
        try:
            self._check_canceled(handle)
            target = _normalize(target_path)
            name = posixpath.basename(target)
            if not name:
                raise AdapterError("UPSTREAM_ERROR", "target path must name a file")
            local_name = os.path.basename(str(local_path).rstrip("\\/"))
            with self._session(credential) as client:
                parent_fid = self._ensure_folder(client, posixpath.dirname(target) or "/")
                existing = set()
                if name != local_name:
                    # A conflicting upload may coexist with an older file of
                    # the same name, so remember what was there before.
                    existing = {
                        str(item.get("fid") or "")
                        for item in self._own_entries(client, parent_fid)
                        if str(item.get("file_name") or "") == local_name
                    }

                def progress(percent, message=None):
                    self._progress(handle, percent=percent)

                result = client.upload_file(str(local_path), parent_fid, progress) or {}
                if name != local_name:
                    saved_fid = self._result_fid(result)
                    if not saved_fid:
                        saved = self._match_saved(
                            self._own_entries(client, parent_fid), local_name, existing
                        )
                        saved_fid = str(saved.get("fid") or "") if saved else ""
                    if not saved_fid:
                        raise AdapterError("UPSTREAM_ERROR", "upload finished but the file is missing")
                    client.rename_file(saved_fid, name)
            completed = None
            try:
                completed = os.path.getsize(local_path)
            except OSError:
                completed = None
            self._finish(handle, completed)
        except _Canceled:
            self._mark_canceled(handle)
        except BaseException as exc:  # noqa: BLE001 - worker boundary
            self._fail(handle, exc)

    def download(self, credential, remote_path, dest_path, handle):
        """Download ``remote_path`` to ``dest_path`` (worker)."""
        try:
            self._check_canceled(handle)
            destination = Path(dest_path)
            destination.parent.mkdir(parents=True, exist_ok=True)
            with self._session(credential) as client:
                item = self._resolve(client, _normalize(remote_path))
                if item.get("dir"):
                    raise AdapterError("UPSTREAM_ERROR", "downloading a directory is not supported")
                self._set_total(handle, int(item.get("size") or 0))

                def progress(done, total=None):
                    self._progress(handle, done=done, total=total)

                produced = client.download_file(
                    str(item.get("fid") or ""),
                    save_path=str(destination),
                    progress_callback=progress,
                )
                if produced and str(produced) != str(destination):
                    if os.path.isfile(produced):
                        shutil.move(str(produced), str(destination))
                    else:
                        raise AdapterError("UPSTREAM_ERROR", "download finished but the file is missing")
            if not destination.is_file():
                raise AdapterError("UPSTREAM_ERROR", "download finished but the file is missing")
            self._finish(handle, destination.stat().st_size)
        except _Canceled:
            self._mark_canceled(handle)
        except BaseException as exc:  # noqa: BLE001 - worker boundary
            self._fail(handle, exc)

    # -- handle bookkeeping ---------------------------------------------
    def status(self, handle):
        with self._lock:
            entry = self._handles.get(handle)
            if entry is None:
                raise HandleNotFound(handle)
            return {
                "state": entry["state"],
                "bytes_done": int(entry["bytes_done"] or 0),
                "bytes_total": int(entry["bytes_total"] or 0),
                "error": entry["error"],
            }

    def upload_status(self, handle):
        return self.status(handle)

    def download_status(self, handle):
        return self.status(handle)

    def cancel(self, handle):
        with self._lock:
            entry = self._handles.get(handle)
            if entry is None:
                raise HandleNotFound(handle)
            if entry["state"] in _TERMINAL_STATES:
                return False
            entry["canceled"] = True
            entry["state"] = _STATE_CANCELED
            entry["error"] = None
        return True

    def upload_cancel(self, handle):
        return self.cancel(handle)

    def download_cancel(self, handle):
        return self.cancel(handle)

    def wait(self, handle, timeout=None):
        """Join the worker thread (tests/shutdown); return the status snapshot."""
        with self._lock:
            entry = self._handles.get(handle)
            if entry is None:
                raise HandleNotFound(handle)
            thread = entry.get("thread")
        if thread is not None and thread is not threading.current_thread():
            thread.join(timeout)
        return self.status(handle)

    def shutdown(self, timeout=1.0):
        """Cancel every in-flight worker; safe to call more than once."""
        with self._lock:
            entries = list(self._handles.values())
            for entry in entries:
                if entry["state"] == _STATE_RUNNING:
                    entry["canceled"] = True
                    entry["state"] = _STATE_CANCELED
                    entry["error"] = None
            threads = [entry.get("thread") for entry in entries]
        current = threading.current_thread()
        for thread in threads:
            if thread is not None and thread is not current:
                thread.join(timeout)

    def _check_canceled(self, handle):
        with self._lock:
            entry = self._handles.get(handle)
            if entry is not None and entry["canceled"]:
                raise _Canceled()

    def _set_total(self, handle, total):
        if not total:
            return
        with self._lock:
            entry = self._handles.get(handle)
            if entry is not None:
                entry["bytes_total"] = max(int(entry["bytes_total"] or 0), int(total))

    def _progress(self, handle, percent=None, done=None, total=None):
        """Record progress; raising here aborts the library's transfer loop."""
        with self._lock:
            entry = self._handles.get(handle)
            if entry is None:
                return
            if entry["canceled"]:
                raise _Canceled()
            if total:
                entry["bytes_total"] = max(int(entry["bytes_total"] or 0), int(total))
            if done is not None:
                entry["bytes_done"] = max(int(entry["bytes_done"] or 0), int(done))
            if percent is not None and entry["bytes_total"]:
                scaled = int(int(entry["bytes_total"]) * int(percent) / 100)
                entry["bytes_done"] = max(int(entry["bytes_done"] or 0), scaled)

    def _finish(self, handle, completed=None):
        with self._lock:
            entry = self._handles.get(handle)
            if entry is None:
                return
            if entry["canceled"]:
                entry["state"] = _STATE_CANCELED
                entry["error"] = None
                return
            if completed is not None and completed >= 0:
                entry["bytes_done"] = max(int(entry["bytes_done"] or 0), int(completed))
                entry["bytes_total"] = max(int(entry["bytes_total"] or 0), int(completed))
            entry["state"] = _STATE_DONE
            entry["error"] = None

    def _mark_canceled(self, handle):
        with self._lock:
            entry = self._handles.get(handle)
            if entry is not None:
                entry["state"] = _STATE_CANCELED
                entry["error"] = None

    def _fail(self, handle, exc):
        _code, message = classify_error(exc)
        with self._lock:
            entry = self._handles.get(handle)
            if entry is None:
                return
            if entry["canceled"]:
                entry["state"] = _STATE_CANCELED
                entry["error"] = None
                return
            entry["state"] = _STATE_FAILED
            entry["error"] = message

    def _trim_locked(self):
        finished = [key for key, entry in self._handles.items() if entry["state"] in _TERMINAL_STATES]
        while len(finished) > 1 and len(self._handles) > self.MAX_TERMINAL_HANDLES:
            self._handles.pop(finished.pop(0), None)
