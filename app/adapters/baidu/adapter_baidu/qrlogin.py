"""Baidu QR-code login (passport.baidu.com unicast channel).

The account holder scans a QR with the Baidu app; the phone confirms and
passport hands back a BDUSS on the *same* session that asked for the ticket,
which is then exchanged for the pan.baidu.com cookie set the adapter needs.
Everything is cookie-jar driven, so one ``requests.Session`` spans the whole
flow -- the channel poll answers ``errno 1`` if the cookies do not match the
one that created the QR code.

No third-party library: three HTTP calls and a JSONP unwrap.
"""
from __future__ import annotations

import base64
import json
import logging
import re
import time
import uuid
from dataclasses import dataclass, field
from typing import Dict, Optional

import requests
import threading

_PASSPORT = "https://passport.baidu.com"
_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36"
)
_HEADERS = {"User-Agent": _UA, "Referer": "https://pan.baidu.com/"}
#: Baidu's QR ticket lives for about three minutes.
#: 同一张票的轮询结果复用窗口：百度 channel 只会把「已扫码」事件投给其中一个
#: 轮询请求，两个轮询同时在跑就会一个拿到事件、另一个永远 waiting。
RESULT_REUSE_SECONDS = 2.5

TTL_SECONDS = 180
#: ``/channel/unicast`` is a long poll: it holds the connection until the phone
#: does something. The hub polls it from a page, so the wait is kept short and a
#: timeout is simply "nothing happened yet".
#: 上游等待上限。实测百度并非真 long-poll（无事件时 ~2s 就返回 status=0），
#: 放到 20s 只会让浏览器那侧的请求排队，所以留一点余量即可。
POLL_TIMEOUT = 8

STATUS_WAITING = "waiting"
STATUS_SCANNED = "scanned"
STATUS_CONFIRMED = "confirmed"
STATUS_EXPIRED = "expired"
STATUS_CANCELED = "canceled"

_log = logging.getLogger(__name__)

_JSONP = re.compile(r"^[^(]*\((.*)\)\s*;?\s*$", re.S)


def _json(text: str) -> dict:
    """Baidu answers plain JSON here, but tolerate a JSONP wrapper."""
    text = (text or "").strip()
    match = _JSONP.match(text)
    if match:
        text = match.group(1)
    return json.loads(text)


@dataclass
class QrTicket:
    sign: str
    gid: str
    session: requests.Session
    created_at: float = field(default_factory=time.time)
    # 一张票同时只允许一个上游轮询：否则事件被另一个请求吃掉，浏览器永远 waiting。
    lock: threading.Lock = field(default_factory=threading.Lock)
    last_result: dict = field(default_factory=dict)
    last_result_at: float = 0.0
    #: 一旦百度报过 status=1（已扫码），就记住它：实测同一 channel 会 1→0 回退，
    #: 界面跟着退回"等待扫码"会让人以为手机没扫上。
    scanned: bool = False
    #: 后台守卫写入、poll() 直接读的状态；避免「谁在听谁拿到事件」的时序问题。
    result: dict = field(default_factory=dict)
    stop: bool = False
    polls: int = 0


