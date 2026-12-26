import { chmodSync, closeSync, fsyncSync, mkdirSync, openSync, renameSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import * as credentials from "../db/repositories/webdav-credentials.mjs";

// Derived file for the webdav container. The database stays the source of truth;
// this file is written atomically after every credential change and read on the
// container's next request. It never contains a plaintext password.
export function webdavUsersPath(config) {
  return join(config.dataDir, "webdav", "users.json");
}

export function exportUsersFile(db, path) {
  const users = {};
  for (const row of credentials.list(db)) {
    if (!row.enabled) continue;
    const base = {
      username: row.username,
      hash: row.password_hash,
      root: row.root_path || "/",
      readOnly: Boolean(row.read_only),
      // Only enabled rows reach this file, so the flag is always true here. It
      // stays in the record because the container reads it before any other
      // field and an absent flag would silently mean "enabled".
      enabled: true,
    };
    users[row.username] = row.scope === "all"
      ? { ...base, scope: "all", root: "/" }
      : { ...base, provider: row.provider, accountId: Number(row.account_id) };
  }
  const body = `${JSON.stringify({ version: 1, users }, null, 2)}\n`;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.tmp`;
  const fd = openSync(temp, "w", 0o600);
  try {
    writeSync(fd, body);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, path);
  chmodSync(path, 0o600);
  return { count: Object.keys(users).length };
}

// The file is derived state, so boot repairs any drift: if the process died
// between the database commit and the file write, or the file was edited or
// deleted, the next start rewrites it from the table. Boot uses this, and the
// credential routes use it inside their transaction.
export function syncUsersFile(db, config) {
  return exportUsersFile(db, webdavUsersPath(config));
}
