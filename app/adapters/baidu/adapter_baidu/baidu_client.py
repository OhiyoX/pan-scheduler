"""Baidu Netdisk operations on the web/PCS endpoints alone.

Every call here goes to ``pan.baidu.com/api/*``, ``/share/*`` or
``d.pcs.baidu.com`` with the account's cookies -- the same endpoints the
browser and the desktop client use. There is no third-party client library:
the handshakes (bdstoken, the download sign, the upload ticket) are
reproduced in :mod:`adapter_baidu.downloader` / :mod:`adapter_baidu.uploader`
and the helpers below.
"""
from __future__ import annotations

import hashlib
import json
import posixpath
import secrets
from concurrent.futures import ThreadPoolExecutor
import re
import time

_COOKIE_SPLIT = re.compile(r"\s*;\s*")

#: Baidu answers a redundant ``mkdir`` with 31061 "文件已经存在"; the PCS API
#: variant uses -8 / "目录已存在". Anything else in a mkdir is a real failure.
_EXISTS_MARKERS = ("已存在", "已经存在", "already exist", "file exist")
_EXISTS_ERRNO = re.compile(r"(?:errno|error_code)\s*[=:：]\s*(?:-8|31061)\b")
_MISSING_ERRNO = re.compile(r"(?:errno|error_code)\s*[=:：]\s*(?:-7|-9)\b")
_MISSING_MARKERS = ("不存在", "not found", "no such file")

#: ``/share/transfer`` answers errno 4 "文件已转存" once the file already sits
#: in the target drive. Re-running a subscription that adds nothing therefore
#: fails the whole run unless this counts as success.
_TRANSFERRED_ERRNO = re.compile(r"(?:errno|error_code)\s*[=:：]\s*4\b")
_TRANSFERRED_MARKERS = ("文件已转存", "已转存", "已经转存")

#: A share with more files than this is almost certainly a mis-parse; refuse
#: before it exhausts adapter memory or Baidu's per-account rate limit.
MAX_PROBE_ITEMS = 5000

#: Hard bound on one own-share listing (100 rows per page).
MAX_SHARE_LIST_PAGES = 50

#: Guards against a pathological share tree that only contains directories.
MAX_SHARE_DEPTH = 32

#: Baidu reports `mtime` in seconds; the hub stores every timestamp as epoch
#: milliseconds. Values already above this bound are milliseconds and stay put.
_EPOCH_MS_LIMIT = 1_000_000_000_000

_WEB_BASE = "https://pan.baidu.com"
_WEB_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36"
)
_SHARE_LIST_PATH = "/share/list"
_SHARE_SUBSCRIBE_PATH = "/share/subscribe"
_SHARE_SET_PATH = "/share/set"
#: Alphabet for a generated extract code. Baidu codes are four characters; the
#: ambiguous glyphs (l, o, 0, 1) are left out so a code read off a screenshot and
#: typed by a person still works.
_SHARE_PWD_ALPHABET = "abcdefghijkmnpqrstuvwxyz23456789"
_TRANSFER_SWITCH_PATH = "/share/transfer/switch"
_SURL = re.compile(r"/s/([A-Za-z0-9_-]+)")

#: Query-string shared by the web endpoints below. Baidu ignores most of it,
#: but the share page always sends it and some responses depend on `web`.
_WEB_PARAMS = {
    "web": "1",
    "channel": "chunlei",
    "clienttype": "0",
    "app_id": "250528",
}


def _generate_share_password():
    """A four-character extract code, like the one Baidu's own dialog invents."""
    return "".join(secrets.choice(_SHARE_PWD_ALPHABET) for _ in range(4))


def shorturl_of(share_url):
    """Extract the ``surl`` Baidu's share API expects from a share link.

    The public link is ``https://pan.baidu.com/s/1abc...``; ``/share/list``
    wants it **without** the leading ``1`` (a full surl answers errno 140), so
    the marker is dropped here and :meth:`BaiduService.share_resolve` retries
    with the raw value if a future format disagrees.
    """
    match = _SURL.search(str(share_url or ""))
    if not match:
        raise ValueError("分享链接缺少 /s/<surl> 段")
    return match.group(1)


def _web_session(credential):
    """A requests session seeded with the account's cookies.

    The session (not a one-shot header) matters: unlocking a share with an
    extract code answers ``Set-Cookie`` (``BDCLND``) and only then do
    ``/share/list`` and friends stop answering errno -9.
    """
    import requests

    session = requests.Session()
    for name, value in parse_cookies(credential).items():
        session.cookies.set(name, value, domain=".baidu.com")
    session.headers.update(
        {
            "User-Agent": _WEB_UA,
            "Referer": _WEB_BASE + "/disk/main",
            "Accept": "application/json, text/plain, */*",
        }
    )
    return session


# 转存前用搜索确认「盘里别处已有」的批次上限：超过就不查，避免拖慢大批次。
SEARCH_CHECK_LIMIT = 50


class SecurityVerification(RuntimeError):
    """Baidu wants an interactive check (SMS) before a destructive operation.

    ``/api/filemanager?opera=delete`` answers ``errno 132`` with an
    ``authwidget`` ticket ({saferand, safesign, safetpl}). The web client opens
    ``/disk/appeal?…`` in an iframe, the account holder completes the check,
    and the request is retried. The ticket cannot be forged, so the adapter
    reports it instead of retrying: the caller shows the link.
    """

    code = "SECURITY_VERIFICATION"

    def __init__(self, widget, message="该操作需要百度人工安全校验（短信验证码）"):
        super().__init__(message)
        self.widget = dict(widget or {})

    @property
    def verify_url(self):
        widget = self.widget
        saferand = widget.get("saferand")
        safesign = widget.get("safesign")
        safetpl = widget.get("safetpl")
        if not (saferand and safesign and safetpl):
            return ""
        return (
            "https://pan.baidu.com/disk/appeal"
            f"?saferand={saferand}&safesign={safesign}&safetpl={safetpl}"
            "&feature=postMsg&from=web"
        )

    @property
    def detail(self):
        url = self.verify_url
        return {"verify_url": url} if url else {}


def _web_call(credential, method, path, params=None, data=None, timeout=30, session=None, headers=None):
    """Call a pan.baidu.com JSON endpoint with the account's cookies.

    One thin helper for every JSON endpoint: the cookie rides along, a
    non-zero ``errno`` becomes a RuntimeError, and the caller gets the
    parsed payload.
    """
    session = session or _web_session(credential)
    response = session.request(
        method, _WEB_BASE + path, params=params, data=data, timeout=timeout, headers=headers
    )
    try:
        payload = response.json()
    except ValueError:
        raise RuntimeError(f"网盘接口返回非 JSON（HTTP {response.status_code}）") from None
    errno = payload.get("errno")
    if errno not in (0, None):
        widget = payload.get("authwidget")
        if errno == 132:
            raise SecurityVerification(widget if isinstance(widget, dict) else {})
        message = payload.get("show_msg") or payload.get("error_msg") or ""
        raise RuntimeError(f"error_code: {errno}, message: {message}")
    return payload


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


