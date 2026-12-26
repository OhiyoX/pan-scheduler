# Search index, directory suggestions and picker cache

Pan Scheduler keeps three local helpers that make search and directory selection fast without crawling a cloud drive:

1. a **search index** built only from the queries that were actually run;
2. a **known-directory index** that powers save-directory suggestions;
3. a **directory picker cache** plus in-folder filtering for browsing the real tree.

They are separate structures with different jobs. This page documents what goes into each one, how they are ranked or refreshed, and their limits.

## 1. Known-directory index (save / download destinations)

`app/core/src/domain/dir-suggest.mjs` answers "where should this subscription save its files?" from data the install already has. It does **not** call an adapter or crawl the drive.

### Sources

`collectDirs(db)` builds one deduplicated set of absolute remote paths from:

| Source | Rows used |
| --- | --- |
| Subscriptions | `target_dir` (save directory), `source_save_dir` (relay staging directory) and `download_subdir` when it is an absolute path |
| Saved / staged items | the parent directory of `COALESCE(saved_path, source_path)` from `items` (up to 4,000 rows) |
| NAS download requests | the parent directory of `remote_path` from `downloads` (up to 1,000 rows) |
| Seeds | `/` and the historical default `/我的转存` |

Paths must start with `/`; trailing slashes are stripped, duplicates collapse, and the result is capped at 600 directories. Because it uses recorded saved paths and download destinations, it covers the folders this installation actually files into, including download-only paths that never became a subscription target.

When an account scope is supplied (for MCP callers and native-import suggestions), the query only reads:

- subscriptions whose **source and target** accounts are both visible;
- items whose subscription passes that same filter;
- downloads whose account is visible.

The admin web form is not restricted and can see all directories; MCP tools always apply the caller's allowed-account isolation.

### Ranking

`rankDirs(candidates, query)` is a deterministic local string ranking, not embeddings or fuzzy typo correction:

- Normalise text with NFKC, lowercase, and replace punctuation with spaces, so full-width Latin and punctuation differences do not block a match (for example `ＳＨＯＷ` → `show`).
- Tokenise on spaces, ignoring one-character tokens.
- Each matching token adds a stronger score for an exact folder name than a folder-name substring, a path substring, or a short prefix match; matching more of the query adds a coverage bonus.
- Penalise depth slightly so a shallower folder wins a tie, then break ties by shorter path and locale order.
- If nothing matches, return the first up to five known directories with score `0` so a caller can tell a real recommendation from a fallback.

The exact weights live in `dir-suggest.mjs` and are covered by `test/unit/dir-suggest.test.mjs`. A separate `relevance-v1` algorithm handles per-file placement candidates; see the placement tests and API reference for that ranking.

### Where the index is used

- **Subscription form** (`/subscriptions/new`, `/subscriptions/:id`): save-directory and staging-directory inputs receive the known-directory list (`data-dir-options`). The browser ranks it with the same rules using the subscription name plus what you type, and offers a combobox with the first suggestion marked "推荐". It is advice only; the input remains free-text and the value is saved on submit.
- **Native share import** (`/subscriptions/import`): each row gets a recommended directory when the best score is at least 20; the "识别" action fills the checked rows, and the shared directory field remains the fallback. Nothing is saved until the import form is submitted.
- **MCP `suggest_save_dirs`**: returns `{ suggestions: [{ targetDir, rank }] }`, default 10 (max 50), using the caller's account scope. It is read-only and never changes a subscription.
- **Maintenance script** `app/core/scripts/isolate-target-dirs.mjs`: optional admin utility that proposes per-subscription target directories from stored `saved_path` evidence plus the ranking; dry-run by default, writes only with `APPLY=1`.

Limits: the list only knows directories already present in the database; a brand-new remote folder is not discovered until you browse to it or a subscription/save/download record references it. The candidate set is capped at 600 entries, so a very large history is sampled by insertion order.

## 2. Directory picker cache and in-folder search

The "浏览网盘目录" button walks the provider's real directory tree through `GET /subscriptions/dirs`:

