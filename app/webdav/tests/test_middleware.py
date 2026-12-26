"""The gateway guards, called as plain WSGI middleware with a fake next app."""
from __future__ import annotations

import base64
import hashlib
import io
import json
import os
import re
import shutil
import sys
import tempfile
import time
import unittest
from unittest import mock
from urllib.parse import unquote_to_bytes

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import app as gateway  # noqa: E402
from pan_provider import PanProvider  # noqa: E402
from test_provider import FakeCore, FakeUsers, record  # noqa: E402



_QUOTED_SLASH = re.compile(rb"(?i)%2F")


def wsgi_path_info(url_path):
    """Decode one URL path the way WSGI/cheroot hands it to the app.

    Percent escapes are decoded once; an encoded slash `%2F` stays encoded
    (cheroot deliberately does not turn it into a path separator).
    """
    raw = str(url_path).encode("utf-8")
    atoms = [unquote_to_bytes(part) for part in _QUOTED_SLASH.split(raw)]
    return b"%2F".join(atoms).decode("latin-1")


class Recorder:
    def __init__(self):
        self.status = None
        self.headers = []
        self.body = b""

    def start_response(self, status, headers, exc_info=None):
        self.status = status
        self.headers = list(headers)
        return lambda chunk: None

    def header(self, name):
        for key, value in self.headers:
            if key.lower() == name.lower():
                return value
        return None


def invoke(middleware, environ):
    """Run a middleware and return (response, whether the next app ran)."""
    seen = []

    def next_app(inner_environ, start_response):
        seen.append(inner_environ)
        start_response("200 OK", [("Content-Length", "0")])
        return [b""]

    stack = middleware(next_app)
    recorder = Recorder()
    recorder.body = b"".join(stack(environ, recorder.start_response))
    return recorder, seen


def environ(method="GET", path="/alice/x", **extra):
    base = {
        "REQUEST_METHOD": method,
        "PATH_INFO": path,
        "HTTP_HOST": "pan.example",
        "REMOTE_ADDR": "203.0.113.7",
        "wsgi.url_scheme": "http",
        "wsgidav.auth.user_name": "alice",
        "wsgidav.auth.roles": ("editor",),
    }
    base.update(extra)
    return base


class ReadOnlyGuardTest(unittest.TestCase):
    def guard(self):
        return lambda next_app: gateway.ReadOnlyGuard(None, next_app, {})

    def test_read_only_rejects_every_write_method(self):
        for method in ("PUT", "LOCK", "PROPPATCH", "MKCOL", "DELETE", "MOVE", "COPY", "UNLOCK"):
            with self.subTest(method=method):
                env = environ(method=method, **{"wsgidav.auth.roles": ("reader",)})
                response, seen = invoke(self.guard(), env)
                self.assertEqual(response.status, "403 Forbidden")
                self.assertEqual(seen, [])
                self.assertIn(b"read-only", response.body)

    def test_read_only_still_answers_reads(self):
        for method in ("GET", "HEAD", "PROPFIND", "OPTIONS"):
            with self.subTest(method=method):
                env = environ(method=method, **{"wsgidav.auth.roles": ("reader",)})
                response, seen = invoke(self.guard(), env)
                self.assertEqual(response.status, "200 OK")
                self.assertEqual(len(seen), 1)

    def test_an_editor_passes_writes_through(self):
        response, seen = invoke(self.guard(), environ(method="PUT"))
        self.assertEqual(response.status, "200 OK")
        self.assertEqual(len(seen), 1)

    def test_a_request_without_roles_passes_through(self):
        env = environ(method="PUT", **{"wsgidav.auth.roles": None})
        response, seen = invoke(self.guard(), env)
        self.assertEqual(response.status, "200 OK")
        self.assertEqual(len(seen), 1)


class FiniteDepthGuardTest(unittest.TestCase):
    def guard(self):
        return lambda next_app: gateway.FiniteDepthGuard(None, next_app, {})

    def test_depth_infinity_is_forbidden(self):
        for depth in ("infinity", "Infinity", "INFINITY"):
            with self.subTest(depth=depth):
                env = environ(method="PROPFIND", HTTP_DEPTH=depth)
                response, seen = invoke(self.guard(), env)
                self.assertEqual(response.status, "403 Forbidden")
                self.assertEqual(seen, [])
                self.assertIn(b"propfind-finite-depth", response.body)
                self.assertIn("xml", response.header("Content-Type"))

    def test_a_missing_depth_header_is_forbidden(self):
        # RFC 4918 9.1: no Depth header means "Depth: infinity".
        response, seen = invoke(self.guard(), environ(method="PROPFIND"))
        self.assertEqual(response.status, "403 Forbidden")
        self.assertEqual(seen, [])

    def test_depth_zero_and_one_pass(self):
        for depth in ("0", "1"):
            with self.subTest(depth=depth):
                response, seen = invoke(self.guard(), environ(method="PROPFIND", HTTP_DEPTH=depth))
                self.assertEqual(response.status, "200 OK")
                self.assertEqual(len(seen), 1)

    def test_the_guard_only_looks_at_propfind(self):
        response, seen = invoke(self.guard(), environ(method="GET", HTTP_DEPTH="infinity"))
        self.assertEqual(response.status, "200 OK")
        self.assertEqual(len(seen), 1)


