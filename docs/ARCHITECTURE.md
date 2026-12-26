# Architecture

Pan Scheduler is a self-hosted control plane for Baidu Netdisk and Quark Drive share links. It polls subscriptions, transfers only new items, relays files between clouds, downloads to a local folder, exposes the result over WebDAV, and publishes the same operations to AI agents over MCP.

This page explains how the pieces fit together. For exact HTTP routes see [api-http.md](api-http.md), for the MCP surface see [api-mcp.md](api-mcp.md), and for the adapter wire contract see [api-adapter.md](api-adapter.md).

## Runtime topology

```text
                    Baidu Netdisk / Quark Drive
                  (provider web endpoints + cookies)
                              ▲
                              │ HTTP, per-request credential
                    ┌─────────┴──────────┐
                    │ baidu-adapter      │  Python 3.10, requests only
                    │ quark-adapter      │  Python 3.12, stdlib only
                    └─────────┬──────────┘
                              │ internal HTTP + shared token +
                              │ capability manifest (/v1/*)
┌─────────────────────────────┴──────────────────────────────────┐
│ app (core) — Node.js 24 ESM, node:http + node:sqlite           │
│                                                                │
│  scheduler ── runner ── downloads / relays / wake tasks        │
│  SSR web UI ── JSON API ── /mcp ── OAuth 2.1 provider          │
│  users / TOTP / sessions / audit chain / /internal/dav         │
│  SQLite: /data/hub.db, downloads: /downloads, staging: tmp     │
└───────────────┬───────────────────────────────┬────────────────┘
                │ /internal/dav (shared token)   │ /mcp (Bearer / OAuth)
        ┌───────┴──────────┐             ┌──────┴───────────────┐
        │ webdav gateway   │             │ AI agents / scripts  │
        │ WsgiDAV + spool  │             │ MCP clients / curl   │
        └───────┬──────────┘             └──────────────────────┘
                │ /dav/<username>/ (HTTPS, Basic Auth)
        Infuse / rclone / Finder / Windows
```

Four Docker services make up a deployment:

| Service | Runtime | Role |
| --- | --- | --- |
| `app` | Node.js 24 | The only public application service: SSR UI, JSON API, MCP, OAuth, scheduling and storage. |
| `baidu-adapter` | Python 3.10 + `requests` | Stateless Baidu adapter. Owns provider-specific HTTP calls, downloads and uploads. |
| `quark-adapter` | Python 3.12, standard library | Stateless Quark adapter with the same `/v1/*` contract. |
| `webdav` | Python 3.12 + WsgiDAV and Cheroot | WebDAV protocol front end; calls the core over `/internal/dav`. |

Docker images contain dependencies only. Source trees are bind-mounted read-only, so a code change is a container restart, not an image rebuild. Dependency changes require a rebuild. The Compose file drops all Linux capabilities, sets `no-new-privileges`, uses read-only root filesystems and mounts small `tmpfs` volumes where required. Adapter and WebDAV ports are not published; only the app port is published, and the WebDAV port is bound to loopback by default.

## Core process

`app/core/src/main.mjs` is the single Node.js process. It uses `node:http` directly and has only two runtime dependencies: `@modelcontextprotocol/sdk` and `zod`. It never calls a provider API itself.

On boot the core:

1. Loads configuration from the environment (`config.mjs`). `APP_SECRET` must be at least 32 bytes; missing or invalid provider settings fail startup.
2. Opens `/data/hub.db` with `node:sqlite`, applies any pending migrations from `src/db/migrations/` and enables write-ahead logging and foreign keys.
3. Backfills or verifies the audit hash chain (`ensureChain`).
4. Rewrites `/data/webdav/users.json` from the database so the gateway cannot trust a stale credential file. A failure here stops startup.
5. Cleans stale upload files under `/data/tmp`.
6. Initialises the admin password from `ADMIN_PASSWORD` on first boot only; later starts trust the scrypt hash already stored in the database.
7. Resets in-flight work left by a crash (`downloads`, `relays`, runs) back to resumable states.
8. Refreshes every adapter manifest and persists provider health/capabilities. A failed refresh is logged and the HTTP server still starts; individual providers report as down.
9. Starts the HTTP server and background workers, then installs a graceful shutdown handler.