```http
GET /subscriptions/dirs?provider=baidu&account=1&path=/我的转存
GET /subscriptions/dirs?provider=baidu&account=1&path=/我的转存/杂志&refresh=1
```

Response: `{ "path": "...", "dirs": ["/.../A", "/.../B"], "cached": true, "fetchedAt": 1700000000000 }`.

### Cache and page limits

- Listings are stored in SQLite table `dir_cache` keyed by `(provider, account_id, path)` with `entries_json` and `fetched_at`.
- A cached listing is fresh for **10 minutes** (`DIR_CACHE_TTL_MS` in `db/repositories/dir-cache.mjs`). Fresh entries return `cached: true` without an adapter call; `refresh=1` bypasses the cache and rewrites it.
- The server asks the adapter for subdirectories only (`dirs_only: true`) with `page_size: 100` — the provider's real page ceiling — and follows `has_more` for at most 10 pages (1,000 directories).
- If `has_more` is still true after 10 pages, the route returns **422 `LIST_TOO_LARGE`** and does **not** cache a truncated list. Split the directory on the drive or type the path directly.
- Error codes preserve their meaning: `NOT_FOUND` → 404, `AUTH_EXPIRED` / `SECURITY_VERIFICATION` → 409 (with `verifyUrl` when the provider gives one), `NETWORK_ERROR` → 502 with `retryable: true`.
- The picker is used for subscription save/staging directories and for the WebDAV credential root path.

### Browser behaviour

- Opening the picker shows a cached listing immediately (status says it came from the local cache) and refreshes it in the background. Only a network error is retried silently once; other errors need operator action.
- The search field filters the subdirectories **already loaded for the current folder** on the client, with no extra adapter request. It shows a count (`N 个子目录中匹配 M 个`) and pressing Enter selects the first match. It is a lowercase substring filter, separate from the ranked known-directory suggestions.
- Breadcrumbs navigate up/down the tree; each row can be entered or chosen as the current field value.
- On subscription form submit, the chosen directory's parent is re-listed with `refresh=1` to confirm the leaf still exists. A missing directory shows an inline error before saving; a network failure never blocks the save ("no answer is not a no").

## 3. Search index (`drive_index` / `drive_queries`)

Baidu's `/api/search` is a fuzzy token search that ignores paging parameters and returns a single window of about 500 rows. Quark's `/file/search` is paged, but the Quark adapter caps one search call at 100 rows. Core cannot enumerate a whole drive, so the local search index is an **honest union of the questions asked**, not a full-drive index and not a crawler.

### What is recorded

- `drive_index`: one row per `(provider, account_id, path)` with name, remote key, size, md5, directory flag, mtime, the keyword that found it, first seen and last seen time. Repeats update the row instead of duplicating it and preserve non-null metadata.
- `drive_queries`: every query with keyword, time, returned count, provider total, whether the 500-row window filled (`truncated`), source (`manual` or `sweep`) and any error.

A failed search is recorded as a failed query, never as a zero-result success. A search whose returned rows or provider total reaches 500 is flagged as truncated; the UI shows a banner saying the window is full and the result may be incomplete, so "not found" is treated as "unknown". The truncation flag is keyed to the 500-row Baidu window; a Quark response is capped at 100 rows by the adapter, so compare `total` with returned rows for Quark. Index rows are not pruned by a retention job; clear or rebuild the database only with normal backup/restore procedures.

### Searching and annotation

- The web `/search` page calls the adapter (`num: 500`; Baidu returns up to its ~500-row window, the Quark adapter caps at 100 rows and later provider pages are not requested), writes hits and the query record, then annotates hits against the target account's recorded content in this order: **MD5 → exact saved path → name + size**.
- A folder hit is not marked "never seen" if recorded files sit below it: it reports how many recorded files are inside (`目录里有我们的东西`).
- Results are paginated at 50 per page; the page shell streams before the adapter answer. `only=unrecorded` hides hits already recorded. Result rows expose the same file actions as `/files`, subject to the same provider capability gates.
- The index tab shows totals (rows, directories, queries, truncated count, last query time) and the newest index rows (up to 200, newest hit first by default).
- MCP `search_drive` is a direct live query with paging (default 20, max 100 per page) and does not write the web search index; it returns at most the adapter's live window (about 500 for Baidu, 100 for Quark), and exposes `total` alongside `returned`. MCP `sweep_search_index` runs the same recorded sweep as the web action.

