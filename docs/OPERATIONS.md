# Operations

This is the day-2 runbook: how to check health, what the app retries automatically, how to recover from common failures, and how to back up and restore. For installation see [DEPLOYMENT.md](DEPLOYMENT.md); for security controls see [SECURITY.md](SECURITY.md); for WebDAV protocol details see [webdav.md](webdav.md).

All commands below assume you are in the repository root with `docker-compose.yaml` and `.env` present. Service names are `app`, `webdav`, `baidu-adapter` and `quark-adapter`.

## 1. First checks

```bash
docker compose ps
docker compose logs --tail=120 app
curl -fsS http://127.0.0.1:5277/healthz
curl -fsS http://127.0.0.1:5277/version
```

- `/healthz` returning `{"status":"ok"}` means the Node process is serving HTTP.
- `/version` is the authoritative answer for what is deployed: version, commit, build time, deploy time and asset CSS/JS hashes. If the commit is `unknown`, the deployment did not provide release metadata (see [RELEASE.md](RELEASE.md)).
- `/settings` in the admin UI shows the same release identity and resource hashes.
- Provider availability is separate from app health: the app can answer `/healthz` while one adapter is down. Check **`/providers`** or call the provider health check from the UI/MCP.

Useful admin pages: `/` (overview and queues), `/runs` and `/runs/:id` (run and per-item outcomes), `/downloads`, `/relays`, `/accounts`, `/providers`, `/wake` (tasks, targets and recent deliveries), `/audit`, `/settings`.

## 2. Automatic recovery and background jobs

The app is designed to keep working from database state after a crash or restart.

| Situation | Automatic behaviour | What you may need to do |
| --- | --- | --- |
| App restart while runs/downloads/relays are active | Startup recovery resets active work to resumable states; adapters resume where the protocol allows | Check queues; retry terminal failures |
| Provider adapter unavailable at boot or later | Registry marks provider down; core still starts; runs fail with `ADAPTER_UNAVAILABLE` without pausing the subscription; registry refreshes every 60 s | Fix the adapter container/credentials; check `/providers` |
| Provider cookie/session expired | A run that hits auth expiry marks the account `auth_error` and parks its subscriptions; the 6-hour account checker independently refreshes quota/status, marks `auth_error` on a dead cookie and emits one `account_auth_error` on transition (it does not park subscription rows itself) | Re-authenticate the account in `/accounts` (new cookie or Baidu QR login/re-login), then enable the account and any parked subscriptions again |
| Invalid share link | Subscription marked invalid and disabled | Edit the subscription with a valid share URL/passcode and re-enable |
| Rate limit or network error | Errors normalised; subscription network failures retry after 5, 15, 30 and 60 minutes before returning to cron; download/relay jobs retry up to 3 attempts with exponential backoff (30 s base, capped at 1 h); terminal errors skip retrying | Check provider status and logs; manual retry is available in the queue |
| Low disk space | New downloads pause below 10 GiB free and relays below 20 GiB free; `disk_low` notifications are emitted | Free space; work resumes on later ticks |
| Relay upload/download failure | Partial staging is kept; retry up to 3 attempts; successful handoff deletes staging | Inspect `/relays`; retry or cancel; stale `.relay` staging for terminal jobs is swept after 24 h |
| Wake batch delivery | Saved/downloaded items are batched and delivered to targets; each delivery retries up to 3 times with 1 s / 5 s / 30 s backoff and the final result (HTTP status, duration, error) is recorded | Check `/wake` recent deliveries for HTTP status and error |
| Audit retention | Hourly maintenance prunes rows older than `AUDIT_RETENTION_DAYS` (default 90) after writing an `audit.prune` anchor | Verify chain from `/audit` or CLI |
| Expired/revoked tokens and sessions | Hourly cleanup deletes rows past expiry and old revoked rows after a 30-day grace period; unused auth codes expire | Review `/sessions`, `/oauth`, `/tokens` |
| Search index | The sweeper runs up to 24 keywords derived from subscription names and `target_dir` leaves (default every 6 h, `INDEX_SWEEP_HOURS`) on the first healthy account with `own.search` (both Baidu and Quark declare it); generic and one-character keywords are skipped; Baidu returns one fuzzy ~500-row window, Quark's adapter caps one call at 100 rows; it is not a full crawl | Run a search sweep from `/search` or MCP `sweep_search_index`; inspect coverage and truncation in `/search?tab=index` |
| Directory picker / suggestions | Picker listings are cached per `(provider, account, path)` for 10 minutes and refresh in the background; save-directory suggestions come from the local known-directory index without calling the provider | Use `浏览网盘目录` to refresh; submit re-checks the parent with `refresh=1`; see [SEARCH_AND_DIRECTORIES.md](SEARCH_AND_DIRECTORIES.md) |
| Upload spool / WebDAV staging | Startup sweeps stale upload files and WebDAV staging older than 24 h; WebDAV download staging also has a 1 h timer | Check free space under `/data/tmp` and `/downloads/.webdav` |

