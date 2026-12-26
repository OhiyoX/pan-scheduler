"""Native (single-connection) Baidu Netdisk downloader.

The hub's download worker talks to this through the adapter's handle
contract (submit, status with bytes_done/bytes_total, cancel).

Two steps, both plain HTTP with the account's cookies:

1. ``GET /api/filemetas?target=["/path"]&dlink=1`` returns a ``dlink`` for the
   file (the web client's own way of resolving a path to a download URL).
2. ``GET <dlink>`` streams the bytes. Baidu only serves the dlink to a pan
   User-Agent, and the cookie has to ride along as well.

The body is written to ``<dest>.part`` and renamed into place, so a failed or
canceled transfer never leaves a truncated file that looks complete.
"""
from __future__ import annotations

import base64
import json
import os
import threading
import time
import uuid
from pathlib import Path

import requests

_WEB_BASE = "https://pan.baidu.com"
_WEB_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36"
)
#: The dlink is signed against this UA; a netdisk UA answers 31326.
_DL_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36"
)
_CHUNK = 1 << 20

STATE_RUNNING = "running"
STATE_DONE = "done"
STATE_FAILED = "failed"
STATE_CANCELED = "canceled"


class HandleNotFound(LookupError):
    """Unknown or evicted handle."""


def _rc4(key, data):
    """RC4(key, data) -> bytes, exactly as the web client's sign2 does it.

    Baidu hands the implementation itself out at
    ``/api/gettemplatevariable?fields=["sign2"]`` and the client evals it; the
    algorithm is plain RC4, so the hub implements it instead of running
    server-provided code.
    """
    if isinstance(key, str):
        key = key.encode("latin1")
    if isinstance(data, str):
        data = data.encode("latin1")
    state = list(range(256))
    seed = [key[index % len(key)] for index in range(256)]
    j = 0
    for i in range(256):
        j = (j + state[i] + seed[i]) % 256
        state[i], state[j] = state[j], state[i]
    out = bytearray()
    i = j = 0
    for byte in data:
        i = (i + 1) % 256
        j = (j + state[i]) % 256
        state[i], state[j] = state[j], state[i]
        out.append(byte ^ state[(state[i] + state[j]) % 256])
    return bytes(out)


def _web_json(url, credential, params=None, timeout=30):
    response = requests.get(
        url,
        params=params,
        headers={
            "Cookie": credential,
            "User-Agent": _WEB_UA,
            "Referer": _WEB_BASE + "/disk/main",
            "Accept": "application/json, text/plain, */*",
        },
        timeout=timeout,
    )
    payload = response.json()
    errno = payload.get("errno")
    if errno not in (0, None):
        raise RuntimeError(f"error_code: {errno}, message: {payload.get('show_msg') or ''}")
    return payload


def _dlink(credential, remote_path, timeout=30):
    """Resolve ``remote_path`` to a download URL.

    The signature is issued, not computed: ``/api/gettemplatevariable`` returns
    ``sign1``/``sign3``/``timestamp`` and the sign is ``base64(RC4(sign3,
    sign1))``. The resulting dlink is **bound to the User-Agent that asked for
    it** -- a netdisk UA answers 31326 "user is not authorized" -- so both
    calls and the stream below share ``_WEB_UA``.
    """
    common = {
        "web": "1",
        "channel": "chunlei",
        "clienttype": "0",
        "app_id": "250528",
    }
    template = _web_json(
        _WEB_BASE + "/api/gettemplatevariable",
        credential,
        params={**common, "fields": json.dumps(["sign1", "sign2", "sign3", "timestamp", "is_vip"])},
        timeout=timeout,
    ).get("result") or {}
    sign1 = template.get("sign1") or ""
    sign3 = template.get("sign3") or ""
    timestamp = template.get("timestamp")
    if not sign1 or not sign3 or timestamp is None:
        raise RuntimeError("无法获取下载签名，请重新登录")
    sign = base64.b64encode(_rc4(sign3, sign1)).decode("ascii")

    meta = _web_json(
        _WEB_BASE + "/api/filemetas",
        credential,
        params={**common, "target": json.dumps([str(remote_path)]), "dlink": "1"},
        timeout=timeout,
    )
    entry = next(iter(meta.get("info") or []), None)
    if not entry:
        raise RuntimeError("该路径不存在或不可下载")
    if entry.get("isdir"):
        raise RuntimeError("该路径是目录，无法直接下载")

    payload = _web_json(
        _WEB_BASE + "/api/download",
        credential,
        params={
            **common,
            "sign": sign,
            "timestamp": str(timestamp),
            "fidlist": json.dumps([entry.get("fs_id")]),
            "vip": str(template.get("is_vip") or 0),
            "type": "dlink",
        },
        timeout=timeout,
    )
    links = payload.get("dlink") or []
    url = links[0].get("dlink") if links else ""
    if not url:
        raise RuntimeError("该文件没有可用的下载链接")
    return url, int(entry.get("size") or 0), str(entry.get("server_filename") or "")


