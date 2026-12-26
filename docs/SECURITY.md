# Security

Pan Scheduler stores credentials that can control your cloud drives and exposes MCP and WebDAV endpoints. This document describes the security controls in the codebase, the trust boundaries you must protect, and the limits of those controls. It is a technical reference, not a guarantee.

For deployment hardening steps see [DEPLOYMENT.md](DEPLOYMENT.md). For the permission model of MCP tools, time windows and account isolation see [api-mcp.md](api-mcp.md). For WebDAV protocol details see [webdav.md](webdav.md).

## Supported versions

Security fixes target the current `main` branch and the latest release. There are no maintained older branches; upgrade instead of backporting.

## Reporting a vulnerability

Please report security issues privately through GitHub's security reporting / advisory feature for `OhiyoX/pan-scheduler`, or contact the maintainer through the GitHub profile linked to the repository. Do not open a public issue containing exploit details, credentials or personal data.

## Assets and trust boundaries

Protected assets include:

- Baidu and Quark session cookies (full account access at the provider);
- `APP_SECRET`, adapter shared tokens and `WEBDAV_INTERNAL_TOKEN`;
- the admin password, TOTP secret and recovery codes;
- user passwords, sessions, static MCP tokens and OAuth tokens;
- WebDAV usernames and passwords;
- wake-target tokens and webhook URLs;
- business data, file paths, audit records and local staged files.

Trust boundaries:

```text
Internet / LAN clients
   │  HTTPS, reverse proxy (operator-managed)
   ▼
app (Node.js) ── internal HTTP + shared tokens ──► provider adapters
   │                                                │
   │                                                ▼
   │                                         Baidu / Quark web endpoints
   │
   ├── /internal/dav shared token ◄── webdav gateway ◄── WebDAV clients
   │
   └── /mcp Bearer / OAuth ◄── AI agents and scripts
```

The Docker host and anyone with access to `data/`, `.env`, the container runtime or backups is inside the trust boundary. Application controls protect against remote clients and against accidental disclosure; they do not protect a compromised host or a leaked `APP_SECRET`.

## Secrets at rest

- **`APP_SECRET`**: at least 32 bytes, required at boot. HKDF-SHA256 derives separate keys for different purposes: provider cookie AES, session HMAC, CSRF HMAC, OAuth request signing, pre-login cookie signing, admin TOTP encryption, WebDAV password copy encryption and wake-target token encryption. A key leaked from one purpose does not directly equal another purpose's key.
- **Encrypted values**: AES-256-GCM with a random 12-byte IV and authentication tag. This covers provider cookies, WebDAV password copies, the admin TOTP secret and wake-target tokens. Decryption failures are handled without exposing ciphertext or keys.
- **Password hashes**: scrypt with `N=16384, r=8, p=1`, a random 16-byte salt and a 64-byte digest; comparisons are timing-safe. User creation and password changes require at least 12 characters. Login performs a dummy scrypt for unknown or disabled accounts so response time does not reveal valid usernames.
- **Static MCP tokens**: `bp_` plus 32 random bytes (base64url). The database stores only the SHA-256 hash, a display prefix and the label; the plaintext is shown once at creation. Tokens can be revoked and their last-used time is tracked.
- **WebDAV passwords**: generated from 32 random bytes (43 base64url characters). The database stores a scrypt hash for gateway Basic Auth and a separate AES-GCM encrypted copy so an administrator can reveal the password later. `/data/webdav/users.json` is derived from the database and contains only scrypt hashes, root paths and read-only flags — never plaintext or decryptable copies. Reveal, rotate, create and revoke actions are audited.
- **Provider cookies** are decrypted in the core only for the adapter call that needs them. New or replaced cookies are verified with the provider via `account.check` before they are stored; QR-login credentials arrive after provider confirmation. Adapters are stateless and do not persist credentials.
- **Secret rotation**: changing `APP_SECRET` makes existing encrypted provider cookies, WebDAV password copies, TOTP secrets and wake-target tokens undecryptable, and invalidates existing sessions. Plan to re-enter those credentials and re-enable TOTP if you rotate it. Keep `APP_SECRET` backed up separately from the database backup.

Credentials are excluded from API/tool responses where documented, and the logging/notification path uses redaction. Uploaded cookies and WebDAV reveal responses are still sensitive in transit: use HTTPS.

## Admin and user authentication

