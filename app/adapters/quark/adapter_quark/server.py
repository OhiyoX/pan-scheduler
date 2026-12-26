#!/usr/bin/env python3
"""Inbound HTTP adapter that exposes Quark Drive over the provider contract.

Endpoints follow the adapter contract in ``docs/api-adapter.md``. ``dispatch`` is transport-free and is what the tests exercise; the
``Handler``/``make_server`` pair only adds JSON framing and the token header.

Errors are reported as ``{ok: false, code, message}`` with the fixed code set
AUTH_EXPIRED / SHARE_INVALID / RATE_LIMITED / NOT_FOUND /
CAPABILITY_UNSUPPORTED / UPSTREAM_ERROR. Messages are generic: upstream text
can contain cookies and payloads, so it is classified and discarded.
"""
from __future__ import annotations

import argparse
import atexit
import hmac
import json
import logging
import os
import re
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

try:  # package mode: python -m adapter_quark.server
    from .manifest import MANIFEST
    from .quark_client import QuarkService, classify_error
except ImportError:  # pragma: no cover - `python adapter_quark/server.py`
    from manifest import MANIFEST
    from quark_client import QuarkService, classify_error

log = logging.getLogger("adapter_quark")

_IO_PATH = re.compile(r"^/v1/own/(?P<kind>upload|download)/(?P<handle>[^/]+)(?P<cancel>/cancel)?$")

#: Exact-path endpoints and the capability the manifest must declare for them.
#: ``own.recycle`` is listed so the gate answers CAPABILITY_UNSUPPORTED
#: instead of 404 for the routes quarkpan cannot implement.
_PATH_CAPABILITIES = {
    "/v1/account/check": "account.check",
    "/v1/account/quota": "account.quota",
    "/v1/share/probe": "share.probe",
    "/v1/share/transfer": "share.transfer",
    "/v1/share/subscribe": "share.subscribe",
    "/v1/share/subscribe/list": "share.subscribe",
    "/v1/own/list": "own.list",
    "/v1/own/meta": "own.meta",
    "/v1/own/mkdir": "own.mkdir",
    "/v1/own/rename": "own.rename",
    "/v1/own/copy": "own.copy",
    "/v1/own/remove": "own.remove",
    "/v1/own/recycle/list": "own.recycle",
    "/v1/own/recycle/restore": "own.recycle",
    "/v1/own/recycle/delete": "own.recycle",
    "/v1/own/recycle/clear": "own.recycle",
    "/v1/own/revision/list": "own.revision",
    "/v1/own/revision/revert": "own.revision",
    "/v1/own/search": "own.search",
    "/v1/own/exists": "own.search",
    "/v1/own/info": "own.info",
    "/v1/own/share/create": "own.share",
    "/v1/own/share/list": "own.share",
    "/v1/own/share/cancel": "own.share",
    "/v1/own/upload": "own.upload",
    "/v1/own/download": "own.download",
}




def _ok(fields=None):
    body = {"ok": True}
    if fields:
        body.update(fields)
    return 200, body


def _error(status, code, message):
    return status, {"ok": False, "code": code, "message": message}


def _header(headers, name):
    if not headers:
        return None
    value = headers.get(name)
    if value is None:
        value = headers.get(name.title())
    return value


def map_exception(exc):
    """Map an upstream failure onto the contract's fixed error codes.

    ``classify_error`` returns a generic message for anything that did not
    originate in the adapter itself, so credentials and raw payloads cannot
    leak into the response.
    """
    return classify_error(exc)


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
            log.info(
                "request failed: %s %s -> %s (%s)", method, path, code, type(exc).__name__
            )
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
            return _ok(service.account_info(payload["credential"]))
        if path == "/v1/account/quota":
            info = service.account_info(payload["credential"]) or {}
            return _ok(
                {
                    "total": int(info.get("quota_total") or 0),
                    "used": int(info.get("quota_used") or 0),
                }
            )
        if path == "/v1/share/probe":
            return _ok(
                {
                    "items": service.probe(
                        payload["credential"], payload["share_url"], payload.get("pwd")
                    )
                }
            )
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
        if path == "/v1/own/list":
            return _ok(
                service.list_own(
                    payload["credential"],
                    payload.get("path", "/"),
                    payload.get("page", 1),
                    payload.get("page_size", 100),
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
                    payload.get("path", "/"),
                    payload["fs_id"],
                    payload.get("page", 1),
                    payload.get("num", 20),
                )
            )
        if path == "/v1/own/revision/revert":
            return _ok(
                service.revision_revert(
                    payload["credential"],
                    payload["fs_id"],
                    payload["revision"],
                    payload.get("path", "/"),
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
        if path == "/v1/own/exists":
            return _ok(
                {
                    "matches": service.exists_anywhere(
                        payload["credential"],
                        payload.get("items") or [],
                        payload.get("workers", 4),
                    )
                }
            )
        if path == "/v1/own/info":
            return _ok(service.file_info(payload["credential"], payload["fs_ids"]))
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
            if action != "query":
                # Quark cannot follow or unfollow through this route; saying so
                # beats answering `ok` for a write that never happened.
                return _error(
                    200,
                    "CAPABILITY_UNSUPPORTED",
                    "quark can only query a subscription, not change it",
                )
            return _ok(
                service.native_subscription_status(
                    payload["credential"], payload.get("share_urls") or []
                )
            )
        if path == "/v1/own/share/create":
            return _ok(
                service.share(
                    payload["credential"],
                    payload["paths"],
                    payload.get("period_days", 7),
                    payload.get("password"),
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
        log.info("request failed: %s %s -> %s (%s)", method, path, code, type(exc).__name__)
        return 200, {"ok": False, "code": code, "message": message}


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
    parser = argparse.ArgumentParser(description="Quark Drive provider adapter")
    parser.add_argument("--host", default="0.0.0.0")
    parser.add_argument("--port", type=int, default=8099)
    parser.add_argument("--token", default=os.getenv("ADAPTER_TOKEN"), required=False)
    args = parser.parse_args(argv)
    if not args.token:
        parser.error("--token or ADAPTER_TOKEN is required")

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    service = QuarkService()
    atexit.register(service.shutdown)
    httpd = make_server(args.host, args.port, service, args.token)
    log.info("quark adapter listening on %s:%s", args.host, args.port)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        service.shutdown()
        httpd.server_close()


if __name__ == "__main__":
    main()