class HttpsGuardTest(unittest.TestCase):
    def guard(self):
        return lambda next_app: gateway.HttpsGuard(None, next_app, {})

    def test_forwarded_http_is_forbidden(self):
        env = environ(HTTP_X_FORWARDED_PROTO="http")
        response, seen = invoke(self.guard(), env)
        self.assertEqual(response.status, "403 Forbidden")
        self.assertEqual(seen, [])

    def test_forwarded_http_is_allowed_with_the_opt_in(self):
        with mock.patch.dict(os.environ, {"WEBDAV_ALLOW_HTTP": "1"}):
            response, seen = invoke(self.guard(), environ(HTTP_X_FORWARDED_PROTO="http"))
        self.assertEqual(response.status, "200 OK")
        self.assertEqual(len(seen), 1)

    def test_the_opt_in_must_not_be_a_false_value(self):
        for value in ("0", "false", "no", ""):
            with self.subTest(value=value):
                with mock.patch.dict(os.environ, {"WEBDAV_ALLOW_HTTP": value}):
                    response, seen = invoke(self.guard(), environ(HTTP_X_FORWARDED_PROTO="http"))
                self.assertEqual(response.status, "403 Forbidden")
                self.assertEqual(seen, [])

    def test_a_direct_http_request_is_refused(self):
        # No proxy header, so cheroot reported wsgi.url_scheme="http": a direct
        # connection to the container port must not verify a password.
        response, seen = invoke(self.guard(), environ())
        self.assertEqual(response.status, "403 Forbidden")
        self.assertEqual(seen, [])

    def test_a_direct_http_request_is_allowed_with_the_opt_in(self):
        with mock.patch.dict(os.environ, {"WEBDAV_ALLOW_HTTP": "1"}):
            response, seen = invoke(self.guard(), environ())
        self.assertEqual(response.status, "200 OK")
        self.assertEqual(len(seen), 1)

    def test_a_direct_https_scheme_is_allowed(self):
        response, seen = invoke(self.guard(), environ(**{"wsgi.url_scheme": "https"}))
        self.assertEqual(response.status, "200 OK")
        self.assertEqual(len(seen), 1)

    def test_the_forwarded_header_wins_over_the_wsgi_scheme(self):
        # Behind the proxy the wsgi scheme is http while the client used https.
        response, seen = invoke(
            self.guard(), environ(HTTP_X_FORWARDED_PROTO="https", **{"wsgi.url_scheme": "http"})
        )
        self.assertEqual(response.status, "200 OK")
        self.assertEqual(len(seen), 1)

    def test_forwarded_https_is_allowed(self):
        response, seen = invoke(self.guard(), environ(HTTP_X_FORWARDED_PROTO="https"))
        self.assertEqual(response.status, "200 OK")
        self.assertEqual(len(seen), 1)

    def test_the_first_hop_of_a_proto_list_decides(self):
        response, seen = invoke(self.guard(), environ(HTTP_X_FORWARDED_PROTO="http, https"))
        self.assertEqual(response.status, "403 Forbidden")
        self.assertEqual(seen, [])


class DestinationPrefixTest(unittest.TestCase):
    def guard(self, prefix="/dav"):
        return lambda next_app: gateway.DestinationPrefix(None, next_app, {"dav_prefix": prefix})

    def destination(self, value, prefix="/dav"):
        env = environ(method="MOVE", HTTP_DESTINATION=value)
        response, seen = invoke(self.guard(prefix), env)
        self.assertEqual(response.status, "200 OK")
        self.assertEqual(len(seen), 1)
        return seen[0]["HTTP_DESTINATION"]

    def test_an_absolute_url_is_stripped(self):
        self.assertEqual(self.destination("https://pan.example/dav/alice/x"), "/alice/x")

    def test_a_relative_path_is_stripped(self):
        self.assertEqual(self.destination("/dav/alice/x"), "/alice/x")

    def test_the_angle_bracket_form_is_stripped(self):
        self.assertEqual(self.destination("<https://pan.example/dav/alice/x>"), "/alice/x")

    def test_a_percent_encoded_path_keeps_its_encoding(self):
        self.assertEqual(self.destination("<https://pan.example/dav/alice/a%20b.txt>"), "/alice/a%20b.txt")

    def test_the_prefix_alone_becomes_the_root(self):
        self.assertEqual(self.destination("https://pan.example/dav"), "/")
        self.assertEqual(self.destination("/dav/"), "/")

    def test_a_destination_without_the_prefix_is_unchanged(self):
        self.assertEqual(self.destination("https://pan.example/alice/x"), "https://pan.example/alice/x")
        self.assertEqual(self.destination("/alice/x"), "/alice/x")
        self.assertEqual(self.destination("<https://pan.example/alice/x>"), "https://pan.example/alice/x")

    def test_a_path_that_only_starts_with_the_prefix_word_is_unchanged(self):
        self.assertEqual(self.destination("/davos/alice/x"), "/davos/alice/x")

    def test_an_empty_prefix_disables_the_rewrite(self):
        self.assertEqual(
            self.destination("https://pan.example/dav/alice/x", prefix=""),
            "https://pan.example/dav/alice/x",
        )

    def test_no_destination_header_is_left_alone(self):
        env = environ(method="GET")
        response, seen = invoke(self.guard(), env)
        self.assertEqual(response.status, "200 OK")
        self.assertNotIn("HTTP_DESTINATION", seen[0])

    def test_the_configured_prefix_is_used(self):
        self.assertEqual(self.destination("https://pan.example/d/alice/x", prefix="/d"), "/alice/x")


