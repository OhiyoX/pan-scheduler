// Remove directories that are verifiably empty, leaves first, then their
// parents once the children are gone — the same bottom-up rule the merge uses,
// as a standalone tool.
//
//   PRUNE_ROOTS='["/我的转存"]' node scripts/prune-empty-dirs.mjs        # dry run
//   PRUNE_ROOTS='["/我的转存"]' PRUNE_APPLY=1 node scripts/prune-empty-dirs.mjs
//
// Emptiness is re-read immediately before each delete, so a folder that gained
// a file while we were walking stays. A path that is already gone counts as
// done (Baidu answers errno -9), never as an error.
import { join } from "node:path";
import { loadConfig } from "../src/config.mjs";
import { openDb } from "../src/db/index.mjs";
import { ProviderRegistry } from "../src/pan/registry.mjs";
import { ProviderClient } from "../src/pan/provider-client.mjs";
import { createFileAccess } from "../src/pan/file-access.mjs";
import { deriveKeys, decryptText } from "../src/auth/crypto.mjs";
import * as auditRepo from "../src/db/repositories/audit.mjs";

const apply = process.env.PRUNE_APPLY === "1";
const roots = JSON.parse(process.env.PRUNE_ROOTS ?? "[]");
if (!roots.length) {
  console.error("PRUNE_ROOTS is empty; pass [\"/我的转存\"]");
  process.exit(2);
}
const accountId = Number(process.env.PRUNE_ACCOUNT_ID ?? 2);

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
      return await access.ownCall("baidu", accountId, capability, path, body);
    } catch (error) {
      if (error.code !== "NETWORK_ERROR" || attempt >= 6) throw error;
      await sleep(attempt * 1200);
    }
  }
};
const list = async (path) => {
  const out = [];
  for (let page = 1; page <= 50; page += 1) {
    const data = await call("own.list", "/v1/own/list", { path, page, page_size: 100 });
    out.push(...(data.entries ?? []));
    if (!data.has_more) break;
  }
  return out;
};
const isMissing = (error) => /error_code:\s*-9\b/.test(String(error?.message ?? ""));

const problems = [];
const removed = new Set();
let scanned = 0;
let emptyFound = 0;

// One pass finds the empty leaves and deletes them deepest first; a parent only
// becomes empty once its children are gone, so repeat until a pass changes
// nothing (bounded, because every pass shrinks the tree).
for (let pass = 1; pass <= 8; pass += 1) {
  const empty = [];
  const queue = [...roots];
  const seen = new Set();
  while (queue.length) {
    const path = queue.shift();
    if (seen.has(path)) continue;
    seen.add(path);
    let entries;
    try {
      entries = await list(path);
    } catch (error) {
      if (!isMissing(error)) problems.push({ path, reason: String(error.message).slice(0, 60) });
      continue;
    }
    scanned += 1;
    const dirs = entries.filter((item) => item.is_dir);
    if (entries.length === 0) empty.push(path);
    for (const dir of dirs) queue.push(dir.path);
  }
  emptyFound = Math.max(emptyFound, empty.length);
  const ordered = empty
    .filter((path) => !removed.has(path))
    .sort((a, b) => b.split("/").length - a.split("/").length);
  if (!apply || !ordered.length) {
    if (pass === 1) console.log(JSON.stringify({ pass, empty: empty.length, sample: empty.slice(0, 10) }));
    if (!apply) break;
    if (!ordered.length) break;
  }
  for (const path of ordered) {
    try {
      const now = await list(path);
      if (now.length) continue; // it gained something after the walk: keep it
      await call("own.remove", "/v1/own/remove", { paths: [path] });
      removed.add(path);
    } catch (error) {
      if (!isMissing(error)) problems.push({ path, reason: `remove: ${String(error.message).slice(0, 60)}` });
    }
  }
}
if (apply) {
  auditRepo.write(db, {
    actor: "ops",
    action: "prune_empty_dirs",
    payload: { roots, scanned, empty: emptyFound, removed: removed.size },
    result: problems.length ? "error" : "ok",
  });
}
console.log(
  JSON.stringify(
    {
      apply,
      roots,
      scanned,
      empty: emptyFound,
      removed: removed.size,
      removedSample: [...removed].slice(0, 20),
      problems: problems.slice(0, 10),
      problemCount: problems.length,
    },
    null,
    2,
  ),
);
