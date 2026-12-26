# Pan Scheduler · 网盘调度器

**Monitor Baidu / Quark share links → incremental transfer → cross-cloud relay → NAS downloads — with a WebDAV gateway and an MCP server for AI agents built in.**

**把百度 / 夸克分享链接变成自己的自动化流水线：订阅监控 → 增量转存 → 跨盘中转 → NAS 下载，并自带 WebDAV 网关与面向 AI Agent 的 MCP 接口。**

[简体中文](#简体中文) · [Demo](#demo) · [Why Pan Scheduler](#why-pan-scheduler) · [Quick start](#quick-start) · [MCP & agents](#mcp--ai-agents) · [WebDAV](#webdav-gateway) · [Docs](#documentation)

Self-hosted, single-tenant-friendly, runs on a NAS, VPS or home server. Unofficial project: not affiliated with Baidu or Quark. See [NOTICE.md](NOTICE.md).

## Demo

Screenshots are captured from Pan Scheduler v2.13.5 (base `bac0a50`) on a synthetic demo fixture. No real accounts or personal data are shown.

<p align="center"><img src="docs/media/overview.webp" width="900" alt="Pan Scheduler overview: account, subscription, download and relay stats, recent runs and provider health"></p>

<table>
  <tr>
    <td align="center" width="50%"><img src="docs/media/subscriptions.webp" width="430" alt="Subscriptions page with tags, native or relay transfer modes, cron schedule and status"><br><sub><b>Subscriptions &amp; schedules</b> · tags, native/relay mode, cron, status and last check</sub></td>
    <td align="center" width="50%"><img src="docs/media/relays.webp" width="430" alt="Relay queue with downloading, uploading, failed and uploaded stages plus progress bars"><br><sub><b>Cross-cloud relay queue</b> · download → upload → cleanup, with per-stage progress</sub></td>
  </tr>
  <tr>
    <td align="center" width="50%"><img src="docs/media/downloads.webp" width="430" alt="Download queue with queued, done, failed and downloading states"><br><sub><b>NAS download queue</b> · queue, live speed, retries and local paths</sub></td>
    <td align="center" width="50%"><img src="docs/media/oauth-permissions.webp" width="430" alt="OAuth client drawer showing tool allow-list, time window and active tokens"><br><sub><b>MCP access control</b> · per-client tools, time window and token management</sub></td>
  </tr>
  <tr>
    <td align="center" width="50%"><img src="docs/media/files.webp" width="430" alt="Cloud file browser with directory list, size and modified time"><br><sub><b>Cloud file manager</b> · files, shares, recycle bin, search and upload</sub></td>
    <td align="center" width="50%"><img src="docs/media/mobile.webp" width="250" alt="Mobile overview with stat cards, recent runs and the bottom navigation bar"><br><sub><b>Responsive by design</b> · mobile cards, bottom sheet and 44px touch targets</sub></td>
  </tr>
</table>

## Why Pan Scheduler?

| | |
| --- | --- |
| **One pipeline from share link to NAS** | Subscribe to a Baidu or Quark share link, poll it on a cron schedule, transfer only new items, then relay or download them to a local folder. No more manual “save → download” loops. |
| **Two clouds, three transfer modes** | Same-account **native** transfer; cross-account or cross-provider **relay** through a staging folder on your drive; **auto** chooses the right mode. Source files can be kept or cleaned up. |
| **Accounts that look after themselves** | Cookie submissions are verified with the provider before saving; Baidu adds QR login and QR re-login. Each account shows quota and health; a 6-hour checker refreshes them automatically and flags expired sessions. |
| **Bounded, restart-safe queues** | New downloads pause below 10 GiB free and relays below 20 GiB (active transfers continue), then resume on later ticks. Failures retry with backoff up to three times, terminal errors stop, and interrupted downloads/relays recover from SQLite after a restart. |
| **Small footprint, few moving parts** | Four containers, Node.js core with two runtime dependencies, Python adapters and SQLite only — no external database, cache, queue or frontend build step. Source is mounted read-only; code updates restart the app container. |
| **Directory advice without crawls** | Save-directory suggestions and native-import recommendations are ranked locally from paths the install already knows: subscription destinations, saved/staged item paths and download destinations. The directory picker adds a 10-minute cache, background refresh, instant in-folder filtering and submit-time revalidation — no drive crawl, no silent truncation. |
| **MCP built for AI agents** | **71 MCP tools** cover accounts, subscriptions, files, shares, recycle bin, runs, queues and wake events. OAuth 2.1 (PKCE, dynamic registration, rotating refresh tokens) plus static Bearer tokens. |
| **Granular, layered permissions** | Restrict users, OAuth clients and tokens by scope, tool allow-list, argument constraints, time window and account isolation. Every MCP call is audited; destructive tools require exact confirmation. |
| **WebDAV for real media players** | Mount one cloud account, a root path, or **all accounts** as `/dav/<用户名>/` for Infuse, rclone, Finder or Windows. Read-only credentials, encrypted credentials, HTTPS enforcement and audit trails. |
| **Operational web UI** | Server-rendered, zero frontend build step, dark and light themes, desktop and mobile layouts, drag-to-dismiss bottom sheets, accessible focus rings and reduced-motion support. |
| **Automation that wakes your agents** | When new items are saved or downloaded, event tasks can call an Intercom / Hermes / generic HTTP target with a message template and optional skill name. |
| **Security is not an add-on** | Credentials are encrypted with AES-GCM derived from `APP_SECRET`; TOTP + recovery codes, session revocation, CSRF protection, hashed tokens, tamper-evident audit chain and an admin recovery CLI are included. |

## What can you do with it?

- **Follow a creator's share folder automatically.** Create a subscription with a cron expression and filters; every run discovers new files, skips what is already known, and transfers only the delta.
- **Move files from Baidu to Quark (or back).** Let the relay worker download to a temporary NAS folder, upload to the target drive, and optionally remove the source copy.
- **Use a browser and a NAS as one library.** The WebDAV gateway lets Infuse / rclone / Finder browse and copy cloud files without copying everything locally first.
- **Give an AI agent controlled access to your cloud drives.** Connect an MCP client through OAuth, allow only `list_files` / `search_drive` for a given account and working hours, and watch every call in the audit log.
- **Get notified when new media arrives.** A wake task can notify an automation endpoint after a batch is saved or downloaded, with a summary of new items and paths.
- **Manage your cloud like a filesystem.** Browse, search, upload, download, create shares, restore or purge recycle bin entries, and revert file revisions where the provider supports it.

## Architecture

```text
  Baidu Netdisk / Quark Drive  (web sessions, cookie auth)
                 ▲
                 │  HTTP / cookies (per request, never persisted by adapters)
        ┌────────┴─────────┐
        │ baidu-adapter    │  stateless Python container, capability manifest (/v1/*)
        │ quark-adapter    │  stateless Python container, capability manifest (/v1/*)
        └────────┬─────────┘
                 │ internal HTTP + capability gate
  ┌──────────────┴─────────────────────────────────────────────┐
  │ Core — Node.js 24, node:http + node:sqlite                 │
  │ subscriptions / cron / runner / relay worker / downloads   │
  │ SSR web UI / REST API / MCP server / OAuth 2.1 provider    │
  │ users / TOTP / audit chain / wake tasks                    │
  └──────────────┬──────────────────────────┬──────────────────┘
                 │ /internal/dav            │ /mcp (Bearer / OAuth)
      ┌──────────┴─────────┐        ┌───────┴──────────────┐
      │ WebDAV gateway     │        │ AI agents / clients  │
      │ WsgiDAV + spool    │        │ Claude, Cursor, ...  │
      └──────────┬─────────┘        └──────────────────────┘
                 │
     Infuse / rclone / Finder / Windows
```

Four Docker services: `app` (core), `webdav`, `baidu-adapter`, `quark-adapter`. Docker images contain dependencies only; source code is mounted read-only, so a code update only needs a container restart.

- **Core**: Node.js 24 ESM, `node:http` and `node:sqlite`; the only runtime dependencies are the MCP SDK and zod. Core never talks to provider APIs directly.
- **Adapters**: one per provider, stateless, with a manifest of capabilities. `baidu` is a self-implemented Python client (`requests` only); `quark` uses only the Python standard library. Both talk to provider web endpoints directly, without third-party cloud-drive client libraries.
- **Capability gate**: every adapter declares capabilities (`own.list`, `share.transfer`, `own.recycle`, …); core, web UI and MCP only call endpoints the manifest allows.
- **Storage**: SQLite in a data volume; downloads in a bind-mounted downloads volume; WebDAV staging in `.webdav` and spool under `/data/tmp`.

## Feature tour

### Subscriptions & incremental transfer

- Cron scheduling (`0 3 * * *`, `*/30 * * * *`, …), pause/enable, manual run and read-only preview.
- **Native** transfer when source and target are the same provider + account; **relay** otherwise via a staging directory; **auto** chooses per subscription.
- Share filters: include/exclude directories, include/exclude name patterns, transfer/download scopes, with a dry-run preview against already discovered items.
- Tags for filtering and wake scopes; dedupe by name/size and optional MD5; per-item transfer/download actions.
- **Native subscription support** where a provider exposes it: pick from your source account's existing share list to prefill link and passcode, list/add/cancel native subscriptions, and import them into Pan Scheduler; web import flags already-imported rows and lets you set a save directory per row, while MCP `import_native_subscriptions` defaults to a dry-run plan with skip reasons; operations are capability-gated.
- **No-crawl save-directory suggestions**: the known-directory index is built from subscription `target_dir` / `source_save_dir`, parent folders of saved or staged items, and parent folders of download destinations. Suggestions rank locally with NFKC/case/punctuation folding, exact-folder-name preference, coverage bonus and shallower-folder tie-breaks; the admin form and MCP `suggest_save_dirs` use the same ordering, while MCP/import callers respect account isolation. Native import can fill per-row recommendations with one click.
- **Directory picker**: cached per `(provider, account, path)` for 10 minutes in SQLite, opens from cache and refreshes in the background; the in-folder search filters loaded subdirectories without another adapter call; subscription submit re-lists the parent with `refresh=1` to catch deleted folders. Listings page through at most 10 × 100 subdirectories and return `LIST_TOO_LARGE` instead of caching a truncated listing.
- Placement suggestions (`suggest_placement` / UI) rank destination directories using explainable signals — the machine proposes, a human or agent accepts. Nothing moves until applied.
- Per-run detail pages list every discovered item and its outcome, saved path or error.
- Details: **[docs/SEARCH_AND_DIRECTORIES.md](docs/SEARCH_AND_DIRECTORIES.md)**.

### Downloads, relays & search

- Download queue with queued/running/done/failed states, byte progress, measured speed, local path, retry and cancel. Transient failures retry up to three times with exponential backoff (30 s base, capped at 1 h); terminal errors stop immediately.
- Relay queue with queued → downloading → uploading → uploaded/failed stages and progress; upload retries reuse downloaded staging instead of downloading again; optionally removes source copies after upload (`keep_source_copy` / transfer mode).
- **Predictable local layout**: relayed subscription downloads land under `<DOWNLOAD_ROOT>/<download_subdir or subscription name>/<path inside target_dir>`; native and manual downloads mirror the remote path under `DOWNLOAD_ROOT`, always confined inside it.
- **Search index built from real queries, not a crawl**: Baidu's `/api/search` is a fuzzy single window of about 500 rows; Quark's `/file/search` accepts paging, but the adapter caps one call at 100 rows and web search/sweeps make one call per keyword. Either way, the local `drive_index` / `drive_queries` tables store the union of queries asked, hit metadata, coverage, truncation flags and failures (a failed query is never saved as zero results). Hits are annotated against recorded content in this order: MD5 → saved path → name + size; folders that contain recorded files say so. Results paginate at 50 per page, and a filled ~500-row window is labelled incomplete (for Quark, compare `total` with returned rows).
- **Bounded sweeps**: every 6 hours by default (`INDEX_SWEEP_HOURS`), using up to 24 keywords from subscription names and `target_dir` leaf names; one-character strings and generic container names such as `我的转存` / `下载` are skipped, and the sweeper picks the first healthy account whose provider declares `own.search` (both Baidu and Quark do). A sweep can also be run from `/search` or MCP `sweep_search_index`. The search index is not a full-drive crawl, and the sweep plan does not currently add `source_save_dir` or `download_subdir` keywords.
- Directory-traversal search (`search_files`) remains available when exact filename search is needed; cloud search is approximate or capped per call.
- **Disk headroom and restart recovery**: new downloads pause below 10 GiB free and new relays below 20 GiB (active transfers continue) and resume on later ticks; startup requeues interrupted downloads/relays from SQLite, marks interrupted runs partial and sweeps stale staging.
- File manager: browse, mkdir, rename, copy, remove (to recycle bin where supported), upload, shares, recycle bin, revision history and rollback.
- **Out-of-band notifications**: optional `NOTIFY_WEBHOOK_URL` receives redacted JSON events (5-second timeout, best-effort, failures logged) for `run_summary` / `run_failed`, `download_failed`, `relay_failed`, relay cleanup errors/skips, `disk_low` and `account_auth_error`; send it only to an endpoint you control.

### MCP & AI agents

- Endpoint: `POST /mcp` (Streamable HTTP), authenticated with a Bearer token.
- **71 tools** cover providers/accounts, subscriptions and placement, runs, downloads, relays, files, shares, recycle bin, revisions, search, uploads, event tasks and wakers. Token and user administration stays in the web UI / HTTP API.
- **Static tokens** (`bp_…`): stored as SHA-256 only, roles `agent` / `admin`.
- **OAuth 2.1 provider**: authorization code + PKCE S256, dynamic client registration, consent page, scopes `mcp.read` / `mcp.write`, 1-hour access tokens, 30-day rotating refresh tokens. Metadata is published under `/.well-known/oauth-*`.
- **Layered authorization**: each layer narrows the previous one (AND): user scope + tool policy + time window + account visibility; OAuth client and token layers can narrow further.
  - tool policy: `null` (unrestricted), a list of allowed tool names, or `{ tool, args }` rules constraining arguments;
  - time window: weekdays, time ranges (including overnight), timezone and absolute `from`/`until`;
  - account isolation: users and tokens can be limited to specific `accounts.id` values;
  - every call is re-checked against live database state; malformed policy fails closed.
- Destructive or costly tools require `confirm: true` or an exact value such as comma-joined paths/ids; credentials never appear in tool results.
- Admin-only tools are hidden from non-admin `tools/list`; every call (including denials) writes an audit row.

### Event tasks & wake targets

- **Wake tasks** define a shared scope (subscription IDs and/or tag groups), triggers (`on_saved`, `on_downloaded`), a minimum item threshold, optional skill and message template.
- **Wake targets** choose `intercom`, `hermes` or generic HTTP, can inherit from a task or override fields, and record deliveries with HTTP status, duration and error. Delivery retries up to three times with 1 s / 5 s / 30 s backoff; final outcome and duration are stored.
- Can be test-sent from `/wake` or MCP `test_waker`; useful for chaining Pan Scheduler into an agent workflow: “after a batch is downloaded, call my agent endpoint / Intercom target with a summary.”

### WebDAV gateway

Mount cloud accounts as a standard WebDAV share for media players and sync tools — without duplicating the whole drive locally.

- Create credentials in **`/webdav`** with a username, password, optional **read-only** switch, account + **根路径**, or choose **所有网盘** to expose every account under one virtual root (each account as a folder; cross-account MOVE/COPY is refused).
- Endpoint: `https://<your-host>/dav/<用户名>/`, HTTP Basic Auth. Passwords are 32 random bytes, stored as a scrypt hash for the gateway and an AES-GCM encrypted copy for the “查看密码” action; the derived `users.json` contains no plaintext or decryptable password. Credentials can be rotated in place, and repeated bad Basic Auth passwords are throttled (`429` with `Retry-After`).
- **HTTPS is enforced**: plain HTTP is refused with `403`; the only exception is explicit LAN debugging with `WEBDAV_ALLOW_HTTP=1`. Nginx example configs redirect HTTP → HTTPS and proxy `/dav/` with long timeouts.
- `PROPFIND` accepts only `Depth: 0` or `1` (missing/`infinity` returns `403` with `propfind-finite-depth`); `COPY`/`MOVE` may return `204` as WsgiDAV 4.4 does.
- Uploads spool under `/data/tmp/webdav`; downloads stage under `/downloads/.webdav` and are cleaned up by a timer. `GET` is not streamed yet — the first byte waits for the adapter download to finish.
- Provider limits surface honestly: Baidu delete is declared with `own.remove` and moves to **回收站**, but may trigger an SMS **人工安全校验** (`SECURITY_VERIFICATION`); the interactive verification link is only available in the admin file page, not in a WebDAV response. Use the **回收站** / revision pages to restore or purge where the provider supports it.
- Smoke test: `app/core/scripts/webdav-smoke.mjs`; full details, client examples and provider limits: **[docs/webdav.md](docs/webdav.md)**.

### Security & operations

- **Secrets at rest**: provider cookies, share passcodes, TOTP secrets and WebDAV password copies are encrypted with keys derived from `APP_SECRET`; tokens are stored as hashes only; credentials are never returned by APIs or logged.
- **Account health**: Cookie create/replace is verified with the provider before saving (web and MCP); Baidu supports QR login and re-login. `/accounts` shows used/total quota and last check; a background checker re-checks each enabled account every 6 hours (disabled accounts skipped), refreshes quota/status and emits one `account_auth_error` on expiry; a run that hits auth expiry parks that account's subscriptions.
- **Sign-in**: session cookies (`HttpOnly`), CSRF tokens on every write, login rate limiting, optional TOTP with 10 one-time recovery codes (hashed).
- **Users & sessions**: create users with scope ceiling, allowed accounts, tool policy and time window; revoke sessions or OAuth token families.
- **Audit**: every write and MCP call is recorded; the audit log is hash-chained and verifiable from the UI/CLI; retention pruning writes an anchor row so verification can continue.
- **Upload guardrails**: browser uploads stream to a temp spool up to `UPLOAD_MAX_BYTES` (2 GiB default) behind CSRF and provider capability checks; MCP `upload_local` only reads regular files under `UPLOAD_ROOTS`; handles stay bound to their provider/account, and stale temp files are swept.
- **Recovery**: offline CLI `app/core/scripts/admin-recovery.mjs` resets the admin password or TOTP from stdin without touching business tables; `--verify-audit` checks the chain.
- **Deployment identity**: `/version` and `/settings` report version, full commit, build time, deploy time and content hashes of static assets; hashed asset URLs are immutable.
- **UI design system**: 4px grid, compact 13/14/16/20 typography, light/dark Clean Slate tokens, accessible focus handling, mobile bottom navigation and draggable bottom sheets; see [docs/UI_DESIGN_SYSTEM.md](docs/UI_DESIGN_SYSTEM.md).

### Browser extension

`browser-extension/` is a Chrome/Edge Manifest V3 helper: read only the required Baidu/Quark cookies from your logged-in browser, copy them or fill the `/accounts` form (it never submits automatically), no external server involved. Load it via “Load unpacked”; details in [browser-extension/README.md](browser-extension/README.md).

## Quick start

### Requirements

- Docker with Compose, and a host directory for downloads.
- For public OAuth/MCP use: an HTTPS reverse proxy (or tunnel) pointing at the app; `PUBLIC_BASE_URL` must be a pure HTTPS origin (for example `https://pan.example.com`).
- Optional: Python 3.10+ for local adapter tests; Node.js 24 for local core tests.

### Docker Compose

```bash
git clone https://github.com/OhiyoX/pan-scheduler.git
cd pan-scheduler
cp .env.example .env
```

Edit `.env`:

- generate fresh secrets (`openssl rand -hex 32`) for `APP_SECRET`, `BAIDU_ADAPTER_TOKEN`, `QUARK_ADAPTER_TOKEN`, `WEBDAV_INTERNAL_TOKEN`; set the initial `ADMIN_PASSWORD`;
- set `PUBLIC_BASE_URL` to your public **HTTPS** origin (for example `https://pan.example.com`);
- set `DOWNLOADS_HOST_PATH` to the host folder you want mounted as `/downloads` and create it; the containers run as uid/gid `1002:10` by default — make sure that folder is writable/owned accordingly or adapt `user:` in `docker-compose.yaml` and the Dockerfiles;
- review the WebDAV keys (`WEBDAV_PORT`, `WEBDAV_BIND`); keep the gateway port on loopback and publish `/dav/` through your TLS proxy.

Then start the four services:

```bash
docker compose up -d --build --wait
```

Open `http://localhost:5277` (or your HTTPS origin) and log in as `admin` with `ADMIN_PASSWORD`. Add a Baidu / Quark account with the browser extension (or QR login where supported), create a subscription, and optionally add a WebDAV credential.

`deploy/install-nas.sh` is an optional opinionated remote installer for an SSH-accessible Docker host; read its header for required environment variables and dry-run mode. The Compose files, Dockerfiles and nginx WebDAV examples under `deploy/` are the source of truth. For the full environment reference, reverse-proxy examples, upgrades and rollback steps see **[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)**.

### Development & tests

```bash
cd app/core && npm ci && node --test             # core + web + MCP + OAuth tests
cd app/adapters/baidu && pip install requests==2.32.3 && python3 -m unittest discover -s tests -v
cd app/adapters/quark && python3 -m unittest discover -s tests -v
cd app/webdav && pip install -r requirements.txt && python3 -m unittest discover -s tests -v
```

The automated suites use fixtures and fake adapters; they do not contact Baidu or Quark.

## MCP & AI agents — quick reference

- Connect an OAuth-capable MCP client to `https://<your-host>/mcp`; it discovers authorization/token endpoints through `/.well-known/oauth-authorization-server` and `/.well-known/oauth-protected-resource/mcp`.
- Or create a static token in **`/tokens`** and send `Authorization: Bearer bp_…` to `POST /mcp`.
- Narrow each user/client/token to the tools and hours it needs in **`/oauth`**, **`/tokens`** and **`/users`**. A tool blocked by policy is not listed by `tools/list`.
- Full tool list, authorization model, confirmation rules and all 71 tools: **[docs/api-mcp.md](docs/api-mcp.md)**. HTTP routes and OAuth endpoints: **[docs/api-http.md](docs/api-http.md)**. Adapter contract: **[docs/api-adapter.md](docs/api-adapter.md)**.

Typical agent tasks: list failed runs and retry downloads, search a drive for a title, create or update a subscription, inspect a relay job, apply placement suggestions, or list wake task deliveries.

## Supported providers & honest limits

- **Providers**: Baidu Netdisk (`baidu`) and Quark Drive (`quark`). Provider features differ; the adapter manifest decides what appears in the UI and MCP. Baidu currently declares extra capabilities such as QR login and native auto-transfer; both adapters expose file operations, shares, recycle bin and revision APIs through the same contract.
- **Unofficial endpoints**: adapters use provider web endpoints with cookies, not official open-platform credentials. Providers can change or rate-limit them at any time; use accounts you own and respect provider terms. Not affiliated with Baidu or Quark.
- **Relay space**: relay staging consumes space in the source drive; source quota pre-check is not implemented.
- **WebDAV**: HTTPS required; `Depth` 0/1 only; no streaming `GET` yet; large transfers have a 6-hour core cap and need matching reverse-proxy timeouts; provider delete limitations (for example Baidu SMS verification) are reported as errors.
- **Quark uploads**: very large multi-part uploads are not verified in this release; check adapter capabilities and limits before relying on them.
- **Cloud-side search**: Baidu search is fuzzy with a single window of about 500 rows; Quark `/file/search` is paged, but adapter calls return at most 100 rows. Use directory traversal search or compare `total` with returned rows when completeness matters.
- **Local directory index limits**: save-directory suggestions only know directories already recorded from subscriptions, saved/staged items and download destinations (capped at 600 entries); they do not crawl the drive and are string-ranked, not semantic. Directory picker listings over 1,000 subdirectories are refused with `LIST_TOO_LARGE` rather than truncated.
- **Search index limits**: the index is the union of queries asked (Baidu windows up to about 500 rows; Quark adapter calls up to 100 rows), not a full-drive index; only `/search` and sweeps populate it (`MCP search_drive` is a direct live query), and its rows are not auto-pruned.
- **Session expiry**: provider cookie sessions expire; refresh cookies via the browser helper or QR login.
- **No bundled credentials**: the repository contains no real accounts, cookies, tokens or production configuration. Demo screenshots use synthetic data.

## Documentation

- [docs/README.md](docs/README.md) — documentation index
- [GitHub Wiki](https://github.com/OhiyoX/pan-scheduler/wiki) — task-oriented wiki: architecture, deployment, operations, security, MCP/OAuth, WebDAV and testing
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — runtime topology, components, workers, storage, subscription pipeline and adapters
- [docs/SEARCH_AND_DIRECTORIES.md](docs/SEARCH_AND_DIRECTORIES.md) — search index, known-directory suggestions, picker cache and limits
- [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) — Docker Compose, `.env` reference, reverse proxy, browser extension, upgrades and rollbacks
- [docs/OPERATIONS.md](docs/OPERATIONS.md) — health checks, automatic recovery, troubleshooting, backups, restore and audit verification
- [docs/SECURITY.md](docs/SECURITY.md) — secret storage, authentication, MCP/OAuth permissions, WebDAV security, audit chain and hardening checklist
- [docs/TESTING.md](docs/TESTING.md) — test suites, commands, coverage boundaries and manual verification
- [docs/api-adapter.md](docs/api-adapter.md) — adapter HTTP contract and capability manifests
- [docs/api-http.md](docs/api-http.md) — web routes, CSRF, auth, OAuth, uploads
- [docs/api-mcp.md](docs/api-mcp.md) — 71 MCP tools, policies, time windows, account isolation
- [docs/webdav.md](docs/webdav.md) — WebDAV credentials, clients, limits and audit actions
- [docs/UI_DESIGN_SYSTEM.md](docs/UI_DESIGN_SYSTEM.md) — UI tokens, components, focus, motion and mobile rules
- [docs/RELEASE.md](docs/RELEASE.md) — version, build/deploy identity and cache busting
- [docs/DEMO.md](docs/DEMO.md) — demo tour and screenshot capture guide
- [docs/third-party-assets.md](docs/third-party-assets.md) — vendored browser assets (GSAP)
- [browser-extension/README.md](browser-extension/README.md) — Chrome/Edge cookie helper
- [deploy/](deploy/) — Dockerfiles, Compose, nginx WebDAV configs and optional installer

## License

[AGPL-3.0](LICENSE). Third-party components retain their own licenses; see [NOTICE.md](NOTICE.md) and [docs/third-party-assets.md](docs/third-party-assets.md).

---

## 简体中文

**盯住百度 / 夸克分享链接 → 增量转存 → 跨盘中转 → NAS 下载，并自带 WebDAV 网关与面向 AI Agent 的 MCP 接口。**

自托管，适合放在 NAS、VPS 或家用服务器上运行。非官方项目，与百度、夸克官方无关；请只使用自己的账号并遵守服务条款。详见 [NOTICE.md](NOTICE.md)。

> 上方演示截图取自 v2.13.5 本地演示构建（合成数据，不含真实账号）；实际界面随版本演进。

### 核心卖点

| | |
| --- | --- |
| **一条流水线管到底** | 订阅分享链接 → 定时检查更新 → 只转存新增文件 → 跨盘中转或下载到 NAS，不再手动反复「保存 → 下载」。 |
| **双网盘 + 三种转存模式** | 同账号走 **原生转存**；跨账号 / 跨服务商走 **中转**（经暂存目录）；**自动**按条件选择。源文件可保留或清理。 |
| **账号自己会体检** | Cookie 提交先经服务商校验再落库；百度支持扫码登录与重新登录。每个账号显示配额与状态；后台每 6 小时自动复检，凭据失效会标记并告警。 |
| **有界、可恢复的队列** | 新下载空闲空间低于 10 GiB、新中转低于 20 GiB 时暂停（进行中的传输继续），空间恢复后自动继续；失败按退避最多重试 3 次，终态错误立即停止；重启后从 SQLite 恢复中断的下载 / 中转。 |
| **轻量、少依赖** | 四个容器；Node.js 核心仅两个运行时依赖，Python 适配器，只用 SQLite——不需要外部数据库、缓存、队列或前端构建；源码只读挂载，改代码只需重启应用容器。 |
| **不爬盘的目录建议** | 保存目录建议与原生导入推荐由本地已知路径排序：订阅目标 / 暂存目录、已保存或暂存条目的父目录、下载请求的远端目录；目录选择器带 10 分钟缓存、后台刷新、当前目录即时过滤与提交前复核，不扫描整盘，也不缓存被截断的列表。 |
| **为 AI Agent 准备的 MCP** | 内置 **71 个 MCP 工具**，覆盖账号、订阅、文件、分享、回收站、运行、队列与批次唤醒；支持 OAuth 2.1（PKCE、动态注册、刷新令牌轮换）与静态 Bearer 令牌。 |
| **分层授权，细到工具与时间窗** | 用户、OAuth 客户端、令牌三层收窄：scope、工具白名单与参数约束、时间窗、账号隔离；每次调用写审计，破坏性操作必须精确确认。 |
| **WebDAV 挂载网盘** | 单个账号、根路径或**所有网盘**挂成 `/dav/<用户名>/`，Infuse / rclone / Finder / Windows 直接访问；支持只读凭据、加密保存、强制 HTTPS 与审计。 |
| **顺手的 Web 管理端** | 服务端渲染、无前端构建，深色 / 浅色双主题，桌面与移动端布局，底 sheet 可拖动收起，焦点环与 reduced-motion 完善。 |
| **自动唤醒 Agent** | 转存或下载完成后，事件任务可向 Intercom / Hermes / 通用 HTTP 目标发送消息，带模板与可选 skill，投递结果可查。 |
| **安全内建** | 网盘 Cookie、提取码、TOTP 密钥与 WebDAV 密码副本经 AES-GCM 加密；TOTP + 恢复码、会话吊销、CSRF、令牌哈希、防篡改审计链与管理员离线恢复脚本齐全。 |

### 你可以用它做什么？

- **自动追踪分享更新**：订阅一个分享链接并设置 cron 与过滤规则，每次只转存新增条目，自动跳过已知文件。
- **百度 ↔ 夸克互转**：中转向导把源盘文件下载到 NAS 临时目录、上传到目标盘，并按设置清理源副本。
- **让 NAS 播放器直接读网盘**：WebDAV 网关给 Infuse / rclone / Finder 提供标准 WebDAV 入口，无需先把整个盘同步到本地。
- **让 AI 助手安全地管网盘**：通过 OAuth 接入 MCP 客户端，只开放 `list_files` / `search_drive` 等工具、限定账号与工作时段，所有调用都进审计。
- **新内容到达时通知自动化流程**：批次唤醒任务在转存 / 下载达到门槛后调用 Agent 端点，汇总新增条目与路径。
- **像文件系统一样管理网盘**：浏览、搜索、上传、下载、创建分享、恢复或清空回收站、回滚文件历史版本（以服务商能力为准）。

### 架构与组件

四个 Docker 服务：`app`（核心）、`webdav`、`baidu-adapter`、`quark-adapter`。镜像只装依赖，源码只读挂载，改代码只需重启容器。

- **核心**：Node.js 24 ESM，使用 `node:http` 与 `node:sqlite`；运行时依赖只有 MCP SDK 与 zod。核心从不直接调用网盘 API。
- **适配器**：每个服务商一个无状态容器，通过能力 manifest 声明可做之事。百度适配器自实现 Python 客户端（仅依赖 `requests`）；夸克适配器只用 Python 标准库，不依赖第三方网盘客户端库。
- **能力门禁**：核心、Web UI、MCP 都经 `manifest` 判定；未声明的能力不会调用。
- **存储**：SQLite 在数据卷；下载在绑定的下载目录；WebDAV 下载暂存在 `/downloads/.webdav`，上传 spool 在 `/data/tmp/webdav`。

### 功能一览

**订阅与增量转存**
- cron 计划（`0 3 * * *`、`*/30 * * * *` 等）、暂停 / 启用、立即运行、只读预览。
- **原生 / 中转 / 自动** 三种转存模式；跨账号或跨服务商自动走中转暂存目录，可保留或清理源副本。
- 包含 / 排除目录与文件名规则、转存 / 下载作用域、对已发现条目的干跑预览；标签、去重与可选 MD5 校验；按条目多选转存 / 下载。
- **网盘原生订阅能力**按服务商能力开关：可从源账号已有分享列表选一条自动填入链接与提取码；列出 / 添加 / 取消原生订阅并导入调度器；网页导入标出已导入行并支持逐行填保存目录，MCP `import_native_subscriptions` 默认先出干跑计划与跳过原因。条目浮动归位建议给出信号与分数，由人或 Agent 采纳后才生效。
- **不爬盘的保存目录建议**：本地已知目录索引来自订阅 `target_dir` / `source_save_dir`、已保存 / 已暂存条目（`saved_path` / `source_path`）的父目录，以及下载请求（`downloads.remote_path`）的远端父目录；NFKC / 大小写 / 标点归一化后按目录名精确匹配、覆盖率与较浅目录优先排序。后台表单与 MCP `suggest_save_dirs` 共用同一排序，MCP / 导入调用按可见账号隔离；原生导入可一键「识别」逐行推荐目录。
- **目录选择器**：按 `(provider, account, path)` 缓存 10 分钟，先显示缓存再后台刷新；当前目录内的搜索只过滤已加载子目录、不发额外请求；订阅提交前用 `refresh=1` 复核父目录，目录被删会内联报错。最多翻 10 页 × 100 个子目录，仍不完整则返回 `LIST_TOO_LARGE`，不缓存截断结果。
- 每次运行都有逐文件明细：发现、新增、保存、中转、跳过、失败与错误原因。
- 细节见 **[docs/SEARCH_AND_DIRECTORIES.md](docs/SEARCH_AND_DIRECTORIES.md)**。

**下载、中转与搜索**
- 下载队列：排队 / 下载中 / 完成 / 失败，字节进度、实测速度、本地路径、重试与取消；瞬时失败最多重试 3 次（指数退避，30 秒起、封顶 1 小时），终态错误立即停止。
- 中转队列：排队 → 下载中 → 上传中 → 完成 / 失败，带进度与目标路径；上传失败重试复用已下载的暂存文件、不重新下载；可选在上传完成后清理源副本。
- **本地落点可预期**：中转订阅下载落在 `<DOWNLOAD_ROOT>/<download_subdir 或订阅名称>/<target_dir 内的相对路径>`；原生与手动下载在 `DOWNLOAD_ROOT` 下镜像远端路径，始终限制在下载根内。
- **搜索索引来自真实查询，不是爬盘**：百度 `/api/search` 是约 500 行的模糊单窗口；夸克 `/file/search` 接受分页，但适配器单次最多返回 100 行，网页搜索 / 扫描每个关键词只调一次。本地 `drive_index` / `drive_queries` 都只保存已查关键词命中的并集、覆盖信息、窗口打满标记与失败记录（失败查询不会记成 0 结果）。结果按 MD5 → 保存路径 → 同名同大小 标注已有记录；包含已记录文件的目录会显示其数量；每页 50 条；百度约 500 行窗口打满会提示不完整，夸克查询请对照 `total` 与返回行数判断是否还有更多。
- **有界扫描**：后台默认每 6 小时（`INDEX_SWEEP_HOURS`）最多用 24 个关键词扫描一次，关键词来自订阅名与 `target_dir` 末段目录名；跳过单字符与「我的转存 / 下载」等泛化容器名；只选声明 `own.search` 的可用账号（百度与夸克都声明了）。也可在 `/search` 手动「跑一轮扫描」或通过 MCP `sweep_search_index` 触发。索引不是全盘扫描，扫描关键词目前不包含 `source_save_dir` / `download_subdir`。
- 需要精确文件名时可使用目录遍历搜索（`search_files`）；云端搜索是模糊或每次调用有上限的。
- **磁盘余量与重启恢复**：新下载空闲空间低于 10 GiB、新中转低于 20 GiB 时暂停（进行中的传输继续），空间恢复后自动继续；启动时从 SQLite 恢复中断的下载 / 中转，把中断的运行标为部分完成，并清理过期暂存。
- 文件管理：目录浏览、新建目录、改名、复制、删除、上传、分享、回收站、历史版本与回滚（以服务商能力为准）。
- **外部通知**：可选 `NOTIFY_WEBHOOK_URL` 接收脱敏 JSON 事件（5 秒超时、尽力投递、失败只记日志）：`run_summary` / `run_failed`、`download_failed`、`relay_failed`、中转清理跳过 / 错误、`disk_low` 与 `account_auth_error`；请只指向你控制的端点。

**MCP 与 AI Agent**
- 端点：`POST /mcp`（Streamable HTTP），Bearer 令牌鉴权；**71 个工具**覆盖账号、订阅、归位建议、运行记录、下载、中转、文件、分享、回收站、版本、搜索、上传以及事件任务 / 唤醒目标。
- **静态令牌**（`bp_…`）：服务端只存 SHA-256，角色分 `agent` / `admin`。
- **OAuth 2.1**：授权码 + PKCE S256、动态客户端注册、同意页、scope `mcp.read` / `mcp.write`、1 小时访问令牌、30 天轮换刷新令牌；`/.well-known/oauth-*` 发布发现元数据。
- **多层授权取交集**：用户 / 客户端 / 令牌可按 scope、工具白名单、参数约束、时间窗（工作日、时段、时区、起止日期）和账号隔离逐层收窄；策略损坏按全部禁止处理（fail closed）；每次调用实时读库。
- 破坏性 / 高成本工具要求 `confirm: true` 或精确值（逗号连接的路径 / id 等）；任何工具都不回显凭据；所有调用与拒绝都写审计。
- 管理员专属工具不向普通用户出现在 `tools/list`。

**批次唤醒**
- **事件任务**：共享订阅 / 标签组范围、转存或下载触发、最少条目、可选 skill 与消息模板。
- **唤醒目标**：`intercom` / `hermes` / 通用 HTTP，可挂任务继承或覆盖字段；记录投递状态、HTTP 状态、耗时与错误。投递失败按 1 / 5 / 30 秒退避最多重试 3 次，保存最终结果与耗时。
- 可在 `/wake` 或 MCP `test_waker` 发送测试；适合串联 Agent 流程：例如「一批新文件下载完成后，调用 Agent 端点 / Intercom 目标汇总」。

**WebDAV 网关**
- 在 **`/webdav`** 创建凭据：用户名、密码、可选**只读**、账号 + **根路径**，或选 **所有网盘** 把全部账号挂到同一虚拟根（账号文件夹；跨账号 MOVE / COPY 拒绝）。
- 端点：`https://<你的域名>/dav/<用户名>/`，HTTP Basic Auth。密码为 32 字节随机值，网关验证用 scrypt 哈希，页面「查看密码」用 AES-GCM 加密副本；生成的 `users.json` 无明文密码。支持原地轮换密码，连续输错 Basic Auth 口令会限流（`429` + `Retry-After`）。
- **强制 HTTPS**：明文请求返回 `403`，仅局域网排障时可用 `WEBDAV_ALLOW_HTTP=1` 显式放开；示例 nginx 配置做 80 → 443 跳转并放长 `/dav/` 超时。
- `PROPFIND` 仅接受 `Depth: 0` 或 `1`（缺省或 `infinity` 返回 `403`）；`COPY`/`MOVE` 兼容 WsgiDAV 4.4 的 `204`。
- 上传 spool 到 `/data/tmp/webdav`，下载暂存到 `/downloads/.webdav` 并由定时器清理；`GET` 暂未流式化，首字节需等适配器下载完成。
- 如实暴露网盘限制：百度声明 `own.remove` 并进入**回收站**，但可能触发短信**人工安全校验**（`SECURITY_VERIFICATION`）；一次性验证链接只在后台文件页给出，WebDAV 响应里没有。可到回收站 / 历史版本页面恢复或彻底删除（以服务商能力为准）。
- 烟测脚本：`app/core/scripts/webdav-smoke.mjs`；完整说明、客户端示例与服务商限制见 **[docs/webdav.md](docs/webdav.md)**。

**安全与运维**
- **落盘加密**：网盘 Cookie、分享提取码、TOTP 密钥、WebDAV 密码副本经 `APP_SECRET` 派生密钥 AES-GCM 加密；令牌只存哈希；任何 API 不回显凭据，也不写日志。
- **账号体检**：新增 / 更新 Cookie 先经服务商校验再保存（网页与 MCP）；百度支持扫码登录与重新登录。`/accounts` 显示已用 / 总配额与最近检查；后台每 6 小时复检启用的账号（跳过已停用），刷新配额与状态，凭据失效只告警一次 `account_auth_error`；运行中遇到凭据失效会停泊该账号的订阅。
- **登录与账号**：HttpOnly 会话、写操作 CSRF、登录限流；可选 TOTP + 10 个一次性恢复码（哈希保存）；支持多用户、scope 上限、可见账号、工具策略与时间窗；会话与 OAuth 令牌族可吊销。
- **上传护栏**：浏览器上传流式写入临时 spool，受 CSRF 与服务商能力检查约束，大小上限 `UPLOAD_MAX_BYTES`（默认 2 GiB）；MCP `upload_local` 只读 `UPLOAD_ROOTS` 下的普通文件；上传句柄绑定服务商 / 账号，过期临时文件会清扫。
- **审计与恢复**：写操作与 MCP 调用全部入审计链，可校验；清理前写锚点；离线 CLI `app/core/scripts/admin-recovery.mjs` 从 stdin 重置管理员密码 / TOTP，不改业务表。
- **发布可追溯**：`/version` 与 `/settings` 返回版本、完整提交、构建 / 部署时间与静态资源内容哈希；资源 URL 带哈希并 immutable。
- **界面规范**：4px 栅格、13/14/16/20 字号、深浅 Clean Slate 色板、可访问焦点、移动底栏与可拖拽底 sheet；详见 [docs/UI_DESIGN_SYSTEM.md](docs/UI_DESIGN_SYSTEM.md)。

**浏览器扩展**
- `browser-extension/`：Chrome / Edge Manifest V3 Cookie 助手，只读取所需百度 / 夸克 Cookie（优先 `pan.*`、跳过过期项），支持复制或填入 `/accounts` 表单，**不自动提交**，不经过任何第三方服务器。加载方式见 [browser-extension/README.md](browser-extension/README.md)。

### 快速开始

**准备**
- 安装 Docker 与 Compose；准备一个下载目录。
- 通过公网访问 OAuth / MCP 时，需要 HTTPS 反向代理（或隧道）；`PUBLIC_BASE_URL` 必须是纯 HTTPS origin（如 `https://pan.example.com`）。

**Docker Compose**

```bash
git clone https://github.com/OhiyoX/pan-scheduler.git
cd pan-scheduler
cp .env.example .env
```

编辑 `.env`：

- 用 `openssl rand -hex 32` 生成新的 `APP_SECRET`、`BAIDU_ADAPTER_TOKEN`、`QUARK_ADAPTER_TOKEN`、`WEBDAV_INTERNAL_TOKEN`；设置初始 `ADMIN_PASSWORD`；
- 设置 `PUBLIC_BASE_URL` 为你的公开 **HTTPS** origin；
- 设置 `DOWNLOADS_HOST_PATH` 为宿主机下载目录并创建它；容器默认以 `1002:10` 运行，请让该目录归属并可由其读写，或同步调整 `docker-compose.yaml` 与 Dockerfile 的 `user:`；
- 检查 WebDAV 配置（`WEBDAV_PORT`、`WEBDAV_BIND`）；默认绑定回环，由反向代理发布 `/dav/`。

启动四个服务：

```bash
docker compose up -d --build --wait
```

打开 `http://localhost:5277`（或你的 HTTPS origin），用 `ADMIN_PASSWORD` 以 `admin` 登录。用浏览器扩展填入 Cookie（或支持的二维码登录）添加百度 / 夸克账号，创建订阅，按需创建 WebDAV 凭据。

`deploy/install-nas.sh` 是可选的自用 SSH 远程部署脚本；使用前先读文件头的环境变量说明，可先 `--dry-run`。`deploy/` 下的 Compose、Dockerfile 与 nginx WebDAV 示例是部署配置的真源。完整环境变量、反向代理示例、升级与回滚步骤见 **[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)**。

**开发与测试**

```bash
cd app/core && npm ci && node --test             # 核心 / Web / MCP / OAuth 测试
cd app/adapters/baidu && pip install requests==2.32.3 && python3 -m unittest discover -s tests -v
cd app/adapters/quark && python3 -m unittest discover -s tests -v
cd app/webdav && pip install -r requirements.txt && python3 -m unittest discover -s tests -v
```

自动测试使用 fixture 与假适配器，不访问真实百度 / 夸克账号。

### MCP 接入要点

- 支持 OAuth 的 MCP 客户端直接连接 `https://<你的域名>/mcp`，通过 `/.well-known/oauth-authorization-server` 与 `/.well-known/oauth-protected-resource/mcp` 自动发现端点。
- 也可在 **`/tokens`** 创建静态令牌，向 `POST /mcp` 发送 `Authorization: Bearer bp_…`。
- 在 **`/oauth`**、**`/tokens`**、**`/users`** 中为不同用户 / 客户端 / 令牌收窄工具、时间窗与可见账号；被策略禁止的工具不会出现在 `tools/list`。
- 完整 71 个工具、授权模型与确认规则：[docs/api-mcp.md](docs/api-mcp.md)；HTTP 路由：[docs/api-http.md](docs/api-http.md)；适配器契约：[docs/api-adapter.md](docs/api-adapter.md)。

适合交给 Agent 的任务：列出失败运行并重试下载、搜索某个标题、创建或更新订阅、查看中转任务、采纳归位建议、查看唤醒投递记录。

### 支持范围与已知限制

- **服务商**：百度网盘（`baidu`）与夸克网盘（`quark`）。能力由适配器 manifest 声明；例如百度额外提供二维码登录与原生自动转存能力；两者都通过同一契约提供文件、分享、回收站与版本能力。
- **非官方接口**：适配器使用带 Cookie 的网页端接口，不是开放平台凭据；服务商随时可能改版或限流。请只使用自己的账号并遵守服务条款。
- **中转空间**：中转暂存占用源网盘空间；源盘配额预检尚未实现。
- **WebDAV**：必须 HTTPS；`Depth` 仅 0/1；`GET` 暂不流式；单次传输核心上限 6 小时，反向代理超时需匹配；百度删除可能要求短信验证，WebDAV 客户端只收到通用错误。
- **夸克上传**：超大文件的分片上传尚未充分验证，请先确认适配器能力与限制。
- **云端搜索**：百度搜索是约 500 行的模糊单窗口；夸克 `/file/search` 支持分页，但适配器单次最多返回 100 行。需要完整或精确结果时用目录遍历搜索，或对照 `total` 与返回行数。
- **本地目录索引限制**：保存目录建议只包含订阅、已保存 / 暂存条目与下载请求记录过的目录（上限 600 条），不爬盘、不是语义匹配；目录选择器超过 1,000 个子目录会报 `LIST_TOO_LARGE`，不会截断后照常缓存。
- **搜索索引限制**：索引是已发起查询的并集（百度单窗口约 500 行；夸克适配器单次约 100 行），不是全盘索引；仅 `/search` 与扫描写入本地索引（MCP `search_drive` 是直接实时查询），索引行不会自动清理。
- **会话过期**：网盘网页会话会过期，需用浏览器助手或扫码重新获取 Cookie。
- **不含真实凭据**：仓库没有任何真实账号、Cookie、令牌或生产配置；演示截图使用合成数据。

### 文档索引

- [docs/README.md](docs/README.md) — 文档总览
- [GitHub Wiki](https://github.com/OhiyoX/pan-scheduler/wiki) — 任务导向 Wiki：架构、部署、运维、安全、MCP/OAuth、WebDAV 与测试
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — 运行拓扑、组件、后台任务、存储、订阅流水线与适配器
- [docs/SEARCH_AND_DIRECTORIES.md](docs/SEARCH_AND_DIRECTORIES.md) — 搜索索引、已知目录建议、选择器缓存与限制
- [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) — Docker Compose、环境变量、反向代理、浏览器扩展、升级与回滚
- [docs/OPERATIONS.md](docs/OPERATIONS.md) — 健康检查、自动恢复、故障排查、备份恢复与审计校验
- [docs/SECURITY.md](docs/SECURITY.md) — 密钥存储、登录认证、MCP/OAuth 权限、WebDAV 安全、审计链与加固清单
- [docs/TESTING.md](docs/TESTING.md) — 测试套件、命令、覆盖边界与手工验证
- [docs/api-adapter.md](docs/api-adapter.md) — 适配器协议与能力清单
- [docs/api-http.md](docs/api-http.md) — 页面 / JSON 路由、CSRF、OAuth、上传
- [docs/api-mcp.md](docs/api-mcp.md) — 71 个 MCP 工具、策略、时间窗、账号隔离
- [docs/webdav.md](docs/webdav.md) — WebDAV 凭据、客户端示例、限制与审计
- [docs/UI_DESIGN_SYSTEM.md](docs/UI_DESIGN_SYSTEM.md) — 设计 token、组件、焦点与动效规范
- [docs/RELEASE.md](docs/RELEASE.md) — 版本、发布标识与缓存破坏
- [docs/DEMO.md](docs/DEMO.md) — 演示流程与截图说明
- [docs/third-party-assets.md](docs/third-party-assets.md) — 第三方浏览器资源（GSAP）
- [browser-extension/README.md](browser-extension/README.md) — Cookie 助手
- [deploy/](deploy/) — Dockerfile、Compose、nginx WebDAV 配置与可选安装脚本

### 许可证

[AGPL-3.0](LICENSE)。第三方组件遵循各自许可，见 [NOTICE.md](NOTICE.md) 与 [docs/third-party-assets.md](docs/third-party-assets.md)。