Notifications are best-effort JSON POSTs to `NOTIFY_WEBHOOK_URL` with a 5-second timeout; failures are logged as warnings. Event kinds emitted are `run_summary`, `run_failed`, `download_failed`, `relay_failed`, `disk_low`, `account_auth_error`, `relay_cleanup_failed` and `relay_cleanup_skipped`. Batch-wake deliveries are separate: they are retried to their configured targets and recorded in `wake_deliveries`. Payloads are redacted but can still contain account names, paths or item ids — send them only to an endpoint you control.

## 3. Troubleshooting by symptom

### App does not start or health check fails

1. Read the startup error: `docker compose logs --tail=100 app`.
2. Common configuration failures:
   - `APP_SECRET must be at least 32 bytes`;
   - `PUBLIC_BASE_URL is required when NODE_ENV=production` or `PUBLIC_BASE_URL must use https` / no path allowed;
   - `BAIDU_ADAPTER_URL` / `QUARK_ADAPTER_URL` or the matching token missing for a provider listed in `PROVIDERS`;
   - `WEBDAV_INTERNAL_TOKEN` missing (compose requires it).
3. Check filesystem ownership for `./data` and the download root (`1002:10` by default) and that the disk is not full.
4. If the container exits after a schema migration error, do not delete the database. Restore the pre-upgrade backup (see §7) or fix the migration before retrying.
5. Check port 5277 is not occupied on the host.

### Provider shows down / adapter unhealthy

```bash
docker compose ps baidu-adapter quark-adapter
docker compose logs --tail=100 baidu-adapter quark-adapter
```

Then open `/providers` (or use the provider check action) to refresh the manifest. Remember:

- Adapter ports are intentionally not published to the host. Use container health status and logs, not a host port check.
- A provider depends on its account cookie; provider web changes can break an adapter until the image is updated.
- If only one provider is needed, set `PROVIDERS` to that provider and configure only its tokens.

### Account shows auth error / scheduling stops

- Re-enter a fresh provider cookie in `/accounts` (use the browser extension to fill the form, then review and submit), or use QR login for capabilities that support it.
- Re-enable the account/subscriptions if they were paused.
- The account checker only re-checks every 6 hours; you can trigger a check from `/accounts` or MCP `check_account`.
- Provider sessions can expire or be invalidated by provider risk controls; there is no way to avoid periodic re-authentication.

### A subscription run fails or saves nothing new

- Open `/runs/:id` to see per-item outcomes; the run details show saved paths, skips and errors.
- `AUTH_EXPIRED`: refresh the source/target account credential.
- `SHARE_INVALID`: share link or extract code is invalid, or the share was cancelled. Edit the subscription and re-enable it.
- `RATE_LIMITED` / `NETWORK_ERROR`: transient; let retry/backoff run or retry later.
- `ADAPTER_UNAVAILABLE`: fix the provider service and retry.
- `CAPABILITY_UNSUPPORTED`: the selected account/provider does not declare a capability the chosen mode needs; change transfer mode or provider.
- Nothing new saved: confirm items were actually added to the share, check include/exclude filters with a preview, and remember known items are deduplicated by provider key.
- Placement suggestions are advisory only; the machine proposes, and a human or agent must apply them. They do not move files on their own unless an explicit apply action is taken.

### Directory picker, suggestions or search index problems

