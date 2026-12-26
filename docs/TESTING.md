# Testing

Pan Scheduler ships four automated test suites, one per runtime component. They run fully offline against fixtures, temporary SQLite databases and fake adapters — no Baidu or Quark account is contacted.

## Test suites at a glance

| Component | Command | Test files | Recorded on this snapshot |
| --- | --- | --- | --- |
| Core (`app/core`) | `npm ci && node --test` | 76 | **941 passed** |
| Baidu adapter (`app/adapters/baidu`) | `python3 -m unittest discover -s tests -v` | 6 | **149 passed** |
| Quark adapter (`app/adapters/quark`) | `python3 -m unittest discover -s tests -v` | 3 | **192 passed** |
| WebDAV gateway (`app/webdav`) | `python3 -m unittest discover -s tests -v` | 4 | **190 passed** |

Counts are recorded at publication of this public snapshot (v2.13.5). Run the commands yourself after changes; tests are the source of truth and the count may grow.

## Core suite (Node.js 24)

```bash
cd app/core
npm ci
node --test            # all core tests
# or: npm test
```

The core uses Node's built-in test runner (`node:test`) with no test framework dependency. Installation brings only the two runtime dependencies (`@modelcontextprotocol/sdk`, `zod`).

Coverage includes:

- **Configuration and storage**: environment validation (`config.test.mjs`), schema migrations and repositories (`db.test.mjs`, `repositories.test.mjs`), audit hash chain and retention, token cleanup.
- **Crypto and authentication**: HKDF-derived keys, AES-GCM encryption, scrypt hashing (`crypto.test.mjs`); TOTP vectors, replay and recovery codes; session store, revocation and CSRF; admin password/TOTP/offline recovery (`admin-recovery.test.mjs`).
- **Providers and adapters**: capability registry and manifests, provider configuration, provider client protocol, account bootstrap/check (`registry.test.mjs`, `provider-client.test.mjs`, `account-bootstrap.test.mjs`, `account-check.test.mjs`).
- **Subscriptions and pipeline**: cron and cron text, filters, dedupe, placement suggestions, runner native/relay paths, scheduler leases/backoff, run detail, batch wake (`cron.test.mjs`, `runner-native.test.mjs`, `runner-relay.test.mjs`, `scheduler.test.mjs`, `placement.test.mjs`, `batch-wake.test.mjs`).
- **Search and directory helpers**: search window/truncation/failure recording and annotation ladder including recorded folders (`drive-search.test.mjs`); sweep keyword planning, generic/short keyword filtering and searchable-account selection (`index-sweeper.test.mjs`); save-directory ranking with NFKC/CJK matching, tie-breaks and fallback ordering (`dir-suggest.test.mjs`); directory picker cache reuse, `refresh=1`, pagination and `LIST_TOO_LARGE` refusal (`subscription-native.test.mjs`, `backend-final.test.mjs`); directory suggestion account isolation (`mcp-isolation.test.mjs`); search paging and result operations (`search-pager.test.mjs`, `search-ops.test.mjs`, `integration/search.test.mjs`).
- **Queues**: download worker and relay worker state machines, retries, disk thresholds, cancellation, staging cleanup.
- **Web and UI contracts**: SSR routes and forms, file table rendering, UI token/CSS tests, mobile card/polish rules, sheet drag behaviour, CSP and view assertions (`integration/server.test.mjs`, `ui-redesign.test.mjs`, `mobile-polish.test.mjs`, `ui-refresh*.test.mjs`, `webdav-docs.test.mjs`).
- **MCP and OAuth**: tool catalogue, capability scopes, authorization policies and time windows, account isolation, confirmation, static token auth, OAuth flow/limits/schema, MCP policy/denial audit (`integration/mcp-*.test.mjs`, `unit/mcp-*.test.mjs`, `integration/oauth-flow.test.mjs`, `unit/oauth-*.test.mjs`).
- **Files, WebDAV and extension**: file operations, WebDAV credentials and internal DAV routes, uploads, extension cookie selection (`files.test.mjs`, `webdav-credentials.test.mjs`, `dav-internal.test.mjs`, `upload.test.mjs`, `extension-cookies.test.mjs`).
- **Release identity**: version, asset hashes and immutable URLs (`release-identity.test.mjs`).

Every test runs in a temporary directory/database or uses injected fakes; no test requires external network access.

## Baidu adapter suite (Python 3.10+)

```bash
cd app/adapters/baidu
pip install requests==2.32.3
python3 -m unittest discover -s tests -v
```