def parse_cookies(text: str) -> dict:
    """Parse a ``Cookie`` header value into a name -> value mapping."""
    cookies = {}
    for part in _COOKIE_SPLIT.split(text or ""):
        if "=" not in part:
            continue
        name, value = part.split("=", 1)
        name = name.strip()
        if name:
            cookies[name] = value.strip()
    return cookies


def remote_key(entry) -> str:
    """Provider-wide file id: Baidu ``fs_id``, SHA-1 of the path as fallback."""
    value = _field(entry, "fs_id")
    if value not in (None, ""):
        return str(value)
    return hashlib.sha1(str(_field(entry, "path", "")).encode("utf-8")).hexdigest()


def _field(entry, name, default=None):
    if isinstance(entry, dict):
        return entry.get(name, default)
    return getattr(entry, name, default)


def _normalize(path) -> str:
    value = str(path or "/").strip() or "/"
    if not value.startswith("/"):
        value = "/" + value
    normalized = posixpath.normpath(value)
    return "/" if normalized == "." else normalized


def _ancestors(path) -> list:
    """``/a/b/c`` -> ``["/a", "/a/b", "/a/b/c"]`` (``/`` -> no levels)."""
    normalized = _normalize(path)
    if normalized == "/":
        return []
    parts = [part for part in normalized.split("/") if part]
    return ["/" + "/".join(parts[: index + 1]) for index in range(len(parts))]


def _is_transferred(message: str) -> bool:
    """True when Baidu says the file already lives in the target drive."""
    text = str(message or "")
    if any(marker in text for marker in _TRANSFERRED_MARKERS):
        return True
    return bool(_TRANSFERRED_ERRNO.search(text))


def _is_exists(message: str) -> bool:
    """Only an explicit "already exists" counts as a benign mkdir failure."""
    text = str(message or "")
    lowered = text.lower()
    if any(marker in lowered for marker in _EXISTS_MARKERS):
        return True
    return bool(_EXISTS_ERRNO.search(lowered))


def _is_missing(message: str) -> bool:
    """A directory listing says "missing" only for these errors."""
    text = str(message or "")
    lowered = text.lower()
    if _MISSING_ERRNO.search(text):
        return True
    return any(marker in lowered for marker in _MISSING_MARKERS)


def _as_items(value) -> list:
    """Normalise a scalar-or-list payload without iterating strings char-wise."""
    if value is None:
        return []
    if isinstance(value, str):
        return [value] if value.strip() else []
    return [item for item in value if str(item).strip()]


def _rename_parts(spec):
    """Accept ``{regex_pattern,regex_replace}``/``{pattern,replace}``/``[p, r]``."""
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


