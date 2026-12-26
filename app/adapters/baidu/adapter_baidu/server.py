#!/usr/bin/env python3
"""Inbound HTTP adapter that exposes Baidu Netdisk over the provider contract.

Endpoints follow the adapter contract in ``docs/api-adapter.md``. ``dispatch`` is transport-free and is what the tests exercise; the
``Handler``/``make_server`` pair only adds JSON framing and the token header.

Errors are reported as ``{ok: false, code, message}`` with the fixed code set
AUTH_EXPIRED / SHARE_INVALID / RATE_LIMITED / NOT_FOUND /
CAPABILITY_UNSUPPORTED / UPSTREAM_ERROR.
"""
from __future__ import annotations

import argparse
import atexit
import hashlib
import hmac
import json
import logging
import os
import re
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

try:  # package mode: python -m adapter_baidu.server
    from .baidu_client import BaiduService
    from .downloader import HandleNotFound, NativeDownloader
    from .qrlogin import QrLogin
    from .uploader import HandleNotFound as UploadHandleNotFound, NativeUploader
    from .manifest import MANIFEST
except ImportError:  # pragma: no cover - `python adapter_baidu/server.py`
    from baidu_client import BaiduService
    from downloader import HandleNotFound, NativeDownloader
    from qrlogin import QrLogin
    from uploader import HandleNotFound as UploadHandleNotFound, NativeUploader
    from manifest import MANIFEST

log = logging.getLogger("adapter_baidu")

_IO_PATH = re.compile(r"^/v1/own/(?P<kind>upload|download)/(?P<handle>[^/]+)(?P<cancel>/cancel)?$")

#: Exact-path endpoints and the capability the manifest must declare for them.
_PATH_CAPABILITIES = {
    "/v1/account/check": "account.check",
    "/v1/account/quota": "account.quota",
    "/v1/account/qr/start": "account.qr",
    "/v1/account/qr/poll": "account.qr",
    "/v1/share/probe": "share.probe",
    "/v1/share/transfer": "share.transfer",
    "/v1/share/subscribe": "share.subscribe",
    "/v1/share/subscribe/list": "share.subscribe",
    "/v1/share/auto-transfer": "share.auto_transfer",
    "/v1/own/list": "own.list",
    "/v1/own/meta": "own.meta",
    "/v1/own/mkdir": "own.mkdir",
    "/v1/own/rename": "own.rename",
    "/v1/own/copy": "own.copy",
    "/v1/own/remove": "own.remove",
    "/v1/own/share/create": "own.share",
    "/v1/own/share/list": "own.share",
    "/v1/own/share/cancel": "own.share",
    "/v1/own/upload": "own.upload",
    "/v1/own/download": "own.download",
    "/v1/own/search": "own.search",
    "/v1/own/exists": "own.search",
    "/v1/own/info": "own.info",
    "/v1/own/recycle/list": "own.recycle",
    "/v1/own/recycle/restore": "own.recycle",
    "/v1/own/recycle/delete": "own.recycle",
    "/v1/own/recycle/clear": "own.recycle",
    "/v1/own/revision/list": "own.revision",
    "/v1/own/revision/revert": "own.revision",
}

_AUTH_MARKERS = (
    "cookies 无效", "未设置当前用户", "配置无效", "请先登录", "未登录",
    "登录失败", "帐号无效", "账号无效", "invalid bduss",
)
_NOT_FOUND_ERRNO = re.compile(r"(?:errno|error_code)\s*[=:：]\s*-9\b")
_RATE_MARKERS = ("限流", "频繁", "429", "-65")
_SHARE_HINTS = ("分享", "share", "链接")
#: Baidu answers a dead share link with errno 140「啊哦，链接出错了」-- no word
#: like 失效 appears, so the errno itself has to count, or the hub never parks
#: the subscription and retries a dead link on every schedule.
_SHARE_INVALID_MARKERS = ("失效", "不存在", "取消", "invalid", "expired", "链接出错", "error_code: 140")
_NOT_FOUND_MARKERS = ("不存在", "not found", "no such file", "404")


