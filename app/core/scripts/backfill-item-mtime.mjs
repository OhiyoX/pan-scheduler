// Fill items.mtime for rows that were stored before the column existed.
//
// The probe already returns each file's own timestamp, but the runner skips
// keys it has seen before, so a row saved earlier never learns its date: the
// detail page would keep showing our discovery time for the whole back
// catalogue. This walks the current share once per subscription and writes the
// timestamp onto the matching rows. It writes nothing else — no status, no
// paths — and only touches rows whose mtime is still NULL, so a rerun is free.
//
//   BACKFILL_APPLY=1 node scripts/backfill-item-mtime.mjs
//   BACKFILL_APPLY=1 BACKFILL_SUBSCRIPTIONS='[4,12]' node scripts/backfill-item-mtime.mjs
import { join } from "node:path";
import { loadConfig } from "../src/config.mjs";
import { openDb } from "../src/db/index.mjs";
import { ProviderRegistry } from "../src/pan/registry.mjs";
import { ProviderClient } from "../src/pan/provider-client.mjs";
import { deriveKeys, decryptText } from "../src/auth/crypto.mjs";
import * as auditRepo from "../src/db/repositories/audit.mjs";

const apply = process.env.BACKFILL_APPLY === "1";
const only = process.env.BACKFILL_SUBSCRIPTIONS ? JSON.parse(process.env.BACKFILL_SUBSCRIPTIONS) : null;

const config = loadConfig();
const { db } = openDb({ path: join(config.dataDir, "hub.db") });
const registry = new ProviderRegistry({ config, db, clientFactory: (p) => new ProviderClient(p) });
await registry.refresh();
const keys = deriveKeys(config.appSecret);
const decrypt = (value) => decryptText(keys.cookieKey, value);

const rows = db.prepare("SELECT * FROM subscriptions ORDER BY id").all()
  .filter((row) => (only ? only.includes(Number(row.id)) : true))
  .filter((row) => row.share_url && row.status !== "deleted");

const summary = [];
for (const sub of rows) {
  const source = registry.get(sub.source_provider);
  if (!source || !registry.can(sub.source_provider, "share.probe")) {
    summary.push({ id: sub.id, name: sub.name, skipped: "share.probe unsupported" });
    continue;
  }
  const account = db.prepare("SELECT * FROM accounts WHERE id=?").get(sub.source_account_id);
  if (!account) {
    summary.push({ id: sub.id, name: sub.name, skipped: "source account missing" });
    continue;
  }
  let probed;
  try {
    const snapshot = await source.call("POST", "/v1/share/probe", {
      credential: decrypt(account.credential_enc),
      share_url: sub.share_url,
      pwd: sub.pwd_enc ? decrypt(sub.pwd_enc) : null,
    });
    probed = Array.isArray(snapshot?.items) ? snapshot.items : [];
  } catch (error) {
    summary.push({ id: sub.id, name: sub.name, error: String(error.message).slice(0, 80) });
    continue;
  }
  const find = db.prepare("SELECT id, mtime FROM items WHERE subscription_id=? AND remote_key=?");
  const set = db.prepare("UPDATE items SET mtime=? WHERE id=?");
  let filled = 0;
  let known = 0;
  let missing = 0;
  for (const item of probed) {
    const mtime = Number(item.mtime);
    if (!(mtime > 0) || item.remote_key == null) continue;
    const row = find.get(sub.id, String(item.remote_key));
    if (!row) {
      missing += 1; // the share changed since we saved it; nothing to stamp
      continue;
    }
    if (Number(row.mtime) > 0) {
      known += 1;
      continue;
    }
    filled += 1;
    if (apply) set.run(mtime, row.id);
  }
  summary.push({ id: sub.id, name: sub.name, probed: probed.length, filled, known, missing });
}

if (apply) {
  auditRepo.write(db, {
    actor: "ops",
    action: "backfill_item_mtime",
    payload: { subscriptions: summary.length, filled: summary.reduce((n, s) => n + (s.filled ?? 0), 0) },
    result: summary.some((s) => s.error) ? "error" : "ok",
  });
}
console.log(JSON.stringify({ apply, summary }, null, 1));
