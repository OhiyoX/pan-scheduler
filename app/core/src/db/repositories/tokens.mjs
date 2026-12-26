import { nowMs } from "../../util/time.mjs";

// allowedAccounts follows the users table: NULL = every account (the behaviour
// of every token issued before migration 011), [] = none, [ids] = only those.
function encodeGrant(value) {
  return value === null || value === undefined ? null : JSON.stringify(value);
}

export function create(db, { label, prefix, hash, role = "agent", allowedAccounts = null }) {
  const row = db.prepare(`INSERT INTO tokens(
    label,prefix,hash,role,allowed_accounts_json,created_at
  ) VALUES(?,?,?,?,?,?)`)
    .run(label, prefix, hash, role, encodeGrant(allowedAccounts), nowMs());
  return Number(row.lastInsertRowid);
}

export function findByHash(db, hash) {
  return db.prepare("SELECT * FROM tokens WHERE hash=? AND revoked_at IS NULL").get(hash) ?? null;
}

export function list(db) {
  return db.prepare(`SELECT id,label,prefix,role,created_at,last_used_at,revoked_at,
    capabilities_json,window_json,allowed_accounts_json
    FROM tokens ORDER BY id`).all();
}

export function touch(db, id) {
  db.prepare("UPDATE tokens SET last_used_at=? WHERE id=?").run(nowMs(), id);
}

export function revoke(db, id) {
  db.prepare("UPDATE tokens SET revoked_at=? WHERE id=?").run(nowMs(), id);
}

// 授权策略与令牌本身分开写：改授权不该动 hash/revoked_at，也不刷新 last_used_at。
// 只写调用方明确给出的键；没提到的列保持原值（例如只改时间窗不该清掉账号范围）。
// capabilities_json 是静态令牌唯一的工具策略列（design §8.2）。
const GRANT_FIELDS = {
  capabilities: ["capabilities_json", (value) => (value ? JSON.stringify(value) : null)],
  window: ["window_json", (value) => (value ? JSON.stringify(value) : null)],
  allowedAccounts: ["allowed_accounts_json", encodeGrant],
};

export function setGrants(db, id, patch = {}) {
  const entries = Object.entries(GRANT_FIELDS)
    .filter(([key]) => Object.prototype.hasOwnProperty.call(patch, key));
  if (entries.length === 0) return;
  const sets = entries.map(([, [column]]) => `${column}=?`);
  const values = entries.map(([key, [, encode]]) => encode(patch[key]));
  db.prepare(`UPDATE tokens SET ${sets.join(", ")} WHERE id=?`).run(...values, id);
}
