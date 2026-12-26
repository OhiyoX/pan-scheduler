"""Native Quark Drive client, standard library only.

Replaces the third-party ``quarkpan`` library. The public surface mirrors the
subset of that library the adapter calls, so ``quark_client.QuarkService``
keeps its call sites: ``.api_client.get``, ``.shares.*`` and the file
operations below.

Error policy
------------
The same contract as ``quark_client``: every failure leaves as an
:class:`~adapter_quark.quark_client.AdapterError` carrying one of the fixed
codes and a hand-written message. Cookie values and upstream text never reach
an exception. ``_request`` and ``_open`` are the only places that speak HTTP.
"""
from __future__ import annotations

import hashlib
import http.client
import json
import mimetypes
import os
import re
import time
import urllib.error
import urllib.request
from urllib.parse import urlencode, urlsplit

from .quark_client import (
    GENERIC_MESSAGES,
    AdapterError,
    classify_error,
)

#: Own-drive endpoints. ``drive.quark.cn`` only serves share pages.
_PC_BASE = "https://drive-pc.quark.cn/1/clouddrive"
_SHARE_BASE = "https://drive.quark.cn/1/clouddrive"

#: Sent with every request; the desktop client sends the same set.
_PUBLIC_PARAMS = {"pr": "ucpro", "fr": "pc", "uc_param_str": ""}

_USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36 quark/7.4.9"
)

#: Default socket timeout. urllib waits forever without one, which would hang
#: an adapter worker for the life of the process.
DEFAULT_TIMEOUT = 60

#: Page bound for one cursorless listing, mirroring ``quark_client.MAX_OWN_PAGES``.
MAX_PAGES = 200

#: Largest body sent through the proven single-part upload. Above this Quark
#: wants a multipart job whose per-part auth is a different flow; until that
#: is proven against the live API the adapter says so instead of failing late.
UPLOAD_SINGLE_PART_LIMIT = 10 * 1024 * 1024

#: Upstream body text this long is enough to classify, and no cookie survives it.
_DETAIL_LIMIT = 200

#: Client identity the desktop sends with the session refresh.
_CLIENT_VERSION = "3.14.0"


def _merge_cookies(existing, fresh):
    """Replace the pairs in ``fresh`` and keep every other pair in order."""
    out, seen = [], set()
    for pair in str(existing or "").split(";"):
        pair = pair.strip()
        if not pair:
            continue
        name = pair.partition("=")[0]
        if name in fresh:
            out.append(f"{name}={fresh[name]}")
            seen.add(name)
        else:
            out.append(pair)
    for name, value in fresh.items():
        if name not in seen:
            out.append(f"{name}={value}")
    return "; ".join(out)

#: Share links the import accepts. The short id is what ``pwd_id`` wants; the
#: 32-hex ``share_id`` is a different value and must not be used here.
_SHARE_URL_RE = re.compile(r"pan\.quark\.cn/s/([A-Za-z0-9]+)|quark://share/([A-Za-z0-9]+)")
_PASSCODE_RES = (
    re.compile(r"[?&]pwd=([A-Za-z0-9]+)"),
    re.compile(r"(?:\u5bc6\u7801|\u63d0\u53d6\u7801|code)[\uff1a:]?\s*([A-Za-z0-9]+)", re.IGNORECASE),
)


def _clean_cookie(value):
    """Strip a pasted ``Cookie:`` prefix; the header value is the bare pair list."""
    text = str(value or "").strip()
    while text.lower().startswith("cookie:"):
        text = text[len("cookie:"):].strip()
    return text


def parse_share_url(share_url):
    """``(short_id, passcode or None)`` for a Quark share link or text."""
    text = str(share_url or "")
    match = _SHARE_URL_RE.search(text)
    if not match:
        raise AdapterError("SHARE_INVALID", GENERIC_MESSAGES["SHARE_INVALID"])
    short_id = match.group(1) or match.group(2)
    for pattern in _PASSCODE_RES:
        found = pattern.search(text)
        if found:
            return short_id, found.group(1)
    return short_id, None


