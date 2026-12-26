# Demo tour and screenshot guide

The README gallery is captured from a local build running on a **synthetic demo fixture** — no real accounts, cookies, shares, tokens or personal paths. Every screenshot preserves the real app chrome and layout; fake data is used only to show the states.

## Gallery in the README

| File | Page | What it demonstrates |
| --- | --- | --- |
| `docs/media/overview.webp` | `/` (dark, desktop) | Dashboard: account/subscription/queue stats, recent runs with partial/failed/success states, provider health and quick actions |
| `docs/media/subscriptions.webp` | `/subscriptions` (light, desktop) | Subscription list: tags, source → target, native/relay/auto mode, cron, last check and status |
| `docs/media/relays.webp` | `/relays` (dark, desktop) | Cross-cloud relay queue: route, stage, progress and target path across queued / downloading / uploading / failed / uploaded |
| `docs/media/downloads.webp` | `/downloads` (dark, desktop) | NAS download queue: queued, done, failed and downloading rows with progress, speed and local path |
| `docs/media/oauth-permissions.webp` | `/oauth` (light, desktop) | OAuth client drawer: scopes, tool allow-list, time window, active tokens and policy editor for MCP access control |
| `docs/media/files.webp` | `/files` (dark, desktop) | Cloud file manager: folders/files, size, modified time, selection toolbar, shares and recycle navigation |
| `docs/media/mobile.webp` | `/` (dark, 390px mobile) | Responsive overview: 2×2 stat cards, mobile run cards and five-key bottom navigation |

## 60-second demo walkthrough

1. Open the overview: point out the queue counts, recent run outcomes and online adapters.
2. Open Subscriptions: show a subscription's tags, transfer mode, schedule and status; open it to run or preview.
3. Open Relays or Downloads: show a file moving through download → upload stages with live progress and retry actions.
4. Open WebDAV: show credentials for one account and for all accounts, read-only mode and how to view a password again.
5. Open OAuth: show a client limited to a handful of tools and working hours, then the active access/refresh tokens.
6. Open Tokens / Users / Security: show scoped access, TOTP and the audit trail.
7. Open `/` at phone width: show the bottom navigation, cards and bottom-sheet interaction.

For an MCP demo, connect a compatible client through OAuth or a static Bearer token, call `tools/list`, run a read-only tool such as `list_subscriptions` or `search_drive`, then show the audit row. For WebDAV, connect `rclone` or a media player to `/dav/<username>/` with HTTPS.

## Capture rules

- Use the current release and real server-rendered pages; do not fabricate UI states or edit screenshots to imply features that do not exist.
- Use synthetic account names, subscription names, paths, share links, tokens and timestamps. Never show real cookies, tokens, QR codes, OAuth codes, personal paths, internal hostnames or private IP addresses.
- Keep provider names and generic demo paths (for example `/影音/示例剧集`) so the capability is clear.
- Capture desktop at a consistent 1440×900 viewport (the content column is centred) and mobile at 390×844; do not crop app chrome.
- Export as WebP under `docs/media/`, keep under ~900px wide for desktop hero images and ~250–430px display width in the gallery; compress to keep each image under ~150 KB.
- Add concise alt text and captions; label synthetic data as synthetic.
- If a screenshot shows a future/anonymised UI from `docs/ui-proto/`, mark it as a prototype — it is historical design reference, not a running build.

## README publishing gate

Only add a screenshot to the README after confirming it reflects the current build, loads from `docs/media/`, has meaningful alt text and shows no real credentials or personal data. When the UI changes, replace the affected image rather than leaving an outdated one beside new copy.