- **Save-directory suggestions are missing a folder or suggest the wrong one**: the suggestion index is built only from paths already recorded in the database — subscription `target_dir` / `source_save_dir`, parent folders of saved/staged items, and parent folders of download destinations — capped at 600 entries. It is string ranking, not semantic search and not a drive crawl. Browse to a new folder with the directory picker or save a subscription there; use MCP `suggest_save_dirs` only for callers allowed to see those accounts (account isolation is enforced there).
- **Directory picker shows an old listing or a deleted folder**: listings are cached for 10 minutes; opening the picker shows cached entries then refreshes in the background. Submitting a subscription re-lists the parent with `refresh=1` and refuses a missing leaf inline. A network error during that check does not block saving (no answer is not a no).
- **Directory picker says `LIST_TOO_LARGE` (422)**: the folder has more subdirectories than the 10-page × 100-entry safety cap. The gateway refuses to cache a truncated list so no directory looks silently deleted. Split the folder in the cloud drive or type the absolute path directly.
- **Search index is empty or sparse**: the index is the union of queries actually asked (web `/search` and sweeps), not a full-drive index. Run queries or a sweep from `/search` (up to 24 keywords from subscription names and `target_dir` leaves; generic names such as `我的转存` / `下载` and one-character names are skipped). The background sweeper runs by default every 6 hours and needs a healthy account whose provider declares `own.search` — both Baidu and Quark declare it. `source_save_dir` and `download_subdir` are not sweep keywords, though recorded download/save paths still feed directory suggestions.
- **Search results say the window is full, are capped, or nothing was found**: Baidu returns one fuzzy window of about 500 rows and ignores paging, so a filled window is marked incomplete and `not found` means unknown. Quark supports paged search, but the adapter caps one call at 100 rows; if its `total` exceeds returned rows, treat the result as partial (the 500-row truncation flag does not fire at 100). A failed query is recorded as failed, not as zero results. Try a more specific filename/folder term, use directory traversal search (`search_files`), or check `only=unrecorded` to hide items already recorded.
- **Search index rows not disappearing**: `drive_index` / `drive_queries` are not pruned by the hourly maintenance job (only audit log and expired credentials have retention). Do not edit these tables manually; back up the database before maintenance.
- **MCP `search_drive` differs from `/search`**: `search_drive` is a direct live, paginated query (default 20, max 100 per page) and does not write the local web search index. MCP `sweep_search_index` runs a recorded sweep. For Quark, one live call still returns at most 100 rows from the adapter; compare `total` with returned rows.

### Download or relay queue stuck

1. **Disk threshold**: downloads require 10 GiB free and relays require 20 GiB free. Free space on the downloads volume, then watch the next 5-second worker tick. `disk_low` events are also logged/notified.
2. **Source drive quota**: relay staging is stored in the source cloud account first. If the source account is full, relay jobs fail or wait; free source space or switch staging paths. There is no automatic source quota pre-check.
3. **Provider rate limit / session expiry**: refresh the account cookie and retry the job.
4. **Stuck or unwanted job**: use retry/cancel in `/downloads` or `/relays`. Do not manually delete files under `/downloads/.relay` for active jobs; terminal or orphaned staging directories older than 24 h are cleaned at startup.
5. **Wrong local path**: local paths are confined to the download root; traversal is rejected rather than written outside it.

### WebDAV client errors

| Client symptom | Check / action |
| --- | --- |
| `403` on every request | Plain HTTP is refused. Use `https://<domain>/dav/<user>/` through the TLS proxy. Do not enable `WEBDAV_ALLOW_HTTP` on a public deployment. Verify `X-Forwarded-Proto` reaches the gateway as `https`. |
| `401` | Wrong username/password, revoked credential, or bound cloud account is disabled/expired. Check `/webdav` and `/accounts`. The password can be revealed from `/webdav` (audited) if you lost it. |
| `429` | Too many failed Basic Auth attempts (default 5 per 5 minutes per client). Wait for `Retry-After`; do not retry with a script in a loop. |
| `403` on writes | The credential is read-only. Create a writable credential if needed. |
| `403` on `PROPFIND` / `Depth: infinity` | Only `Depth: 0` and `1` are supported. Use a client mode that lists directories level by level. |
| `507` | Provider quota exceeded, or the directory has too many entries to list completely (listing limit). Split large directories; the gateway refuses to return a truncated listing. |
| `504` | No transfer progress for 10 minutes, or the 6-hour hard cap was exceeded. Check adapter/provider status and retry. |
| `423 Locked` | Another client holds an in-memory lock; wait or unlock. Locks disappear when the WebDAV container restarts. |
| Copies/moves between accounts fail | Cross-account `MOVE`/`COPY` is refused for the all-accounts credential; download and upload instead. |
| Baidu delete fails with a manual verification message | The provider requires interactive SMS verification. Complete it in the admin **`/files`** page (the `去验证` action where shown) and retry from the client. WebDAV cannot complete the interactive step. |
| Directory changes take a few seconds | Listings are cached for 10 seconds; writes invalidate affected directories. |