class QrLogin:
    """In-memory QR tickets; one per browser tab, discarded on confirm."""

    def __init__(self, *, transport=requests, ttl=TTL_SECONDS, max_tickets=50, background=False):
        self._transport = transport
        self._ttl = ttl
        self._max = max_tickets
        self._tickets: Dict[str, QrTicket] = {}
        #: True 时装后台守卫线程（线上）；测试/同步用法保持 False，poll() 自己打上游。
        self._background = background

    # -- lifecycle ------------------------------------------------------
    def start(self) -> dict:
        self._prune()
        session = self._transport.Session()
        gid = uuid.uuid4().hex.upper()
        payload = _json(
            session.get(
                _PASSPORT + "/v2/api/getqrcode",
                params={
                    "lp": "pc", "qrloginfrom": "pc", "gid": gid, "apiver": "v3",
                    "tpl": "netdisk", "tt": str(int(time.time() * 1000)),
                    "_": str(int(time.time() * 1000)),
                },
                headers=_HEADERS,
                timeout=20,
            ).text
        )
        if payload.get("errno") not in (0, None) or not payload.get("sign"):
            raise RuntimeError(f"无法获取登录二维码（errno {payload.get('errno')}）")
        sign = str(payload["sign"])
        image = self._image(session, str(payload.get("imgurl") or ""))
        token = uuid.uuid4().hex
        ticket = QrTicket(sign=sign, gid=gid, session=session)
        self._tickets[token] = ticket
        if self._background:
            # 通道只在「一直有人在听」时才保持状态：实测 1 之后会掉回 0，两次请求
            # 之间的空隙就是丢事件的地方。守卫线程把这段空隙消掉。
            threading.Thread(target=self._guard, args=(token, ticket), daemon=True).start()
        return {"token": token, "image": image, "expires_in": self._ttl}

    def _guard(self, token: str, ticket: QrTicket) -> None:
        """一直替这张票听通道，把状态写进 ticket.result。"""
        # 第一行就留证据：没有它 = 线程压根没起来（而不是起来后悄悄死了）。
        _log.info("qr.guard started token=%s… channel_id=%s…", token[:6], ticket.sign[:6])
        try:
            self._guard_loop(token, ticket)
        except Exception:  # noqa: BLE001 - 线程不能静默退出
            _log.exception("qr.guard died token=%s… after %d polls", token[:6], ticket.polls)
        finally:
            _log.info("qr.guard exit token=%s… polls=%d scanned=%s stop=%s",
                      token[:6], ticket.polls, ticket.scanned, ticket.stop)

    def _guard_loop(self, token: str, ticket: QrTicket) -> None:
        while not ticket.stop and token in self._tickets:
            if time.time() - ticket.created_at > self._ttl:
                ticket.result = {"status": STATUS_EXPIRED, "message": "二维码已过期，请刷新重试"}
                return
            try:
                result = self._poll_once(token, ticket)
            except Exception as exc:  # noqa: BLE001 - 线程里必须留证据
                _log.exception("qr.guard token=%s… iteration=%d raised %s: %s",
                               token[:6], ticket.polls, exc.__class__.__name__, exc)
                time.sleep(2.0)
                continue
            ticket.polls += 1
            if result.get("status") != STATUS_WAITING or ticket.scanned:
                ticket.result = result
            if result.get("status") in (STATUS_CONFIRMED, STATUS_CANCELED, STATUS_EXPIRED):
                ticket.stop = True
                return
            if ticket.polls % 5 == 0:
                _log.info("qr.guard alive token=%s… polls=%d state=%s",
                          token[:6], ticket.polls, (ticket.result or {}).get("status"))
            time.sleep(1.0)

    def poll(self, token: str) -> dict:
        ticket = self._tickets.get(token)
        if ticket is None:
            return {"status": STATUS_EXPIRED, "message": "二维码已失效，请刷新重试"}
        if self._background:
            # 守卫线程在听；这里只读它写下的状态，并留下读了什么（排查用）。
            state = ticket.result or {"status": STATUS_WAITING}
            if state.get("status") in (STATUS_CONFIRMED, STATUS_CANCELED, STATUS_EXPIRED):
                self._tickets.pop(token, None)
            elif time.time() - ticket.created_at > self._ttl:
                self._tickets.pop(token, None)
                return {"status": STATUS_EXPIRED, "message": "二维码已过期，请刷新重试"}
            _log.info("qr.read token=%s… guard_polls=%d -> %s", token[:6], ticket.polls, state.get("status"))
            return state
        if time.time() - ticket.created_at > self._ttl:
            self._tickets.pop(token, None)
            return {"status": STATUS_EXPIRED, "message": "二维码已过期，请刷新重试"}

        # 不排队：拿不到锁说明这一票已经有一个请求在打上游，立即回上一次观察到的
        # 状态。以前用阻塞锁 + 20s 长轮询，浏览器每 1.5s 发一次就会堆成一条长队，
        # 界面看起来永远停在「等待扫码」。
        if not ticket.lock.acquire(blocking=False):
            return ticket.last_result or {"status": STATUS_WAITING, "message": "上一次轮询还在进行"}
        try:
            result = self._poll_once(token, ticket)
            ticket.last_result = result
            if result.get("status") in (STATUS_CONFIRMED, STATUS_CANCELED, STATUS_EXPIRED):
                self._tickets.pop(token, None)
            return result
        finally:
            ticket.lock.release()

    def _poll_once(self, token: str, ticket: QrTicket) -> dict:
        started = time.time()
        try:
            payload = _json(
                ticket.session.get(
                    _PASSPORT + "/channel/unicast",
                    params={
                        "channel_id": ticket.sign, "tpl": "netdisk", "gid": ticket.gid,
                        "apiver": "v3", "tt": str(int(time.time() * 1000)),
                        "_": str(int(time.time() * 1000)),
                    },
                    headers=_HEADERS,
                    timeout=POLL_TIMEOUT,
                ).text
            )
        except requests.Timeout:
            # The long poll simply had nothing to report within POLL_TIMEOUT.
            return {"status": STATUS_WAITING}
        except (ValueError, requests.RequestException) as exc:  # transient: keep the ticket
            return {"status": STATUS_WAITING, "message": str(exc)}

        if payload.get("errno") not in (0, None):
            _log.info("qr.poll token=%s… errno=%s", token[:6], payload.get("errno"))
            return {"status": STATUS_WAITING, "message": f"errno {payload.get('errno')}"}
        try:
            channel = json.loads(payload.get("channel_v") or "{}")
        except ValueError:
            return {"status": STATUS_WAITING, "message": "无法解析扫码状态"}
        status = int(channel.get("status") or 0)
        _log.info(
            "qr.poll token=%s… channel_id=%s…%s gid=%s… status=%s elapsed=%dms raw=%s",
            token[:6], ticket.sign[:6], ticket.sign[-4:], ticket.gid[:6], status,
            int((time.time() - started) * 1000), json.dumps(channel)[:160],
        )
        if status == 1:
            ticket.scanned = True
            return {"status": STATUS_SCANNED}
        if status == 0:
            # 粘性：报过已扫码就别再退回 waiting（百度会把 1 写回 0）。
            if ticket.scanned:
                return {"status": STATUS_SCANNED, "message": "已扫码，等手机确认"}
            return {"status": STATUS_WAITING}
        if status == 3:
            return {"status": STATUS_CANCELED, "message": "已在手机上取消登录"}
        if status != 2:
            return {"status": STATUS_WAITING}

        bduss = str(channel.get("v") or "")
        if not bduss:
            return {"status": STATUS_EXPIRED, "message": "扫码结果缺少凭证，请重试"}
        return self._complete(ticket, bduss)

    # -- helpers --------------------------------------------------------
    def _complete(self, ticket: QrTicket, bduss: str) -> dict:
        """Turn the BDUSS into the cookie set pan.baidu.com wants."""
        jar = ticket.session.cookies
        jar.set("BDUSS", bduss, domain=".baidu.com", path="/")
        # One authenticated request makes Baidu issue STOKEN/PANWEB/BAIDUID.
        ticket.session.get(
            "https://pan.baidu.com/disk/home",
            headers=_HEADERS,
            timeout=20,
            allow_redirects=True,
        )
        cookies = {cookie.name: cookie.value for cookie in jar}
        if not cookies.get("BDUSS"):
            return {"status": STATUS_EXPIRED, "message": "登录凭证获取失败，请重试"}
        credential = "; ".join(f"{name}={value}" for name, value in cookies.items())
        return {
            "status": STATUS_CONFIRMED,
            "credential": credential,
            "display_name": self._display_name(ticket.session),
        }

    def _display_name(self, session) -> str:
        """Best-effort account label; a failure only costs the label."""
        try:
            payload = session.get(
                "https://pan.baidu.com/rest/2.0/xpan/nas",
                params={"method": "uinfo"},
                headers=_HEADERS,
                timeout=15,
            ).json()
        except (ValueError, requests.RequestException):
            return ""
        if payload.get("errno") not in (0, None):
            return ""
        return str(payload.get("netdisk_name") or payload.get("baidu_name") or "")

    def _image(self, session, imgurl: str) -> str:
        """Return the QR as a data URI (the web view never hotlinks Baidu)."""
        if not imgurl:
            raise RuntimeError("二维码图片缺失")
        if imgurl.startswith("data:"):
            return imgurl
        url = imgurl if imgurl.startswith("http") else "https://" + imgurl.replace("\\/", "/")
        if url.startswith("https://passport.baidu.com/") is False and not url.startswith("https://"):
            url = _PASSPORT + "/" + url.lstrip("/")
        response = session.get(url, headers=_HEADERS, timeout=20)
        if response.status_code >= 400:
            raise RuntimeError(f"二维码下载失败（HTTP {response.status_code}）")
        encoded = base64.b64encode(response.content).decode("ascii")
        return f"data:{response.headers.get('content-type') or 'image/png'};base64,{encoded}"

    def _prune(self):
        if len(self._tickets) < self._max:
            return
        now = time.time()
        for token, ticket in list(self._tickets.items()):
            if now - ticket.created_at > self._ttl:
                self._tickets.pop(token, None)
        while len(self._tickets) >= self._max:
            oldest = min(self._tickets, key=lambda key: self._tickets[key].created_at)
            self._tickets.pop(oldest, None)
