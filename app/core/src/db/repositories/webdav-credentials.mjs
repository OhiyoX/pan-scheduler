import { HubError } from "../../util/errors.mjs";
import { nowMs } from "../../util/time.mjs";
import { safeRemotePath } from "../../util/paths.mjs";

const ROOT_LABEL = "WebDAV 根路径";

function conflict(username) {
  return new HubError("CONFLICT", `WebDAV 用户名已存在: ${username}`, 409);
}

function invalid(message) {
  return new HubError("VALIDATION_ERROR", message, 422);
}

function checkedScope(scope) {
  const value = String(scope ?? "account");
  if (value !== "account" && value !== "all") {
    throw invalid("WebDAV 凭据范围必须是 account 或 all。");
  }
  return value;
}

function checkedHash(passwordHash) {
  const hash = String(passwordHash ?? "");
  if (!hash) throw invalid("WebDAV 凭据缺少密码哈希。");
  return hash;
}

// The encrypted copy is what makes the password viewable again; the hash stays
// the only thing the gateway verifies. A row without it is a legacy row and is
// intentionally allowed to exist until the operator rotates it.
function checkedEnc(passwordEnc) {
  const blob = String(passwordEnc ?? "");
  if (!blob) throw invalid("WebDAV 凭据缺少可查看的密码副本。");
  return blob;
}

// The table's UNIQUE(username COLLATE NOCASE) is the real guard; this check only
// turns the common duplicate into a readable 409 instead of a raw SQLite error,
// and the catch in create() closes the race between the two.
function requireFreeUsername(db, username) {
  if (db.prepare("SELECT id FROM webdav_credentials WHERE username=?").get(username)) throw conflict(username);
}

// A credential is one door to one provider account: the account must exist and
// the row may not claim a different provider than the account it points at.
function requireAccount(db, provider, accountId) {
  const account = db.prepare("SELECT id,provider FROM accounts WHERE id=?").get(Number(accountId));
  if (!account) throw new HubError("ACCOUNT_NOT_FOUND", "WebDAV 凭据必须指向一个已有账号。", 422);
  if (String(account.provider) !== String(provider)) {
    throw invalid("WebDAV 凭据的 provider 与账号不一致。");
  }
  return account;
}

function row(value) {
  if (!value) return null;
  return {
    ...value,
    readOnly: Boolean(value.read_only),
    enabled: Boolean(value.enabled),
  };
}

export function create(db, {
  username, passwordHash, passwordEnc, scope = "account", provider, accountId,
  rootPath = "/", readOnly = false,
}) {
  const name = String(username ?? "").trim();
  if (!name) throw invalid("WebDAV 用户名不能为空。");
  const hash = checkedHash(passwordHash);
  const enc = checkedEnc(passwordEnc);
  const kind = checkedScope(scope);
  const isAll = kind === "all";
  // An all-accounts credential has no account to point at; its root is the
  // virtual root, so a caller-supplied path is meaningless and must not leak
  // into the row.
  const root = isAll ? "/" : safeRemotePath(rootPath || "/", { label: ROOT_LABEL });
  if (!isAll) requireAccount(db, provider, accountId);
  requireFreeUsername(db, name);
  const now = nowMs();
  try {
    const result = db.prepare(`INSERT INTO webdav_credentials(
      username,password_hash,password_enc,scope,provider,account_id,root_path,read_only,enabled,created_at,updated_at
    ) VALUES(?,?,?,?,?,?,?,?,1,?,?)`).run(
      name, hash, enc, kind,
      isAll ? null : String(provider), isAll ? null : Number(accountId),
      root, readOnly ? 1 : 0, now, now,
    );
    return Number(result.lastInsertRowid);
  } catch (error) {
    if (/UNIQUE/i.test(String(error?.message))) throw conflict(name);
    throw error;
  }
}

export function list(db) {
  return db.prepare(`SELECT c.*, a.name AS account_name
    FROM webdav_credentials c LEFT JOIN accounts a ON a.id=c.account_id
    ORDER BY c.id`).all().map(row);
}

export function get(db, id) {
  return row(db.prepare("SELECT * FROM webdav_credentials WHERE id=?").get(Number(id)));
}

export function byUsername(db, username) {
  return row(db.prepare("SELECT * FROM webdav_credentials WHERE username=?").get(String(username)));
}

// An edit may change what a credential is allowed to do, never where it points:
// provider and account_id are bound at creation, so a rename or a re-bind cannot
// silently move a WebDAV user to another account. Revoke and create it again.
export function update(db, id, fields = {}) {
  const allowed = {
    passwordHash: "password_hash",
    passwordEnc: "password_enc",
    rootPath: "root_path",
    readOnly: "read_only",
    enabled: "enabled",
  };
  const keys = Object.keys(fields).filter((key) => allowed[key]);
  if (!keys.length) return;
  const current = get(db, id);
  const values = keys.map((key) => {
    if (key === "passwordHash") return checkedHash(fields[key]);
    if (key === "passwordEnc") return checkedEnc(fields[key]);
    if (key === "readOnly" || key === "enabled") return fields[key] ? 1 : 0;
    // The virtual root is always "/"; accepting a path here would make the
    // row claim a mount it does not have.
    if (current?.scope === "all") return "/";
    return safeRemotePath(fields[key] || "/", { label: ROOT_LABEL });
  });
  const sets = keys.map((key) => `${allowed[key]}=?`);
  sets.push("updated_at=?");
  values.push(nowMs());
  db.prepare(`UPDATE webdav_credentials SET ${sets.join(",")} WHERE id=?`).run(...values, Number(id));
}

// The hash is what the gateway verifies and the encrypted copy is what the page
// can show again. Both are replaced together so the viewable password and the
// working password can never disagree.
export function rotate(db, id, passwordHash, passwordEnc) {
  const hash = checkedHash(passwordHash);
  const enc = checkedEnc(passwordEnc);
  const result = db.prepare("UPDATE webdav_credentials SET password_hash=?, password_enc=?, updated_at=? WHERE id=?")
    .run(hash, enc, nowMs(), Number(id));
  return Number(result.changes) > 0;
}

// Revoking is a delete: the table is the source of truth for users.json, so the
// next export drops the user and the container answers 401 at once. The audit
// log keeps the history; a tombstone row would only block the name forever.
export function revoke(db, id) {
  const result = db.prepare("DELETE FROM webdav_credentials WHERE id=?").run(Number(id));
  return Number(result.changes) > 0;
}

export function remove(db, id) {
  return revoke(db, id);
}