def _ok(fields=None):
    body = {"ok": True}
    if fields:
        body.update(fields)
    return 200, body


def _error(status, code, message, detail=None):
    body = {"ok": False, "code": code, "message": message}
    if detail:
        body["detail"] = detail
    return status, body


def _header(headers, name):
    if not headers:
        return None
    value = headers.get(name)
    if value is None:
        value = headers.get(name.title())
    return value


_GENERIC_MESSAGES = {
    "AUTH_EXPIRED": "登录已失效，请重新登录",
    "SHARE_INVALID": "分享链接无效或已失效",
    "RATE_LIMITED": "网盘接口限流，请稍后重试",
    "NOT_FOUND": "目标不存在",
    "UPSTREAM_ERROR": "网盘接口返回异常",
    "NETWORK_ERROR": "无法连接网盘服务（DNS 或网络不通）",
}


# Baidu answers ``RuntimeError("error_code: 2, message: 参数错误")``. The error
# code is the only thing that makes an operator-side failure diagnosable, so it
# rides along in parentheses -- matched narrowly rather than echoing the raw
# exception, which can carry a request URL and therefore credentials.
_ERRNO_HINT = re.compile(r"error_code:\s*(-?\d+)(?:\s*,\s*message:\s*([^\n]{0,120}))?")


# 传输层三类失败，文案必须分开写：把 TLS 握手失败说成「DNS 不通」会让排查方向
# 完全错（2026-11-01 就是这样：日志写着 DNS，真实异常是 SSLError）。
_DNS_MARKERS = (
    "name resolution", "failed to resolve", "temporary failure in name resolution",
    "no address associated",
)
_TLS_MARKERS = ("sslerror", "ssl error", "certificate verify failed", "ssl:")
_CONNECT_MARKERS = (
    "max retries exceeded", "connection refused", "connection reset",
    "connection aborted", "timed out", "timeout", "network is unreachable",
    "no route to host",
)
_NETWORK_MARKERS = _DNS_MARKERS + _TLS_MARKERS + _CONNECT_MARKERS


def _is_network_failure(lowered):
    return any(marker in lowered for marker in _NETWORK_MARKERS)


def _network_message(lowered):
    """Same code, honest message: say which layer actually failed."""
    if any(marker in lowered for marker in _TLS_MARKERS):
        return "无法连接网盘服务（TLS 安全连接失败）"
    if any(marker in lowered for marker in _DNS_MARKERS):
        return "无法连接网盘服务（DNS 解析失败）"
    return "无法连接网盘服务（网络不通或超时）"


def _upstream_detail(message):
    match = _ERRNO_HINT.search(message or "")
    if not match:
        return ""
    detail = (match.group(2) or "").strip()
    return f"（error_code: {match.group(1)}{'，' + detail if detail else ''}）"


def map_exception(exc):
    """Map an upstream failure onto the contract's fixed error codes."""
    message = str(exc) or exc.__class__.__name__
    explicit = getattr(exc, "code", None)
    if explicit:
        # Authored, cookie-free messages (SecurityVerification and friends).
        return str(explicit), message
    if isinstance(exc, HandleNotFound):
        return "NOT_FOUND", _GENERIC_MESSAGES["NOT_FOUND"]
    lowered = message.lower()
    if any(marker in message or marker in lowered for marker in _AUTH_MARKERS) or "cookie" in lowered:
        return "AUTH_EXPIRED", _GENERIC_MESSAGES["AUTH_EXPIRED"]
    if any(marker in message for marker in _RATE_MARKERS):
        return "RATE_LIMITED", _GENERIC_MESSAGES["RATE_LIMITED"]
    # 传输层失败优先判定：它既不是内容错误（分享失效）也不是限流，等一会儿重试即可。
    if _is_network_failure(lowered):
        return "NETWORK_ERROR", _network_message(lowered)
    looks_shared = any(hint in message or hint in lowered for hint in _SHARE_HINTS)
    if looks_shared and any(marker in message or marker in lowered for marker in _SHARE_INVALID_MARKERS):
        return "SHARE_INVALID", _GENERIC_MESSAGES["SHARE_INVALID"]
    if _NOT_FOUND_ERRNO.search(message) or any(
        marker in message or marker in lowered for marker in _NOT_FOUND_MARKERS
    ):
        return "NOT_FOUND", _GENERIC_MESSAGES["NOT_FOUND"]
    return "UPSTREAM_ERROR", _GENERIC_MESSAGES["UPSTREAM_ERROR"] + _upstream_detail(message)


