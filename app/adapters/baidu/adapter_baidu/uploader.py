"""Native Baidu Netdisk uploader.

The hub's upload worker talks to this through the same handle contract as
the downloader (submit / status with bytes_done+bytes_total / cancel).

Three calls, all plain HTTP with the account's cookies:

1. ``POST /api/precreate?bdstoken=…`` (form: path, size, isdir=0, autoinit=1,
   block_list=[md5…], target_path) issues an ``uploadid`` -- the server's
   claim ticket, which also tells the client whether any block can be reused.
2. ``POST https://d.pcs.baidu.com/rest/2.0/pcs/superfile2?method=upload&
   path&uploadid&partseq&partoffset&app_id=250528`` carries the bytes as a
   multipart ``file`` part, one request per 4 MiB block. The PCS host accepts
   the account cookie, the same way the desktop client does.
3. ``POST /api/create?a=commit&isdir=0`` with the same block_list, size and
   uploadid turns the uploaded blocks into a file entry.

Blocks are streamed from disk one at a time, so a large upload costs one
4 MiB buffer rather than the whole file.
"""
from __future__ import annotations

import hashlib
import json
import threading
import time
import uuid
from pathlib import Path

import requests

_WEB_BASE = "https://pan.baidu.com"
_PCS_BASE = "https://d.pcs.baidu.com/rest/2.0/pcs/superfile2"
_WEB_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36"
)
_COMMON = {"web": "1", "channel": "chunlei", "clienttype": "0", "app_id": "250528"}
#: Baidu's part size: block_list md5s are taken per block of exactly this size.
BLOCK = 4 << 20

STATE_RUNNING = "running"
STATE_DONE = "done"
STATE_FAILED = "failed"
STATE_CANCELED = "canceled"


class HandleNotFound(LookupError):
    """Unknown or evicted handle."""


class _Canceled(Exception):
    """Internal: the upload was canceled between blocks."""


def _headers(credential):
    return {
        "Cookie": credential,
        "User-Agent": _WEB_UA,
        "Referer": _WEB_BASE + "/disk/main",
        "Accept": "application/json, text/plain, */*",
    }


def _check(payload, what):
    errno = payload.get("errno")
    if errno not in (0, None):
        message = payload.get("show_msg") or payload.get("error_msg") or ""
        raise RuntimeError(f"{what}失败：error_code: {errno}, message: {message}".strip())
    return payload


def _token(credential, session, timeout=30):
    payload = session.get(
        _WEB_BASE + "/api/gettemplatevariable",
        params={**_COMMON, "fields": json.dumps(["bdstoken"])},
        headers=_headers(credential),
        timeout=timeout,
    ).json()
    token = (payload.get("result") or {}).get("bdstoken") or ""
    if not token:
        raise RuntimeError("无法获取 bdstoken，请重新登录")
    return token


def _digests(path: Path, block: int):
    """md5 of every block of ``path`` -- streamed, never holding the file."""
    out = []
    with open(path, "rb") as source:
        while True:
            chunk = source.read(block)
            if not chunk:
                return out
            out.append(hashlib.md5(chunk).hexdigest())


def _md5(data: bytes) -> str:
    return hashlib.md5(data).hexdigest()

