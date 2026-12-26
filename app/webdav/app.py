"""Run the WebDAV gateway in front of pan-scheduler's netdisk adapters."""
from __future__ import annotations

import logging
import os
import threading
import time
from urllib.parse import urlsplit

from cheroot import wsgi
from wsgidav.mw.base_mw import BaseMiddleware
from wsgidav.wsgidav_app import WsgiDAVApp

from auth import DavDomainController
from pan_provider import CORE_TIMEOUT, Core, PanProvider, parse_max_upload_bytes
from users import Users

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger("webdav")

WRITE_METHODS = {"PUT", "DELETE", "MKCOL", "MOVE", "COPY", "PROPPATCH", "LOCK", "UNLOCK"}
DEFAULT_PREFIX = "/dav"

PROPFIND_FINITE_DEPTH_BODY = (
    '<?xml version="1.0" encoding="utf-8"?>\n'
    '<D:error xmlns:D="DAV:"><D:propfind-finite-depth/></D:error>\n'
)


def _text_response(start_response, status, body, content_type="text/plain; charset=utf-8", extra_headers=None):
    payload = body.encode("utf-8") if isinstance(body, str) else body
    headers = [
        ("Content-Type", content_type),
        ("Content-Length", str(len(payload))),
    ]
    headers.extend(extra_headers or ())
    start_response(status, headers)
    return [payload]


def allow_plain_http() -> bool:
    """`WEBDAV_ALLOW_HTTP=1` is the deliberate opt-out for local debugging."""
    value = str(os.environ.get("WEBDAV_ALLOW_HTTP") or "").strip().lower()
    return value in ("1", "true", "yes", "on")


def clean_prefix(prefix) -> str:
    """Normalise one mount prefix: `/dav/` -> `/dav`; empty or `/` disables it."""
    text = str(prefix or "").strip()
    if not text or text == "/":
        return ""
    if not text.startswith("/"):
        text = "/" + text
    return text.rstrip("/")


def strip_prefix(path: str, prefix: str = DEFAULT_PREFIX) -> str:
    """Drop one leading `prefix` path segment; leave every other path alone."""
    prefix = clean_prefix(prefix)
    if not prefix:
        return path
    if path == prefix:
        return "/"
    if path.startswith(prefix + "/"):
        return path[len(prefix):]
    return path


def normalize_destination(value: str, prefix: str = DEFAULT_PREFIX) -> str:
    """Rewrite a Destination header so the request resolver sees a dav path.

    nginx publishes this gateway under `/dav/` and strips the prefix from
    `PATH_INFO`, but a client copies the URL it was given into `Destination`,
    so it still carries `/dav`. Clients may also wrap the URI in `<>`
    (RFC 2518 style); WsgiDAV does not unwrap that, so it is dropped here.
    """
    text = str(value or "").strip()
    if not text:
        return text
    if text.startswith("<"):
        end = text.find(">")
        text = text[1:end] if end > 0 else text[1:]
    if not text:
        return text
    parts = urlsplit(text)
    path = strip_prefix(parts.path, prefix)
    if path == parts.path:
        # Nothing to strip: leave the header as the client sent it (only the
        # RFC 2518 `<>` quoting is dropped).
        return text
    if parts.query:
        path = f"{path}?{parts.query}"
    return path


class ReadOnlyGuard(BaseMiddleware):
    """The provider guards PUT/DELETE/MOVE, but PROPPATCH and LOCK never reach it."""

    def __call__(self, environ, start_response):
        roles = environ.get("wsgidav.auth.roles") or ()
        if "reader" in roles and str(environ.get("REQUEST_METHOD", "")).upper() in WRITE_METHODS:
            return _text_response(start_response, "403 Forbidden", "read-only WebDAV credential")
        return self.next_app(environ, start_response)


class HttpsGuard(BaseMiddleware):
    """Refuse Basic Auth over cleartext unless the operator opted in.

    The proxy reports the client's scheme in `X-Forwarded-Proto`. A direct
    connection carries no such header, and cheroot then reports
    `wsgi.url_scheme` as `http`, so both cases are refused: reaching the
    container port directly must not turn into a cleartext password, not even
    from another container on the docker network. `WEBDAV_ALLOW_HTTP=1` is the
    deliberate opt-out for local debugging.
    """

    def __call__(self, environ, start_response):
        forwarded = str(environ.get("HTTP_X_FORWARDED_PROTO") or "").split(",")[0].strip().lower()
        scheme = forwarded or str(environ.get("wsgi.url_scheme") or "").strip().lower()
        if scheme == "http" and not allow_plain_http():
            return _text_response(
                start_response,
                "403 Forbidden",
                "WebDAV Basic Auth requires HTTPS (set WEBDAV_ALLOW_HTTP=1 to allow plain HTTP)",
            )
        return self.next_app(environ, start_response)