def _token_matches(expected, provided):
    if not expected or not provided:
        return False
    return hmac.compare_digest(str(expected), str(provided))


def dispatch(service, token, method, path, payload, headers, manifest=None):
    """Route one request; returns ``(http_status, body_dict)``."""
    manifest = manifest or MANIFEST
    if path == "/healthz" and method == "GET":
        return _ok()

    if not _token_matches(token, _header(headers, "x-adapter-token")):
        return _error(401, "UNAUTHORIZED", "bad adapter token")

    if path == "/v1/manifest":
        if method != "GET":
            return _error(405, "METHOD_NOT_ALLOWED", "GET only")
        return _ok(dict(manifest))

    capabilities = frozenset(manifest.get("capabilities") or ())
    payload = payload or {}

    io_match = _IO_PATH.match(path)
    if io_match:
        kind = io_match.group("kind")
        handle = io_match.group("handle")
        capability = f"own.{kind}"
        if capability not in capabilities:
            return _error(200, "CAPABILITY_UNSUPPORTED", f"{capability} is not declared")
        if io_match.group("cancel"):
            if method != "POST":
                return _error(405, "METHOD_NOT_ALLOWED", "POST only")
        elif method != "GET":
            return _error(405, "METHOD_NOT_ALLOWED", "GET only")
        try:
            if io_match.group("cancel"):
                getattr(service, f"{kind}_cancel")(handle)
                return _ok()
            return _ok(getattr(service, f"{kind}_status")(handle))
        except Exception as exc:  # noqa: BLE001 - adapter boundary
            code, message = map_exception(exc)
            # Log the pre-mapping text too: the client-facing message is
            # deliberately generic, which leaves an operator with nothing to
            # act on when a new endpoint fails for an unforeseen reason.
            log.info("request failed: %s %s -> %s: %s << %s", method, path, code, message, exc.__class__.__name__ + ": " + str(exc)[:300])
            return 200, {"ok": False, "code": code, "message": message}

    capability = _PATH_CAPABILITIES.get(path)
    if capability is None:
        return _error(404, "NOT_FOUND", "unknown endpoint")
    if capability not in capabilities:
        return _error(200, "CAPABILITY_UNSUPPORTED", f"{capability} is not declared")
    if method != "POST":
        return _error(405, "METHOD_NOT_ALLOWED", "POST only")

    try:
        if path == "/v1/account/check":
            return _ok(service.account_check(payload["credential"]))
        if path == "/v1/account/qr/start":
            return _ok(service.qr_start())
        if path == "/v1/account/qr/poll":
            return _ok(service.qr_poll(payload["token"]))
        if path == "/v1/account/quota":
            return _ok(service.account_quota(payload["credential"]))
        if path == "/v1/share/probe":
            # One shape for every list endpoint: `entries` is the contract name
            # (own listings already use it). `items` stays as an alias because
            # the runner and older callers read it.
            probed = service.probe(
                payload["credential"], payload["share_url"], payload.get("pwd")
            )
            return _ok({"entries": probed, "items": probed})
        if path == "/v1/share/transfer":
            result = service.transfer(
                payload["credential"],
                payload["share_url"],
                payload.get("pwd"),
                payload["remote_keys"],
                payload["target_dir"],
                payload.get("filters"),
                payload.get("rename"),
            )
            # Filtered/unavailable keys are reported as skipped, never failed.
            return _ok(
                {
                    "saved": list((result or {}).get("saved") or []),
                    "skipped": list((result or {}).get("skipped") or []),
                }
            )
        if path == "/v1/share/subscribe/list":
            return _ok(
                service.native_subscription_list(
                    payload["credential"],
                    payload.get("start", 0),
                    payload.get("num", 100),
                )
            )
        if path == "/v1/share/subscribe":
            action = str(payload.get("action") or "query")
            urls = payload.get("share_urls")
            result = (
                service.native_subscription_status(payload["credential"], urls)
                if action == "query"
                else service.native_subscription_set(payload["credential"], urls, action)
            )
            return _ok(
                {
                    "items": list((result or {}).get("items") or []),
                    "skipped": list((result or {}).get("skipped") or []),
                }
            )
        if path == "/v1/share/auto-transfer":
            return _ok(
                service.share_auto_transfer(
                    payload["credential"],
                    payload["share_url"],
                    bool(payload.get("enabled")),
                )
            )
        if path == "/v1/own/list":
            return _ok(
                service.list_own(
                    payload["credential"],
                    payload.get("path", "/"),
                    payload.get("page", 1),
                    payload.get("page_size", payload.get("pageSize", 100)),
                    bool(payload.get("dirs_only", payload.get("dirsOnly", False))),
                )
            )
        if path == "/v1/own/exists":
            # 全盘「是不是已经有了」：按名字搜、比对大小。只读，走 own.search 能力。
            return _ok(
                matches=service.exists_anywhere(
                    payload["credential"],
                    payload.get("items") or [],
                    payload.get("workers", 4),
                )
            )
        if path == "/v1/own/search":
            return _ok(
                service.search(
                    payload["credential"],
                    payload["keyword"],
                    payload.get("dir", "/"),
                    int(payload.get("recursion", 1)),
                    payload.get("page", 1),
                    payload.get("num", 100),
                    payload.get("order", "time"),
                    int(payload.get("desc", 1)),
                )
            )
        if path == "/v1/own/info":
            return _ok(service.file_info(payload["credential"], payload["fs_ids"]))
        if path == "/v1/own/recycle/list":
            return _ok(
                service.recycle_list(
                    payload["credential"],
                    payload.get("page", 1),
                    payload.get("num", 100),
                    payload.get("order", "time"),
                    int(payload.get("desc", 1)),
                )
            )
        if path == "/v1/own/recycle/restore":
            return _ok(service.recycle_restore(payload["credential"], payload["fs_ids"]))
        if path == "/v1/own/recycle/delete":
            return _ok(service.recycle_delete(payload["credential"], payload["fs_ids"]))
        if path == "/v1/own/recycle/clear":
            return _ok(service.recycle_clear(payload["credential"]))
        if path == "/v1/own/revision/list":
            return _ok(
                service.revision_list(
                    payload["credential"],
                    payload["path"],
                    payload["fs_id"],
                    payload.get("page", 1),
                    payload.get("num", 20),
                )
            )
        if path == "/v1/own/revision/revert":
            return _ok(
                service.revision_revert(
                    payload["credential"], payload["fs_id"], payload["revision"], payload["path"],
                )
            )
        if path == "/v1/own/meta":
            return _ok({"entries": service.meta_own(payload["credential"], payload["paths"])})
        if path == "/v1/own/mkdir":
            service.mkdir(payload["credential"], payload["path"])
            return _ok()
        if path == "/v1/own/rename":
            service.rename(payload["credential"], payload["from"], payload["to"])
            return _ok()
        if path == "/v1/own/copy":
            service.copy(payload["credential"], payload["from"], payload["to"])
            return _ok()
        if path == "/v1/own/remove":
            service.remove(payload["credential"], payload["paths"])
            return _ok()
        if path == "/v1/own/share/create":
            return _ok(
                service.share_create(
                    payload["credential"],
                    payload["paths"],
                    payload.get("period_days", 7),
                    payload.get("password"),
                    knowledge=bool(payload.get("knowledge")),
                    auto_transfer=bool(payload.get("auto_transfer")),
                    view_limit=int(payload.get("view_limit") or 0),
                )
            )
        if path == "/v1/own/share/list":
            return _ok({"shares": service.share_list(payload["credential"])})
        if path == "/v1/own/share/cancel":
            service.share_cancel(payload["credential"], payload["share_ids"])
            return _ok()
        if path == "/v1/own/upload":
            return _ok(
                {
                    "handle": service.submit_upload(
                        payload["credential"], payload["local_path"], payload["target_path"]
                    )
                }
            )
        if path == "/v1/own/download":
            return _ok(
                {
                    "handle": service.submit_download(
                        payload["credential"], payload["remote_path"], payload["dest_path"]
                    )
                }
            )
        return _error(404, "NOT_FOUND", "unknown endpoint")
    except Exception as exc:  # noqa: BLE001 - adapter boundary
        code, message = map_exception(exc)
        log.info(
            "request failed: %s %s -> %s: %s << %s", method, path, code, message,
            exc.__class__.__name__ + ": " + str(exc)[:300],
        )
        return _error(200, code, message, getattr(exc, "detail", None))


