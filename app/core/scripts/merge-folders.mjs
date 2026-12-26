// Merge one folder tree into another, keeping the database honest.
//
// Plan A of 2026-11-01 folded duplicate subscriptions into a single kept tree.
// The copies that only existed under the discarded tree still have to land in
// the kept tree, and their ``items.saved_path`` rows have to follow them.
// Baidu's rename/move is the only way to do that server side, and a rerun must
// never move the same file twice or overwrite a different file that already
// sits at the destination — so every entry is resolved by looking at the
// destination first, and nothing is written to the database until the file is
// observed there.
//
//   MERGE_PAIRS='[{"fromSub":14,"fromRoot":"/a/b","toRoot":"/a/c"}]' \
//     node scripts/merge-folders.mjs            # dry run
//   MERGE_PAIRS='[...]' MERGE_APPLY=1 node scripts/merge-folders.mjs
//
// A pair that is already done is a no-op: rows whose saved_path already points
// into toRoot simply drop out of the plan.
import { join, posix } from "node:path";
import { loadConfig } from "../src/config.mjs";
import { openDb } from "../src/db/index.mjs";
import { ProviderRegistry } from "../src/pan/registry.mjs";
import { ProviderClient } from "../src/pan/provider-client.mjs";
import { createFileAccess } from "../src/pan/file-access.mjs";
import { deriveKeys, decryptText } from "../src/auth/crypto.mjs";
import * as auditRepo from "../src/db/repositories/audit.mjs";

const apply = process.env.MERGE_APPLY === "1";
const pairs = JSON.parse(process.env.MERGE_PAIRS ?? "[]");
if (!pairs.length) {
  console.error("MERGE_PAIRS is empty; pass [{fromSub,fromRoot,toRoot}]");
  process.exit(2);
}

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
const call = async (accountId, capability, path, body) => {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await access.ownCall("baidu", accountId, capability, path, body);
    } catch (error) {
      // NAS → pan.baidu.com drops TLS/DNS now and then; anything else is real.
      if (error.code !== "NETWORK_ERROR" || attempt >= 6) throw error;
      await sleep(attempt * 1200);
    }
  }
};
const listDir = async (accountId, path) => {
  const out = [];
  for (let page = 1; page <= 50; page += 1) {
    const data = await call(accountId, "own.list", "/v1/own/list", { path, page, page_size: 100 });
    out.push(...(data.entries ?? []));
    if (!data.has_more) break;
  }
  return out;
};
// Never guess: a listing that fails three times means "unknown", and unknown is
// not a licence to move a file onto whatever may be sitting there.
const listStrict = async (accountId, path) => {
  let last;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      return await listDir(accountId, path);
    } catch (error) {
      last = error;
      await sleep(attempt * 800);
    }
  }
  throw last;
};

// Baidu queues a move (the web API is called with async=2), so the destination
// shows up a moment after the call returns. Ask again before calling it a
// failure — and if it really is missing, leave the row alone: the next run
// resolves it from the listing instead of guessing.
const waitForDestination = async (accountId, parent, name) => {
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const entries = await listStrict(accountId, parent);
    if (entries.some((item) => item.name === name && !item.is_dir)) return true;
    await sleep(1500 * attempt);
  }
  return false;
};

// A path that is not there is answered with errno -9 (measured on 2026-11-01),
// which for a prune walk means "already gone", not "failed".
const isMissing = (error) => /error_code:\s*-9\b/.test(String(error?.message ?? ""));