class AuthRateLimiter(BaseMiddleware):
    """Throttle failed Basic Auth attempts per client address.

    Wraps `HTTPAuthenticator`, so it sees the 401 that the authenticator itself
    sends (`WWW-Authenticate` present) and counts it. A 401 without that header
    comes from the provider — an expired netdisk credential — and is not
    counted, because that client authenticated fine. Any response below 400
    clears the counter. The middleware never reads or logs `Authorization`;
    the key is the client address only.
    """

    #: Upper bound on the number of tracked client addresses.
    max_clients = 1024

    def __init__(self, wsgidav_app, next_app, config):
        super().__init__(wsgidav_app, next_app, config)
        options = (config or {}).get("auth_rate_limit") or {}
        # 0 (or a negative value) disables the limiter.
        self.max_failures = int(options.get("max_failures", 5))
        self.window = max(1.0, float(options.get("window", 300)))
        self._lock = threading.Lock()
        self._failures: dict[str, list[float]] = {}

    def client_key(self, environ) -> str:
        """The address to bill: the proxy appends the peer it saw, so the last
        `X-Forwarded-For` hop is the one this gateway trusts."""
        forwarded = str(environ.get("HTTP_X_FORWARDED_FOR") or "")
        hops = [hop.strip() for hop in forwarded.split(",") if hop.strip()]
        if hops:
            return hops[-1]
        return str(environ.get("REMOTE_ADDR") or "unknown")

    def __call__(self, environ, start_response):
        if self.max_failures <= 0:
            return self.next_app(environ, start_response)
        key = self.client_key(environ)
        if self.is_blocked(key):
            return _text_response(
                start_response,
                "429 Too Many Requests",
                "too many failed authentication attempts",
                extra_headers=[("Retry-After", str(int(self.window)))],
            )
        state = {"recorded": False}

        def capture(status, headers, exc_info=None):
            if not state["recorded"]:
                state["recorded"] = True
                self.observe(key, status, headers)
            return start_response(status, headers, exc_info)

        return self.next_app(environ, capture)

    def observe(self, key: str, status, headers) -> None:
        try:
            code = int(str(status).split(" ", 1)[0])
        except (TypeError, ValueError):
            return
        challenged = any(str(name).lower() == "www-authenticate" for name, _value in headers or ())
        if code == 401 and challenged:
            self._record_failure(key)
        elif 0 < code < 400:
            self._forget(key)

    def is_blocked(self, key: str) -> bool:
        now = time.monotonic()
        with self._lock:
            stamps = self._live(key, now)
            return len(stamps) >= self.max_failures

    def _live(self, key: str, now: float) -> list[float]:
        stamps = [stamp for stamp in self._failures.get(key, ()) if now - stamp < self.window]
        if stamps:
            self._failures[key] = stamps
        else:
            self._failures.pop(key, None)
        return stamps

    def _record_failure(self, key: str) -> None:
        now = time.monotonic()
        with self._lock:
            stamps = self._live(key, now)
            stamps.append(now)
            self._failures[key] = stamps
            if len(self._failures) > self.max_clients:
                self._sweep(now)

    def _forget(self, key: str) -> None:
        with self._lock:
            self._failures.pop(key, None)

    def _sweep(self, now: float) -> None:
        for key in list(self._failures):
            self._live(key, now)
        while len(self._failures) > self.max_clients:
            self._failures.pop(next(iter(self._failures)))


class DestinationPrefix(BaseMiddleware):
    """Strip the nginx mount prefix from `Destination` before resolution."""

    def __init__(self, wsgidav_app, next_app, config):
        super().__init__(wsgidav_app, next_app, config)
        prefix = (config or {}).get("dav_prefix")
        # An empty prefix disables the rewrite for a gateway that is not mounted
        # under a sub-path.
        self.prefix = DEFAULT_PREFIX if prefix is None else clean_prefix(prefix)

    def __call__(self, environ, start_response):
        if environ.get("HTTP_DESTINATION"):
            environ["HTTP_DESTINATION"] = normalize_destination(environ["HTTP_DESTINATION"], self.prefix)
        return self.next_app(environ, start_response)