The adapter itself is plain HTTP against Baidu web endpoints using only `requests`. Tests cover the client API, downloader, uploader, manifest/capabilities, QR login flow and HTTP server error/envelope handling with fake clients and fixtures. No real cookies are used.

## Quark adapter suite (Python 3.12+)

```bash
cd app/adapters/quark
python3 -m unittest discover -s tests -v
```

The Quark adapter is implemented with the Python standard library only, so no pip install is required. Tests cover the API layer, client operations, share/file/recycle/revision handling and server envelope with fake responses.

## WebDAV gateway suite (Python 3.12+)

```bash
cd app/webdav
pip install -r requirements.txt
python3 -m unittest discover -s tests -v
```

`requirements.txt` pins `wsgidav==4.4.0`, `cheroot==10.0.1` and `requests==2.32.3`. Tests cover:

- Basic Auth verification against the derived `users.json`, hash format compatibility with the core, reload after rotation/revocation, disabled accounts and auth throttling;
- middleware order and guards: HTTPS refusal before password verification, read-only write rejection, finite `PROPFIND` depth, destination prefix normalization, rate limiting;
- path normalization, mount prefixes, virtual all-accounts root and cross-account operation refusal;
- provider mapping to the core API: listing, stat, get/put spool, delete, move/copy, quota and streaming/staging behaviour against a fake core.

## Running everything

From the repository root (after installing the dependencies above):

```bash
(cd app/core && npm ci && node --test)
(cd app/adapters/baidu && pip install requests==2.32.3 && python3 -m unittest discover -s tests -v)
(cd app/adapters/quark && python3 -m unittest discover -s tests -v)
(cd app/webdav && pip install -r requirements.txt && python3 -m unittest discover -s tests -v)
```

There is no bundled CI workflow in this repository; run the suites locally before opening a pull request or upgrading a deployment.

## Manual and browser verification

The repository does not ship a browser automation suite. UI changes should still be verified in a real browser against a local or staging instance using synthetic data:

- desktop (around 1440×900) and mobile (around 390×844);
- light and dark themes;
- keyboard focus, dialogs/drawers, reduced-motion mode and the optional GSAP fallback (the app must work without GSAP);
- loading/empty/error states on changed pages.

The demo capture and screenshot rules are in [DEMO.md](DEMO.md). Do not use real provider cookies, tokens, share links or personal paths in demo fixtures or screenshots.

For deployment verification, `/healthz` and `/version` are the quick probes; the WebDAV smoke script in [OPERATIONS.md](OPERATIONS.md) exercises the WebDAV method matrix against a dedicated test credential and cleans up after itself.

## What is not covered by automated tests

Be honest about these boundaries when making changes:

- **Real provider endpoints**: automated tests use fake clients and fixtures. Provider web APIs can change without notice; a manual account smoke test is still needed for provider changes and after upgrades that touch adapter logic. This includes cloud-search result windows and real directory-listing rate limits; picker paging and suggestion ranking are tested against fakes.
- **Large uploads/downloads**: very large Quark multi-part uploads and multi-gigabyte transfers through real providers are not verified by the automated suites. Do not generalise small-file tests to every provider path.
- **External WebDAV clients**: middleware/provider tests do not replace testing with Infuse, rclone, Finder or Windows Explorer. Client quirks and real provider delete restrictions (for example Baidu SMS verification) require manual smoke testing.
- **Reverse proxy and TLS**: nginx configuration examples are provided but the repository does not test your TLS certificates, proxy timeouts or firewall rules.
- **Crash/power-loss durability**: SQLite transactions and restart recovery are tested with simulated state, not with real power loss or storage failure.
- **OAuth client compatibility**: server flows are tested, but every third-party MCP client behaves differently; check discovery, PKCE, redirect URI matching and token refresh with your client.
- **Accessibility**: UI tests check markup and CSS contracts, not a full assistive-technology audit.
- **Cross-version upgrades**: schema migrations are covered by tests, but real upgrades should be preceded by a database backup and followed by smoke checks as described in [OPERATIONS.md](OPERATIONS.md).

## Adding a test

- Match the existing layout: Node tests live in `app/core/test/unit/` or `integration/` and end in `.test.mjs`; Python tests live in each component's `tests/` directory and use `unittest`.
- Use temporary directories/databases and fake HTTP/provider clients; never add real credentials, cookies, tokens or private hostnames.
- Keep destructive paths covered with denied-before-write assertions, and keep capability-gated endpoints tested with both declared and undeclared capability cases.
- If a behaviour is intentionally not implemented, document the limit in the relevant doc and in [OPERATIONS.md](OPERATIONS.md) or [SECURITY.md](SECURITY.md) rather than writing a test that implies it works.
