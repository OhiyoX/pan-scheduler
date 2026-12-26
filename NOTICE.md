# NOTICE

Pan Scheduler is an independent, unofficial project. It is **not affiliated with, endorsed by, or sponsored by** Baidu, Quark, or any other cloud-storage provider.

## Provider interfaces

The `baidu` and `quark` adapters talk to each provider's own web endpoints using cookies supplied by the account owner, not to an official open-platform API. Those endpoints are undocumented and may change, rate-limit or stop working at any time. Use the project only with accounts you own and in accordance with the providers' terms of service. Do not use it to bypass access controls, paid quotas or security checks.

Baidu Netdisk (百度网盘), Quark Drive (夸克网盘) and other marks belong to their respective owners and are used only to describe compatibility.

## Third-party software

- Node.js dependencies in `app/core/package.json` (including `@modelcontextprotocol/sdk` and `zod`) are distributed under their own licenses in `node_modules`.
- Python dependencies listed in `app/webdav/requirements.txt` (WsgiDAV, cheroot, requests) and `requests` in the Baidu adapter image are distributed under their own licenses.
- GSAP is vendored in `app/core/src/web/assets/gsap.min.js` under the GreenSock Standard License; see `docs/third-party-assets.md`.
- The project's own source code is licensed under **AGPL-3.0** (see `LICENSE`).

## Data and demo assets

- The repository contains no real accounts, cookies, API tokens, private keys or production configuration. `.env.example` contains placeholders only.
- Demo screenshots under `docs/media/` were captured from a local demo fixture with synthetic accounts, subscriptions, paths and records. They do not depict real user data.
- Credentials and provider cookies are sensitive. Review `docs/UI_DESIGN_SYSTEM.md`, `docs/api-http.md`, `docs/api-mcp.md` and `docs/webdav.md`, and self-host behind HTTPS with strong secrets.