class BaiduService:
    """Netdisk operations, all on the account's own cookies."""

    # -- native web primitives ------------------------------------------
    # The desktop client's own endpoints (browserengine.dll strings + the web
    # bundle) cover everything the hub needs, so there is no client library:
    # just these primitives plus the session helpers.
    def _bdstoken(self, credential, session=None):
        """Web write token: every native POST rides on it."""
        payload = _web_call(
            credential,
            "GET",
            "/api/gettemplatevariable",
            params={**_WEB_PARAMS, "fields": json.dumps(["bdstoken"])},
            session=session,
        )
        token = (payload.get("result") or {}).get("bdstoken") or ""
        if not token:
            raise RuntimeError("无法获取 bdstoken，请重新登录")
        return token

    def _web_post(self, credential, path, params=None, data=None, session=None, headers=None):
        query = dict(_WEB_PARAMS)
        query.update(params or {})
        return _web_call(
            credential, "POST", path, params=query, data=data, session=session, headers=headers
        )

    # -- account --------------------------------------------------------
    def account_check(self, credential):
        # Identity comes from the xpan endpoint (netdisk/passport name + uk);
        # quota is a separate cheap call; it needs no extra session.
        info = _web_call(
            credential, "GET", "/rest/2.0/xpan/nas", params={**_WEB_PARAMS, "method": "uinfo"}
        )
        quota = _web_call(credential, "GET", "/api/quota", params={"web": "1"})
        name = info.get("netdisk_name") or info.get("baidu_name") or ""
        return {
            "name": str(name),
            "user_id": str(info.get("uk") or ""),
            "quota_total": int(quota.get("total") or 0),
            "quota_used": int(quota.get("used") or 0),
        }

    def account_quota(self, credential):
        quota = _web_call(credential, "GET", "/api/quota", params={"web": "1"})
        return {"total": int(quota.get("total") or 0), "used": int(quota.get("used") or 0)}

    # -- shares ---------------------------------------------------------
    def _share_dir(self, credential, identity, directory, session, num=100):
        """List one directory of a share through the web endpoint.

        The share listing addresses files by their **real path** in the
        sharer's drive (that is what ``/`` returns), and ``root=1`` only
        applies to the share root, so recursion passes the path back in.
        """
        normalized = _normalize(directory)
        entries, page = [], 1
        while True:
            params = dict(_WEB_PARAMS)
            params.update(
                {
                    "shareid": str(identity["share_id"]),
                    "uk": str(identity["uk"]),
                    "dir": normalized,
                    "page": str(page),
                    "num": str(num),
                    "order": "time",
                    "desc": "1",
                    "view_mode": "1",
                    "showempty": "0",
                    "root": "1" if normalized == "/" else "0",
                }
            )
            payload = _web_call(credential, "GET", _SHARE_LIST_PATH, params=params, session=session)
            batch = payload.get("list") or []
            entries.extend(batch)
            if len(entries) > MAX_PROBE_ITEMS:
                raise RuntimeError(f"分享条目超过 {MAX_PROBE_ITEMS} 个，拒绝处理")
            if len(batch) < num:
                return entries
            page += 1
            if page > MAX_PROBE_ITEMS:
                raise RuntimeError("分享列表分页过多，拒绝处理")

    @staticmethod
    def _share_entry(entry, directory):
        """Map one share-listing row (all fields are strings) to the contract."""
        name = str(entry.get("server_filename") or "")
        path = _normalize(entry.get("path") or posixpath.join(directory, name))
        mtime = _epoch_ms(entry.get("server_mtime"))
        return {
            "remote_key": str(entry.get("fs_id") or ""),
            "path": path,
            "name": name or posixpath.basename(path.rstrip("/")),
            "size": int(entry.get("size") or 0),
            "is_dir": str(entry.get("isdir")) in ("1", "True", "true"),
            "md5": entry.get("md5"),
            "mtime": mtime,
            "updated_at": mtime,
        }

    def probe(self, credential, share_url, pwd=None):
        """Flatten a share into file entries.

        Walks ``/share/list`` rather than scraping ``yunData.setData`` out of
        the share page HTML: that scrape comes back empty ("Don't get shared
        info") for most links now, which used to fail
        every probe and transfer.
        """
        session = _web_session(credential)
        identity = self.share_resolve(credential, share_url, pwd, session=session)
        return self._probe_identity(credential, identity, session)

    def _probe_identity(self, credential, identity, session):
        items = []

        def walk(directory, depth=0):
            if depth > MAX_SHARE_DEPTH:
                raise RuntimeError(f"分享目录层级超过 {MAX_SHARE_DEPTH} 层，拒绝处理")
            for entry in self._share_dir(credential, identity, directory, session):
                item = self._share_entry(entry, directory)
                if item["is_dir"]:
                    walk(item["path"], depth + 1)
                    continue
                items.append(item)
                if len(items) > MAX_PROBE_ITEMS:
                    raise RuntimeError(f"分享条目超过 {MAX_PROBE_ITEMS} 个，拒绝处理")

        walk("/")
        return items

    def transfer(self, credential, share_url, pwd, remote_keys, target_dir, filters=None, rename=None):
        """Transfer the requested share entries; a subset never aborts a run.

        Returns ``{"saved": [{remote_key, path}], "skipped": [...]}``. Keys the
        share no longer contains, keys the transfer API cannot address, and
        keys excluded by ``filters`` land in ``skipped`` (with a ``reason``)
        so the caller can mark those items ``skipped`` instead of failing the
        whole subscription run.
        """
        wanted = {str(key) for key in _as_items(remote_keys)}
        if not wanted:
            raise ValueError("remote_keys 不能为空")

        session = _web_session(credential)
        identity = self.share_resolve(credential, share_url, pwd, session=session)
        uk = identity["uk"]
        share_id = identity["share_id"]
        bdstoken = self._bdstoken(credential, session)

        matches = {}
        for item in self._probe_identity(credential, identity, session):
            if item["remote_key"] in wanted:
                matches.setdefault(item["remote_key"], item)

        skipped = [
            {"remote_key": key, "reason": "unavailable"} for key in sorted(wanted - set(matches))
        ]
        selected = []
        for key, item in matches.items():
            if not key.isdigit():
                # transfer_shared_paths addresses files by numeric fs_id.
                skipped.append({"remote_key": key, "path": item["path"], "reason": "unavailable"})
            elif not _passes_filters(item, filters):
                skipped.append(
                    {
                        "remote_key": key,
                        "path": item["path"],
                        "name": item["name"],
                        "reason": "filtered",
                    }
                )
            else:
                selected.append(item)

        # 目录条目只用来建目录，**绝不**送进 /share/transfer：目标里同名目录已存在时
        # 百度不报错而是把新目录改名成 <name>_YYYYMMDD_HHmmss，于是每跑一次多一个空壳，
        # 而且下一轮按原名又找不到它，会再造一个（2026-11-01 攒了 105 个）。目录里的
        # 文件在 probe 里是独立条目，本来就逐个转存，所以丢掉目录条目不损失内容。
        container_dirs = []
        file_items = []
        for item in selected:
            if item.get("is_dir"):
                container_dirs.append(item)
            else:
                file_items.append(item)

        groups = {}
        for item in file_items:
            groups.setdefault(posixpath.dirname(item["path"]), []).append(item)

        saved = []
        for item in container_dirs:
            remote_path = posixpath.join(_normalize(target_dir), item["path"].lstrip("/"))
            self.mkdir(credential, remote_path)
            saved.append({"remote_key": item["remote_key"], "path": _normalize(remote_path)})
        for relative_dir, items in groups.items():
            remote_dir = posixpath.join(_normalize(target_dir), relative_dir.lstrip("/"))
            self.mkdir(credential, remote_dir)
            present = {
                _field(entry, "server_filename", "") or posixpath.basename(_field(entry, "path", ""))
                for entry in self._list_all(credential, remote_dir)
            }
            if present:
                # Listing first keeps a re-run cheap: files already in the target
                # directory are done, and only the rest reaches /share/transfer
                # (which answers errno 4 for the whole batch otherwise).
                remaining = []
                for item in items:
                    if item["name"] in present:
                        saved.append(
                            {"remote_key": item["remote_key"], "path": posixpath.join(remote_dir, item["name"])}
                        )
                    else:
                        remaining.append(item)
                items = remaining
            if not items:
                continue
            # 目标目录里没有，不代表盘里没有：别的订阅可能早把同一份内容放在别处。
            # 先用搜索当候选发现器按「同名+同大小」确认（窗口 500 打满且没命中算
            # unknown，那就照常转，宁多一次也不漏）。只在批次不大时做，免得为了几十个
            # 文件白等几分钟；大批次通常确实是新内容。
            if len(items) <= SEARCH_CHECK_LIMIT:
                found = self.exists_anywhere(credential, items)["found"]
                if found:
                    remaining = []
                    for item in items:
                        hit = found.get(item["name"])
                        if hit:
                            saved.append({"remote_key": item["remote_key"], "path": hit})
                        else:
                            remaining.append(item)
                    items = remaining
            if not items:
                continue
            self._transfer_tolerant(
                credential,
                identity,
                remote_dir,
                [int(item["remote_key"]) for item in items],
                session=session,
                pwd=pwd,
                share_url=share_url,
                token=bdstoken,
                has_dirs=any(item.get("is_dir") for item in items),
            )
            # Same truncation trap: the post-transfer lookup has to page too,
            # or a directory with more than 100 entries resolves to a guessed path.
            listing = self._list_all(credential, remote_dir)
            for item in items:
                match = next(
                    (entry for entry in listing if _normalize(_field(entry, "path", "")).endswith("/" + item["name"])),
                    None,
                )
                saved.append(
                    {
                        "remote_key": item["remote_key"],
                        "path": _normalize(_field(match, "path", ""))
                        if match is not None
                        else posixpath.join(remote_dir, item["name"]),
                    }
                )
        return {
            "saved": self._apply_rename(credential, saved, rename),
            "skipped": skipped,
        }

    def _transfer_tolerant(self, credential, identity, remote_dir, fs_ids, session, pwd=None, share_url="", token=None,
                           has_dirs=False):
        """Transfer a batch, retrying file-by-file when some are already there.

        ``/share/transfer`` rejects the whole request with errno 4 as soon as
        one member is already transferred, so a mixed batch (a re-listed file
        plus a genuinely new one) would otherwise lose the new file. Halving
        the batch keeps that retry cheap: one extra call per existing file.

        A batch that carries a directory is never split: Baidu renames a
        conflicting folder instead of failing (``name_20261031_201152``), so
        every retry would leave another empty duplicate shell in the drive --
        on 2026-10-31 that produced 37 of them. Such a batch fails the run
        instead, which is visible, rather than silently littering the drive.
        """
        try:
            return self._share_transfer(
                credential, identity, remote_dir, fs_ids,
                session=session, pwd=pwd, share_url=share_url, token=token,
            )
        except RuntimeError as exc:
            if not _is_transferred(str(exc)):
                raise
            if has_dirs:
                raise
            if len(fs_ids) <= 1:
                return None  # the single file is already in the target drive
            middle = len(fs_ids) // 2
            self._transfer_tolerant(
                credential, identity, remote_dir, fs_ids[:middle],
                session=session, pwd=pwd, share_url=share_url, token=token,
            )
            return self._transfer_tolerant(
                credential, identity, remote_dir, fs_ids[middle:],
                session=session, pwd=pwd, share_url=share_url, token=token,
            )

    def _apply_rename(self, credential, saved, rename):
        pattern, replacement = _rename_parts(rename)
        if not pattern:
            return saved
        try:
            compiled = re.compile(pattern)
        except re.error:
            return saved
        for entry in saved:
            base = posixpath.basename(entry["path"])
            renamed = compiled.sub(replacement, base)
            if not renamed or renamed == base:
                continue
            target = posixpath.join(posixpath.dirname(entry["path"]), renamed)
            self.rename(credential, entry["path"], target)
            entry["path"] = target
        return saved

    def _list_page(self, credential, path, start, limit):
        """One directory page of the account's own drive.

        ``/api/list`` wants ``dir`` (``path`` answers 31023) and the web
        query string; the total is often omitted, and then a full page is the
        only hint that another page exists.
        """
        normalized = _normalize(path)
        limit = max(1, min(int(limit or 1000), 1000))
        start = max(0, int(start or 0))
        data = _web_call(
            credential,
            "GET",
            "/api/list",
            params={
                "method": "list",
                "dir": normalized,
                "order": "name",
                "start": str(start),
                "limit": str(limit),
                "web": "1",
            },
        )
        entries = data.get("list") or []
        total = data.get("total")
        if total is None:
            total = start + len(entries) + (1 if len(entries) >= limit else 0)
        return entries, int(total)

    def _list_all(self, credential, path, cap=20000):
        """Every entry in a directory, paged properly.

        Baidu caps ``num`` at 100 whatever we ask for, so asking for 1000 and
        stopping at the first short page silently truncated the listing to 100
        entries. That is not cosmetic: ``transfer`` decides "already saved" by
        looking this listing up by name, so on 2026-11-01 a target directory
        holding 151 folders looked like it held 100 -- the other 51 looked
        absent, were transferred again, and Baidu renamed each duplicate to
        ``<name>_YYYYMMDD_HHmmss``, leaving empty shells in the drive.
        """
        entries = []
        start = 0
        page_size = 100
        while start < cap:
            page, _total = self._list_page(credential, path, start, page_size)
            entries.extend(page)
            if len(page) < page_size:
                break
            start += len(page)
        return entries

    # -- own files ------------------------------------------------------
    def list_own(self, credential, path, page=1, page_size=100, dirs_only=False):
        """One page of the account's own drive.

        ``page_size`` is clamped to 100 because that is Baidu's real cap -- the
        server silently answers fewer rows than asked, which is exactly what made
        a presence check miss entries 101+ (see ``_list_all``). ``has_more`` is
        derived from that clamped size so callers can page without guessing.
        """
        page = max(1, int(page))
        page_size = max(1, min(int(page_size), 100))
        start = (page - 1) * page_size
        entries, total = self._list_page(credential, path, start, page_size)
        rows = [self._entry(entry) for entry in entries]
        if dirs_only:
            rows = [row for row in rows if row.get("is_dir")]
        try:
            known_total = int(total)
        except (TypeError, ValueError):
            known_total = None
        return {
            "entries": rows,
            "total": known_total,
            "page": page,
            "page_size": page_size,
            # 有 total 就用它判末页（整页整除时 len==page_size 但已经到底）；
            # total 缺失时退回「短页即末页」。
            "has_more": (start + len(entries) < known_total)
            if known_total is not None else len(entries) >= page_size,
        }

    def meta_own(self, credential, paths):
        listings = {}
        found = []
        for path in _as_items(paths):
            normalized = _normalize(path)
            parent = posixpath.dirname(normalized) or "/"
            if parent not in listings:
                listings[parent] = self._list_all(credential, parent)
            for entry in listings[parent]:
                if _normalize(_field(entry, "path", "")) == normalized:
                    found.append(self._entry(entry))
                    break
        return found

    def mkdir(self, credential, path):
        """Create ``path`` and its missing ancestors; never a duplicate.

        ``/api/create`` is *not* idempotent and does *not* answer 31061 for an
        existing name -- it silently creates ``<name>_YYYYMMDD_HHmmss`` instead.
        Measured 2026-11-01: three calls on the same path left three folders.
        Since every run mkdir'd its whole target tree, the drive grew a fresh
        layer of empty duplicates on every run. So ask the parent first and only
        post for names that are actually missing.
        """
        session = _web_session(credential)
        token = self._bdstoken(credential, session)
        known = {}

        def present(directory):
            if directory not in known:
                try:
                    entries = self._list_all(credential, directory)
                except RuntimeError as exc:
                    # 目录还不存在时列它会报错，那就当「里面什么都没有」；其它错误
                    # （限流/网络/鉴权）必须抛出，不能用一次 create 撞出重名目录。
                    if not _is_missing(str(exc)):
                        raise
                    entries = []
                known[directory] = {
                    (_field(entry, "server_filename", "") or posixpath.basename(_field(entry, "path", "")))
                    for entry in entries
                }
            return known[directory]

        for level in _ancestors(path):
            level = _normalize(level)
            parent, name = posixpath.split(level.rstrip("/"))
            if not name or name in present(parent or "/"):
                continue
            try:
                self._web_post(
                    credential,
                    "/api/create",
                    params={"a": "commit", "path": level, "isdir": "1", "bdstoken": token},
                    data={"path": level, "isdir": "1", "block_list": "[]", "size": "0"},
                    session=session,
                )
            except RuntimeError as exc:  # noqa: PERF203 - short, per-level
                if not _is_exists(str(exc)):
                    raise
            present(parent or "/").add(name)
        return True

    def _filemanager(self, credential, opera, entries, session=None, token=None):
        """One ``/api/filemanager`` call, with the parameters the web bundle uses."""
        session = session or _web_session(credential)
        token = token or self._bdstoken(credential, session)
        self._web_post(
            credential,
            "/api/filemanager",
            params={"async": "2", "opera": opera, "bdstoken": token},
            data={"filelist": json.dumps(entries)},
            session=session,
            headers={"X-Requested-With": "XMLHttpRequest", "Origin": _WEB_BASE},
        )
        return True

    def rename(self, credential, src, dst):
        """Rename in place, or move when the directory part changes."""
        source = _normalize(src)
        target = _normalize(dst)
        name = posixpath.basename(target.rstrip("/"))
        if not name:
            raise ValueError("目标路径缺少文件名")
        if posixpath.dirname(source) == posixpath.dirname(target):
            return self._filemanager(credential, "rename", [{"path": source, "newname": name}])
        return self._filemanager(
            credential,
            "move",
            [{"path": source, "dest": posixpath.dirname(target), "newname": name}],
        )

    def copy(self, credential, src, dst):
        """Server-side copy into another directory."""
        source = _normalize(src)
        target = _normalize(dst)
        name = posixpath.basename(target.rstrip("/"))
        if not name:
            raise ValueError("目标路径缺少文件名")
        return self._filemanager(
            credential,
            "copy",
            [{"path": source, "dest": posixpath.dirname(target), "newname": name}],
        )

    def remove(self, credential, paths):
        """Delete own files (straight to the recycle bin, no prompt).

        The endpoint is ``/api/filemanager?opera=delete``; when Baidu asks for
        an interactive check it answers errno 132 and ``_web_call`` raises
        :class:`SecurityVerification`` so the caller can hand the operator the
        verify link instead of a dead failure.
        """
        items = [{"path": _normalize(path)} for path in _as_items(paths) if str(path).strip()]
        if not items:
            raise ValueError("没有要删除的路径")
        return self._filemanager(credential, "delete", items)

    def share_list(self, credential):
        """Own share links with URLs and passwords.

        Native ``/share/record`` (channel=chunlei): one row per share with
        ``shareId``/``shortlink``/``passwd``/``ctime``/``expiredType``.
        ``expiredType`` < 0 means permanent; otherwise ``expiredTime`` is the
        lifetime in seconds (not an epoch), so the day count comes from it.
        """
        session = _web_session(credential)
        shares = []
        seen = 0
        for page in range(1, MAX_SHARE_LIST_PAGES + 1):
            payload = _web_call(
                credential,
                "GET",
                "/share/record",
                params={"channel": "chunlei", "page": str(page), "num": "100", "order": "time", "desc": "1"},
                session=session,
            )
            items = payload.get("list") or payload.get("records") or []
            if not items:
                break
            for link in items:
                url = str(link.get("shortlink") or "")
                share_id = str(link.get("shareId") or link.get("shareid") or "")
                if not share_id:
                    continue
                path = str(link.get("typicalPath") or "")
                expired_type = int(link.get("expiredType") or 0)
                lifetime = int(link.get("expiredTime") or 0)
                # /share/record never returns the extract code, but a share on
                # the pwd channel (channel=4) has one: /share/surlinfoinrecord
                # hands it over when the request carries md5(shareId +
                # "_sharesurlinfo!@#").
                password = str(link.get("passwd") or "")
                if not password and int(link.get("channel") or 0) == 4:
                    password = self._share_password(credential, share_id, session)
                shares.append({
                    "share_url": url,
                    "share_id": share_id,
                    "title": posixpath.basename(path.rstrip("/")) if path.startswith("/") else "",
                    "path": path if path.startswith("/") else "",
                    "password": password,
                    "period_days": max(1, round(lifetime / 86400)) if expired_type >= 0 and lifetime else None,
                    "created_at": _epoch_ms(link.get("ctime")),
                })
            seen += len(items)
            total = payload.get("total")
            if isinstance(total, str) and total.isdigit():
                total = int(total)
            if isinstance(total, int):
                if seen >= total:
                    break
            elif len(items) < 100:
                break
        return shares

    def _share_password(self, credential, share_id, session):
        """Extract code of one share; empty when Baidu does not hand it over."""
        sign = hashlib.md5(f"{share_id}_sharesurlinfo!@#".encode("utf-8")).hexdigest()
        try:
            payload = _web_call(
                credential,
                "GET",
                "/share/surlinfoinrecord",
                params={"channel": "chunlei", "shareid": str(share_id), "sign": sign},
                session=session,
                timeout=15,
            )
        except Exception:  # noqa: BLE001 - a missing code must not break the list
            return ""
        return str(payload.get("pwd") or "")

    def share_cancel(self, credential, share_ids):
        """Cancel (delete) own share links.

        Native ``/share/cancel``: the ids travel in the **body** as
        ``shareid_list`` (a JSON array of strings) and ``bdstoken`` goes in the
        query string -- swapping the two answers errno 2「参数错误」.
        """
        ids = [str(value) for value in _as_items(share_ids) if str(value).strip()]
        if not ids:
            raise ValueError("没有要取消的分享 ID")
        session = _web_session(credential)
        _web_call(
            credential,
            "POST",
            "/share/cancel",
            params={**_WEB_PARAMS, "bdstoken": self._bdstoken(credential, session)},
            data={"shareid_list": json.dumps(ids)},
            session=session,
        )

    def share_create(
        self,
        credential,
        paths,
        period_days=7,
        password=None,
        knowledge=False,
        auto_transfer=False,
        view_limit=0,
    ):
        """Create a share link through the native ``/share/set`` call.

        One path, flags or not: a knowledge share is public and permanent
        (``public=1, period=0``), which is what makes it subscribable. Field
        names mirror the desktop client's create-share payload
        (``is_knowledge``/``auto_transfer``).
        """
        session = _web_session(credential)
        items = _as_items(paths)
        fs_ids = [str(entry.get("remote_key")) for entry in self.meta_own(credential, items) if entry.get("remote_key")]
        if len(fs_ids) != len(items):
            raise RuntimeError("部分路径不存在，已取消创建分享")
        data = {
            "fid_list": json.dumps(fs_ids),
            "channel_list": "[]",
            "is_knowledge": "1" if knowledge else "0",
            "auto_transfer": "1" if auto_transfer else "0",
            "public": "1" if knowledge else "0",
            "period": "0" if knowledge else str(int(period_days)),
            "view_cnt": "0" if knowledge else str(int(view_limit or 0)),
            "shorturl": "1",
            "eflag_disable": "true",
            "schannel": "0",
        }
        # Measured 2026-11-01 on this account: a share with no extract code
        # (schannel=0) is refused with errno 115 "账号异常，禁止分享", while the same
        # call with a code (schannel=4) succeeds -- the account is fine, the
        # password-less channel is not. So a caller that gives no code gets one
        # generated rather than a refusal, and the code comes back in the result
        # for the page to show.
        code = str(password or "").strip()
        if not knowledge:
            if not code:
                code = _generate_share_password()
            data["pwd"] = code
            data["schannel"] = "4"
        params = dict(_WEB_PARAMS)
        token = self._bdstoken(credential, session)
        if token:
            params["bdstoken"] = token
        payload = _web_call(credential, "POST", _SHARE_SET_PATH, params=params, data=data, session=session)
        return {
            "share_url": payload.get("link") or payload.get("url") or "",
            "share_id": str(payload.get("shareid") or payload.get("share_id") or ""),
            "password": "" if knowledge else code,
            "is_knowledge": bool(knowledge),
            "auto_transfer": bool(auto_transfer),
        }

    # -- native subscriptions (web endpoints) ---------------------------
    def share_resolve(self, credential, share_url, pwd=None, session=None):
        """Resolve a share link to its owner and share id.

        ``/share/subscribe`` keys on ``(owner uk, share_id)``, which only the
        share page's own bootstrap knows, so every native-subscription call
        starts here. A share behind an extract code has to be unlocked first
        (``/share/verify``), which is why the caller may pass ``pwd``.
        """
        session = session or _web_session(credential)
        shorturl = shorturl_of(share_url)
        # Baidu's /share/list wants the surl without its leading marker; the
        # raw value is only used as a fallback (see below).
        shorturl = shorturl[1:] if shorturl.startswith("1") else shorturl
        if pwd:
            _web_call(
                credential,
                "POST",
                "/share/verify",
                params={"surl": shorturl, "t": str(int(time.time() * 1000)), **_WEB_PARAMS},
                data={"pwd": str(pwd), "vcode": "", "vcode_str": ""},
                session=session,
            )
        params = dict(_WEB_PARAMS)
        params.update(
            {
                "shorturl": shorturl,
                "root": "1",
                "page": "1",
                "num": "1",
                "order": "time",
                "desc": "1",
                "view_mode": "1",
                "showempty": "0",
            }
        )
        try:
            payload = _web_call(credential, "GET", _SHARE_LIST_PATH, params=params, session=session)
        except RuntimeError:
            # A future surl format may need the leading character kept.
            params["shorturl"] = str(share_url).split("/s/")[-1].split("?")[0]
            payload = _web_call(credential, "GET", _SHARE_LIST_PATH, params=params, session=session)
        uk = payload.get("uk")
        share_id = payload.get("share_id")
        if not uk or not share_id:
            raise RuntimeError("分享信息缺失：无法解析分享者或分享 id")
        return {
            "uk": str(uk),
            "share_id": str(share_id),
            "title": str(payload.get("title") or ""),
            "expired_type": int(payload.get("expired_type") or 0),
        }

    @staticmethod
    def _subscribe_items(resolved, entries):
        by_id = {}
        for entry in entries or []:
            try:
                by_id[int(entry.get("share_id"))] = entry
            except (TypeError, ValueError):
                continue
        items = []
        for info in resolved:
            entry = by_id.get(int(info["share_id"])) or {}
            status = entry.get("status")
            items.append(
                {
                    "share_url": info["share_url"],
                    "uk": info["uk"],
                    "share_id": info["share_id"],
                    "title": info["title"],
                    "status": int(status) if status is not None else -1,
                    "subscribed": int(status or 0) == 0,
                    "subscribed_at": _epoch_ms(entry.get("ctime")),
                    "updated_at": _epoch_ms(entry.get("last_update_time")),
                    "notice_type": entry.get("notice_type"),
                }
            )
        return items

    def _subscribe_request(self, credential, resolved, method, session=None):
        payload = _web_call(
            credential,
            "POST",
            _SHARE_SUBSCRIBE_PATH,
            params={"method": method, "is_from_web": "true"},
            data={
                "list": json.dumps(
                    [{"uk": int(info["uk"]), "share_id": int(info["share_id"])} for info in resolved]
                )
            },
            session=session,
        )
        return (payload.get("data") or {}).get("list") or []

    @staticmethod
    def _share_items(values):
        """Normalise ``[share_url | {share_url, pwd}]`` into dicts."""
        items = []
        for value in _as_items(values):
            if isinstance(value, dict):
                url = str(value.get("share_url") or "")
                if url.strip():
                    items.append({"share_url": url, "pwd": value.get("pwd") or None})
            else:
                items.append({"share_url": str(value), "pwd": None})
        return items

    def _resolve_all(self, credential, items):
        session = _web_session(credential)
        resolved, skipped = [], []
        for item in items:
            try:
                info = self.share_resolve(
                    credential, item["share_url"], item.get("pwd"), session=session
                )
            except Exception as exc:  # noqa: BLE001 - one bad link must not sink the batch
                skipped.append({"share_url": item["share_url"], "reason": str(exc)})
                continue
            resolved.append({"share_url": item["share_url"], **info})
        return resolved, skipped, session

    def native_subscription_status(self, credential, share_urls):
        """Whether this account natively subscribes to each share link.

        ``updated_at`` is Baidu's ``last_update_time``: a cheap "did the sharer
        change anything" signal that costs one batch request, not a tree scan.
        Accepts share URLs or ``{share_url, pwd}`` dicts.
        """
        resolved, skipped, session = self._resolve_all(credential, self._share_items(share_urls))
        entries = (
            self._subscribe_request(credential, resolved, "query", session=session) if resolved else []
        )
        return {"items": self._subscribe_items(resolved, entries), "skipped": skipped}

    def native_subscription_set(self, credential, share_urls, action):
        """Subscribe (``add``) or unsubscribe (``cancel``) native subscriptions."""
        if action not in ("add", "cancel"):
            raise ValueError("action 只能是 add 或 cancel")
        resolved, skipped, session = self._resolve_all(credential, self._share_items(share_urls))
        entries = (
            self._subscribe_request(credential, resolved, action, session=session)
            if resolved
            else []
        )
        return {"items": self._subscribe_items(resolved, entries), "skipped": skipped}

    def native_subscription_list(self, credential, start=0, num=100, cap=500):
        """List every share-link subscription the account holds.

        ``/share/subscribe?method=list`` returns both the identity we need to
        build a hub subscription (``share_link_info.short_url`` / owner ``uk`` /
        ``share_id``) and Baidu's own change signal (``has_update``,
        ``last_update_time``). It pages by ``start``/``num`` and reports how many
        are left in ``next_page``.
        """
        items, offset, seen = [], max(0, int(start or 0)), set()
        by_link = {}
        num = max(1, min(int(num or 100), 200))
        while offset not in seen and len(items) < cap:
            seen.add(offset)
            payload = _web_call(
                credential,
                "POST",
                _SHARE_SUBSCRIBE_PATH,
                params={"method": "list", "is_from_web": "true"},
                data={"start": str(offset), "num": str(num)},
            )
            data = payload.get("data") or {}
            batch = data.get("list") or []
            for entry in batch:
                mapped = self._native_entry(entry)
                if not mapped:
                    continue
                # Baidu emits one record per subscription event, so the same
                # link can appear several times; treat it as one subscription
                # and remember how many times it showed up.
                key = mapped["surl"] or mapped["share_url"]
                known = by_link.get(key)
                if known is None:
                    mapped["duplicates"] = 1
                    by_link[key] = mapped
                    items.append(mapped)
                    continue
                known["duplicates"] += 1
                known["has_update"] = known["has_update"] or mapped["has_update"]
                known["auto_transfer"] = known["auto_transfer"] or mapped["auto_transfer"]
                if (mapped["updated_at"] or 0) > (known["updated_at"] or 0):
                    known["updated_at"] = mapped["updated_at"]
                if (mapped["subscribed_at"] or 0) > (known["subscribed_at"] or 0):
                    known["subscribed_at"] = mapped["subscribed_at"]
                if not known["pwd"] and mapped["pwd"]:
                    known["pwd"] = mapped["pwd"]
            if not batch:
                break
            next_page = data.get("next_page")
            if isinstance(next_page, int) and next_page > offset:
                offset = next_page
            elif len(batch) >= num:
                offset += len(batch)
            else:
                break
        # ``count`` in the payload is the size of that page, not the account
        # total, so report what we actually collected.
        return {"items": items, "total": len(items)}

    @staticmethod
    def _native_entry(entry):
        """Flatten one ``method=list`` record into the hub's share shape."""
        link = entry.get("share_link_info") or {}
        surl = str(link.get("short_url") or "")
        url = str(link.get("short_link") or "")
        if not url and surl:
            url = f"{_WEB_BASE}/s/{surl}"
        if not url:
            return None
        # The extract code is only echoed inside the copy-paste command.
        pwd = ""
        command = str(link.get("sharelink_command") or "")
        match = re.search(r"提取码\s*[:：]\s*([A-Za-z0-9]{4})", command)
        if match:
            pwd = match.group(1)
        elif "pwd=" in url:
            pwd = url.split("pwd=", 1)[1].split("&", 1)[0]
        title = str(link.get("typical_path") or "").rstrip("/")
        if title and "/" in title:
            title = title.rsplit("/", 1)[1]
        if not title:
            for item in link.get("share_file_list") or []:
                name = str(item.get("PathName") or "").rstrip("/")
                if name:
                    title = name.rsplit("/", 1)[-1]
                    break
        return {
            "share_url": url,
            "uk": str(link.get("uk") or ""),
            "share_id": str(entry.get("share_id") or link.get("share_id") or ""),
            "surl": surl,
            "title": title,
            "pwd": pwd,
            "status": int(entry.get("status") or 0),
            "status_tips": str(link.get("status_tips") or ""),
            "expired_type": link.get("expired_type"),
            "auto_transfer": bool(entry.get("auto_transfer")),
            "has_update": bool(entry.get("has_update")),
            "updated_at": _epoch_ms(entry.get("last_update_time")),
            "subscribed_at": _epoch_ms(entry.get("ctime")),
        }

    def _share_transfer(self, credential, identity, remote_dir, fs_ids, session, pwd=None, share_url="", token=None):
        """Copy files out of a share into ``remote_dir`` (server-side).

        A share behind an extract code answers 200025 (提取码输入错误) unless
        the request carries
        the pwd (or the verify cookie), and that helper sends neither.
        """
        params = dict(_WEB_PARAMS)
        params.update(
            {
                "shareid": str(identity["share_id"]),
                "from": str(identity["uk"]),
                "bdstoken": token or self._bdstoken(credential, session),
            }
        )
        if pwd:
            params["pwd"] = str(pwd)
        headers = {"X-Requested-With": "XMLHttpRequest", "Origin": _WEB_BASE}
        if share_url:
            headers["Referer"] = str(share_url)
        payload = _web_call(
            credential,
            "POST",
            "/share/transfer",
            params=params,
            data={"fsidlist": json.dumps([int(key) for key in fs_ids]), "path": remote_dir},
            session=session,
            headers=headers,
        )
        for info in payload.get("info") or []:
            if info.get("errno"):
                raise RuntimeError(f"error_code: {info['errno']}, message: {info.get('msg') or ''}")
        return payload

    # ---- 查询类：搜索 / 目录大小 / 文件详情 / 会员 / 回收站 / 版本 ----
    # 全部来自桌面端与 web bundle 里的真实端点（2026-10-31 逆向，见 vault 笔记）：
    #   /api/search  /api/dirsize  /api/filemetas  /api/account/getprivilege
    #   /api/recycle/{list,restore,delete,clear}  /api/revision/{list,revert}

    def search(self, credential, keyword, directory="/", recursion=1, page=1, num=100, order="time", desc=1):
        """按文件名/关键词在网盘里搜索（``/api/search``）。"""
        keyword = str(keyword or "").strip()
        if not keyword:
            raise ValueError("搜索关键词不能为空")
        params = dict(_WEB_PARAMS)
        params.update({
            "clienttype": "0",
            "dir": _normalize(directory),
            "key": keyword,
            "recursion": "1" if recursion else "0",
            "order": order,
            "desc": "1" if desc else "0",
            "page": str(max(1, int(page))),
            "num": str(max(1, min(int(num or 100), 1000))),
        })
        data = _web_call(credential, "GET", "/api/search", params=params)
        entries = [self._query_entry(item) for item in (data.get("list") or [])]
        return {"entries": entries, "total": int(data.get("total") or len(entries))}

    def exists_anywhere(self, credential, items, workers=4):
        """全盘看「这份内容是不是已经有了」——用搜索，不扫盘。

        实测（2026-11-01，本账号）``/api/search`` 的真实语义：
        - **关键词是分词的模糊匹配**，不是精确匹配：搜 ``IMG_8970.JPG`` 会连
          ``IMG_8927.JPG`` 一起回来，加引号也不精确；
        - **``page`` / ``num`` 都不生效**，只返回一个窗口，**上限 500 条**；
        - 结果里带 ``md5`` / ``size`` / ``is_dir``，所以能自己做精确比对；
        - 名字和目录名都会命中，大小写不敏感，单个汉字也能搜。

        因此这里只把搜索当「候选发现器」：拿回窗口后按**同名 + 同大小**（有 md5 时
        再比对 md5）筛出真正命中的那几条。窗口被打满（total>=500）且没命中时，答案
        是**不知道**而不是「没有」——调用方必须区别对待，否则会漏存。

        返回 ``{"found": {name: path}, "unknown": [name, ...]}``。
        """
        wanted = []
        seen = set()
        for item in items or []:
            name = str(item.get("name") or "").strip()
            if not name or name in seen:
                continue
            seen.add(name)
            wanted.append({"name": name, "size": int(item.get("size") or 0), "md5": str(item.get("md5") or "").lower()})
        found = {}
        unknown = []
        if not wanted:
            return {"found": found, "unknown": unknown}

        WINDOW = 500

        def one(target):
            try:
                result = self.search(credential, target["name"])
            except RuntimeError:
                # 搜不动就别下结论：当作「不知道」，不能当成「没有」。
                return target, None, True
            entries = result.get("entries") or []
            total = int(result.get("total") or len(entries))
            for entry in entries:
                if entry.get("is_dir"):
                    continue
                if str(entry.get("name") or "") != target["name"]:
                    continue
                if target["size"] and int(entry.get("size") or 0) != target["size"]:
                    continue
                if target["md5"] and entry.get("md5") and str(entry["md5"]).lower() != target["md5"]:
                    continue
                return target, entry.get("path"), False
            return target, None, total >= WINDOW or len(entries) >= WINDOW

        with ThreadPoolExecutor(max_workers=max(1, min(int(workers or 4), 8))) as pool:
            for target, path, capped in pool.map(one, wanted):
                if path:
                    found[target["name"]] = path
                elif capped:
                    unknown.append(target["name"])
        return {"found": found, "unknown": unknown}

    def file_info(self, credential, fs_ids):
        """条目的完整元数据，含 dlink（``/api/filemetas``）。"""
        ids = [int(key) for key in _as_items(fs_ids) if str(key).strip()]
        if not ids:
            raise ValueError("fs_ids 不能为空")
        params = dict(_WEB_PARAMS)
        params.update({"fsids": json.dumps(ids), "dlink": "1", "thumb": "1", "extra": "1"})
        data = _web_call(credential, "GET", "/api/filemetas", params=params)
        return {"entries": [self._query_entry(item, full=True) for item in (data.get("info") or [])]}

    def recycle_list(self, credential, page=1, num=100, order="time", desc=1):
        """回收站列表（``/api/recycle/list``）。"""
        params = dict(_WEB_PARAMS)
        params.update({
            "page": str(max(1, int(page))),
            "num": str(max(1, min(int(num or 100), 1000))),
            "order": order,
            "desc": "1" if desc else "0",
        })
        data = _web_call(credential, "GET", "/api/recycle/list", params=params)
        entries = []
        for item in data.get("list") or []:
            entry = self._query_entry(item)
            # 回收站里的 mtime 就是「删除时间」（实测：三条刚删的条目 mtime 全等于
            # 删除那一刻）。页面按 deleted_at 渲染「删除于」，以前只给 mtime，所以整列是「—」。
            entry["deleted_at"] = entry.get("mtime")
            entries.append(entry)
        return {"entries": entries, "total": int(data.get("total") or len(entries))}

    def recycle_restore(self, credential, fs_ids):
        """把条目从回收站还原（``/api/recycle/restore``）。

        与 delete 同为 POST + ``fidlist`` + ``async=1``；``bdstoken`` 放 query。
        """
        ids = [int(key) for key in _as_items(fs_ids) if str(key).strip()]
        if not ids:
            raise ValueError("fs_ids 不能为空")
        session = _web_session(credential)
        token = self._bdstoken(credential, session)
        params = dict(_WEB_PARAMS)
        params.update({"bdstoken": token, "async": "1"})
        _web_call(
            credential, "POST", "/api/recycle/restore", params=params,
            data={"fidlist": json.dumps(ids), "async": "1"}, session=session,
        )
        return {}

    def recycle_delete(self, credential, fs_ids):
        """从回收站彻底删除（``/api/recycle/delete``）。

        桌面端走的是 **POST**：``?channel=chunlei&async=1&bdstoken=<token>``，
        要删的条目放在 body 的 ``fidlist``（JSON 数组）+ ``async=1``；实测
        GET+fidlist 回 -6，POST+fsidlist 回 2，POST+fidlist 且**不带 async** 回 -9。
        """
        ids = [int(key) for key in _as_items(fs_ids) if str(key).strip()]
        if not ids:
            raise ValueError("fs_ids 不能为空")
        session = _web_session(credential)
        token = self._bdstoken(credential, session)
        params = dict(_WEB_PARAMS)
        params.update({"async": "1", "bdstoken": token})
        _web_call(
            credential, "POST", "/api/recycle/delete", params=params,
            data={"fidlist": json.dumps(ids), "async": "1"}, session=session,
        )
        return {}

    def recycle_clear(self, credential):
        """清空回收站（``/api/recycle/clear?async=1``；服务端异步执行）。"""
        params = dict(_WEB_PARAMS)
        params["async"] = "1"
        _web_call(credential, "GET", "/api/recycle/clear", params=params)
        return {}

    def revision_list(self, credential, path, fs_id, page=1, num=20):
        """单文件的版本历史（``/api/revision/list``）。"""
        params = dict(_WEB_PARAMS)
        params.update({
            "fsid": str(int(fs_id)),
            "path": _normalize(path),
            "type": "0",
            "page": str(max(1, int(page))),
            "num": str(max(1, min(int(num or 20), 100))),
        })
        data = _web_call(credential, "GET", "/api/revision/list", params=params)
        entries = data.get("list") or []
        return {"entries": entries, "total": int(data.get("total") or len(entries))}

    def revision_revert(self, credential, fs_id, revision, path):
        """回滚到某个历史版本（``/api/revision/revert``；覆盖式，不可逆）。"""
        params = dict(_WEB_PARAMS)
        params.update({"fsid": str(int(fs_id)), "revision": str(int(revision)), "path": _normalize(path)})
        _web_call(credential, "GET", "/api/revision/revert", params=params)
        return {}

    def share_auto_transfer(self, credential, share_url, enabled):
        """Toggle「允许对方订阅并自动转存」on one share; the sharer must own it."""
        info = self.share_resolve(credential, share_url)
        payload = _web_call(
            credential,
            "GET",
            _TRANSFER_SWITCH_PATH,
            params={
                "share_id": info["share_id"],
                "share_uk": info["uk"],
                "auto_transfer": "1" if enabled else "0",
                **_WEB_PARAMS,
            },
        )
        data = payload.get("data") or {}
        return {"auto_transfer": bool(int(data.get("auto_transfer") or 0))}

    def _query_entry(self, item, full=False):
        """条目映射复用 `_entry`；`full` 时补上只能从 /api/filemetas 拿到的字段。"""
        entry = self._entry(item)
        if full:
            entry["dlink"] = _field(item, "dlink")
            entry["thumbs"] = _field(item, "thumbs") or {}
            entry["server_ctime"] = _epoch_ms(_field(item, "server_ctime"))
        return entry

    @staticmethod
    def _entry(entry):
        path = _normalize(_field(entry, "path", ""))
        # The raw /api/list payload uses isdir/server_mtime/server_filename;
        # PcsFile objects use is_dir/mtime.
        name = _field(entry, "server_filename") or posixpath.basename(path.rstrip("/"))
        mtime = _epoch_ms(_field(entry, "mtime", _field(entry, "server_mtime")))
        return {
            "remote_key": remote_key(entry),
            "path": path,
            "name": name,
            "size": int(_field(entry, "size", 0) or 0),
            "is_dir": bool(_field(entry, "is_dir", _field(entry, "isdir", False))),
            "md5": _field(entry, "md5"),
            "mtime": mtime,
            "updated_at": mtime,
        }