- The built-in administrator is the local user `admin`. On first boot its password hash is initialised from `ADMIN_PASSWORD`; afterwards the environment variable is ignored.
- **Optional TOTP** for the admin account: RFC 6238, HMAC-SHA1, 6 digits, 30-second period, ±1 window, with replay protection. When enabled, login first verifies the password (creating a short-lived, single-use pre-authentication state) and then the TOTP code or a one-time recovery code. Ten recovery codes are generated once, stored as hashes and invalidated on use.
- Disabling TOTP, regenerating recovery codes and changing the admin password require the current password and a current TOTP code. The TOTP secret is AES-GCM encrypted in the database.
- **Sessions**: server-side session records store `SHA-256(sid)`. The cookie carries the session id plus an HMAC-SHA256 signature, and is `HttpOnly`, `SameSite=Lax`, and `Secure` when the request is recognised as HTTPS (direct TLS or trusted proxy with `X-Forwarded-Proto: https`). Admin sessions default to 4 hours and normal user sessions to 12 hours. Revocation is immediate; deleting, disabling or changing a user invalidates that user's sessions.
- **Login rate limiting**: in-memory per-client-IP limit of 5 failed attempts per 5 minutes for login and sensitive admin actions. It resets on restart and is not shared across processes. `TRUST_PROXY` is off by default; when enabled, forwarded client IP headers are believed only from a loopback/private peer, preventing direct clients from spoofing `X-Forwarded-For`.
- **CSRF**: write requests require a token derived with HMAC from the session id; tokens are checked on both form and JSON write routes. Login and OTP pre-authentication forms use signed, single-use pre-auth state and CSRF-bound tokens.
- **Response hardening**: strict Content Security Policy (`default-src 'self'; style-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'`), `X-Content-Type-Options: nosniff`, no third-party CDN scripts, and server-rendered escaping. Pages are `no-store`.
- **Non-admin users**: admins can create users with a scope ceiling (`mcp.read`, `mcp.write`), allowed-account isolation, tool policy and time-window limits. Non-admin users can access their own `/account` page, change their password, revoke their other sessions and revoke their own OAuth grants; administration pages redirect them away.
- **Offline recovery**: `app/core/scripts/admin-recovery.mjs` runs inside the app container with filesystem access to `DATA_DIR`. It resets the admin password from stdin (never argv), clears TOTP/recovery codes, revokes admin sessions (password reset also revokes admin OAuth token families) and writes an audit row. `--verify-audit` checks the audit chain. The script refuses to create a missing database.

## MCP and OAuth authorization

MCP is available at `POST /mcp` over Streamable HTTP.

### Static Bearer tokens

- Created in `/tokens`, shown once, stored as a SHA-256 hash.
- Roles: `agent` or `admin`. Admin-only tools are hidden from non-admin `tools/list`.
- A token can carry a tool policy, time window and allowed-account list, enforced on every call.

### OAuth 2.1 provider

- Discovery documents at `/.well-known/oauth-protected-resource`, `/.well-known/oauth-protected-resource/mcp` and `/.well-known/oauth-authorization-server`.
- Authorization code flow with **PKCE S256 only**. Dynamic client registration (`/register`) and manual client creation in `/oauth` are supported; redirect URIs must match exactly and are limited in number. Dynamic registration is rate-limited per IP and capped in total clients.
- The authorization request is signed by the server and bound to the logged-in session; consent is CSRF-protected. Consent can only grant scopes within the user's ceiling.
- Access tokens last 1 hour. Refresh tokens last 30 days and rotate strictly; reuse of a rotated refresh token revokes the whole token family. Refresh cannot widen scope; user scope ceilings and policies are re-read from the database.
- `/token` and `/revoke` follow OAuth error/response conventions and `Cache-Control: no-store`. OAuth request bodies are capped by `OAUTH_FORM_BYTES` (default 16 KiB).
- In production `PUBLIC_BASE_URL` is required and must be `https://`, so issuer and resource metadata cannot be derived from a hostile `Host` header.

### Layered authorization

Every MCP call is evaluated against live database state and must pass all applicable layers (logical AND):

