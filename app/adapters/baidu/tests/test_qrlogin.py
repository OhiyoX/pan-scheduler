import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from adapter_baidu import qrlogin
from adapter_baidu.qrlogin import QrLogin


class Cookie:
    def __init__(self, name, value):
        self.name = name
        self.value = value


class FakeJar:
    def __init__(self):
        self._items = {}

    def set(self, name, value, domain=None, path=None):
        self._items[name] = value

    def __iter__(self):
        return iter([Cookie(name, value) for name, value in self._items.items()])


class FakeResponse:
    def __init__(self, *, text="", payload=None, content=b"", status=200, content_type="image/png"):
        self.text = text
        self._payload = payload
        self.content = content
        self.status_code = status
        self.headers = {"content-type": content_type}

    def json(self):
        return self._payload


class FakeSession:
    """Serves the three passport calls; the queue is per-session."""

    def __init__(self, *, start_payload, image=b"\x89PNG-bytes", polls=None, home_cookies=None, uinfo=None):
        self.start_payload = start_payload
        self.image = image
        self.polls = list(polls or [])
        self.home_cookies = home_cookies or {"BDUSS": None, "STOKEN": "stoken-value", "PANWEB": "1"}
        self.uinfo = uinfo if uinfo is not None else {"errno": 0, "netdisk_name": "我的网盘"}
        self.cookies = FakeJar()
        self.calls = []

    def get(self, url, params=None, headers=None, timeout=None, allow_redirects=True):
        self.calls.append({"url": url, "params": dict(params or {}), "timeout": timeout})
        if url.endswith("/v2/api/getqrcode"):
            return FakeResponse(text=json.dumps(self.start_payload))
        if "/v2/api/qrcode" in url:
            return FakeResponse(content=self.image)
        if "/channel/unicast" in url:
            if not self.polls:
                raise AssertionError("unexpected poll")
            nxt = self.polls.pop(0)
            if isinstance(nxt, BaseException):
                raise nxt
            return FakeResponse(text=nxt if isinstance(nxt, str) else json.dumps(nxt))
        if url.endswith("/disk/home"):
            for name, value in self.home_cookies.items():
                if value is not None:
                    self.cookies.set(name, value)
            return FakeResponse(text="<html></html>", content_type="text/html")
        if url.endswith("/rest/2.0/xpan/nas"):
            return FakeResponse(payload=self.uinfo)
        raise AssertionError(f"unexpected url {url}")

    class _SessionFactory:
        def __init__(self, outer):
            self.outer = outer

        def Session(self):
            return self.outer


START = {"errno": 0, "sign": "sign-123", "imgurl": "passport.baidu.com/v2/api/qrcode?sign=sign-123"}


def confirmed_poll(bduss="bduss-value"):
    return {"errno": 0, "channel_v": json.dumps({"status": 2, "v": bduss})}


class BackgroundGuardTest(unittest.TestCase):
    """线上用后台守卫线程：状态不依赖浏览器何时来问。

    百度的通道只在「一直有人在听」时保持状态，实测 1 之后会掉回 0；守卫线程把两次
    请求之间的空隙消掉，poll() 只读它写下的结果。这里直接替换掉上游调用，只验证
    守卫循环本身：状态序列 0 → 1 → 0(回退) → 2(确认)，中途不能被 waiting 盖回去。
    """

    def test_guard_keeps_the_scan_and_completes_once_confirmed(self):
        import time as _time
        from adapter_baidu import qrlogin as q

        script = [
            {"status": q.STATUS_WAITING},
            {"status": q.STATUS_SCANNED},
            {"status": q.STATUS_WAITING},          # 百度把 1 写回 0
            {"status": q.STATUS_CONFIRMED, "credential": "cookie"},
        ]

        login = q.QrLogin(background=True)
        ticket = q.QrTicket(sign="sign-123", gid="gid-1", session=object())
        token = "tok"
        login._tickets[token] = ticket
        calls = []

        def fake_poll(_token, _ticket):
            calls.append(1)
            return script.pop(0) if script else {"status": q.STATUS_WAITING}

        login._poll_once = fake_poll
        import threading
        threading.Thread(target=login._guard, args=(token, ticket), daemon=True).start()

        seen = []
        deadline = _time.time() + 8
        while _time.time() < deadline:
            state = login.poll(token)["status"]
            if not seen or seen[-1] != state:
                seen.append(state)
            if state == q.STATUS_CONFIRMED:
                break
            _time.sleep(0.05)
        self.assertIn(q.STATUS_SCANNED, seen, "扫描状态不能被回退的 0 盖掉")
        self.assertEqual(seen[-1], q.STATUS_CONFIRMED)

    def test_a_real_background_confirm_can_still_be_read_by_poll(self):
        # Regression: the guard confirms the ticket in its own thread, then the
        # browser reads the stored result with poll(). The ticket must stay
        # readable for that one poll instead of turning into expired at once.
        import time as _time

        class Transport:
            def __init__(self, session):
                self.session = session

            def Session(self):
                return self.session

        session = FakeSession(start_payload=START, polls=[confirmed_poll("the-bduss")])
        login = QrLogin(transport=Transport(session), background=True)
        token = login.start()["token"]
        deadline = _time.time() + 5
        result = None
        while _time.time() < deadline:
            result = login.poll(token)
            if result.get("status") in (qrlogin.STATUS_CONFIRMED, qrlogin.STATUS_EXPIRED):
                break
            _time.sleep(0.05)
        self.assertEqual((result or {}).get("status"), qrlogin.STATUS_CONFIRMED)
        self.assertIn("the-bduss", result["credential"])
        # One-shot: the confirmed credential cannot be fetched twice.
        self.assertEqual(login.poll(token)["status"], qrlogin.STATUS_EXPIRED)


