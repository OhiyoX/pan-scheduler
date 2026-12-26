// Clear the empty shells that Baidu's non-idempotent `/api/create` leaves behind,
// walking the drive breadth-first and newest-revision-first.
//
// Why the shells exist: `/api/create` does not answer "already exists" -- it
// silently creates `<name>_YYYYMMDD_HHmmss` next to the real directory. Until the
// mkdir presence check paged past 100 entries, every run of a subscription whose
// target was `/我的转存` added one more `/我的转存_20261101_190632` at the drive
// root. Measured 2026-11-01: 199 of them, 2026-10-31 19:02 -> 2026-11-01 19:06.
//
// Two ideas decide what may be deleted. Both are checks, not path equality:
//   1. **Revision time first.** Directories are visited newest-revision first and
//      a directory whose revision is older than the window is not walked -- a
//      `create` bumping its parent's revision is the only way a shell appears, so
//      an untouched-old parent cannot hold one. That keeps a full-drive BFS cheap
//      instead of paging through every 2019 folder.
//   2. **A shell needs its original.** A name `<base>_YYYYMMDD_HHmmss` is only a
//      candidate when a sibling named exactly `<base>` is present in the same
//      listing, it is a directory, and it is listed again immediately before the
//      delete and is *still* empty.
// Deletes go to the recycle bin (`own.remove` -> `/api/filemanager?opera=delete`).
//
//   node scripts/prune-create-shells.mjs                 # dry run, prints every hit
//   SHELL_APPLY=1 node scripts/prune-create-shells.mjs   # delete them
//
// Knobs: SHELL_ROOTS='["/"]' SHELL_SINCE_MS=… SHELL_MAX_DIRS=600 SHELL_ACCOUNT_ID=2
//        SHELL_PROVIDER=baidu
import { join } from "node:path";
import { loadConfig } from "../src/config.mjs";
import { openDb } from "../src/db/index.mjs";
import { ProviderRegistry } from "../src/pan/registry.mjs";
import { ProviderClient } from "../src/pan/provider-client.mjs";
import { createFileAccess } from "../src/pan/file-access.mjs";
import { deriveKeys, decryptText } from "../src/auth/crypto.mjs";
import * as auditRepo from "../src/db/repositories/audit.mjs";

const apply = process.env.SHELL_APPLY === "1";
const roots = JSON.parse(process.env.SHELL_ROOTS ?? '["/"]');
// 2026-10-30T00:00:00+08:00 -- the shells only start on 2026-10-31 19:02.
const since = Number(process.env.SHELL_SINCE_MS ?? 1793289600000);
const maxDirs = Number(process.env.SHELL_MAX_DIRS ?? 600);
// Caps the verify+delete phase. A redeploy replaces the container and SIGKILLs
// whatever `docker exec` is running (measured: exit 137), so keep each run short
// and re-run: deleted paths answer -9, which counts as done, never as an error.
const limit = Number(process.env.SHELL_LIMIT ?? 0);
const accountId = Number(process.env.SHELL_ACCOUNT_ID ?? 2);
const provider = process.env.SHELL_PROVIDER ?? "baidu";
const SUFFIX = /^(?<base>.+)_(?<stamp>\d{8}_\d{6})$/;
const trace = process.env.SHELL_TRACE === "1";
const revOf = (entry) => Number(entry?.mtime ?? entry?.updated_at ?? 0);
const stamp = (ms) =>
  Number.isFinite(Number(ms)) && Number(ms) > 0 && Number(ms) < 4102444800000
    ? new Date(Number(ms)).toISOString().replace("T", " ").slice(0, 19)
    : "?";

const config = loadConfig();
const { db } = openDb({ path: join(config.dataDir, "hub.db") });
const registry = new ProviderRegistry({ config, db, clientFactory: (p) => new ProviderClient(p) });
await registry.refresh();
const access = createFileAccess({
  db,
  registry,
  decryptCredential: (b) => decryptText(deriveKeys(config.appSecret).cookieKey, b),
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const call = async (capability, path, body) => {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await access.ownCall(provider, accountId, capability, path, body);
    } catch (error) {
      if (error.code !== "NETWORK_ERROR" || attempt >= 6) throw error;
      await sleep(attempt * 1200); // the web session is rate-limited, not down
    }
  }
};
let listCalls = 0;
const list = async (path) => {
  const out = [];
  for (let page = 1; page <= 60; page += 1) {
    const data = await call("own.list", "/v1/own/list", { path, page, page_size: 100 });
    listCalls += 1;
    out.push(...(data.entries ?? []));
    if (!data.has_more) break;
    await sleep(120);
  }
  return out;
};
const isMissing = (error) => /error_code:\s*-9\b/.test(String(error?.message ?? ""));