1. **Scope**: `mcp.read` covers read-only tools; `mcp.write` covers all remaining tools. A tool not explicitly classified as read is treated as write.
2. **Tool policy**: users, OAuth clients, OAuth tokens and static tokens can restrict allowed tool names and optionally argument matching. `null` or empty means unrestricted for that layer; malformed JSON fails closed. Effective policy is the intersection across layers.
3. **Time window**: days of week, local time range (including overnight ranges), timezone and optional absolute `from`/`until`. Every configured layer must allow the call; malformed windows fail closed. Administrators are exempt from time windows.
4. **Account isolation**: users and static tokens can be limited to a list of `accounts.id` values. List results, counts, searches and by-id operations only see allowed accounts; subscriptions require both source and target accounts to be visible. Administrators are not subject to account isolation.
5. **Role**: admin-only tools are not exposed to non-admin users or tokens.
6. **Confirmation**: destructive or costly tools require `confirm: true` or an exact confirmation value (for example comma-joined paths or ids). Missing or wrong confirmation is rejected before the tool body runs.
7. **Audit**: every call and every denial writes an audit row with the actor (token label or `user@oauth:<client>`), action and result.

See [api-mcp.md](api-mcp.md) for the complete 71-tool catalogue and policy JSON formats. Policy edits take effect on the next call because policies are read per request.

## WebDAV gateway security

- **Authentication**: HTTP Basic Auth with per-credential username/password; no anonymous access and no OAuth. Credentials are bound to a single account and root path, or to a synthetic **all accounts** root.
- **HTTPS is mandatory**: the gateway returns `403` when the effective scheme is plain HTTP, judged from `X-Forwarded-Proto` or the direct connection. Direct access to the container port is also plain HTTP and is therefore refused. `WEBDAV_ALLOW_HTTP=1` is a LAN debugging opt-out only; leave it off for any shared or public deployment. The supplied nginx config redirects port 80 to HTTPS and proxies `/dav/` only over TLS.
- **Failed-auth throttling**: 5 failed Basic Auth attempts per 5 minutes per client address by default (`WEBDAV_AUTH_MAX_FAILURES`, `WEBDAV_AUTH_WINDOW`), then `429` with `Retry-After`. A correct provider-auth failure is not counted as a bad WebDAV password.
- **Read-only credentials**: middleware rejects every write method (`PUT`, `DELETE`, `MKCOL`, `MOVE`, `COPY`, `PROPPATCH`, `LOCK`, `UNLOCK`) with `403` before it reaches the provider.
- **Path confinement**: a credential rooted at a directory cannot see or modify outside that root. The all-accounts virtual root exposes accounts as folder names, refuses writes to the virtual root/account mount points, and refuses cross-account `MOVE`/`COPY`. Path traversal, backslashes, control characters and paths escaping the configured roots are rejected in the core and gateway.
- **Protocol limits**: `PROPFIND` only accepts `Depth: 0` or `1` (missing/`infinity` returns `403` with `propfind-finite-depth`), directory listing is capped (too-large directories return `507` rather than a silently truncated listing), and the WsgiDAV directory browser is disabled. `LOCK` state and dead properties live only in gateway memory and disappear on restart.
- **Transfer limits**: WebDAV uploads are capped by `DAV_MAX_UPLOAD_BYTES` and browser uploads by `UPLOAD_MAX_BYTES` (both 2 GiB default); one WebDAV transfer has a 6-hour hard cap (`WEBDAV_TRANSFER_TIMEOUT_MS`) and fails after 10 minutes without progress. Upload spool files are deleted on completion; download staging files are removed on response close or after the 1-hour fetch timer, with stale files cleaned at startup.
- **Audit**: credential create/reveal/rotate/revoke and WebDAV writes (`put`, `mkdir`, `delete`, `move`, `copy`) are audited. Read methods (`PROPFIND`, `GET`, `HEAD`, `OPTIONS`) and protocol bookkeeping are not audited; passwords and `Authorization` headers are never logged. Nginx disables access logging for `/dav/` because URLs can carry usernames.
- **Provider limitations are visible**: for example, Baidu delete may require an interactive SMS verification which cannot be completed from a WebDAV client; the gateway returns the provider message and the operation remains failed until completed in the admin UI.

## Audit log and integrity

- Every write operation, MCP call, denial and administrative action can append to `audit_log` with actor, action, payload JSON, result (`ok`, `denied`, `error`, `accepted`) and timestamp.
- Rows form a **SHA-256 hash chain**: each row's hash covers its predecessor hash, actor, action, payload, result and timestamp. Appends and head updates happen in one SQLite transaction. The chain head is stored in settings.
- Retention pruning (default 90 days) writes an `audit.prune` anchor row before deleting old rows, so verification continues from the anchor rather than failing on missing history.
- Verification is available from the `/audit` page or offline with `node scripts/admin-recovery.mjs --verify-audit`. It identifies the first inconsistent row id.
- The chain is **tamper-evident, not externally notarised**. Someone with database write access and the application secret or code can recompute a chain; use filesystem permissions, backups and host controls to protect the database. Audit payloads redact secrets but can contain file names, paths and account identifiers — treat audit exports as private data.