Check WebDAV container health and logs:

```bash
docker compose ps webdav
docker compose logs --tail=100 webdav app
```

For an end-to-end protocol check, create a dedicated test credential and run the smoke script. It creates a unique `smoke-…` directory under the credential root, runs the method matrix, and removes the directory in a `finally` block. Use a test credential, not your primary account, and never pass the password as a command-line argument:

```bash
WEBDAV_URL=https://pan.example.com/dav/testuser/ \
WEBDAV_USER=testuser WEBDAV_PASS='<password>' \
node app/core/scripts/webdav-smoke.mjs
```

Exit code `0` means all steps matched; `1` means at least one step failed (the script reports each step); `2` means missing/invalid environment or endpoint. `--keep` preserves the test directory for inspection. On a LAN-only HTTP endpoint you may add `WEBDAV_ALLOW_HTTP=1` to the smoke script command; that does not change the gateway's own setting.

### MCP or OAuth client problems

- **`401` on `/mcp`**: check the `Authorization: Bearer` header. For OAuth, verify discovery documents resolve to your public HTTPS `PUBLIC_BASE_URL`, the client uses PKCE `S256`, and the redirect URI matches exactly.
- **`403 GRANT_DENIED`**: read the message and audit row (`mcp.deny`). The cause is usually a scope ceiling, tool policy, time window, account isolation, or missing confirmation. Policies are intersections: `null`/`[]` is unrestricted at that layer; malformed policy fails closed.
- **A tool is missing from `tools/list`**: it is blocked by policy, scope, role (admin-only), or the provider manifest capability. Tools reappear when policy allows them; no restart is needed for policy changes.
- **Confirmation failures**: destructive tools need `confirm: true` or the exact comma-joined value requested by the tool description.
- **OAuth tokens**: access tokens last 1 hour; refresh tokens last 30 days and rotate on every refresh. Reusing an already-rotated refresh token revokes the whole family. Revoke a client or token from `/oauth` if compromised.
- **Static tokens**: plaintext is shown once at creation; only the hash is stored. If lost, revoke and create a new one in `/tokens`.
- **Time window surprises**: windows use their configured timezone (default `Asia/Shanghai`); administrators are exempt from time windows, but scope and tool policy still apply.

### Admin password or TOTP lost

Use the offline recovery CLI inside the running app container. It reads the existing database at `DATA_DIR` and refuses to create a new empty database. Pass a new password only via stdin (for example from a password manager or a mode-`0600` file); never put it in a command argument or shell history.

```bash
# Reset admin password (reads new password from stdin, min 12 characters)
docker compose exec -T app node scripts/admin-recovery.mjs --password < /secure/new-admin-password

# Clear TOTP secret, recovery codes and replay state
docker compose exec -T app node scripts/admin-recovery.mjs --reset-totp

# Verify the audit hash chain (prints ok, or the first bad row id)
docker compose exec -T app node scripts/admin-recovery.mjs --verify-audit
```

Password reset also revokes admin sessions and admin OAuth token families; TOTP reset revokes admin sessions. Both write an audit row (`admin.recovery.password` / `admin.recovery.totp`) and do not modify business tables. Delete the temporary password file after use. If you lost the WebDAV credential password, reveal or rotate it in `/webdav` instead; if `APP_SECRET` changed, the stored WebDAV password copy cannot be decrypted, so rotate that credential.

## 4. Audit verification and retention

- Open **`/audit`** and use the verification action, or run the CLI command in §3.
- The audit log is a SHA-256 hash chain; the first inconsistent row is reported by id. Deleted old rows are covered by an `audit.prune` anchor row written before pruning.
- Default retention is 90 days (`AUDIT_RETENTION_DAYS`). Shortening retention removes older rows at the next hourly maintenance tick; lengthening it does not recover already-pruned rows.
- Do not edit `audit_log` or settings rows directly. If verification fails, preserve the database for investigation before making changes.

## 5. Logs and observability

```bash
docker compose logs -f --tail=100 app
docker compose logs --tail=100 webdav baidu-adapter quark-adapter
```