### Background workers

| Worker | Cadence | Responsibility |
| --- | --- | --- |
| Scheduler | 15 s tick, 5 min lease | Claims due subscriptions, runs one subscription at a time per account, updates next run. Five-field cron expressions use `Asia/Shanghai`. |
| Download worker | 5 s tick | Picks queued download jobs, calls the provider adapter's `own.download`, polls progress, applies retries, records local paths. |
| Relay worker | 5 s tick | Moves files between accounts/providers: source download to staging, target upload, commit, optional source cleanup. |
| Provider registry refresh | 60 s | Re-reads adapter manifests and capability lists. |
| Account checker | 6 h per account | Re-checks account credentials/quota and sends auth-failure events. |
| Drive index sweeper | 6 h default (`INDEX_SWEEP_HOURS`) | Runs at most 24 sweep keywords derived from subscription names and `target_dir` leaf names on the first healthy account whose provider declares `own.search` (both Baidu and Quark do); skips generic and one-character keywords; not a full crawl. |
| Batch wake | Event-driven | Collects saved/downloaded items and delivers debounced batches to task targets. |
| Maintenance | 1 h | Prunes audit rows older than `AUDIT_RETENTION_DAYS` (default 90, writing an anchor first) and cleans expired/revoked tokens and sessions after a 30-day grace period. |

The handlers are idempotent around SQLite state: a worker re-reads the row before acting, and a restart recovers active work from the database instead of from memory.

### Storage layout

| Path | Contents |
| --- | --- |
| `/data/hub.db` (+ `-wal`/`-shm`) | Accounts, encrypted credentials, subscriptions, items, runs, downloads, relays, shares, drive search index and query log, directory picker cache, users, sessions, OAuth clients/tokens, static tokens, WebDAV credentials, wake tasks/targets, audit log, settings. |
| `/data/tmp` | Upload staging (`/data/tmp/webdav` is the WebDAV PUT spool; adapters see the same directory as `/uploads` read-only). |
| `/data/webdav/users.json` | Derived Basic Auth records for the gateway: scrypt hash, root, read-only flag. No plaintext or decryptable password. |
| `/downloads` | Final download files and relay staging under `/downloads/.relay`. The WebDAV container gets a narrow read-write mount for `/downloads/.webdav` only. |

Migrations are ordered SQL files in `app/core/src/db/migrations/` (currently `001` through `019`). They are applied automatically at boot. Back up the database before upgrading or downgrading; a schema change may not be backwards compatible with older code.

## Provider adapters

Both adapters expose an internal HTTP contract, `/v1/*`, authenticated by a shared `X-Adapter-Token`. The core discovers each adapter's capabilities by fetching `GET /v1/manifest`; **a capability that is not declared cannot be called** by the core, web UI or MCP. Capability names such as `own.list`, `share.probe`, `share.transfer`, `own.download`, `own.upload` and `own.recycle` are the single gate for feature visibility.

Key properties:

- Adapters are stateless. The account cookie travels with each request body after the core decrypts it from SQLite; adapters do not persist credentials.
- `own.download` and `own.upload` are asynchronous handles; the core polls their status. Paths crossing the boundary are checked to stay under `/downloads` or `/uploads`, with traversal and control characters rejected.
- Provider errors are normalised (`AUTH_EXPIRED`, `SHARE_INVALID`, `RATE_LIMITED`, `NOT_FOUND`, `CAPABILITY_UNSUPPORTED`, `UPSTREAM_ERROR`, and provider-specific cases) and mapped to operator-facing messages in the core.
- Baidu uses direct HTTP against `pan.baidu.com` / `d.pcs.baidu.com` with `requests`; Quark is implemented with the Python standard library. Both talk to provider web endpoints with browser cookies, not official open-platform APIs. See [api-adapter.md](api-adapter.md) for every endpoint and capability.

## Subscription pipeline

A subscription stores a share URL, source/target accounts, a target directory and a cron schedule. It also stores filters, transfer mode (`native`, `relay` or `auto`), tags, optional download flag, and optional native-sync settings.