class NativeUploader:
    """Background uploader with the adapter's handle contract."""

    def __init__(self, *, transport=None, block=BLOCK):
        self._transport = transport or requests
        self._block = block
        self._handles = {}
        self._lock = threading.Lock()

    # -- submission -----------------------------------------------------
    def submit(self, credential, local_path, target_path) -> str:
        source = Path(local_path)
        if not source.is_file():
            raise RuntimeError(f"本地文件不存在：{local_path}")
        handle = f"up-{uuid.uuid4().hex[:12]}"
        entry = {
            "state": STATE_RUNNING,
            "bytes_done": 0,
            "bytes_total": source.stat().st_size,
            "error": None,
            "canceled": False,
            "thread": None,
            "target": str(target_path),
        }
        thread = threading.Thread(
            target=self._worker, args=(handle, entry, credential, source), daemon=True
        )
        entry["thread"] = thread
        with self._lock:
            self._handles[handle] = entry
        thread.start()
        return handle

    def _worker(self, handle, entry, credential, source: Path):
        try:
            self._run(entry, credential, source)
        except _Canceled:
            with self._lock:
                entry["state"] = STATE_CANCELED
                entry["error"] = None
        except BaseException as exc:  # noqa: BLE001 - worker boundary
            with self._lock:
                if entry["canceled"]:
                    entry["state"] = STATE_CANCELED
                    entry["error"] = None
                else:
                    entry["state"] = STATE_FAILED
                    entry["error"] = str(exc) or exc.__class__.__name__

    def _run(self, entry, credential, source: Path):
        session = self._transport() if callable(self._transport) else self._transport
        token = _token(credential, session)
        size = source.stat().st_size
        digests = _digests(source, self._block)
        remote = entry["target"]
        directory = remote.rsplit("/", 1)[0] or "/"

        precreate = _check(
            session.post(
                _WEB_BASE + "/api/precreate",
                params={**_COMMON, "bdstoken": token},
                data={
                    "path": directory,
                    "size": str(size),
                    "isdir": "0",
                    "autoinit": "1",
                    "block_list": json.dumps(digests),
                    "target_path": remote,
                },
                headers=_headers(credential),
                timeout=(30, 120),
            ).json(),
            "预上传",
        )
        uploadid = precreate.get("uploadid") or ""
        if not uploadid:
            raise RuntimeError("预上传未返回 uploadid")

        offset = 0
        seq = 0
        with open(source, "rb") as reader:
            while True:
                block = reader.read(self._block)
                if not block:
                    break
                with self._lock:
                    if entry["canceled"]:
                        raise _Canceled()
                response = session.post(
                    _PCS_BASE,
                    params={
                        "method": "upload",
                        **_COMMON,
                        "path": directory,
                        "uploadid": uploadid,
                        "partseq": str(seq),
                        "partoffset": str(offset),
                    },
                    files={"file": (source.name, block)},
                    headers=_headers(credential),
                    timeout=(30, 300),
                ).json()
                # superfile2 reports md5/partseq and no errno on success.
                if response.get("errno") not in (0, None):
                    _check(response, f"上传第 {seq + 1} 块")
                offset += len(block)
                seq += 1
                with self._lock:
                    entry["bytes_done"] = offset

        with self._lock:
            if entry["canceled"]:
                raise _Canceled()

        _check(
            session.post(
                _WEB_BASE + "/api/create",
                params={**_COMMON, "a": "commit", "isdir": "0", "bdstoken": token},
                data={
                    "path": remote,
                    "size": str(size),
                    "isdir": "0",
                    "block_list": json.dumps(digests),
                    "uploadid": uploadid,
                    "target_path": remote,
                    "ondup": "newcopy",
                },
                headers=_headers(credential),
                timeout=(30, 120),
            ).json(),
            "创建文件",
        )
        with self._lock:
            entry["bytes_done"] = size
            entry["bytes_total"] = size
            entry["state"] = STATE_DONE

    # -- handle API -----------------------------------------------------
    def status(self, handle) -> dict:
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

    def cancel(self, handle) -> bool:
        with self._lock:
            entry = self._handles.get(handle)
            if entry is None:
                raise HandleNotFound(handle)
            if entry["state"] in (STATE_DONE, STATE_FAILED, STATE_CANCELED):
                return False
            entry["canceled"] = True
            entry["state"] = STATE_CANCELED
            entry["error"] = None
        return True

    def wait(self, handle, timeout=None) -> dict:
        with self._lock:
            entry = self._handles.get(handle)
            if entry is None:
                raise HandleNotFound(handle)
            thread = entry["thread"]
        if thread is not None:
            thread.join(timeout)
        return self.status(handle)

    def shutdown(self, timeout=1.0):
        with self._lock:
            handles = list(self._handles)
        for handle in handles:
            self.cancel(handle)
        deadline = time.time() + timeout
        for handle in handles:
            with self._lock:
                thread = self._handles[handle]["thread"]
            if thread is not None:
                thread.join(max(0.0, deadline - time.time()))