class AuthRateLimiterTest(unittest.TestCase):
    """Failed Basic Auth attempts are throttled per client address."""

    answer = "401"
    next_calls = 0

    def limiter(self, max_failures=3, window=300.0):
        def next_app(inner_environ, start_response):
            self.next_calls += 1
            if self.answer == "401":
                start_response(
                    "401 Not Authorized",
                    [("WWW-Authenticate", 'Basic realm="/"'), ("Content-Length", "0")],
                )
            elif self.answer == "401-no-challenge":
                start_response("401 Not Authorized", [("Content-Length", "0")])
            else:
                start_response("200 OK", [("Content-Length", "0")])
            return [b""]

        return gateway.AuthRateLimiter(
            None, next_app, {"auth_rate_limit": {"max_failures": max_failures, "window": window}}
        )

    def setUp(self):
        self.answer = "401"
        self.next_calls = 0

    def run_limiter(self, middleware, env=None):
        recorder = Recorder()
        recorder.body = b"".join(middleware(env or environ(), recorder.start_response))
        return recorder

    def test_three_failures_are_answered_and_the_fourth_is_429(self):
        limiter = self.limiter(max_failures=3)
        self.assertEqual([self.run_limiter(limiter).status for _ in range(3)], ["401 Not Authorized"] * 3)
        blocked = self.run_limiter(limiter)
        self.assertEqual(blocked.status, "429 Too Many Requests")
        self.assertEqual(blocked.header("Retry-After"), "300")
        self.assertEqual(self.next_calls, 3, "a blocked request must not reach the authenticator")

    def test_a_success_clears_the_failure_count(self):
        limiter = self.limiter(max_failures=3)
        self.run_limiter(limiter)
        self.run_limiter(limiter)
        self.answer = "200"
        self.assertEqual(self.run_limiter(limiter).status, "200 OK")
        self.answer = "401"
        # The two failures above are gone, so a full three are answered before
        # the limiter blocks again; without the clear the second would be 429.
        self.assertEqual(self.run_limiter(limiter).status, "401 Not Authorized")
        self.assertEqual(self.run_limiter(limiter).status, "401 Not Authorized")
        self.assertEqual(self.run_limiter(limiter).status, "401 Not Authorized")
        self.assertEqual(self.run_limiter(limiter).status, "429 Too Many Requests")

    def test_failures_expire_after_the_window(self):
        limiter = self.limiter(max_failures=1, window=1.0)
        self.assertEqual(self.run_limiter(limiter).status, "401 Not Authorized")
        self.assertEqual(self.run_limiter(limiter).status, "429 Too Many Requests")
        self.answer = "401"
        with mock.patch.object(gateway.time, "monotonic", return_value=time.monotonic() + 2.0):
            self.assertEqual(self.run_limiter(limiter).status, "401 Not Authorized")

    def test_each_client_address_has_its_own_count(self):
        limiter = self.limiter(max_failures=1)
        self.run_limiter(limiter)
        self.assertEqual(self.run_limiter(limiter).status, "429 Too Many Requests")
        other = self.run_limiter(limiter, environ(**{"REMOTE_ADDR": "198.51.100.9"}))
        self.assertEqual(other.status, "401 Not Authorized")

    def test_the_last_forwarded_hop_is_the_key(self):
        limiter = self.limiter(max_failures=2)
        spoofed = environ(HTTP_X_FORWARDED_FOR="1.2.3.4, 203.0.113.7")
        self.run_limiter(limiter, spoofed)
        self.run_limiter(limiter, spoofed)
        # A client cannot escape by adding its own leftmost hops.
        rotated = environ(HTTP_X_FORWARDED_FOR="5.6.7.8, 203.0.113.7")
        self.assertEqual(self.run_limiter(limiter, rotated).status, "429 Too Many Requests")
        # A different peer is a different bucket.
        other = environ(HTTP_X_FORWARDED_FOR="5.6.7.8, 198.51.100.9")
        self.assertEqual(self.run_limiter(limiter, other).status, "401 Not Authorized")

    def test_a_401_without_a_challenge_is_not_counted(self):
        # That is the provider's answer for an expired netdisk credential: the
        # client authenticated fine, so throttling it would lock out a user.
        self.answer = "401-no-challenge"
        limiter = self.limiter(max_failures=1)
        for _ in range(5):
            self.assertEqual(self.run_limiter(limiter).status, "401 Not Authorized")

    def test_zero_failures_disables_the_limiter(self):
        limiter = self.limiter(max_failures=0)
        for _ in range(6):
            self.assertEqual(self.run_limiter(limiter).status, "401 Not Authorized")

    def test_the_client_key_prefers_forwarded_for_and_falls_back_to_remote_addr(self):
        limiter = self.limiter()
        self.assertEqual(limiter.client_key(environ()), "203.0.113.7")
        self.assertEqual(limiter.client_key(environ(HTTP_X_FORWARDED_FOR="1.2.3.4")), "1.2.3.4")
        self.assertEqual(
            limiter.client_key(environ(HTTP_X_FORWARDED_FOR=" 1.2.3.4 , 198.51.100.9 ")),
            "198.51.100.9",
        )
        self.assertEqual(limiter.client_key({}), "unknown")