// --- breadth-first walk, newest revision first ------------------------------
const problems = [];
const candidates = [];
const seen = new Set();
const skippedOld = [];
let walked = 0;
let level = roots.map((path) => ({ path, revision: Number.MAX_SAFE_INTEGER }));
for (let depth = 0; level.length && walked < maxDirs; depth += 1) {
  const next = [];
  // Newest revision first: if the window closes partway through a level, the
  // remaining directories of that level are the oldest ones.
  level.sort((a, b) => b.revision - a.revision);
  for (const dir of level) {
    if (walked >= maxDirs) break;
    if (depth > 0 && dir.revision < since) {
      skippedOld.push(dir.path); // untouched since before the shells started
      continue;
    }
    if (trace) console.error(`walk d${depth} ${dir.path} rev=${stamp(dir.revision)}`);
    let entries;
    try {
      entries = await list(dir.path);
      walked += 1;
    } catch (error) {
      if (!isMissing(error)) problems.push({ path: dir.path, reason: String(error.message).slice(0, 80) });
      continue;
    }
    const names = new Set(entries.map((e) => e.name));
    const dirs = entries.filter((e) => e.is_dir);
    for (const entry of dirs) {
      const match = SUFFIX.exec(entry.name);
      if (!match) continue;
      if (!names.has(match.groups.base)) continue; // no original beside it: not a create artefact
      if (seen.has(entry.path)) continue;
      seen.add(entry.path);
      candidates.push({ ...entry, parent: dir.path, base: match.groups.base, stamp: match.groups.stamp });
    }
    // A shell has no children, so it is never worth descending into.
    const shellPaths = new Set(candidates.map((c) => c.path));
    for (const child of dirs) {
      if (shellPaths.has(child.path)) continue;
      next.push({ path: child.path, revision: revOf(child) });
    }
    await sleep(120);
  }
  level = next;
}

const inWindow = candidates.filter((c) => revOf(c) >= since);
const outOfWindow = candidates.filter((c) => revOf(c) < since);
console.log(
  JSON.stringify(
    {
      provider,
      accountId,
      dryRun: !apply,
      windowFrom: stamp(since),
      directoriesWalked: walked,
      listCalls,
      skippedAsUntouched: skippedOld.length,
      candidates: candidates.length,
      insideWindow: inWindow.length,
      outsideWindow: outOfWindow.length,
      revisionRange: inWindow.length
        ? [stamp(Math.min(...inWindow.map(revOf))), stamp(Math.max(...inWindow.map(revOf)))]
        : null,
    },
    null,
    2,
  ),
);

// --- verify, then delete ----------------------------------------------------
const removed = [];
let keptWithContent = 0;
for (const candidate of limit > 0 ? inWindow.slice(0, limit) : inWindow) {
  let children;
  try {
    children = await list(candidate.path);
  } catch (error) {
    if (!isMissing(error)) problems.push({ path: candidate.path, reason: `list: ${String(error.message).slice(0, 80)}` });
    continue;
  }
  await sleep(120);
  if (children.length) {
    keptWithContent += 1;
    continue;
  }
  if (!apply) {
    removed.push(candidate.path); // dry run: report what would go
    continue;
  }
  try {
    await call("own.remove", "/v1/own/remove", { paths: [candidate.path] });
    removed.push(candidate.path);
  } catch (error) {
    if (!isMissing(error)) problems.push({ path: candidate.path, reason: `remove: ${String(error.message).slice(0, 80)}` });
  }
  await sleep(120);
}

if (apply) {
  auditRepo.write(db, {
    actor: "ops",
    action: "prune_create_shells",
    payload: {
      provider,
      accountId,
      roots,
      windowFrom: since,
      walked,
      candidates: candidates.length,
      removed: removed.length,
      kept: keptWithContent,
    },
    result: problems.length ? "error" : "ok",
  });
}
console.log(
  JSON.stringify(
    {
      apply,
      removedOrWouldRemove: removed.length,
      keptWithContent,
      problemCount: problems.length,
      problems: problems.slice(0, 10),
      first: removed.slice(0, 5),
      last: removed.slice(-3),
    },
    null,
    2,
  ),
);
