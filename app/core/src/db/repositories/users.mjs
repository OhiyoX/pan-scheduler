import { nowMs } from "../../util/time.mjs";
import { decodeColumn } from "../../util/policy-shape.mjs";

// JSON columns are written through JSON.stringify and read back through a parser
// that never throws: a hand-edited or half-migrated row must not take a page or
// an MCP call down. The raw `*_json` columns stay on the row for the existing
// views; the parsed mirrors are the convenient form for policy code.
function encodeJson(value) {
  return value === null || value === undefined ? null : JSON.stringify(value);
}

// Account visibility has three meanings and NULL is one of them: NULL = not
// isolated (every account), [] = no accounts, [ids] = only those. Only an
// omitted argument falls back to the new-user default of [].
function encodeAccounts(value) {
  return value === null ? null : JSON.stringify(value ?? []);
}

function parseJson(value, fallback) {
  if (value === null || value === undefined || value === "") return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

const asArray = (value) => (Array.isArray(value) ? value : []);

function withParsed(row) {
  if (!row) return null;
  const policy = decodeColumn(row.tool_policy_json, "policy");
  const window = decodeColumn(row.window_json, "window");
  return {
    ...row,
    scopes: asArray(parseJson(row.scopes_json, [])),
    toolPolicy: policy.value,
    window: window.value,
    // A corrupt value fails closed (no accounts) rather than granting all.
    allowedAccounts: row.allowed_accounts_json === null
      ? null
      : asArray(parseJson(row.allowed_accounts_json, [])),
    // Callers that enforce policy turn a corrupt tool/window column into a
    // deny-all rule; the page can still render the row.
    toolPolicyCorrupt: policy.corrupt,
    windowCorrupt: window.corrupt,
  };
}

export function create(db, {
  username,
  displayName,
  passwordHash,
  scopes = ["mcp.read"],
  toolPolicy = null,
  allowedAccounts = [],
  window = null,
  enabled = true,
}) {
  const now = nowMs();
  const row = db.prepare(`INSERT INTO users(
    username,display_name,password_hash,scopes_json,tool_policy_json,window_json,
    allowed_accounts_json,enabled,revision,created_at,updated_at
  ) VALUES(?,?,?,?,?,?,?,?,1,?,?)`).run(
    username,
    displayName,
    passwordHash,
    JSON.stringify(scopes ?? []),
    encodeJson(toolPolicy),
    encodeJson(window),
    encodeAccounts(allowedAccounts),
    enabled ? 1 : 0,
    now,
    now,
  );
  return Number(row.lastInsertRowid);
}

export function get(db, id) {
  return withParsed(db.prepare("SELECT * FROM users WHERE id=?").get(id));
}

export function byUsername(db, username) {
  return withParsed(db.prepare("SELECT * FROM users WHERE username=?").get(username));
}

export function list(db) {
  return db.prepare("SELECT * FROM users ORDER BY id").all().map(withParsed);
}

// Explicit whitelist: the column names are constants in this file and every
// value is a bound parameter, so a patch key can never become SQL. Changing the
// password, the scopes or the enabled flag bumps revision exactly once; that is
// what makes existing sessions and OAuth tokens fail on their next check.
const FIELDS = {
  username: ["username", (value) => value],
  displayName: ["display_name", (value) => value],
  passwordHash: ["password_hash", (value) => value],
  scopes: ["scopes_json", (value) => JSON.stringify(value ?? [])],
  toolPolicy: ["tool_policy_json", encodeJson],
  window: ["window_json", encodeJson],
  allowedAccounts: ["allowed_accounts_json", encodeAccounts],
  enabled: ["enabled", (value) => (value ? 1 : 0)],
};
const REVISION_FIELDS = new Set(["passwordHash", "scopes", "enabled"]);

export function update(db, id, patch = {}) {
  const entries = Object.entries(FIELDS)
    .filter(([key]) => Object.prototype.hasOwnProperty.call(patch, key));
  if (entries.length === 0) return;
  const current = db.prepare("SELECT * FROM users WHERE id=?").get(id);
  if (!current) return;
  // Writing the same value back is not a change; only a real edit to a
  // sensitive column bumps revision and cuts existing sessions off.
  const changed = entries
    .map(([key, [column, encode]]) => [key, column, encode(patch[key])])
    .filter(([, column, value]) => current[column] !== value);
  if (changed.length === 0) return;
  const sets = changed.map(([, column]) => `${column}=?`);
  const values = changed.map(([, , value]) => value);
  if (changed.some(([key]) => REVISION_FIELDS.has(key))) {
    sets.push("revision=revision+1");
  }
  sets.push("updated_at=?");
  values.push(nowMs(), id);
  db.prepare(`UPDATE users SET ${sets.join(", ")} WHERE id=?`).run(...values);
}

export function remove(db, id) {
  db.prepare("DELETE FROM users WHERE id=?").run(id);
}