class MiddlewareOrderTest(unittest.TestCase):
    def stack(self):
        provider = object()
        return gateway.build_config(provider, "/data/webdav/users.json")["middleware_stack"]

    def index(self, stack, kind):
        for position, entry in enumerate(stack):
            if entry is kind:
                return position
            if isinstance(kind, str) and isinstance(entry, str) and entry.endswith(kind):
                return position
        self.fail(f"{kind} is not in the middleware stack: {stack!r}")

    def test_the_https_guard_runs_before_authentication(self):
        # A password that arrived over cleartext must never be verified.
        stack = self.stack()
        https = self.index(stack, gateway.HttpsGuard)
        self.assertLess(https, self.index(stack, "wsgidav.http_authenticator.HTTPAuthenticator"))
        self.assertGreater(https, self.index(stack, gateway.AuthRateLimiter))
        self.assertGreater(https, self.index(stack, "wsgidav.error_printer.ErrorPrinter"))

    def test_auth_then_guards_then_the_request_resolver(self):
        stack = self.stack()
        auth = self.index(stack, "wsgidav.http_authenticator.HTTPAuthenticator")
        for guard in (gateway.DestinationPrefix, gateway.FiniteDepthGuard, gateway.ReadOnlyGuard):
            self.assertGreater(self.index(stack, guard), auth, f"{guard.__name__} must run after auth")
            self.assertLess(
                self.index(stack, guard),
                self.index(stack, "wsgidav.request_resolver.RequestResolver"),
                f"{guard.__name__} must run before the request resolver",
            )

    def test_the_rate_limiter_runs_before_authentication(self):
        stack = self.stack()
        limiter = self.index(stack, gateway.AuthRateLimiter)
        self.assertLess(limiter, self.index(stack, "wsgidav.http_authenticator.HTTPAuthenticator"))
        self.assertGreater(limiter, self.index(stack, "wsgidav.error_printer.ErrorPrinter"))

    def test_the_guards_are_middleware_classes(self):
        from wsgidav.mw.base_mw import BaseMiddleware

        for entry in self.stack():
            if isinstance(entry, type):
                self.assertTrue(issubclass(entry, BaseMiddleware), entry)

    def test_the_prefix_is_carried_in_the_config(self):
        config = gateway.build_config(object(), "/data/webdav/users.json", prefix="/gateway")
        self.assertEqual(config["dav_prefix"], "/gateway")


if __name__ == "__main__":
    unittest.main()