class NativeDownloader:
    """Background downloader with the adapter's handle contract."""

    def __init__(self, *, sessions=None, chunk=_CHUNK, transport=None):
        self._sessions = sessions or {}
        self._chunk = chunk
        self._transport = transport or requests.get
        self._handles = {}
        self._lock = threading.Lock()

    # -- submission -----------------------------------------------------
    def submit(self, credential, remote_path, dest_path, bytes_total=None) -> str:
        destination = Path(dest_path)
        destination.parent.mkdir(parents=True, exist_ok=True)
        handle = f"dl-{uuid.uuid4().hex[:12]}"
        entry = {
            "state": STATE_RUNNING,
            "bytes_done": 0,
            "bytes_total": int(bytes_total or 0),
            "error": None,
            "canceled": False,
            "dest_path": destination,
            "response": None,
            "thread": None,
        }
        thread = threading.Thread(
            target=self._worker,
            args=(handle, entry, credential, str(remote_path)),
            daemon=True,
        )
        entry["thread"] = thread
        with self._lock:
            self._handles[handle] = entry
        thread.start()
        return handle

    def _worker(self, handle, entry, credential, remote_path):
        partial = Path(str(entry["dest_path"]) + ".part")
        try:
            url, size, _name = _dlink(credential, remote_path)
            with self._lock:
                if entry["canceled"]:
                    return
                entry["bytes_total"] = int(size or entry["bytes_total"] or 0)
            response = self._transport(
                url,
                headers={"Cookie": credential, "User-Agent": _DL_UA},
                stream=True,
                timeout=(30, 120),
            )
            with self._lock:
                entry["response"] = response
                canceled = entry["canceled"]
            if canceled:
                response.close()
                return
            if response.status_code >= 400:
                raise RuntimeError(f"下载链接返回 HTTP {response.status_code}")
            written = 0
            with open(partial, "wb") as sink:
                for block in response.iter_content(self._chunk):
                    if not block:
                        continue
                    with self._lock:
                        if entry["canceled"]:
                            raise _Canceled()
                    sink.write(block)
                    written += len(block)
                    with self._lock:
                        entry["bytes_done"] = written
            # A cancel can land while the last block is still in flight; closing
            # the response may end iter_content cleanly, so re-check before the
            # partial file is promoted to its final name.
            with self._lock:
                if entry["canceled"]:
                    raise _Canceled()
            os.replace(partial, entry["dest_path"])
            with self._lock:
                entry["bytes_done"] = written
                if not entry["bytes_total"]:
                    entry["bytes_total"] = written
                entry["state"] = STATE_DONE
                entry["response"] = None
        except _Canceled:
            _discard(partial)
            with self._lock:
                entry["state"] = STATE_CANCELED
                entry["response"] = None
        except BaseException as exc:  # noqa: BLE001 - worker boundary
            _discard(partial)
            with self._lock:
                entry["response"] = None
                if entry["canceled"]:
                    entry["state"] = STATE_CANCELED
                    entry["error"] = None
                else:
                    entry["state"] = STATE_FAILED
                    entry["error"] = str(exc) or exc.__class__.__name__

    # -- handle API -----------------------------------------------------
    def status(self, handle) -> dict:
        with self._lock:
            entry = self._handles.get(handle)
            if entry is None:
                raise HandleNotFound(handle)
            if entry["state"] == STATE_RUNNING:
                done = _partial_bytes(entry["dest_path"])
                if done > entry["bytes_done"]:
                    entry["bytes_done"] = done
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
            response = entry["response"]
        if response is not None:
            try:
                response.close()
            except Exception:  # noqa: BLE001 - closing a dead stream is best effort
                pass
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


class _Canceled(Exception):
    """Internal: the download was canceled mid-stream."""


def _discard(path: Path):
    try:
        path.unlink()
    except OSError:
        pass


def _partial_bytes(dest: Path) -> int:
    try:
        return Path(str(dest) + ".part").stat().st_size
    except OSError:
        return 0