const summary = [];
for (const pair of pairs) {
  const { fromSub, fromRoot, toRoot } = pair;
  const sub = db.prepare("SELECT id, target_account_id FROM subscriptions WHERE id=?").get(fromSub);
  if (!sub) throw new Error(`subscription ${fromSub} not found`);
  const accountId = pair.accountId ?? sub.target_account_id ?? 2;

  const rows = db
    .prepare(
      `SELECT id, saved_path FROM items
        WHERE subscription_id=? AND save_status='saved' AND is_dir=0 AND saved_path IS NOT NULL`,
    )
    .all(fromSub);
  const plan = rows
    .map((row) => String(row.saved_path))
    .filter((p) => p.startsWith(`${fromRoot}/`))
    .map((p) => ({ from: p, to: posix.join(toRoot, p.slice(fromRoot.length + 1)) }));

  const update = db.prepare("UPDATE items SET saved_path=? WHERE id=?");
  const byPath = new Map(rows.map((row) => [String(row.saved_path), row.id]));
  let alreadyThere = 0;
  let moved = 0;
  let unverified = 0;
  const conflicts = [];
  const pending = [];
  const touched = new Set();

  for (const entry of plan) {
    const parent = posix.dirname(entry.to);
    const name = posix.basename(entry.to);
    let siblings;
    try {
      siblings = await listStrict(accountId, parent);
    } catch (error) {
      unverified += 1;
      conflicts.push({ path: entry.from, reason: `list ${parent}: ${String(error.message).slice(0, 60)}` });
      continue;
    }
    const hit = siblings.find((item) => item.name === name);
    if (hit) {
      if (hit.is_dir) {
        conflicts.push({ path: entry.from, reason: "destination name is a directory" });
        continue;
      }
      if (apply) update.run(entry.to, byPath.get(entry.from));
      alreadyThere += 1;
      touched.add(fromRoot);
      continue;
    }
    if (!apply) {
      moved += 1; // dry run: this is what would move
      touched.add(fromRoot);
      continue;
    }
    try {
      await call(accountId, "own.mkdir", "/v1/own/mkdir", { path: parent });
      await call(accountId, "own.rename", "/v1/own/rename", { from: entry.from, to: entry.to });
      if (!(await waitForDestination(accountId, parent, name))) {
        pending.push({ from: entry.from, to: entry.to });
        continue;
      }
      update.run(entry.to, byPath.get(entry.from));
      moved += 1;
      touched.add(fromRoot);
    } catch (error) {
      conflicts.push({ path: entry.from, reason: String(error.message).slice(0, 80) });
    }
    if ((moved + alreadyThere) % 20 === 0) console.log(`  …${moved + alreadyThere}/${plan.length}`);
  }

  // Prune only directories that are verifiably empty, bottom up. A folder that
  // still holds anything — including files the database never knew about — stays.
  const emptyDirs = [];
  const absent = new Set();
  const walk = async (path) => {
    let entries;
    try {
      entries = await listStrict(accountId, path);
    } catch (error) {
      if (isMissing(error)) {
        absent.add(path); // already gone: nothing to remove, and that is the goal
        return true;
      }
      conflicts.push({ path, reason: `walk: ${String(error.message).slice(0, 60)}` });
      return false;
    }
    const dirs = entries.filter((item) => item.is_dir);
    let empty = entries.length === dirs.length;
    for (const dir of dirs) {
      if (await walk(dir.path)) emptyDirs.push(dir.path);
      else empty = false;
    }
    return empty;
  };
  for (const root of touched) {
    if (await walk(root)) emptyDirs.push(root);
  }
  const pruneList = [...new Set(emptyDirs)].filter((path) => !absent.has(path));
  if (apply) {
    for (let i = 0; i < pruneList.length; i += 30) {
      await call(accountId, "own.remove", "/v1/own/remove", { paths: pruneList.slice(i, i + 30) }).catch((error) => {
        conflicts.push({ path: "prune", reason: String(error.message).slice(0, 60) });
      });
    }
    auditRepo.write(db, {
      actor: "ops",
      action: "merge_folders",
      payload: { fromSub, fromRoot, toRoot, planned: plan.length, alreadyThere, moved, unverified, pending: pending.length, pruned: pruneList.length },
      result: conflicts.length ? "error" : "ok",
    });
  }

  summary.push({
    fromSub,
    fromRoot,
    toRoot,
    apply,
    planned: plan.length,
    alreadyThere,
    moved,
    unverified,
    pending: pending.length,
    pendingSample: pending.slice(0, 3),
    pruneCandidates: pruneList.length,
    conflicts: conflicts.slice(0, 10),
    conflictCount: conflicts.length,
  });
}
console.log(JSON.stringify(summary, null, 2));