class StackCase(unittest.TestCase):
    """The real WsgiDAV stack, driven as WSGI: no socket, no network."""

    #: None keeps the provider default; a number caps one PUT body.
    max_upload_bytes = None

    def setUp(self):
        self.spool = tempfile.mkdtemp(prefix="webdav-stack-")
        self.users_file = os.path.join(self.spool, "users.json")
        salt = b"0123456789abcdef"
        digest = hashlib.scrypt(b"pw", salt=salt, n=16384, r=8, p=1, dklen=64)

        def b64(raw):
            return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")

        stored = f"scrypt$16384$8$1${b64(salt)}${b64(digest)}"
        with open(self.users_file, "w", encoding="utf-8") as handle:
            json.dump(
                {
                    "users": {
                        "alice": {"username": "alice", "hash": stored, "root": "/", "readOnly": False, "enabled": True},
                        "carol": {"username": "carol", "hash": stored, "root": "/", "readOnly": True, "enabled": True},
                    }
                },
                handle,
            )
        self.core = FakeCore(self.spool)
        self.core.add_file("/hello.txt", b"hello world")
        self.users = FakeUsers(
            {"alice": record(), "carol": record(username="carol", read_only=True)}
        )
        self.provider = PanProvider(
            self.core, self.users, self.spool,
            **({} if self.max_upload_bytes is None else {"max_upload_bytes": self.max_upload_bytes}),
        )
        from wsgidav.wsgidav_app import WsgiDAVApp

        with mock.patch.dict(
            os.environ,
            {"WEBDAV_AUTH_MAX_FAILURES": "3", "WEBDAV_AUTH_WINDOW": "300", "WEBDAV_ALLOW_HTTP": ""},
        ):
            self.app = WsgiDAVApp(gateway.build_config(self.provider, self.users_file))

    def tearDown(self):
        shutil.rmtree(self.spool, ignore_errors=True)

    def call(
        self,
        method,
        path,
        body=b"",
        user="alice",
        password="pw",
        headers=None,
        proto="https",
        allow_http=None,
    ):
        environ = {
            "REQUEST_METHOD": method,
            "PATH_INFO": wsgi_path_info(path),
            "SCRIPT_NAME": "",
            "QUERY_STRING": "",
            "SERVER_NAME": "pan.example",
            "SERVER_PORT": "443",
            "SERVER_PROTOCOL": "HTTP/1.1",
            "HTTP_HOST": "pan.example",
            "wsgi.version": (1, 0),
            "wsgi.url_scheme": "http",
            "wsgi.input": io.BytesIO(body),
            "wsgi.errors": sys.stderr,
            "wsgi.multithread": False,
            "wsgi.multiprocess": False,
            "wsgi.run_once": False,
            "CONTENT_LENGTH": str(len(body)),
            "HTTP_X_FORWARDED_PROTO": proto,
        }
        if user:
            token = base64.b64encode(f"{user}:{password}".encode("utf-8")).decode("ascii")
            environ["HTTP_AUTHORIZATION"] = f"Basic {token}"
        environ.update(headers or {})
        out = {}

        def start_response(status, response_headers, exc_info=None):
            out["status"] = status
            out["headers"] = dict(response_headers)

        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("WEBDAV_ALLOW_HTTP", None)
            if allow_http is not None:
                os.environ["WEBDAV_ALLOW_HTTP"] = allow_http
            out["body"] = b"".join(self.app(environ, start_response))
        return out["status"], out["headers"], out["body"]