A run performs:

1. Resolve actual mode: **native** when source and target are the same provider and account, **relay** otherwise; `auto` chooses per run. Validate that required capabilities exist.
2. Call `share.probe` to snapshot the share listing.
3. Diff by provider `remote_key` (Baidu `fs_id`, Quark `fid`, with a path hash fallback) against known items. Already-saved or skipped items, and recent failures not yet due for retry, are ignored.
4. **Native:** call `share.transfer` only for new keys into the target directory. Mark items saved; optionally enqueue downloads.
5. **Relay:** ensure the source save directory exists, transfer new keys there, then create one relay job per new item. The target path is the target directory plus the relative path under the source staging directory.
6. Persist run statistics, per-item detail rows and audit records; fire batch-wake evaluation.

Error policy is deliberate: an expired provider session parks the account and its subscriptions; an invalid share parks and disables the subscription; rate limits back off; an unavailable adapter fails the run without pausing the subscription so the next tick can retry. Network failures retry at 5, 15, 30 and 60 minutes before returning to the normal cron schedule.

The relay worker downloads the source file into `/downloads/.relay/<itemId>`, uploads it to the target account, commits the item path, optionally removes the source copy, and removes staging on success. Download and relay failures retry up to three attempts with exponential backoff (30 s base, capped at 1 h). Download staging requires 10 GiB free, relay staging requires 20 GiB free; below those thresholds new work pauses and a `disk_low` event is emitted. Terminal failures stop retrying. Relayed subscription downloads land at `<downloadRoot>/<sanitizeSegment(download_subdir || subscription.name)>/<path relative to target_dir>`; native and manual downloads mirror the remote path under `<downloadRoot>` and are confined there.

## Search, directory suggestions and picker cache

Three local helpers avoid expensive provider crawls. Full behaviour and limits are in [SEARCH_AND_DIRECTORIES.md](SEARCH_AND_DIRECTORIES.md).

- **Known-directory index (`dir-suggest.mjs`)**: builds save-directory suggestions from paths the install already knows — subscription `target_dir` / `source_save_dir` / `download_subdir`, parent directories of `items.saved_path` (fallback `source_path`), and parent directories of `downloads.remote_path`, seeded with `/` and capped at 600 deduplicated entries. Ranking is local string matching (NFKC/case/punctuation folding, exact folder name over substring, coverage bonus, shallower folder tie-break). It powers the subscription form combobox, native-import per-row recommendations, MCP `suggest_save_dirs` and the optional `scripts/isolate-target-dirs.mjs` maintenance utility. MCP/import callers apply account isolation; the admin form sees all known directories.
- **Directory picker cache (`dir_cache`)**: `GET /subscriptions/dirs` lists real subdirectories via `own.list` with `dirs_only` and `page_size: 100`, following pages up to 10 × 100 entries. Complete results are cached per `(provider, account_id, path)` for 10 minutes in SQLite; `refresh=1` bypasses the cache. An incomplete listing returns `422 LIST_TOO_LARGE` and is not cached. The browser renders cached data immediately, refreshes in the background, filters the loaded folder client-side without another request, and re-checks the chosen parent with `refresh=1` on subscription submit (while allowing submit when the network cannot answer).
- **Search index (`drive_index` / `drive_queries`)**: Baidu `/api/search` is a fuzzy single-window search of about 500 rows that ignores paging; Quark `/file/search` is paged but its adapter caps each call at 100 entries. Both providers declare `own.search`. `/search` records each query (returned, total, truncated, failure, source) and stores hit metadata keyed by provider/account/path; a returned count or provider total reaching 500 marks the window truncated rather than complete (for Quark, compare `total` with returned rows). Hits are annotated against recorded content by MD5, saved path, then name+size; folders count recorded files underneath. The sweeper uses up to 24 keywords from subscription names and `target_dir` leaves (skipping short/generic keywords) on the first healthy account with `own.search`; the plan does not add `source_save_dir` or `download_subdir` keywords. Placement ranking reuses saved paths plus recent `drive_index` rows.