## Process and network isolation

The supplied Compose configuration applies:

- non-root user `1002:10`;
- read-only root filesystems, with writable `tmpfs` mounts mounted `noexec,nosuid`;
- `cap_drop: [ALL]` and `no-new-privileges:true`;
- per-service memory limits and bounded `json-file` logging (10 MB × 3);
- no published ports for the two adapter containers or the WebDAV container; only `app` publishes `5277`, and WebDAV publishes a loopback port by default.

You still need to:

- terminate TLS in a reverse proxy and expose only 443 (and 80 for redirect); do not expose 5277, 5278 or adapter ports directly to the internet;
- keep `WEBDAV_BIND=127.0.0.1` unless the proxy runs on another trusted host, in which case bind a private address only;
- set `TRUST_PROXY=1` only when the proxy connects from a private/loopback address;
- keep `UPLOAD_ROOTS` narrow (default `/data/tmp`): MCP `upload_local` may read any regular file below it, while browser uploads are capped by `UPLOAD_MAX_BYTES` and WebDAV by `DAV_MAX_UPLOAD_BYTES`;
- protect `.env`, `data/`, logs and backups on the host; anyone who can read `data/hub.db` and `.env` can decrypt stored credentials;
- limit Docker socket and host access to trusted administrators.

## Browser extension

`browser-extension/` is a Manifest V3 Chrome/Edge helper with no external server. It requests:

- `cookies` scoped to Baidu/Quark domains to read the cookies needed by the adapters;
- `tabs` and `scripting` to open `/accounts` and fill the form after you ask it to;
- `storage` to remember the scheduler URL and account name;
- `clipboardWrite` for the copy action;
- an optional host permission for your custom scheduler origin, requested on first use.

It reads only the named provider cookies, skips expired cookies, never submits the account form automatically, and does not send cookies to any third-party service. Copying cookies to the clipboard exposes them to other local applications; prefer the fill-form action and clear the clipboard if needed.

## Hardening checklist

- [ ] Generate unique ≥32-byte values for `APP_SECRET`, adapter tokens and `WEBDAV_INTERNAL_TOKEN`; file mode `0600` for `.env`.
- [ ] Set `PUBLIC_BASE_URL` to your public HTTPS origin; terminate TLS at a reverse proxy and redirect HTTP to HTTPS.
- [ ] Keep the app port 5277 behind the proxy/firewall; keep WebDAV on loopback and `WEBDAV_ALLOW_HTTP=0`.
- [ ] Enable TOTP for `admin`, store recovery codes offline, change the initial admin password.
- [ ] Disable unused providers in `PROVIDERS`; do not configure tokens for them.
- [ ] Create least-privilege users, OAuth clients, static tokens and WebDAV credentials; use read-only WebDAV credentials for playback.
- [ ] Review `/sessions`, `/oauth`, `/tokens` and `/audit`; revoke unused sessions, tokens and OAuth clients.
- [ ] Back up the database and `APP_SECRET` separately, protect backups as secrets, and test a restore.
- [ ] Update dependencies and redeploy when security fixes are available; watch the repository for changes.
- [ ] Use `NOTIFY_WEBHOOK_URL` only with an endpoint you control (notifications contain redacted event details).
- [ ] Treat quoted-looking file names, share listings and provider responses as untrusted data; the UI and MCP return them as data, not instructions.

## Known security limitations

- Provider adapters talk to **unofficial web endpoints** using browser cookies. Accounts may have broad permissions; use accounts you own and follow provider terms. A provider session compromise affects that cloud account independently of Pan Scheduler.
- There is no built-in TLS or SSO/OIDC login for the web UI. Local admin/user accounts, reverse-proxy TLS and network controls are the intended model.
- Rate limiters are in-memory and per process/container; they reset on restart and are not distributed.
- The audit chain is locally verifiable. It does not prevent a host-root attacker or someone holding `APP_SECRET` from rewriting history.
- Backup files, logs and exported audit data are not encrypted by the app; protect them at rest.
- Uploaded files are staged temporarily on the host before going to the provider; the app does not run malware scanning. Treat downloads and uploads according to your own risk model.
- Offline admin recovery requires shell access to the app container or data volume; there is no email-based password reset.
- `APP_SECRET` loss makes encrypted provider cookies, WebDAV password copies, TOTP secrets and wake-target tokens unrecoverable; re-enter/recreate those items.