class GatewayStackTest(StackCase):
    """The gateway rules, checked through the installed stack."""

    def test_a_wrong_password_is_401(self):
        status, headers, _body = self.call("GET", "/alice/hello.txt", password="nope")
        self.assertTrue(status.startswith("401"), status)
        self.assertIn("WWW-Authenticate", headers)

    def test_wrong_passwords_are_throttled_by_the_installed_stack(self):
        statuses = []
        for _ in range(4):
            status, _headers, _body = self.call("GET", "/alice/hello.txt", password="nope")
            statuses.append(status.split(" ", 1)[0])
        self.assertEqual(statuses, ["401", "401", "401", "429"])

    def test_a_good_password_after_one_failure_still_works(self):
        status, _headers, _body = self.call("GET", "/alice/hello.txt", password="nope")
        self.assertEqual(status.split(" ", 1)[0], "401")
        status, _headers, _body = self.call("GET", "/alice/hello.txt")
        self.assertTrue(status.startswith("200"), status)
        status, _headers, _body = self.call("GET", "/alice/hello.txt", password="nope")
        self.assertEqual(status.split(" ", 1)[0], "401", "the counter was cleared by the success")

    def test_propfind_depth_one_lists_a_member(self):
        status, headers, body = self.call("PROPFIND", "/alice/", headers={"HTTP_DEPTH": "1"})
        self.assertTrue(status.startswith("207"), status)
        self.assertIn(b"hello.txt", body)

    def test_propfind_depth_infinity_is_forbidden_by_the_installed_stack(self):
        status, _headers, body = self.call("PROPFIND", "/alice/", headers={"HTTP_DEPTH": "infinity"})
        self.assertTrue(status.startswith("403"), status)
        self.assertIn(b"propfind-finite-depth", body)

    def test_get_returns_the_file_bytes(self):
        status, headers, body = self.call("GET", "/alice/hello.txt")
        self.assertTrue(status.startswith("200"), status)
        self.assertEqual(body, b"hello world")
        self.assertEqual(headers.get("Content-Length"), "11")

    def test_a_get_removes_its_staged_copy_when_the_response_ends(self):
        status, _headers, body = self.call("GET", "/alice/hello.txt")
        self.assertTrue(status.startswith("200"), status)
        self.assertEqual(body, b"hello world")
        self.assertEqual(
            [name for name in os.listdir(self.spool) if name.startswith("fetch-")], [],
            "the staged copy must not wait for FETCH_TTL",
        )

    def test_a_range_get_seeks_the_staged_copy_and_removes_it(self):
        status, headers, body = self.call(
            "GET", "/alice/hello.txt", headers={"HTTP_RANGE": "bytes=6-10"}
        )
        self.assertTrue(status.startswith("206"), f"{status} {body[:200]!r}")
        self.assertEqual(body, b"world")
        self.assertEqual(headers.get("Content-Range"), "bytes 6-10/11")
        self.assertEqual([name for name in os.listdir(self.spool) if name.startswith("fetch-")], [])

    def test_propfind_href_carries_the_dav_prefix(self):
        status, _headers, body = self.call("PROPFIND", "/alice/", headers={"HTTP_DEPTH": "1"})
        self.assertTrue(status.startswith("207"), status)
        hrefs = re.findall(rb"<[^>]*href>([^<]+)</[^>]*href>", body)
        self.assertIn(b"/dav/alice/", hrefs)
        self.assertIn(b"/dav/alice/hello.txt", hrefs)

    def test_move_with_prefixed_destination_works_and_href_follows(self):
        status, _headers, body = self.call(
            "MOVE",
            "/alice/hello.txt",
            headers={
                "HTTP_DESTINATION": "https://pan.example/dav/alice/hi.txt",
                "HTTP_DEPTH": "infinity",
            },
        )
        self.assertTrue(status.startswith(("201", "204")), f"{status} {body[:200]!r}")
        self.assertIn("/hi.txt", self.core.files)
        status, _headers, body = self.call("PROPFIND", "/alice/hi.txt", headers={"HTTP_DEPTH": "0"})
        self.assertTrue(status.startswith("207"), status)
        hrefs = re.findall(rb"<[^>]*href>([^<]+)</[^>]*href>", body)
        self.assertIn(b"/dav/alice/hi.txt", hrefs)

    def test_empty_dav_prefix_keeps_unprefixed_hrefs_and_move(self):
        from wsgidav.wsgidav_app import WsgiDAVApp
        self.app = WsgiDAVApp(gateway.build_config(self.provider, self.users_file, prefix=""))
        status, _headers, body = self.call("PROPFIND", "/alice/", headers={"HTTP_DEPTH": "1"})
        self.assertTrue(status.startswith("207"), status)
        hrefs = re.findall(rb"<[^>]*href>([^<]+)</[^>]*href>", body)
        self.assertIn(b"/alice/", hrefs)
        self.assertIn(b"/alice/hello.txt", hrefs)
        self.assertFalse(any(href.startswith(b"/dav") for href in hrefs), hrefs)
        status, _headers, body = self.call(
            "MOVE",
            "/alice/hello.txt",
            headers={"HTTP_DESTINATION": "/alice/hi.txt", "HTTP_DEPTH": "infinity"},
        )
        self.assertTrue(status.startswith(("201", "204")), f"{status} {body[:200]!r}")
        self.assertIn("/hi.txt", self.core.files)
        self.assertNotIn("/hello.txt", self.core.files)

    def test_literal_percent_and_space_filenames_are_decoded_once(self):
        self.core.add_file("/a%20b.txt", b"LITERAL-PERCENT")
        self.core.add_file("/a b.txt", b"SPACE-FILE")
        status, _headers, body = self.call("GET", "/alice/a%2520b.txt")
        self.assertTrue(status.startswith("200"), f"{status} {body[:120]!r}")
        self.assertEqual(body, b"LITERAL-PERCENT")
        status, _headers, body = self.call("GET", "/alice/a%20b.txt")
        self.assertTrue(status.startswith("200"), f"{status} {body[:120]!r}")
        self.assertEqual(body, b"SPACE-FILE")

    def test_encoded_slash_stays_inside_one_segment(self):
        self.core.add_file("/a/b.txt", b"SEPARATE-SEGMENTS")
        before = len(self.core.fields_for("fetch"))
        status, _headers, body = self.call("GET", "/alice/a%2Fb.txt")
        self.assertFalse(status.startswith("200"), f"{status} {body[:120]!r}")
        self.assertEqual(len(self.core.fields_for("fetch")), before)

    def test_encoded_dotdot_does_not_escape_the_account_root(self):
        status, _headers, body = self.call(
            "PROPFIND", "/alice/%2e%2e/%2e%2e/etc", headers={"HTTP_DEPTH": "0"}
        )
        self.assertFalse(status.startswith(("200", "207")), f"{status} {body[:120]!r}")
        self.assertNotIn(b"etc", body)

    def test_put_stores_the_upload(self):
        status, _headers, _body = self.call("PUT", "/alice/up.txt", b"uploaded bytes")
        self.assertTrue(status.startswith("201"), status)
        self.assertEqual(self.core.files["/up.txt"]["data"], b"uploaded bytes")
        self.assertEqual([name for name in os.listdir(self.spool) if name.endswith(".json")], ["users.json"])

    LOCK_BODY = (
        b'<?xml version="1.0" encoding="utf-8"?>'
        b'<D:lockinfo xmlns:D="DAV:"><D:lockscope><D:exclusive/></D:lockscope>'
        b'<D:locktype><D:write/></D:locktype><D:owner><D:href>alice</D:href></D:owner></D:lockinfo>'
    )

    def lock(self, path, body=LOCK_BODY, headers=None):
        return self.call(
            "LOCK", path, body,
            headers={"HTTP_TIMEOUT": "Second-3600", "HTTP_DEPTH": "0", **(headers or {})},
        )

    def test_lock_on_a_missing_path_creates_it_and_returns_a_token(self):
        # The regression: WsgiDAV creates an empty resource and then looks the
        # same URL up again for {DAV:}lockdiscovery. A None there raised
        # AttributeError ('NoneType' has no attribute 'get_href') and the
        # client saw 500 instead of a lock.
        status, headers, body = self.lock("/alice/new.txt")
        self.assertTrue(status.startswith(("200", "201")), f"{status} {body[:300]!r}")
        self.assertIn("Lock-Token", headers)
        self.assertIn(b"lockdiscovery", body)
        self.assertIn(b"/alice/new.txt", body, "the lock root href is what needed the second lookup")
        # A lock must not create anything on the netdisk.
        self.assertNotIn("/new.txt", self.core.files)
        self.assertEqual([name for name in os.listdir(self.spool) if name != "users.json"], [])

    def test_a_locked_missing_path_takes_a_put_and_an_unlock(self):
        _status, headers, _body = self.lock("/alice/new.txt")
        token = headers.get("Lock-Token")
        self.assertTrue(token and token.startswith("<"), f"no Lock-Token: {headers!r}")
        self.assertEqual(self.provider._virtual, {("alice", "/new.txt")}, "the placeholder is registered")

        status, _headers, body = self.call(
            "PUT", "/alice/new.txt", b"written after the lock", headers={"HTTP_IF": f"({token})"},
        )
        self.assertTrue(status.startswith(("201", "204")), f"{status} {body[:200]!r}")
        self.assertEqual(self.core.files["/new.txt"]["data"], b"written after the lock")
        self.assertEqual(self.provider._virtual, set(), "the PUT clears the placeholder")

        status, _headers, body = self.call(
            "UNLOCK", "/alice/new.txt", headers={"HTTP_LOCK_TOKEN": token},
        )
        self.assertTrue(status.startswith("204"), f"{status} {body[:200]!r}")

    def test_an_unlocked_but_unwritten_placeholder_is_not_a_file(self):
        _status, headers, _body = self.lock("/alice/gone.txt")
        token = headers.get("Lock-Token")
        status, _headers, _body = self.call("UNLOCK", "/alice/gone.txt", headers={"HTTP_LOCK_TOKEN": token})
        self.assertTrue(status.startswith("204"), status)
        # Nothing was ever written, so the netdisk still has no such file and
        # the gateway must not invent a zero-byte one.
        self.assertNotIn("/gone.txt", self.core.files)
        status, _headers, _body = self.call(
            "PROPFIND", "/alice/gone.txt", b'<?xml version="1.0"?><D:propfind xmlns:D="DAV:"><D:prop><D:getcontentlength/></D:prop></D:propfind>',
            headers={"HTTP_DEPTH": "0", "Content-Type": "application/xml"},
        )
        self.assertTrue(status.startswith("404"), f"{status}")

    def test_mkcol_and_delete(self):
        status, _headers, _body = self.call("MKCOL", "/alice/newdir")
        self.assertTrue(status.startswith("201"), status)
        self.assertIn("/newdir", self.core.dirs)
        status, _headers, _body = self.call("DELETE", "/alice/hello.txt")
        self.assertTrue(status.startswith("204"), status)
        self.assertNotIn("/hello.txt", self.core.files)

    def test_move_with_the_nginx_prefix_in_destination_renames(self):
        # The regression this task fixes: without the strip, the resolver sees
        # "/dav/alice/hi.txt" and the provider rejects it as another user's root.
        status, _headers, body = self.call(
            "MOVE",
            "/alice/hello.txt",
            headers={
                "HTTP_DESTINATION": "https://pan.example/dav/alice/hi.txt",
                "HTTP_DEPTH": "infinity",
            },
        )
        self.assertTrue(status.startswith("204"), f"{status} {body[:200]!r}")
        self.assertIn("/hi.txt", self.core.files)
        self.assertNotIn("/hello.txt", self.core.files)
        self.assertEqual(self.core.fields_for("move"), [{"path": "/hello.txt", "to": "/hi.txt"}])

    def test_copy_with_the_angle_bracket_form_works(self):
        status, _headers, body = self.call(
            "COPY",
            "/alice/hello.txt",
            headers={
                "HTTP_DESTINATION": "<https://pan.example/dav/alice/copy.txt>",
                "HTTP_DEPTH": "0",
            },
        )
        # WsgiDAV answers 204 for a provider-handled COPY even when the target
        # is new (RFC 4918 would say 201); the copy itself is what matters here.
        self.assertTrue(status.startswith(("201", "204")), f"{status} {body[:200]!r}")
        self.assertEqual(self.core.files["/copy.txt"]["data"], b"hello world")
        self.assertEqual(self.core.fields_for("copy"), [{"path": "/hello.txt", "to": "/copy.txt"}])

    def test_a_read_only_credential_cannot_put(self):
        status, _headers, _body = self.call("PUT", "/carol/up.txt", b"nope", user="carol")
        self.assertTrue(status.startswith("403"), status)
        self.assertNotIn("/up.txt", self.core.files)

    def test_a_read_only_credential_cannot_proppatch(self):
        status, _headers, _body = self.call(
            "PROPPATCH",
            "/carol/hello.txt",
            b'<?xml version="1.0"?><D:propertyupdate xmlns:D="DAV:"><D:set><D:prop>'
            b"<D:displayname>x</D:displayname></D:prop></D:set></D:propertyupdate>",
            user="carol",
        )
        self.assertTrue(status.startswith("403"), status)

    def test_plain_http_from_the_proxy_is_refused(self):
        status, _headers, _body = self.call("GET", "/alice/hello.txt", proto="http")
        self.assertTrue(status.startswith("403"), status)

    def test_plain_http_is_refused_before_the_password_is_checked(self):
        # A wrong password over cleartext must not reach the authenticator: no
        # challenge, nothing counted (the limiter allows 3 failures here), and
        # HTTPS still works afterwards. With the HTTP guard after auth, the
        # first request would be a 401 challenge instead of a 403.
        for _ in range(6):
            status, headers, _body = self.call(
                "GET", "/alice/hello.txt", proto="http", password="nope"
            )
            self.assertTrue(status.startswith("403"), status)
            self.assertNotIn("WWW-Authenticate", headers)
        status, _headers, _body = self.call("GET", "/alice/hello.txt")
        self.assertTrue(status.startswith("200"), status)

    def test_plain_http_is_allowed_with_the_opt_in(self):
        status, headers, _body = self.call("GET", "/alice/hello.txt", proto="http", allow_http="1")
        self.assertTrue(status.startswith("200"), status)
        self.assertNotIn("WWW-Authenticate", headers)

    def test_a_cross_user_path_is_refused(self):
        status, _headers, _body = self.call("GET", "/bob/hello.txt")
        self.assertTrue(status.startswith("401"), status)