class _APIClient:
    """The ``api_client`` the adapter reaches for raw requests."""

    def __init__(self, api):
        self._api = api

    def get(self, url, params=None, base_url=None):
        return self._api._request("GET", url, base=base_url, params=params)


class _Shares:
    """The ``shares`` the adapter reaches for share operations."""

    def __init__(self, api):
        self._api = api

    def get_share_token(self, share_id, password=None):
        response = self._api._request(
            "POST",
            "share/sharepage/token",
            base=_SHARE_BASE,
            json_body={
                "pwd_id": share_id,
                "passcode": password or "",
                "support_visit_limit_private_share": True,
            },
        )
        token = (response.get("data") or {}).get("stoken")
        if not token:
            raise AdapterError("SHARE_INVALID", GENERIC_MESSAGES["SHARE_INVALID"])
        return token

    def save_shared_files(
        self,
        share_id,
        token,
        file_ids,
        target_folder_id="0",
        pdir_fid="0",
        save_all=False,
        wait_for_completion=True,
        timeout=60,
        **_ignored,
    ):
        response = self._api._request(
            "POST",
            "share/sharepage/save",
            base=_SHARE_BASE,
            json_body={
                "fid_list": file_ids,
                "fid_token_list": [],
                "to_pdir_fid": target_folder_id,
                "pwd_id": share_id,
                "stoken": token,
                "pdir_fid": pdir_fid,
                "pdir_save_all": save_all,
                "exclude_fids": [],
                "scene": "link",
            },
        )
        task_id = (response.get("data") or {}).get("task_id")
        if wait_for_completion and task_id:
            response["task_result"] = self._api.wait_task(task_id, timeout=timeout)
        return response

    def delete_share(self, share_id):
        return self._api._request(
            "POST", "share/delete", base=_SHARE_BASE, json_body={"share_id": share_id}
        )