class FiniteDepthGuard(BaseMiddleware):
    """PROPFIND is Depth 0/1 only: `infinity` would walk the whole netdisk.

    RFC 4918 9.1 says a missing Depth header means `infinity`, so it is refused
    too; WsgiDAV would otherwise recurse over every directory.
    """

    def __call__(self, environ, start_response):
        if str(environ.get("REQUEST_METHOD", "")).upper() == "PROPFIND":
            depth = str(environ.get("HTTP_DEPTH") or "").strip().lower()
            if depth in ("", "infinity"):
                return _text_response(
                    start_response,
                    "403 Forbidden",
                    PROPFIND_FINITE_DEPTH_BODY,
                    content_type="application/xml; charset=utf-8",
                )
        return self.next_app(environ, start_response)


def build_config(provider, users_file: str, *, prefix: str | None = None) -> dict:
    """The WsgiDAV config, with the middleware order the gateway relies on."""
    if prefix is None:
        # `DAV_PREFIX=` (empty) disables the rewrite; unset uses /dav.
        prefix = os.environ.get("DAV_PREFIX", DEFAULT_PREFIX)
    prefix = clean_prefix(prefix)
    # The provider prefixes every generated href (PROPFIND, LOCK) with the same
    # mount point the Destination middleware strips from request headers.
    try:
        provider.href_prefix = prefix
    except (AttributeError, TypeError):
        pass
    return {
        "provider_mapping": {"/": provider},
        "http_authenticator": {
            "domain_controller": DavDomainController,
            "accept_basic": True,
            "accept_digest": False,
            "default_to_digest": False,
        },
        "lock_storage": True,
        "property_manager": True,
        "dir_browser": {"enable": False},
        # PATH_INFO is already percent-decoded once by the HTTP server; never
        # decode it again here (that would turn a literal `%20` filename into a
        # space and `%2520` into `%20`).
        "hotfixes": {"unquote_path_info": False},
        "verbose": 1,
        "dav_users_file": users_file,
        "dav_prefix": prefix,
        # Failed Basic Auth attempts: 5 per 5 minutes per client address by
        # default. `WEBDAV_AUTH_MAX_FAILURES=0` disables the limiter.
        "auth_rate_limit": {
            "max_failures": int(os.environ.get("WEBDAV_AUTH_MAX_FAILURES", "5")),
            "window": float(os.environ.get("WEBDAV_AUTH_WINDOW", "300")),
        },
        # First entry is the outermost app. The HTTP guard runs before the
        # authenticator, so a password that arrived over cleartext is never
        # verified; the rate limiter wraps that decision. The remaining guards
        # read `wsgidav.auth.roles`, which only exists after HTTPAuthenticator.
        "middleware_stack": [
            "wsgidav.mw.cors.Cors",
            "wsgidav.error_printer.ErrorPrinter",
            AuthRateLimiter,
            HttpsGuard,
            "wsgidav.http_authenticator.HTTPAuthenticator",
            DestinationPrefix,
            FiniteDepthGuard,
            ReadOnlyGuard,
            # No DirBrowser entry: directory listings stay disabled
            # (`dir_browser.enable` is False below).
            "wsgidav.request_resolver.RequestResolver",
        ],
    }


def main() -> None:
    core_url = os.environ.get("DAV_CORE_URL", "http://app:5277")
    token = os.environ.get("DAV_INTERNAL_TOKEN", "")
    users_file = os.environ.get("DAV_USERS_FILE", "/data/webdav/users.json")
    spool = os.environ.get("DAV_SPOOL", "/spool/webdav")
    port = int(os.environ.get("DAV_PORT", "8080"))
    if not token:
        raise SystemExit("DAV_INTERNAL_TOKEN is required")

    core = Core(core_url, token, timeout=int(os.environ.get("DAV_CORE_TIMEOUT", str(CORE_TIMEOUT))))
    users = Users(users_file)
    # The default is above the core's transfer hard cap, so a slow upload or
    # download is never cut by this HTTP client first.
    provider = PanProvider(
        core, users, spool,
        max_upload_bytes=parse_max_upload_bytes(os.environ.get("DAV_MAX_UPLOAD_BYTES")),
    )

    config = build_config(provider, users_file)
    app = WsgiDAVApp(config)
    server = wsgi.Server(("0.0.0.0", port), app, server_name="pan-scheduler-webdav")
    log.info("webdav listening on 0.0.0.0:%s", port)
    try:
        server.start()
    finally:
        server.stop()


if __name__ == "__main__":
    main()