## Web UI, HTTP API, MCP and OAuth

The web layer is server-rendered HTML plus a small vanilla JavaScript file, with no frontend build step. A single CSS file and JS file are served from the app origin with a content hash in the asset URL (`?v=<sha256 prefix>`) and immutable caching. Responses set a strict Content Security Policy (`default-src 'self'; style-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'`) and `X-Content-Type-Options: nosniff`. Write requests check a CSRF token; HTML writes answer `303` with a feedback code. The UI design rules live in [UI_DESIGN_SYSTEM.md](UI_DESIGN_SYSTEM.md).

The same process hosts:

- `/api/v1/*` JSON routes for scripts and UI polling;
- `POST /mcp` using Streamable HTTP for static Bearer tokens and OAuth access tokens;
- an OAuth 2.1 authorization server (`/authorize`, `/register`, `/token`, `/revoke` and the discovery documents) with PKCE S256, dynamic registration, rotating refresh tokens, consent, and scoped/tool-filtered access;
- `/healthz` and `/version` for deployment identity.

See [api-http.md](api-http.md), [api-mcp.md](api-mcp.md), and [SECURITY.md](SECURITY.md) for the permission model and controls.

## WebDAV gateway

The WebDAV container is a WsgiDAV application mounted behind a reverse proxy at `/dav/`. It never calls a provider directly. It validates Basic Auth against the derived `users.json`, maps the request to a pan-scheduler credential, and calls the core's `/internal/dav` endpoint with the shared token. The core translates those operations into the corresponding provider adapter calls.

Credentials can be scoped to one account plus a root path, or to **all accounts** under a synthetic virtual root. A read-only credential is refused every write method by middleware before provider access. Uploads spool to `/data/tmp/webdav`, then go through the adapter; downloads are fetched by the core into `/downloads/.webdav` and served from there (not streamed from the provider). `PROPFIND` accepts depth 0 or 1 only, and plain HTTP is refused unless the explicit `WEBDAV_ALLOW_HTTP=1` debugging switch is set. Full protocol details and limits are in [webdav.md](webdav.md).

## Wake tasks

A **wake task** defines a scope (subscriptions and/or tag groups), triggers (`on_saved`, `on_downloaded`), a minimum item count, an optional template and optional skill. A **wake target** defines where to deliver: an Intercom/Hermes-compatible target or a generic HTTP endpoint, optionally inheriting fields from its task. Deliveries are stored with batch id, status, HTTP code, duration and error. Wake target secrets are encrypted with a separate key derived from `APP_SECRET`.

## Design constraints and non-goals

- Core contains no provider-specific branch; behaviour is driven by the adapter manifest and capabilities.
- Provider endpoints are unofficial and can change; adapters must normalise errors instead of leaking raw exceptions.
- SQLite and local disk are the only state stores. There is no external queue, cache or database to operate.
- WebDAV `GET` is download-then-serve, not streaming or range-proxying from the provider; large media first-byte latency is expected.
- Search is a local index built from user searches and a light sweep, not a complete crawl of a drive; Baidu returns one fuzzy ~500-row window and the Quark adapter returns at most 100 entries per call. Directory suggestions use only recorded paths and are string-ranked; the picker cache is per path and refuses truncated listings.
- The project targets a single operator/administrator account with optional restricted users; it is not a multi-tenant SaaS platform.

## Related documents

- [SEARCH_AND_DIRECTORIES.md](SEARCH_AND_DIRECTORIES.md) — search index, known-directory suggestions, picker cache and limits.
- [DEPLOYMENT.md](DEPLOYMENT.md) — Compose, reverse proxy, first boot and upgrades.
- [OPERATIONS.md](OPERATIONS.md) — health checks, recovery, backups and troubleshooting.
- [SECURITY.md](SECURITY.md) — credentials, access control, audit and hardening.
- [TESTING.md](TESTING.md) — automated suites and coverage boundaries.
- [api-adapter.md](api-adapter.md) — `/v1/*` adapter contract.
- [api-http.md](api-http.md) — HTML and JSON routes.
- [api-mcp.md](api-mcp.md) — 71 MCP tools and policy semantics.