class UploadLimitStackTest(StackCase):
    """The installed stack refuses an oversized PUT body itself."""

    max_upload_bytes = 8

    def spool_leftovers(self):
        return [name for name in os.listdir(self.spool) if name != "users.json"]

    def test_a_declared_body_over_the_limit_is_413_and_leaves_no_spool_file(self):
        status, _headers, body = self.call("PUT", "/alice/big.bin", b"0123456789")
        self.assertTrue(status.startswith("413"), f"{status} {body[:200]!r}")
        self.assertNotIn("/big.bin", self.core.files)
        self.assertEqual(self.spool_leftovers(), [], "the refused body leaves no spool file")
        self.assertNotIn("upload", self.core.ops(), "the body never reached the core")

    def test_a_chunked_body_over_the_limit_is_cut_off_while_it_arrives(self):
        status, _headers, body = self.call(
            "PUT", "/alice/big.bin", b"0123456789", headers={"CONTENT_LENGTH": ""}
        )
        self.assertTrue(status.startswith("413"), f"{status} {body[:200]!r}")
        self.assertNotIn("/big.bin", self.core.files)
        self.assertEqual(self.spool_leftovers(), [])
        self.assertNotIn("upload", self.core.ops())

    def test_a_body_within_the_limit_still_uploads(self):
        status, _headers, body = self.call("PUT", "/alice/small.bin", b"01234567")
        self.assertTrue(status.startswith(("201", "204")), f"{status} {body[:200]!r}")
        self.assertEqual(self.core.files["/small.bin"]["data"], b"01234567")
        self.assertEqual(self.spool_leftovers(), [])


class TruncatedListingStackTest(StackCase):
    """A directory the core cannot enumerate completely is a 507, not a 207."""

    def test_propfind_depth_one_reports_507(self):
        self.core.list_truncated = True
        status, _headers, body = self.call("PROPFIND", "/alice/", headers={"HTTP_DEPTH": "1"})
        self.assertTrue(status.startswith("507"), f"{status} {body[:200]!r}")


if __name__ == "__main__":
    unittest.main()
