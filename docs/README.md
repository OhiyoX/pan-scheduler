# Documentation

Pan Scheduler documentation is organised by task. Start with the root [README](../README.md) for the product overview and demo gallery, then use the table below.

Some existing reference pages (HTTP routes, MCP tools, adapter contract, WebDAV, UI design system and release rules) are written in Simplified Chinese; the architecture, deployment, operations, security and testing guides are in English. Commands, identifiers and field names are the same in both.

## Wiki

A task-oriented mirror of these guides is published at the [GitHub Wiki](https://github.com/OhiyoX/pan-scheduler/wiki) (Home, Architecture, Deployment, Operations, Security, MCP and OAuth, WebDAV, Testing, Search and directories). Use the repository docs as the source of truth for code-level details; the wiki gives quick navigation and summaries.

## Getting started

| Document | What it covers |
| --- | --- |
| [README](../README.md) | Product overview, selling points, demo screenshots, quick start, honest limits, MCP quick reference. English + 简体中文. |
| [ARCHITECTURE.md](ARCHITECTURE.md) | Runtime topology, core process, background workers, storage layout, provider adapters, subscription pipeline, MCP/OAuth and WebDAV architecture. |
| [DEPLOYMENT.md](DEPLOYMENT.md) | Docker Compose setup, `.env` reference, directory ownership, HTTPS reverse proxy, optional installer, browser extension, upgrades and rollbacks. |
| [DEMO.md](DEMO.md) | Demo walkthrough and screenshot capture/publishing rules. |
| [media/](media/) | Screenshots used by the README, captured from a synthetic local fixture. |

## Reference

| Document | What it covers |
| --- | --- |
| [SEARCH_AND_DIRECTORIES.md](SEARCH_AND_DIRECTORIES.md) | Search index and query log, sweep keyword plan, known-directory suggestions, directory picker cache, ranking rules and limits. |
| [api-http.md](api-http.md) | HTML routes, JSON API, authentication, CSRF, OAuth endpoints, uploads, cache headers and error conventions. |
| [api-mcp.md](api-mcp.md) | All 71 MCP tools, authorization layers (scope, tool policy, time windows, account isolation), confirmation rules and audit semantics. |
| [api-adapter.md](api-adapter.md) | Adapter `/v1/*` HTTP contract, capability manifests, endpoints, error envelope and known limits. |
| [webdav.md](webdav.md) | WebDAV credentials, client examples (curl/rclone/Infuse), HTTPS enforcement, depth rules, disk lifecycle, provider limits, caching and smoke script. |
| [UI_DESIGN_SYSTEM.md](UI_DESIGN_SYSTEM.md) | UX/UI hard constraints: layout, tokens, components, responsive/mobile rules, focus, motion and accessibility. |
| [RELEASE.md](RELEASE.md) | Release number, commit/build/deploy identity and immutable static asset cache busting. |
| [third-party-assets.md](third-party-assets.md) | Vendored browser assets and their licenses. |
| [../browser-extension/README.md](../browser-extension/README.md) | Chrome/Edge cookie helper installation, usage and permissions. |

## Operations and security

| Document | What it covers |
| --- | --- |
| [SECURITY.md](SECURITY.md) | Secret storage and encryption, authentication/sessions/TOTP, MCP/OAuth authorization, WebDAV security, audit chain, process isolation, hardening checklist and security limitations. |
| [OPERATIONS.md](OPERATIONS.md) | Health checks, automatic recovery, troubleshooting by symptom, audit verification, maintenance tasks, backup/restore and upgrade/rollback checklist. |
| [TESTING.md](TESTING.md) | Test suites, commands, recorded counts, coverage areas, manual browser checks and what is not covered. |

## Repository entry points

- [`app/core/`](../app/core/) — Node.js 24 core (SSR UI, JSON API, MCP, OAuth, scheduler, workers, SQLite).
- [`app/adapters/baidu/`](../app/adapters/baidu/) — Python Baidu adapter.
- [`app/adapters/quark/`](../app/adapters/quark/) — Python Quark adapter.
- [`app/webdav/`](../app/webdav/) — WsgiDAV gateway.
- [`browser-extension/`](../browser-extension/) — Chrome/Edge Manifest V3 cookie helper.
- [`deploy/`](../deploy/) — Dockerfiles, nginx WebDAV examples and optional SSH installer.
- [`.env.example`](../.env.example) — annotated environment reference.

## Historical design material

[`ui-proto/`](ui-proto/) contains an early structural UI prototype and its README. It is kept as historical reference, not a running build; the implemented design contract is [UI_DESIGN_SYSTEM.md](UI_DESIGN_SYSTEM.md).
