"""Provider manifest advertised by the Quark adapter (``GET /v1/manifest``).

The core, the web UI and MCP treat this list as the only capability gate: an
endpoint that is not declared here must never be called.

``share.auto_transfer`` is deliberately absent: Quark has no "auto transfer new
files" endpoint, only the read flag ``share/update_list`` reports.
"""

MANIFEST = {
    "provider": "quark",
    "display_name": "夸克网盘",
    "version": "1",
    "auth_modes": ["cookie"],
    "capabilities": [
        "account.check", "account.quota", "share.probe", "share.transfer",
        "share.subscribe", "own.list", "own.meta", "own.mkdir", "own.rename",
        "own.copy", "own.remove", "own.share", "own.upload", "own.download",
        "own.search", "own.info", "own.recycle", "own.revision",
    ],
}

#: Membership view used by the HTTP layer to reject undeclared endpoints.
CAPABILITIES = frozenset(MANIFEST["capabilities"])