class QuarkAPI:
    def __init__(self, cookies=None, auto_login=False):
        # ``auto_login`` exists so the adapter can keep passing it; QR login is
        # a separate explicit flow, never triggered by a request.
        self.cookies = _clean_cookie(cookies)
        self.api_client = _APIClient(self)
        self.shares = _Shares(self)
        self._sleep = time.sleep

    # -- transport ------------------------------------------------------
    def _open(self, method, url, headers, body, timeout):
        """Send one request. The only method here that touches the network."""
        request = urllib.request.Request(url, data=body, headers=headers, method=method)
        try:
            with urllib.request.urlopen(request, timeout=timeout) as response:
                return response.status, response.read()
        except urllib.error.HTTPError as exc:
            return exc.code, exc.read()

    def _request(
        self,
        method,
        path,
        *,
        base=None,
        params=None,
        json_body=None,
        data=None,
        headers=None,
        timeout=DEFAULT_TIMEOUT,
    ):
        query = dict(_PUBLIC_PARAMS)
        query["__t"] = int(time.time() * 1000)
        query["__dt"] = 1000
        for key, value in (params or {}).items():
            if value is not None:
                query[key] = value
        url = f"{base or _PC_BASE}/{path.lstrip('/')}?{urlencode(query, doseq=True)}"

        sent = {
            "Accept": "application/json, text/plain, */*",
            "User-Agent": _USER_AGENT,
        }
        if self.cookies:
            sent["Cookie"] = self.cookies
        body = None
        if json_body is not None:
            body = json.dumps(json_body).encode("utf-8")
            sent["Content-Type"] = "application/json"
        elif data is not None:
            body = data
        sent.update(headers or {})

        share = base == _SHARE_BASE
        # One dropped connection is what upstream does; a GET is safe to repeat,
        # a POST is not. The desktop client retries twice, we retry once.
        attempts = 2 if method == "GET" else 1
        for attempt in range(attempts):
            try:
                status, payload = self._open(method, url, sent, body, timeout)
                break
            except AdapterError:
                raise
            except Exception as exc:  # noqa: BLE001 - every transport fault is upstream
                if attempt + 1 == attempts:
                    code, _ = classify_error(exc)
                    raise AdapterError(code, GENERIC_MESSAGES[code]) from None
        return self._decode(status, payload, share=share)

    def _decode(self, status, payload, *, share=False):
        """Turn one HTTP reply into a payload dict, or raise the contract error."""
        try:
            parsed = json.loads(payload.decode("utf-8", "replace"))
        except (TypeError, ValueError):
            parsed = None
        if not isinstance(parsed, dict):
            # A 200 that is not a Quark payload (a proxy page, a truncated body)
            # would otherwise read as an empty success.
            raise AdapterError("UPSTREAM_ERROR", GENERIC_MESSAGES["UPSTREAM_ERROR"])

        body_status = parsed.get("status")
        if status >= 400 or body_status not in (None, 200, "200"):
            # Classify from whichever status the reply really carries: a 200
            # with a body status of 429 is a rate limit, not a generic failure.
            effective = status if status >= 400 else body_status
            detail = (
                f"{effective} {parsed.get('message') or parsed.get('error') or ''}".strip()[
                    :_DETAIL_LIMIT
                ]
            )
            code, _ = classify_error(RuntimeError(detail))
            try:
                number = int(effective)
            except (TypeError, ValueError):
                number = None
            if number == 403:
                code = "SHARE_INVALID" if share else code
            elif number in (401, 429, 404):
                code = {401: "AUTH_EXPIRED", 429: "RATE_LIMITED", 404: "NOT_FOUND"}[number]
            raise AdapterError(code, GENERIC_MESSAGES[code])

        code = parsed.get("code")
        if code not in (0, None, "0"):
            detail = f"{code} {parsed.get('message') or ''}".strip()[:_DETAIL_LIMIT]
            mapped, _ = classify_error(RuntimeError(detail))
            raise AdapterError(mapped, GENERIC_MESSAGES[mapped])
        return parsed

    def _flush(self):
        """Ask the session to refresh itself; returns the ``Set-Cookie`` lines."""
        query = dict(_PUBLIC_PARAMS)
        query.update(
            {
                "__t": int(time.time() * 1000),
                "__dt": 1000,
                "sys": "win32",
                "ve": _CLIENT_VERSION,
            }
        )
        url = f"{_PC_BASE}/auth/pc/flush?{urlencode(query)}"
        headers = {"User-Agent": _USER_AGENT}
        if self.cookies:
            headers["Cookie"] = self.cookies
        request = urllib.request.Request(url, headers=headers, method="GET")
        with urllib.request.urlopen(request, timeout=DEFAULT_TIMEOUT) as response:
            return list(response.headers.get_all("Set-Cookie") or [])

    def refresh_cookies(self):
        """Refresh ``__puus``; a stale one makes download links refuse the request.

        Quark's answer to a stale session is ``require login [auth expired]``
        from the download host, while the ordinary API keeps working. The
        refresh is best-effort: on failure the old cookie is kept.
        """
        try:
            lines = self._flush()
        except Exception:  # noqa: BLE001 - a refresh must never break a request
            return self.cookies
        fresh = {}
        for line in lines:
            name, _, value = str(line).split(";", 1)[0].partition("=")
            name = name.strip()
            if name and name != "deleted":
                fresh[name] = value.strip()
        if fresh:
            self.cookies = _merge_cookies(self.cookies, fresh)
        return self.cookies

    def close(self):
        """Nothing is pooled; kept so callers can close uniformly."""

    # -- account and listings -------------------------------------------
    def get_storage_info(self):
        """Account payload, with capacity flattened to ``total``/``used``.

        ``GET capacity`` answers 404 upstream; ``member`` carries the same
        numbers under ``total_capacity``/``use_capacity``.
        """
        response = self._request("GET", "member")
        data = dict(response.get("data") or {})
        data["total"] = data.get("total_capacity") or data.get("total") or 0
        data["used"] = data.get("use_capacity") or data.get("used") or 0
        response["data"] = data
        return response

    def member_info(self):
        return self._request("GET", "member")

    def list_files(
        self,
        folder_id="0",
        page=1,
        size=50,
        sort_field="file_name",
        sort_order="asc",
    ):
        return self._request(
            "GET",
            "file/sort",
            params={
                "pdir_fid": folder_id,
                "_page": page,
                "_size": size,
                "_fetch_total": 1,
                "_sort": f"{sort_field}:{sort_order}",
            },
        )

    def file_info(self, fid):
        return self._request("GET", "file/info", params={"fid": fid})

    def search(self, keyword, page=1, size=50):
        return self._request(
            "GET",
            "file/search",
            params={
                "q": keyword,
                "_page": page,
                "_size": size,
                "_fetch_total": 1,
                "_sort": "file_type:asc,updated_at:desc",
            },
        )

    def get_my_shares(self, page=1, size=50):
        return self._request(
            "GET",
            "share/mypage/detail",
            base=_SHARE_BASE,
            params={"page": page, "size": size, "_fetch_total": 1},
        )

    @staticmethod
    def parse_share_url(share_url):
        return parse_share_url(share_url)

    # -- write operations -----------------------------------------------
    def wait_task(self, task_id, timeout=60):
        """Poll ``task`` until the async job ends; returns its ``data``."""
        deadline = time.monotonic() + timeout
        retry = 0
        while True:
            response = self._request(
                "GET", "task", params={"task_id": task_id, "retry_index": retry}
            )
            data = response.get("data") or {}
            state = data.get("status")
            if state == 2:
                return data
            if state == 3:
                raise AdapterError("UPSTREAM_ERROR", GENERIC_MESSAGES["UPSTREAM_ERROR"])
            if time.monotonic() >= deadline:
                raise AdapterError("UPSTREAM_ERROR", GENERIC_MESSAGES["UPSTREAM_ERROR"])
            self._sleep(1)
            retry += 1

    def _await(self, response):
        """Follow an async job when the reply carries a ``task_id``."""
        data = response.get("data") or {}
        task_id = data.get("task_id")
        if task_id and not data.get("finish"):
            response["task_result"] = self.wait_task(task_id)
        return response

    def create_folder(self, folder_name, parent_id="0"):
        return self._request(
            "POST",
            "file",
            json_body={
                "pdir_fid": parent_id,
                "file_name": folder_name,
                "dir_init_lock": False,
                "dir_path": "",
            },
        )

    def rename_file(self, file_id, new_name):
        return self._request(
            "POST", "file/rename", json_body={"fid": file_id, "file_name": new_name}
        )

    def move_files(self, file_ids, target_folder_id, exclude_fids=None):
        return self._await(
            self._request(
                "POST",
                "file/move",
                json_body={
                    "action_type": 1,
                    "to_pdir_fid": target_folder_id,
                    "filelist": file_ids,
                    "exclude_fids": exclude_fids or [],
                },
            )
        )

    def copy_files(self, file_ids, target_folder_id):
        # ``action_type=1`` is the async job flag, the same value ``file/move``
        # takes; the desktop client sends the same body plus copy_source.
        return self._await(
            self._request(
                "POST",
                "file/copy",
                json_body={
                    "to_pdir_fid": target_folder_id,
                    "filelist": file_ids,
                    "action_type": 1,
                    "copy_source": 1,
                },
            )
        )

    # -- upload ---------------------------------------------------------
    def _put(self, url, headers, blob):
        """Send one part to the upload host and return its ETag.

        Uses ``http.client`` directly because urllib adds a Content-Type the
        signature does not cover, which the upload host rejects as a
        signature mismatch.
        """
        parsed = urlsplit(url)
        target = parsed.path + (f"?{parsed.query}" if parsed.query else "")
        connection = http.client.HTTPSConnection(parsed.netloc, timeout=DEFAULT_TIMEOUT)
        try:
            connection.request("PUT", target, body=blob, headers=headers)
            response = connection.getresponse()
            body = response.read()
            if response.status != 200:
                code, _ = classify_error(
                    RuntimeError(f"{response.status} {body[:160].decode('utf-8', 'replace')}")
                )
                raise AdapterError(code, GENERIC_MESSAGES[code])
            return response.getheader("ETag") or ""
        except AdapterError:
            raise
        except Exception as exc:  # noqa: BLE001 - any transport fault is upstream
            code, _ = classify_error(exc)
            raise AdapterError(code, GENERIC_MESSAGES[code]) from None
        finally:
            connection.close()

    def upload_file(self, file_path, parent_folder_id="0", progress_callback=None):
        path = str(file_path)
        size = os.path.getsize(path)
        if size > UPLOAD_SINGLE_PART_LIMIT:
            raise AdapterError(
                "CAPABILITY_UNSUPPORTED", GENERIC_MESSAGES["CAPABILITY_UNSUPPORTED"]
            )
        name = os.path.basename(path)
        sha1 = hashlib.sha1()
        md5 = hashlib.md5()
        with open(path, "rb") as handle:
            for chunk in iter(lambda: handle.read(1 << 20), b""):
                sha1.update(chunk)
                md5.update(chunk)

        now = int(time.time() * 1000)
        pre = self._request(
            "POST",
            "file/upload/pre",
            json_body={
                "upload_type": "single_part",
                "sha1": sha1.hexdigest(),
                "md5": md5.hexdigest(),
                "size": size,
                "pdir_fid": parent_folder_id,
                "file_name": name,
                "format_type": mimetypes.guess_type(name)[0] or "application/octet-stream",
                "dir_name": "",
                "same_path_reuse": False,
                "parallel_upload": True,
                "l_created_at": now,
                "l_updated_at": now,
                "part_info_list": [
                    {"content_type": "application/json", "part_number": 1, "part_size": size}
                ],
            },
        )
        data = pre.get("data") or {}
        if data.get("finish"):
            # The server already holds these bytes; nothing to send.
            if progress_callback:
                progress_callback(100)
            return data

        urls = self._request(
            "POST",
            "file/upload/getUploadUrls",
            json_body={
                "header_ver": "std",
                "task_id": data.get("task_id"),
                "upload_id": data.get("upload_id"),
                "part_info_list": [{"part_number": 1}],
            },
        )
        udata = urls.get("data") or {}
        parts = udata.get("upload_urls") or []
        if not parts:
            raise AdapterError("UPSTREAM_ERROR", GENERIC_MESSAGES["UPSTREAM_ERROR"])
        part = parts[0]
        headers = dict(udata.get("headers") or {})
        signature = (part.get("signature_info") or {}).get("signature")
        if signature:
            headers["Authorization"] = signature
        with open(path, "rb") as handle:
            blob = handle.read()
        etag = self._put(part["upload_url"], headers, blob)
        if progress_callback:
            progress_callback(100)

        finish = self._request(
            "POST",
            "file/upload/finish",
            json_body={
                "obj_key": data.get("obj_key"),
                "task_id": data.get("task_id"),
                "upload_id": data.get("upload_id"),
                "part_info_list": [{"part_number": 1, "etag": etag}],
            },
        )
        result = finish.get("data") or {}
        if not result.get("fid") and data.get("fid"):
            result["fid"] = data["fid"]
        return result

    def _stream_headers(self):
        """Headers for a download GET: the cookie authorises it, no Content-Type.

        The link is signed without a Content-Type; urllib adds none when the
        request has no body, so this stays exactly the cookie plus the agent.
        """
        headers = {"User-Agent": _USER_AGENT}
        if self.cookies:
            headers["Cookie"] = self.cookies
        return headers

    def _stream(self, url, sink, progress=None, chunk_size=8192):
        """GET ``url`` and hand each chunk to ``sink``; returns the byte count."""
        request = urllib.request.Request(url, headers=self._stream_headers())
        written = 0
        with urllib.request.urlopen(request, timeout=DEFAULT_TIMEOUT) as response:
            try:
                total = int(response.headers.get("Content-Length") or 0)
            except (TypeError, ValueError):
                total = 0
            while True:
                chunk = response.read(chunk_size)
                if not chunk:
                    break
                sink(chunk)
                written += len(chunk)
                if progress:
                    progress(written, total or None)
        return written

    def _download_url(self, file_id):
        response = self._request("POST", "file/download", json_body={"fids": [file_id]})
        entries = response.get("data") or []
        url = (entries[0] or {}).get("download_url") if entries else None
        if not url:
            raise AdapterError("NOT_FOUND", GENERIC_MESSAGES["NOT_FOUND"])
        return url

    def download_file(self, file_id, save_path=None, chunk_size=8192, progress_callback=None):
        target = str(save_path or os.path.basename(str(file_id)))
        partial = f"{target}.part"
        os.makedirs(os.path.dirname(target) or ".", exist_ok=True)
        url = self._download_url(file_id)
        try:
            try:
                self._write_stream(url, partial, chunk_size, progress_callback)
            except urllib.error.HTTPError as exc:
                if exc.code != 403:
                    raise
                # The link refused the stale session; one refresh, one new link.
                self.refresh_cookies()
                self._write_stream(
                    self._download_url(file_id), partial, chunk_size, progress_callback
                )
            os.replace(partial, target)
        except BaseException:
            # A half-written download must not look like a finished file.
            try:
                os.unlink(partial)
            except OSError:
                pass
            raise
        return target

    def _write_stream(self, url, partial, chunk_size, progress_callback):
        with open(partial, "wb") as handle:
            self._stream(url, handle.write, progress=progress_callback, chunk_size=chunk_size)

    # -- subscriptions, recycle bin, revisions ---------------------------
    @staticmethod
    def _subscribe_entry(raw):
        updated = raw.get("file_update_at")
        if updated in (None, 0, ""):
            updated = raw.get("update_score")
        return {
            "share_id": raw.get("share_id") or "",
            "pwd_id": raw.get("pwd_id") or "",
            "title": raw.get("title") or "",
            "share_url": raw.get("share_url") or "",
            "stoken": raw.get("stoken") or "",
            "status": raw.get("status"),
            # read_status 0 means the share has files the user has not seen yet.
            "has_update": raw.get("read_status") == 0,
            "file_update_at": updated,
            "created_at": raw.get("created_at"),
            "size": raw.get("size") or 0,
            "update_files": raw.get("update_files") or [],
        }

    def subscribe_list(self, page=1, size=50, unread_only=False):
        """Followed shares, newest update first, mapped to plain fields."""
        items = []
        total = 0
        unread = None
        current = page
        while True:
            response = self._request(
                "POST",
                "share/update_list",
                base=_SHARE_BASE,
                json_body={
                    "page": current,
                    "page_size": size,
                    "fetch_total": 1,
                    "fetch_update_files": 1,
                    "share_read_statues": [0] if unread_only else [0, 1],
                },
            )
            data = response.get("data") or {}
            batch = data.get("list") or []
            meta = response.get("metadata") or {}
            for candidate in (meta.get("_total"), data.get("_total"), data.get("total")):
                if isinstance(candidate, int):
                    total = candidate
                    break
            if unread is None:
                for candidate in (meta.get("detail_unread_count"), data.get("detail_unread_count")):
                    if isinstance(candidate, int):
                        unread = candidate
                        break
            if not batch:
                break
            items.extend(self._subscribe_entry(raw) for raw in batch)
            if total and len(items) >= total:
                break
            current += 1
            if current > page + MAX_PAGES:
                raise AdapterError("UPSTREAM_ERROR", GENERIC_MESSAGES["UPSTREAM_ERROR"])
        if unread is None:
            unread = sum(1 for item in items if item["has_update"])
        return {"items": items, "total": total or len(items), "unread": unread}

    def subscribe_status(self, share_url):
        short_id, _ = self.parse_share_url(share_url)
        listed = self.subscribe_list(size=50)["items"]
        return {"subscribed": any(item["pwd_id"] == short_id for item in listed)}

    def recycle_list(self, page=1, size=50):
        response = self._request(
            "GET", "file/recycle/list", params={"_page": page, "_size": size, "_fetch_total": 1}
        )
        data = response.get("data") or {}
        total = (response.get("metadata") or {}).get("_total")
        if not isinstance(total, int):
            total = data.get("total") if isinstance(data.get("total"), int) else len(
                data.get("list") or []
            )
        return {"items": data.get("list") or [], "total": total}

    def recycle_restore(self, record_ids):
        return self._await(
            self._request(
                "POST",
                "file/recycle/recover",
                # select_mode 1 = exactly these records; without it the endpoint
                # answers 14001 "select_mode should not be null".
                json_body={"select_mode": 1, "record_ids": list(record_ids)},
            )
        )

    def recycle_purge(self, record_ids):
        return self._await(
            self._request(
                "POST",
                "file/recycle/remove",
                json_body={"select_mode": 1, "record_ids": list(record_ids)},
            )
        )

    def revision_list(self, fid, page=1, size=50):
        response = self._request(
            "GET", "file/revision/list", params={"fid": fid, "_page": page, "_size": size}
        )
        data = response.get("data") or {}
        total = (response.get("metadata") or {}).get("_total")
        if not isinstance(total, int):
            total = data.get("total") if isinstance(data.get("total"), int) else len(
                data.get("list") or []
            )
        return {"items": data.get("list") or [], "total": total}

    def revision_revert(self, fid, revision_id):
        return self._await(
            self._request(
                "POST",
                "file/revision/revert",
                json_body={"fid": fid, "revision_id": revision_id},
            )
        )

    def delete_files(self, file_ids):
        # ``file/delete`` takes ``filelist``, not ``fid_list``; the wrong key earns
        # a 14001 "[current_dir_fid,filelist] 不能同时为空".
        return self._await(
            self._request(
                "POST",
                "file/delete",
                json_body={"action_type": 2, "filelist": file_ids, "exclude_fids": []},
            )
        )

    def create_share(self, file_ids, title="", expire_days=0, password=None):
        body = {
            "fid_list": file_ids,
            "title": title,
            "url_type": 1,
            "expired_type": 1 if expire_days == 0 else 2,
        }
        if expire_days > 0:
            body["expired_at"] = int((time.time() + expire_days * 86400) * 1000)
        if password:
            body["passcode"] = password
        created = self._await(self._request("POST", "share", json_body=body))
        result = created.get("task_result") or (
            (created.get("data") or {}).get("task_result") or {}
        )
        share_id = result.get("share_id")
        if not share_id:
            raise AdapterError("UPSTREAM_ERROR", GENERIC_MESSAGES["UPSTREAM_ERROR"])
        details = self._request(
            "POST", "share/password", json_body={"share_id": share_id}
        )
        return details.get("data") or {}

    # -- paging ---------------------------------------------------------
    def _paged(self, fetch, *, key="list", total_key="_total", size=50):
        """Collect every page of a cursorless listing.

        Quark reports ``_count`` for the page and ``_total`` for the listing,
        and ``_count`` is often short while ``_total`` still has entries, so
        only a reached total or an empty page ends the walk.
        """
        items = []
        page = 1
        while page <= MAX_PAGES:
            data = fetch(page, size) or {}
            data = data.get("data") if isinstance(data.get("data"), dict) else data
            batch = data.get(key) or []
            if not batch:
                return items
            items.extend(batch)
            total = data.get(total_key)
            if isinstance(total, int) and len(items) >= total:
                return items
            page += 1
        raise AdapterError("UPSTREAM_ERROR", GENERIC_MESSAGES["UPSTREAM_ERROR"])
