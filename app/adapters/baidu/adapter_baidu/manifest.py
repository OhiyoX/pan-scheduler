"""Provider manifest advertised by the Baidu adapter (``GET /v1/manifest``).

The core, the web UI and MCP treat this list as the only capability gate: an
endpoint that is not declared here must never be called.

``own.remove`` is declared but may fail with ``SECURITY_VERIFICATION``: Baidu
answers ``/api/filemanager?opera=delete`` with errno 132 plus an authwidget
(an SMS check on the account holder's phone). The adapter reports the widget's
``verify_url`` so the caller can ask the operator to complete it once and retry.

``own.recycle`` and ``own.revision`` arrived on 2026-10-31 after reverse
engineering the desktop client: list/restore/delete/clear and
list/revert are the real endpoints (``/api/recycle/*``, ``/api/revision/*``).
Both can still answer errno 132 (interactive check) -- the adapter surfaces
that as ``SECURITY_VERIFICATION`` rather than pretending it worked.
"""

MANIFEST = {
    "provider": "baidu",
    "display_name": "百度网盘",
    "version": "1",
    "auth_modes": ["cookie"],
    "capabilities": [
        "account.check", "account.quota", "account.qr", "share.probe", "share.transfer",
        "share.subscribe", "share.auto_transfer",
        "own.list", "own.meta", "own.mkdir", "own.rename", "own.copy",
        "own.remove", "own.share", "own.upload", "own.download",
        "own.search", "own.info", "own.recycle", "own.revision",
    ],
}

#: Membership view used by the HTTP layer to reject undeclared endpoints.
CAPABILITIES = frozenset(MANIFEST["capabilities"])
