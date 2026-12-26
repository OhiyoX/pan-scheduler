# Deployment

This guide takes a fresh checkout to a running, HTTPS-fronted Pan Scheduler with WebDAV, optional OAuth/MCP access and the browser cookie helper. It uses generic example paths and hostnames; replace them with your own.

For day-2 checks, recovery and backups see [OPERATIONS.md](OPERATIONS.md). For the security model and hardening checklist see [SECURITY.md](SECURITY.md).

## 1. Requirements

- Docker Engine with Compose v2, and a host directory for downloads.
- For OAuth/MCP over the internet: an HTTPS reverse proxy (or tunnel) terminating TLS in front of the app. In production `PUBLIC_BASE_URL` must be a pure `https://` origin with no path, query or fragment.
- Optional for native development/tests: Node.js 24 for the core, Python 3.10+ for the Baidu adapter, Python 3.12+ for the Quark adapter and WebDAV gateway.
- A browser with access to Baidu Netdisk and/or Quark Drive to obtain provider cookies (the bundled Chrome/Edge extension helps).

The supplied `docker-compose.yaml` builds and runs four services: `app`, `webdav`, `baidu-adapter` and `quark-adapter`.

## 2. Prepare `.env`

```bash
git clone https://github.com/OhiyoX/pan-scheduler.git
cd pan-scheduler
cp .env.example .env
chmod 600 .env
```

Generate independent secrets. Do not reuse one random string for several keys:

```bash
openssl rand -hex 32   # APP_SECRET
openssl rand -hex 32   # BAIDU_ADAPTER_TOKEN
openssl rand -hex 32   # QUARK_ADAPTER_TOKEN
openssl rand -hex 32   # WEBDAV_INTERNAL_TOKEN
```

Edit `.env` and set at minimum:

| Key | Required | Notes |
| --- | --- | --- |
| `APP_SECRET` | yes | At least 32 bytes. Derives encryption and HMAC keys. Changing it later makes stored provider cookies, WebDAV password copies, TOTP secrets, wake-target tokens and sessions unreadable/invalid. |
| `ADMIN_PASSWORD` | first boot only | Initial password for user `admin`. It is consumed only when the database has no admin hash yet; change it in the UI after first login. Use at least 12 characters. |
| `PUBLIC_BASE_URL` | production | Pure HTTPS origin, e.g. `https://pan.example.com`. Used as the OAuth issuer and canonical `/mcp` resource base. Required when `NODE_ENV=production`. |
| `BAIDU_ADAPTER_TOKEN` | if Baidu enabled | Shared secret between core and Baidu adapter. Must differ from the Quark token. |
| `QUARK_ADAPTER_TOKEN` | if Quark enabled | Shared secret between core and Quark adapter. |
| `WEBDAV_INTERNAL_TOKEN` | yes with WebDAV | Shared secret for `/internal/dav` and the WebDAV gateway; at least 32 characters. |
| `DOWNLOADS_HOST_PATH` | recommended | Host directory mounted at `/downloads` in app and adapters, e.g. `/srv/pan-scheduler/downloads`. Must be writable by uid/gid `1002:10` (or change `user:` in Compose and Dockerfiles). |
| `PROVIDERS` | optional | Comma-separated enabled providers, default `baidu,quark`. Only list providers whose adapter URL/token are configured. |
| `TRUST_PROXY` | optional | Set to `1` only when a reverse proxy on a loopback/private address sits directly in front of the app; enables `X-Forwarded-For`/`X-Forwarded-Proto` handling. Leave `0` for direct access. |
| `WEBDAV_PORT` / `WEBDAV_BIND` | optional | Default `127.0.0.1:5278` on the host. Keep it on loopback when nginx runs on the same host; use a private host address only when nginx runs on another trusted host. Never publish it to the internet or bind `0.0.0.0`. |
| `WEBDAV_ALLOW_HTTP` | optional | Keep `0`. Set `1` only for temporary LAN debugging of WebDAV over plain HTTP. |
| `AUDIT_RETENTION_DAYS` | optional | Default `90`. Audit pruning writes an anchor row so chain verification can continue. |
| `UPLOAD_ROOTS` / `UPLOAD_MAX_BYTES` | optional | `UPLOAD_ROOTS` is the allow-list of local paths MCP `upload_local` may read (default `/data/tmp`); `UPLOAD_MAX_BYTES` caps each browser upload (default 2 GiB). WebDAV has its own `DAV_MAX_UPLOAD_BYTES`. |
| `NOTIFY_WEBHOOK_URL` | optional | Receives redacted JSON events for run summaries/failures, download/relay failures, relay cleanup skips/errors, disk-low and account auth expiry (5 s timeout, best-effort); failures are logged and ignored. |