class BaiduAdapter:
    """The provider service: web endpoints plus native upload/download."""

    def __init__(self, client=None, *, downloader=None, uploader=None, qr=None):
        self.client = client or BaiduService()
        self.downloader = downloader or NativeDownloader()
        self.uploader = uploader or NativeUploader()
        # 线上用后台守卫线程听通道：状态不再依赖浏览器何时来问。
        self.qr = qr or QrLogin(background=True)
        # Terminate in-flight upload/download workers on interpreter exit.
        atexit.register(self.shutdown)

    def shutdown(self):
        """Stop async IO workers; safe to call repeatedly (incl. atexit)."""
        self.downloader.shutdown()
        self.uploader.shutdown()

    # -- QR login ------------------------------------------------------
    def qr_start(self):
        return self.qr.start()

    def qr_poll(self, token):
        return self.qr.poll(token)

    # -- structured reads ----------------------------------------------
    def account_check(self, credential):
        return self.client.account_check(credential)

    def account_quota(self, credential):
        return self.client.account_quota(credential)

    def probe(self, credential, share_url, pwd=None):
        return self.client.probe(credential, share_url, pwd)

    def transfer(self, credential, share_url, pwd, remote_keys, target_dir, filters=None, rename=None):
        return self.client.transfer(credential, share_url, pwd, remote_keys, target_dir, filters, rename)

    def list_own(self, credential, path, page=1, page_size=100, dirs_only=False):
        return self.client.list_own(credential, path, page, page_size, dirs_only)

    # ---- query surface (delegates; the logic lives in BaiduService) ----
    def search(self, credential, keyword, directory="/", recursion=1, page=1, num=100, order="time", desc=1):
        return self.client.search(credential, keyword, directory, recursion, page, num, order, desc)

    def file_info(self, credential, fs_ids):
        return self.client.file_info(credential, fs_ids)

    def recycle_list(self, credential, page=1, num=100, order="time", desc=1):
        return self.client.recycle_list(credential, page, num, order, desc)

    def recycle_restore(self, credential, fs_ids):
        return self.client.recycle_restore(credential, fs_ids)

    def recycle_delete(self, credential, fs_ids):
        return self.client.recycle_delete(credential, fs_ids)

    def recycle_clear(self, credential):
        return self.client.recycle_clear(credential)

    def revision_list(self, credential, path, fs_id, page=1, num=20):
        return self.client.revision_list(credential, path, fs_id, page, num)

    def revision_revert(self, credential, fs_id, revision, path):
        return self.client.revision_revert(credential, fs_id, revision, path)

    def meta_own(self, credential, paths):
        return self.client.meta_own(credential, paths)

    def mkdir(self, credential, path):
        return self.client.mkdir(credential, path)

    def rename(self, credential, src, dst):
        return self.client.rename(credential, src, dst)

    def share_create(
        self, credential, paths, period_days=7, password=None,
        knowledge=False, auto_transfer=False, view_limit=0,
    ):
        return self.client.share_create(
            credential, paths, period_days, password,
            knowledge=knowledge, auto_transfer=auto_transfer, view_limit=view_limit,
        )

    def native_subscription_status(self, credential, share_urls):
        return self.client.native_subscription_status(credential, share_urls)

    def native_subscription_list(self, credential, start=0, num=100):
        return self.client.native_subscription_list(credential, start, num)

    def native_subscription_set(self, credential, share_urls, action):
        return self.client.native_subscription_set(credential, share_urls, action)

    def share_auto_transfer(self, credential, share_url, enabled):
        return self.client.share_auto_transfer(credential, share_url, enabled)

    # -- file operations -----------------------------------------------
    def copy(self, credential, from_path, to_path):
        return self.client.copy(credential, from_path, to_path)

    def remove(self, credential, paths):
        return self.client.remove(credential, paths)

    def share_list(self, credential):
        return self.client.share_list(credential)

    def share_cancel(self, credential, share_ids):
        return self.client.share_cancel(credential, share_ids)

    # -- asynchronous upload/download ----------------------------------
    def submit_upload(self, credential, local_path, target_path):
        # own.upload owns creating the target parent chain (same contract Quark
        # implements in _ensure_folder); Baidu precreate fails on a missing dir.
        if os.path.isfile(local_path):
            text = str(target_path)
            parent = text.rsplit("/", 1)[0] if "/" in text else ""
            if parent and parent != "/":
                self.client.mkdir(credential, parent)
        return self.uploader.submit(credential, local_path, target_path)

    def submit_download(self, credential, remote_path, dest_path):
        total = None
        try:  # best-effort size hint for progress; a miss only costs precision
            entries = self.client.meta_own(credential, [remote_path])
            if entries:
                total = int(entries[0].get("size") or 0) or None
        except Exception:  # noqa: BLE001 - progress hint only
            total = None
        # Native streaming (downloader.py): dlink signing, streaming and the
        # handle contract all live in the adapter.
        return self.downloader.submit(credential, remote_path, dest_path, bytes_total=total)

    def upload_status(self, handle):
        return self.uploader.status(handle)

    def upload_cancel(self, handle):
        return self.uploader.cancel(handle)

    def download_status(self, handle):
        return self.downloader.status(handle)

    def download_cancel(self, handle):
        return self.downloader.cancel(handle)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def do_GET(self):  # noqa: N802 - stdlib naming
        self._handle("GET")

    def do_POST(self):  # noqa: N802 - stdlib naming
        self._handle("POST")

    def _handle(self, method):
        length = int(self.headers.get("content-length") or 0)
        raw = self.rfile.read(length) if length else b""
        try:
            payload = json.loads(raw.decode("utf-8")) if raw else {}
        except (UnicodeDecodeError, json.JSONDecodeError):
            status, body = 400, {"ok": False, "code": "UPSTREAM_ERROR", "message": "invalid json"}
        else:
            status, body = dispatch(
                self.server.service,
                self.server.token,
                method,
                self.path.split("?", 1)[0],
                payload,
                self.headers,
                self.server.manifest,
            )
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("content-type", "application/json; charset=utf-8")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, fmt, *args):  # noqa: A003 - stdlib signature
        log.debug("%s - %s", self.address_string(), fmt % args)


def make_server(host, port, service, token, manifest=None):
    httpd = ThreadingHTTPServer((host, port), Handler)
    httpd.service = service
    httpd.token = token
    httpd.manifest = manifest or MANIFEST
    return httpd


def main(argv=None):
    parser = argparse.ArgumentParser(description="Baidu Netdisk provider adapter")
    parser.add_argument("--host", default="0.0.0.0")
    parser.add_argument("--port", type=int, default=8099)
    parser.add_argument("--token", default=os.getenv("ADAPTER_TOKEN"), required=False)
    args = parser.parse_args(argv)
    if not args.token:
        parser.error("--token or ADAPTER_TOKEN is required")

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    service = BaiduAdapter()
    httpd = make_server(args.host, args.port, service, args.token)
    log.info("baidu adapter listening on %s:%s", args.host, args.port)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        service.shutdown()
        httpd.server_close()


if __name__ == "__main__":
    main()