- Container log rotation is configured as `json-file`, 10 MB × 3 per service.
- App logs are structured messages for startup, scheduler/worker events, provider refresh failures, maintenance and errors. Secret values are redacted; do not paste full logs with account names/paths into public issues.
- `/healthz` is liveness; `/version` is deployment identity; provider health is in the registry and `/providers`.
- The audit page is the record of who changed what through UI, API, MCP and WebDAV writes. Read operations are generally not audited.

## 6. Common maintenance tasks

- **Re-check accounts**: trigger check in `/accounts`; the background checker also runs every 6 hours.
- **Refresh provider capabilities**: restart core or let the 60-second registry refresh run after an adapter change.
- **Refresh search index**: run a sweep from `/search`; automatic sweeps respect `INDEX_SWEEP_HOURS` (default 6 hours), use at most 24 keywords and are intentionally small. Check `/search?tab=index` for coverage and truncated-window counts.
- **Directory picker cache**: entries expire after 10 minutes per `(provider, account, path)`; `refresh=1` (including subscription submit revalidation) bypasses the cache. Incomplete listings are never cached. Details: [SEARCH_AND_DIRECTORIES.md](SEARCH_AND_DIRECTORIES.md).
- **Rotate WebDAV credential**: use rotate in `/webdav`; the old password stops working immediately and `users.json` is rewritten atomically. Revoke unused credentials rather than leaving them enabled.
- **Revoke sessions/tokens**: `/sessions` (single session, by subject, or all others), `/tokens`, `/oauth` (client tokens or whole client).
- **Change admin password/TOTP**: `/security`; both require current credentials; recovery codes are shown only once when generated.
- **Wake targets**: `/wake` shows tasks, targets and recent deliveries; targets are disabled by default when created and can be enabled explicitly.

## 7. Backup and restore

### What to back up

| Item | Why |
| --- | --- |
| `data/hub.db` (with WAL checkpoint) | All application state, encrypted credentials, policies, audit log. |
| `.env` (or your secret manager entries) | `APP_SECRET` and shared tokens are required to decrypt/use the database. |
| Download directory | Optional: downloaded media/files you want to keep. |
| Reverse-proxy configuration | TLS and WebDAV header/timeout settings. |

`data/webdav/users.json` is derived from the database and rewritten at boot; it is not a separate source of truth. `data/tmp` and `/downloads/.webdav` are staging and can be recreated.

### Consistent SQLite backup

SQLite runs in WAL mode. Either use SQLite's online backup command or stop the app before copying:

```bash
# Preferred: online backup while app is running (sqlite3 CLI required)
sqlite3 data/hub.db ".backup '/secure/backups/hub-$(date +%F-%H%M%S).db'"

# Alternative: stop app first, then copy the database files
docker compose stop app
cp -a data/hub.db* /secure/backups/
docker compose start app
```

Store backups with restrictive permissions and treat them as secrets: they contain password hashes, encrypted credentials and audit data. Back up `APP_SECRET` separately so losing the database host does not lose the ability to decrypt your backups, and do not store the only copy of the key on the same host.

### Restore

1. Stop the app, WebDAV and adapters: `docker compose stop app webdav baidu-adapter quark-adapter`.
2. Put the backed-up `hub.db` in place as `data/hub.db`; remove stale `data/hub.db-wal` and `data/hub.db-shm` from the failed database.
3. Restore the matching `.env`/`APP_SECRET` (encrypted values cannot be read with a different secret).
4. Ensure ownership is `1002:10` (or your configured `user:`).
5. Start: `docker compose up -d --wait`. Check `/healthz`, `/version`, `/audit`, and WebDAV connectivity.

If you restore a database from an older schema, run the matching application version; newer code may migrate it on boot, while older code may reject a newer schema. Back up before every upgrade and before rolling back code across migrations.

## 8. Upgrade and rollback checklist

1. Run the smoke/health checks and inspect `/audit` before the change.
2. Take a database backup and save the current `.env`/release metadata (`/version`).
3. Update code/images and run `docker compose up -d --build --wait`; check all four services healthy and `/version` reports the expected commit.
4. Review `/providers`, active queues, `/runs`, WebDAV smoke (if used) and audit verification.
5. On failure, roll back code and, if migrations ran, restore the pre-upgrade database; verify WebDAV credentials and users.json are consistent.

For release identity and cache busting details see [RELEASE.md](RELEASE.md). For configuration options see [.env.example](../.env.example) and [DEPLOYMENT.md](DEPLOYMENT.md).