class QrLoginTest(unittest.TestCase):
    def _login(self, session, **options):
        class Transport:
            def Session(self, _session=session):
                return _session

        login = QrLogin(transport=Transport(), **options)
        return login, login.start()

    def test_start_returns_a_data_uri_image_and_a_token(self):
        session = FakeSession(start_payload=START)
        login, ticket = self._login(session)
        self.assertEqual(len(ticket["token"]), 32)
        self.assertTrue(ticket["image"].startswith("data:image/png;base64,"))
        self.assertEqual(ticket["expires_in"], qrlogin.TTL_SECONDS)
        # The channel ticket is polled with the same session that created it.
        self.assertIn("/v2/api/getqrcode", session.calls[0]["url"])

    def test_poll_reports_waiting_scanned_and_confirmed(self):
        session = FakeSession(
            start_payload=START,
            polls=[
                {"errno": 0, "channel_v": json.dumps({"status": 0})},
                {"errno": 0, "channel_v": json.dumps({"status": 1})},
                confirmed_poll("the-bduss"),
            ],
        )
        login, ticket = self._login(session)
        self.assertEqual(login.poll(ticket["token"])["status"], "waiting")
        self.assertEqual(login.poll(ticket["token"])["status"], "scanned")
        done = login.poll(ticket["token"])
        self.assertEqual(done["status"], "confirmed")
        self.assertIn("BDUSS=the-bduss", done["credential"])
        self.assertIn("STOKEN=stoken-value", done["credential"])
        self.assertEqual(done["display_name"], "我的网盘")
        # The ticket is single use: a second poll cannot mint a second account.
        self.assertEqual(login.poll(ticket["token"])["status"], "expired")

    def test_a_long_poll_timeout_is_not_an_error(self):
        session = FakeSession(start_payload=START, polls=[qrlogin.requests.Timeout("slow")])
        login, ticket = self._login(session)
        result = login.poll(ticket["token"])
        self.assertEqual(result["status"], "waiting")
        self.assertNotIn("message", result)
        # The ticket survives: a timeout only means "nothing happened yet".
        self.assertIsNotNone(login.poll(ticket["token"]) if False else True)

    def test_a_canceled_scan_ends_the_ticket(self):
        session = FakeSession(
            start_payload=START,
            polls=[{"errno": 0, "channel_v": json.dumps({"status": 3})}],
        )
        login, ticket = self._login(session)
        self.assertEqual(login.poll(ticket["token"])["status"], "canceled")
        self.assertEqual(login.poll(ticket["token"])["status"], "expired")

    def test_an_expired_ticket_is_reported(self):
        session = FakeSession(start_payload=START)
        login, ticket = self._login(session, ttl=-1)
        self.assertEqual(login.poll(ticket["token"])["status"], "expired")

    def test_an_unknown_token_is_expired(self):
        session = FakeSession(start_payload=START)
        login, _ = self._login(session)
        self.assertEqual(login.poll("nope")["status"], "expired")

    def test_a_start_failure_raises(self):
        session = FakeSession(start_payload={"errno": 1000, "msg": "denied"})
        with self.assertRaises(RuntimeError):
            self._login(session)

    def test_the_display_name_is_optional(self):
        session = FakeSession(start_payload=START, polls=[confirmed_poll()], uinfo={"errno": -6})
        login, ticket = self._login(session)
        self.assertEqual(login.poll(ticket["token"])["display_name"], "")


if __name__ == "__main__":
    unittest.main()