### Sweep keyword plan

`keywordPlan(db)` derives topics from what the install already knows, not from a crawl:

- take non-deleted subscriptions and add each subscription `name` and the leaf of its `target_dir`;
- skip keywords shorter than 2 or longer than 40 characters;
- skip generic container words such as `我的转存`, `我的资源`, `我的电脑`, `我的分享`, `我的文档`, `下载`, `分享`, `转存`;
- deduplicate case-insensitively and cap at 24 by default (MCP accepts a custom keyword list/limit);
- when account scoping is supplied (MCP), restrict the plan to subscriptions visible to the caller.

Note: the sweep plan currently reads subscription names and `target_dir` leaves only; `source_save_dir` and `download_subdir` are not added as sweep keywords. Those paths still feed the known-directory suggestion index above.

Sweep execution:

- **Background sweeper:** due every 6 hours by default (`INDEX_SWEEP_HOURS`), checks every 10 minutes, waits 60 seconds after boot. It picks the first account with status `ok` whose provider declares `own.search` (both Baidu and Quark declare it), logs a warning if none exists, pauses about 600 ms between keywords and stamps `drive_index.last_sweep_at`.
- **Web "跑一轮扫描":** `POST /search/sweep` uses up to 24 keywords, pauses 400 ms between queries, writes an audit row `drive_index.sweep` and redirects to the index tab.
- **MCP `sweep_search_index`:** runs the plan (or supplied keywords) for a chosen/allowed searchable account, audits it and returns keyword/ask/failure/hit counts.

### Relationship to placement

Per-file placement suggestions (`suggest_placement`) build their candidate index from stored saved item paths plus up to 5,000 recent non-directory `drive_index` rows for the target account. They return a neutral ranked list with an algorithm id and coverage, never change a target by themselves, and only `apply_placement` records a chosen decision. The directory-level suggestions above are separate and only advise a subscription's `target_dir`.

## Limits and quick reference

| Behaviour | Detail |
| --- | --- |
| Full-drive crawl | None. Search index and suggestions only use queries and records already present. |
| Cloud search availability | Both providers declare `own.search`: Baidu `/api/search` and Quark `/file/search`. |
| Search window | Baidu returns a single ~500-row window; Quark is paged but the adapter caps one call at 100 rows. A ~500-row count is flagged incomplete; for Quark compare `total` with returned rows. |
| Search result paging | 50 rows per web page; MCP direct search defaults to 20, max 100 per page. |
| Directory suggestion sources | Subscriptions, saved/staged items, download destinations; capped at 600 directories. |
| Directory suggestion scope | Account-isolation filtered for MCP/native-import callers; admin form sees all known dirs. |
| Picker cache | 10 minutes per `(provider, account, path)`; `refresh=1` forces refresh; complete listings only. |
| Picker listing cap | 10 pages × 100 directories; incomplete listings return 422 `LIST_TOO_LARGE`. |
| In-folder search | Client-side lowercase substring filter of the loaded folder only; no extra adapter call. |

## Related documents

- [ARCHITECTURE.md](ARCHITECTURE.md) — where these components sit in the core.
- [OPERATIONS.md](OPERATIONS.md) — troubleshooting runaway sweeps, stale caches and large directories.
- [api-http.md](api-http.md) — `/search`, `/search/sweep`, `/subscriptions/dirs` routes.
- [api-mcp.md](api-mcp.md) — `search_drive`, `sweep_search_index`, `suggest_save_dirs` and account isolation.
- [TESTING.md](TESTING.md) — tests covering ranking, sweeps, cache and limits.