Optional runtime tuning lives in `docker-compose.yaml` and `app/core/src/config.mjs`: `PORT` (default 5277), `DATA_DIR` (`/data`), `DOWNLOAD_ROOT` (`/downloads`), `ADMIN_SESSION_TTL_SECONDS` (4 h), `USER_SESSION_TTL_SECONDS` (12 h), `WEBDAV_TRANSFER_TIMEOUT_MS` (6 h), `OAUTH_FORM_BYTES` (16 KiB), `INDEX_SWEEP_HOURS` (6) and `DAV_MAX_UPLOAD_BYTES` (2 GiB).

See `.env.example` for the complete annotated list, including WebDAV-only keys and comments about reverse-proxy configuration.

### Directory ownership

The containers run as `1002:10`. Create the download root, the WebDAV staging mount and the data directory before first boot, or let Compose create them and then fix ownership:

```bash
mkdir -p data data/tmp downloads
mkdir -p "${DOWNLOADS_HOST_PATH:-/srv/pan-scheduler/downloads}/.webdav"
sudo chown -R 1002:10 data "${DOWNLOADS_HOST_PATH:-/srv/pan-scheduler/downloads}"
```

Without `${DOWNLOADS_HOST_PATH}/.webdav`, the WebDAV GET staging mount may be created by Docker as root and the gateway cannot delete its cached copies. If you use a different host UID/GID, change `user:` in `docker-compose.yaml` and the `USER` lines in `deploy/Dockerfile.*` consistently.

## 3. Start the stack

```bash
docker compose up -d --build --wait
```

`--wait` waits for the container health checks. Verify:

```bash
curl -fsS http://127.0.0.1:5277/healthz
curl -fsS http://127.0.0.1:5277/version
```

`/healthz` returns `{"status":"ok"}`. `/version` reports the app version, commit, build/deploy time and static asset hashes. A missing commit/build time is shown as unknown rather than invented.

Open `http://localhost:5277` (or your HTTPS origin) and sign in as `admin` with `ADMIN_PASSWORD`.

Recommended first steps:

1. Change the admin password in **`/security`**, enable TOTP and store the 10 recovery codes offline. They are shown once.
2. Add a Baidu or Quark account in **`/accounts`** using a cookie from a logged-in browser or the browser extension, or QR login where the provider capability is supported.
3. Create a subscription in **`/subscriptions`** and run a read-only preview first.
4. Create a WebDAV credential in **`/webdav`** if you need media-player or sync access.
5. Create a scoped user/static token/OAuth client under **`/users`**, **`/tokens`**, **`/oauth`** if agents will connect over MCP.

## 4. HTTPS reverse proxy

The core itself serves HTTP. Put a TLS-terminating reverse proxy in front of both the web UI/MCP and `/dav/`. The repository includes:

- `deploy/nginx-webdav.conf` — `/dav/` proxy block for the 443 server block, including `proxy_request_buffering off`, `proxy_buffering off`, no body limit, and 21,600-second read/write timeouts matching the core's 6-hour WebDAV hard cap.
- `deploy/nginx-webdav-http.conf` — port-80 block that redirects all traffic, including `/dav/`, to HTTPS before credentials are sent.

A minimal TLS server block for the app and MCP looks like this (add your certificate configuration and the `/dav/` location from `deploy/nginx-webdav.conf`):

```nginx
server {
    listen 443 ssl http2;
    server_name pan.example.com;
    # ssl_certificate ...;

    client_max_body_size 0;

    location /dav/ {
        # Paste the /dav/ location from deploy/nginx-webdav.conf here.
    }

    location / {
        proxy_pass http://127.0.0.1:5277;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_read_timeout 3600s;
    }
}
```

Important reverse-proxy details:

- Set `TRUST_PROXY=1` only when the proxy connects from a loopback/private address. Otherwise the app ignores forwarded headers, which is the safe default.
- Keep `/authorize` and `/token` access logging off at the proxy or avoid logging query strings; OAuth authorization URLs can carry codes and state.
- The WebDAV gateway enforces HTTPS itself using `X-Forwarded-Proto`; keep port 80 redirecting to HTTPS.
- Set proxy read/send timeouts at least as long as the core's WebDAV transfer cap (default 6 h = 21600 s). A stalled transfer is failed by the core after 10 minutes without progress.
- If the proxy runs on another host, set `WEBDAV_BIND` to the gateway host's private address and point `proxy_pass` at it. Never expose port 5278 publicly.
- The sample Compose file publishes app port 5277 on all host interfaces. When a local reverse proxy is used, consider changing it to `127.0.0.1:5277:5277` and enforcing host firewall rules so only the proxy is reachable.

## 5. Optional remote installer

`deploy/install-nas.sh` is an opinionated SSH helper for a Docker host. It:

- validates the remote `.env` (required keys, `APP_SECRET` ≥ 32 bytes, distinct adapter tokens, `WEBDAV_INTERNAL_TOKEN` ≥ 32 bytes, no placeholder values);
- generates a missing `.env` on first boot, including secrets and `PUBLIC_BASE_URL`;
- syncs the source tree transactionally with a rollback copy, writes `RELEASE_COMMIT` and `RELEASE_BUILD_TIME`, creates the WebDAV `.webdav` directory, rebuilds/restarts the four services and checks `/healthz` and `/version`.

Read the script header for environment variables and use dry-run first:

```bash
DRY_RUN=1 NAS_HOST=your-docker-host bash deploy/install-nas.sh
```

It is optional: `docker compose` plus the configuration above is the source of truth.

## 6. Browser extension for provider cookies

Load `browser-extension/` in Chrome or Edge as an unpacked Manifest V3 extension:

1. Open `chrome://extensions` (or `edge://extensions`) and enable Developer mode.
2. Choose **Load unpacked** and select `browser-extension/`.
3. Log in to `pan.baidu.com` and/or `pan.quark.cn` in the same browser.
4. Set the scheduler URL and account name in the popup, then copy the Cookie or fill the `/accounts` form. The extension only fills the form; you review and submit it.

The extension reads only the provider cookie names needed by the adapters, writes nothing to third-party services, and requests permission for a custom scheduler origin the first time you use it. See [browser-extension/README.md](../browser-extension/README.md).

## 7. Upgrades, rollbacks and releases

- **Back up first**: stop writes or stop the app, then copy `data/hub.db` (and the `-wal`/`-shm` files if present, or use SQLite's `.backup` command) before changing code. Schema migrations run automatically at boot and may not be backwards compatible.
- **Code-only update**: update the checkout, then `docker compose up -d --build --wait` (or restart the containers after replacing the bind-mounted source).
- **Dependency update**: changes to `app/core/package.json`/lockfile, adapter dependencies or WebDAV requirements require a rebuild: `docker compose build --pull && docker compose up -d --wait`.
- **Rollback**: check out the previous good commit and restart; if the database schema changed, restore the backup taken before the upgrade. For WebDAV, an upgrade that introduced all-accounts credentials requires restoring the pre-upgrade database before running older code, not only swapping the image.
- **Release identity**: `/version` and `/settings` report version, commit, build time, deploy time and asset hashes. The build/deploy identity and cache-busting contract are documented in [RELEASE.md](RELEASE.md).

## 8. Verify the deployment

```bash
# Core and provider health
curl -fsS https://pan.example.com/healthz
curl -fsS https://pan.example.com/version
docker compose ps
docker compose logs --tail=100 app webdav baidu-adapter quark-adapter

# MCP discovery (no credentials needed)
curl -fsS https://pan.example.com/.well-known/oauth-protected-resource/mcp
curl -fsS https://pan.example.com/.well-known/oauth-authorization-server
```

If you need to check WebDAV beyond a browser, run the smoke script against a test credential (it creates and removes its own directory) — see [webdav.md](webdav.md) and [OPERATIONS.md](OPERATIONS.md).

For problems or planned maintenance, continue with [OPERATIONS.md](OPERATIONS.md) and [SECURITY.md](SECURITY.md).
