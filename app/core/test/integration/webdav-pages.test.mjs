import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../../src/db/index.mjs";
import * as settings from "../../src/db/repositories/settings.mjs";
import * as users from "../../src/db/repositories/users.mjs";
import * as accountsRepo from "../../src/db/repositories/accounts.mjs";
import * as providersRepo from "../../src/db/repositories/providers.mjs";
import * as credentialsRepo from "../../src/db/repositories/webdav-credentials.mjs";
import * as auditRepo from "../../src/db/repositories/audit.mjs";
import { decryptText, deriveKeys, hashPassword, verifyPassword } from "../../src/auth/crypto.mjs";
import { createServer } from "../../src/web/server.mjs";
import { createWebdavRoutes } from "../../src/web/routes/webdav.mjs";
import { syncUsersFile } from "../../src/web/webdav-users.mjs";
import { listenFetchable } from "../helpers/listen.mjs";

const ADMIN_PASSWORD = "admin-password-1";
const USER_PASSWORD = "alice-password-1";
// The username rule the page states: lowercase start, 3-32 characters.
const GOOD_USERNAME = "infuse";

// The response that creates or rotates a credential carries the only copy of the
// password. Read it from the key/value row, not by guessing at the page text.
function shownPassword(html) {
  return html.match(/data-secret-value="([^"]+)"/)?.[1] ?? null;
}

function hiddenValue(html, name) {
  const tags = [...html.matchAll(/<input\b[^>]*>/g)].map((match) => match[0]);
  const tag = tags.find((entry) => entry.includes(`name="${name}"`));
  return tag?.match(/value="([^"]*)"/)?.[1];
}

function readUsersFile(dir) {
  const path = join(dir, "webdav", "users.json");
  return { path, exists: existsSync(path), record: existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null };
}

async function start(t) {
  const dir = mkdtempSync(join(tmpdir(), "webdav-pages-"));
  let opened = null;
  let server = null;
  t.after(async () => {
    if (server) {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
    opened?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  opened = openDb({ path: join(dir, "hub.db") });
  const db = opened.db;
  const config = {
    appSecret: "x".repeat(40),
    port: 0,
    trustProxy: false,
    uploadRoots: [],
    dataDir: dir,
  };
  settings.set(db, "admin_password", hashPassword(ADMIN_PASSWORD));
  providersRepo.upsert(db, {
    provider: "baidu",
    displayName: "百度",
    manifest: { capabilities: [] },
    status: "ok",
  });
  const okAccount = accountsRepo.create(db, {
    provider: "baidu", name: "主号", credentialEnc: "enc", status: "ok",
  });
  const deadAccount = accountsRepo.create(db, {
    provider: "baidu", name: "过期号", credentialEnc: "enc", status: "expired",
  });
  const app = createServer({
    config,
    db,
    services: { routes: [...createWebdavRoutes()] },
  });
  server = await listenFetchable(app);
  const base = `http://127.0.0.1:${server.address().port}`;

  const login = async (username = "admin", password = ADMIN_PASSWORD) => {
    const res = await fetch(`${base}/login`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ username, password }),
    });
    assert.equal(res.status, 302, `${username} logs in`);
    return res.headers.get("set-cookie").split(";")[0];
  };

  const get = async (cookie, path) => {
    const res = await fetch(`${base}${path}`, { headers: { cookie }, redirect: "manual" });
    return { status: res.status, html: await res.text(), headers: res.headers };
  };

  const post = async (cookie, path, fields = {}) => {
    const body = new URLSearchParams();
    for (const [key, value] of Object.entries(fields)) {
      if (value !== undefined && value !== null) body.set(key, String(value));
    }
    const res = await fetch(`${base}${path}`, {
      method: "POST",
      redirect: "manual",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body,
    });
    return { status: res.status, html: await res.text(), headers: res.headers };
  };

  const adminCookie = await login();
  const page = await get(adminCookie, "/webdav");
  const csrf = hiddenValue(page.html, "csrf");
  assert.ok(csrf, "/webdav carries a CSRF token");

  const addUser = (name) => users.get(db, users.create(db, {
    username: name,
    displayName: name,
    passwordHash: hashPassword(USER_PASSWORD),
    scopes: ["mcp.read"],
    allowedAccounts: [okAccount],
  }));

  const create = (overrides = {}) => post(adminCookie, "/webdav/credentials", {
    csrf,
    username: GOOD_USERNAME,
    account: okAccount,
    root: "/media",
    ...overrides,
  });

  return {
    dir, db, config, base, adminCookie, csrf, okAccount, deadAccount,
    login, get, post, addUser, create,
  };
}

test("a normal user is sent to /account; the admin sees the page and the empty state", async (t) => {
  const h = await start(t);
  const alice = h.addUser("alice");
  const cookie = await h.login(alice.username, USER_PASSWORD);

  const denied = await h.get(cookie, "/webdav");
  assert.equal(denied.status, 302, "/webdav is admin-only");
  assert.equal(denied.headers.get("location"), "/account");
  assert.ok(!denied.html.includes("凭据"), "the refused request renders no credential page");

  const admin = await h.get(h.adminCookie, "/webdav");
  assert.equal(admin.status, 200);
  assert.doesNotMatch(admin.html, /\sstyle="/, "the page has no inline style");
  assert.match(admin.html, /还没有 WebDAV 凭据/, "the empty state explains what to do");
  assert.match(admin.html, /\/dav\/&lt;用户名&gt;\//, "the page shows the endpoint shape");
  assert.match(admin.html, /data-dir-browse="webdav"/, "the root field opens a directory browser");
  assert.match(admin.html, /data-dir-field="dav-root"/, "the browser writes into the root field");
  assert.match(admin.html, /data-dir-account="dav-account"/, "the browser reads the chosen account");
  assert.match(admin.html, /data-provider="baidu"/, "each account option carries its provider");
  assert.equal((await h.get(h.adminCookie, "/webdav")).status, 200);
});

test("creating a credential shows the password and writes a 0600 users.json", async (t) => {
  const h = await start(t);
  assert.equal(readUsersFile(h.dir).exists, false, "no export before the first credential");

  const created = await h.create({ read_only: "1" });
  assert.equal(created.status, 201);
  const password = shownPassword(created.html);
  assert.ok(password, "the response shows the password");
  assert.match(password, /^[A-Za-z0-9_-]{43}$/, "32 random bytes, base64url encoded");
  assert.match(created.html, /之后可在凭据列表点「查看密码」再次查看/);
  assert.match(created.html, /••••••••••••/, "the creation panel masks the password by default");
  assert.match(created.html, /显示密码/, "the mask has an explicit reveal control");
  assert.match(created.html, /infuse/, "the endpoint and username are in the panel");
  assert.match(created.html, new RegExp(`/dav/${GOOD_USERNAME}/`));

  // The page does not render the password, but it offers a view control. The
  // database keeps a hash for auth and a separate encrypted copy for display.
  const again = await h.get(h.adminCookie, "/webdav");
  assert.equal(again.status, 200);
  assert.ok(!again.html.includes(password), "the password is not in the page HTML");
  assert.match(again.html, /查看密码/, "the credential can be viewed again");
  assert.match(again.html, new RegExp(GOOD_USERNAME), "the credential is listed");
  assert.match(again.html, /只读/, "read-only is shown");
  const row = credentialsRepo.byUsername(h.db, GOOD_USERNAME);
  assert.ok(row);
  assert.notEqual(row.password_hash, password, "the auth column holds a hash");
  assert.notEqual(row.password_enc, password, "the display copy is encrypted at rest");
  assert.equal(decryptText(deriveKeys(h.config.appSecret).webdavKey, row.password_enc), password);
  assert.equal(row.provider, "baidu");
  assert.equal(Number(row.account_id), h.okAccount);
  assert.equal(row.root_path, "/media");
  assert.equal(Boolean(row.read_only), true);
  assert.equal(verifyPassword(password, row.password_hash), true);

  // The container's file: mode 0600, hash only, the exact record shape.
  const file = readUsersFile(h.dir);
  assert.equal(file.exists, true);
  assert.equal(statSync(file.path).mode & 0o777, 0o600, "users.json is 0600");
  assert.ok(!readFileSync(file.path, "utf8").includes(password), "the file never holds the password");
  const record = file.record.users[GOOD_USERNAME];
  assert.deepEqual(Object.keys(record).sort(),
    ["accountId", "enabled", "hash", "provider", "readOnly", "root", "username"]);
  assert.equal(record.username, GOOD_USERNAME);
  assert.equal(record.hash, row.password_hash, "the file carries the stored hash");
  assert.match(record.hash, /^scrypt\$16384\$8\$1\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/);
  assert.equal(verifyPassword(password, record.hash), true, "the exported hash verifies the password");
  assert.equal(verifyPassword(`${password}x`, record.hash), false);
  assert.equal(record.provider, "baidu");
  assert.equal(record.accountId, h.okAccount);
  assert.equal(record.root, "/media");
  assert.equal(record.readOnly, true);
  assert.equal(record.enabled, true);

  // Audit trail: who created which credential, and never the password.
  const audit = h.db.prepare(
    "SELECT payload_json FROM audit_log WHERE action='webdav.credential.create' ORDER BY id DESC LIMIT 1",
  ).get();
  assert.ok(audit, "creating a credential is audited");
  assert.ok(!audit.payload_json.includes(password), "the audit payload holds no password");
  assert.equal(JSON.parse(audit.payload_json).username, GOOD_USERNAME);
});

test("the password stays viewable on demand and every reveal is audited", async (t) => {
  const h = await start(t);
  const created = await h.create();
  assert.equal(created.status, 201);
  const password = shownPassword(created.html);
  const id = credentialsRepo.byUsername(h.db, GOOD_USERNAME).id;

  const revealed = await h.get(h.adminCookie, `/webdav/credentials/${id}/password`);
  assert.equal(revealed.status, 200);
  assert.equal(revealed.headers.get("cache-control"), "no-store");
  assert.deepEqual(JSON.parse(revealed.html), { username: GOOD_USERNAME, password });

  const audit = h.db.prepare(
    "SELECT payload_json FROM audit_log WHERE action='webdav.credential.reveal' ORDER BY id DESC LIMIT 1",
  ).get();
  assert.ok(audit, "viewing a password is audited");
  assert.ok(!audit.payload_json.includes(password), "the audit payload never holds the password");
  assert.deepEqual(JSON.parse(audit.payload_json), { id, username: GOOD_USERNAME });

  const alice = h.addUser("alice");
  const denied = await h.get(await h.login(alice.username, USER_PASSWORD), `/webdav/credentials/${id}/password`);
  assert.equal(denied.status, 302, "only the administrator may reveal a password");
  assert.equal(denied.headers.get("location"), "/account");

  // A row written before migration 014 has no display copy; it must explain the
  // one action that fixes it instead of returning a 500 or an empty password.
  h.db.prepare("UPDATE webdav_credentials SET password_enc=NULL WHERE id=?").run(id);
  const legacy = await h.get(h.adminCookie, `/webdav/credentials/${id}/password`);
  assert.equal(legacy.status, 409);
  assert.match(JSON.parse(legacy.html).message, /旧版本/);
  assert.match(JSON.parse(legacy.html).message, /轮换/);

  const missing = await h.get(h.adminCookie, "/webdav/credentials/999/password");
  assert.equal(missing.status, 404);
});

test("the endpoint shown is the address a client really reaches", async (t) => {
  const h = await start(t);
  // PUBLIC_BASE_URL is authoritative; without it the request's own origin is used.
  assert.equal((await h.create()).status, 201);
  const local = await h.get(h.adminCookie, "/webdav");
  assert.ok(local.html.includes(`${h.base}/dav/infuse/`),
    "without PUBLIC_BASE_URL the page reflects the request origin");

  h.config.publicBaseUrl = "https://pan.example.com";
  const page = await h.get(h.adminCookie, "/webdav");
  assert.ok(page.html.includes("https://pan.example.com/dav/infuse/"),
    "the client-facing endpoint uses the configured public origin");
  assert.ok(!page.html.includes(`${h.base}/dav/`),
    "no request-derived endpoint is offered once a public origin is configured");

  const created = await h.create({ username: "other", root: "/x" });
  assert.equal(created.status, 201);
  assert.ok(created.html.includes("https://pan.example.com/dav/other/"),
    "the one-time password panel uses the same origin");
});

test("an invalid username, account or root is refused and writes nothing", async (t) => {
  const h = await start(t);
  const cases = [
    ["BadName", /小写/],
    ["ab", /3–32/],
    ["-leading", /小写/],
    ["a".repeat(33), /3–32/],
    [GOOD_USERNAME, /网盘账号/, { account: 999_999 }],
    [GOOD_USERNAME, /根路径/, { root: "media" }],
    [GOOD_USERNAME, /根路径/, { root: "/media/../etc" }],
    [GOOD_USERNAME, /根路径/, { root: "/media\\x" }],
  ];
  for (const [username, message, overrides = {}] of cases) {
    const res = await h.create({ username, ...overrides });
    assert.equal(res.status, 422, `${username} ${JSON.stringify(overrides)} is refused`);
    assert.match(res.html, message);
    assert.equal((res.html.match(new RegExp(`value="${username}"`)) ?? []).length, 1,
      "the refused form keeps what the operator typed");
  }
  assert.equal(credentialsRepo.list(h.db).length, 0, "no row was written");
  assert.equal(readUsersFile(h.dir).exists, false, "no export was written");

  const first = await h.create();
  assert.equal(first.status, 201);
  const duplicate = await h.create({ root: "/other" });
  assert.equal(duplicate.status, 422, "a second credential with the same username is refused");
  assert.match(duplicate.html, /已存在/);
  assert.equal(credentialsRepo.list(h.db).length, 1, "the duplicate did not add a row");
});

test("an account that is not ok is refused with a readable reason", async (t) => {
  const h = await start(t);
  const res = await h.create({ account: h.deadAccount });
  assert.equal(res.status, 422);
  assert.match(res.html, /该账号当前不可用/);
  assert.equal(credentialsRepo.list(h.db).length, 0);
  assert.equal(readUsersFile(h.dir).exists, false);

  // A disabled account is not a valid target either, even if it is fully set up.
  accountsRepo.setStatus(h.db, h.deadAccount, "auth_error");
  const again = await h.create({ account: h.deadAccount });
  assert.equal(again.status, 422);
  assert.equal(credentialsRepo.list(h.db).length, 0);
});

test("rotate replaces the hash and the old password stops working", async (t) => {
  const h = await start(t);
  const created = await h.create();
  assert.equal(created.status, 201);
  const oldPassword = shownPassword(created.html);
  const id = credentialsRepo.byUsername(h.db, GOOD_USERNAME).id;
  const oldHash = readUsersFile(h.dir).record.users[GOOD_USERNAME].hash;
  assert.equal(verifyPassword(oldPassword, oldHash), true);

  const rotated = await h.post(h.adminCookie, `/webdav/credentials/${id}/rotate`, { csrf: h.csrf });
  assert.equal(rotated.status, 200);
  const newPassword = shownPassword(rotated.html);
  assert.ok(newPassword);
  assert.notEqual(newPassword, oldPassword);

  const newHash = readUsersFile(h.dir).record.users[GOOD_USERNAME].hash;
  assert.notEqual(newHash, oldHash, "users.json carries the new hash");
  assert.equal(newHash, credentialsRepo.get(h.db, id).password_hash, "the table and the file agree");
  assert.equal(verifyPassword(oldPassword, newHash), false, "the old password no longer verifies");
  assert.equal(verifyPassword(newPassword, newHash), true);
  assert.ok(!(await h.get(h.adminCookie, "/webdav")).html.includes(newPassword),
    "the rotated password is not rendered into the list page");
  const revealed = await h.get(h.adminCookie, `/webdav/credentials/${id}/password`);
  assert.equal(revealed.status, 200);
  assert.equal(JSON.parse(revealed.html).password, newPassword,
    "the viewable copy is rotated with the hash");

  const other = credentialsRepo.get(h.db, id);
  assert.equal(other.root_path, "/media", "rotate changes only the password columns");
  assert.equal(Number(other.account_id), h.okAccount);
  assert.equal(other.username, GOOD_USERNAME);
  assert.equal(Boolean(other.read_only), false, "rotate does not touch read_only");

  const unknown = await h.post(h.adminCookie, "/webdav/credentials/999/rotate", { csrf: h.csrf });
  assert.equal(unknown.status, 404);
});

test("revoke removes the row and the export, and the page explains it", async (t) => {
  const h = await start(t);
  assert.equal((await h.create()).status, 201);
  const id = credentialsRepo.byUsername(h.db, GOOD_USERNAME).id;
  assert.ok(readUsersFile(h.dir).record.users[GOOD_USERNAME]);

  const revoked = await h.post(h.adminCookie, `/webdav/credentials/${id}/revoke`, { csrf: h.csrf });
  assert.equal(revoked.status, 302);
  assert.equal(revoked.headers.get("location"), "/webdav?done=webdav.revoked");

  assert.equal(credentialsRepo.get(h.db, id), null, "the row is gone");
  const file = readUsersFile(h.dir);
  assert.equal(file.record.users[GOOD_USERNAME], undefined, "the username left users.json");
  assert.deepEqual(Object.keys(file.record.users), [], "no other credential was touched");

  const page = await h.get(h.adminCookie, "/webdav?done=webdav.revoked");
  assert.equal(page.status, 200);
  assert.match(page.html, /data-done="webdav.revoked"/, "the specific feedback code renders");
  assert.match(page.html, /已吊销该 WebDAV 凭据/, "the banner says what happened");
  assert.doesNotMatch(page.html, /操作已完成。/, "the generic fallback is not used");
  assert.match(page.html, /还没有 WebDAV 凭据/, "the list is empty again");

  const unknown = await h.post(h.adminCookie, "/webdav/credentials/999/revoke", { csrf: h.csrf });
  assert.equal(unknown.status, 404);
});

test("every webdav POST refuses a missing or wrong CSRF token", async (t) => {
  const h = await start(t);
  assert.equal((await h.create()).status, 201);
  const id = credentialsRepo.byUsername(h.db, GOOD_USERNAME).id;
  const before = readUsersFile(h.dir).record.users[GOOD_USERNAME].hash;

  for (const path of [
    "/webdav/credentials",
    `/webdav/credentials/${id}/rotate`,
    `/webdav/credentials/${id}/revoke`,
  ]) {
    for (const csrf of [undefined, "not-the-token"]) {
      const res = await h.post(h.adminCookie, path, {
        csrf,
        username: "second",
        account: h.okAccount,
        root: "/x",
      });
      assert.equal(res.status, 403, `${path} with csrf=${csrf} is refused`);
      assert.match(res.html, /提交被拒绝/);
    }
  }

  assert.equal(credentialsRepo.byUsername(h.db, "second"), null, "no credential was created");
  assert.equal(credentialsRepo.get(h.db, id)?.password_hash, before, "the hash did not change");
  assert.ok(credentialsRepo.get(h.db, id), "the credential was not revoked");
});

test("a failed audit fails the request and leaves no credential", async (t) => {
  const h = await start(t);
  // A hashed log whose head was removed is the chain's "refuse to append" case:
  // the next write throws instead of minting a second genesis row.
  auditRepo.write(h.db, { actor: "test", action: "test.seed", payload: {} });
  settings.remove(h.db, "audit_chain_head");
  const auditRows = () => Number(h.db.prepare("SELECT COUNT(*) n FROM audit_log").get().n);
  const before = auditRows();

  const res = await h.create();
  assert.equal(res.status, 500, "a change the log cannot record must not report success");
  assert.doesNotMatch(res.html, /[A-Za-z0-9_-]{43}/, "the failure path shows no password");
  assert.equal(credentialsRepo.list(h.db).length, 0, "the credential row rolled back");
  assert.equal(auditRows(), before, "no audit row survived the rollback");
  assert.equal(readUsersFile(h.dir).exists, false, "the export never ran");

  // Once the chain is repaired the same request works: the failure was the log's.
  const tip = h.db.prepare("SELECT hash FROM audit_log ORDER BY id DESC LIMIT 1").get().hash;
  settings.set(h.db, "audit_chain_head", tip);
  assert.equal((await h.create()).status, 201);
});

test("a failed users.json write fails the request and rolls the change back", async (t) => {
  const h = await start(t);
  // Make the export path unwritable: <dataDir>/webdav becomes a regular file.
  writeFileSync(join(h.dir, "webdav"), "not a directory");
  const auditRows = () => Number(h.db.prepare("SELECT COUNT(*) n FROM audit_log").get().n);
  const before = auditRows();

  const created = await h.create();
  assert.equal(created.status, 500, "an unexportable credential must not be reported as created");
  assert.doesNotMatch(created.html, /[A-Za-z0-9_-]{43}/, "the failure path shows no password");
  assert.equal(credentialsRepo.list(h.db).length, 0, "the row rolled back");
  assert.equal(auditRows(), before, "the audit row rolled back with it");

  // Same edge on rotate and revoke: the table must not move without the file.
  rmSync(join(h.dir, "webdav"), { force: true });
  assert.equal((await h.create()).status, 201, "the export works again once the path is free");
  rmSync(join(h.dir, "webdav"), { recursive: true, force: true });
  writeFileSync(join(h.dir, "webdav"), "blocked again");
  const id = credentialsRepo.byUsername(h.db, GOOD_USERNAME).id;
  const hash = credentialsRepo.get(h.db, id).password_hash;

  const rotated = await h.post(h.adminCookie, `/webdav/credentials/${id}/rotate`, { csrf: h.csrf });
  assert.equal(rotated.status, 500);
  assert.equal(credentialsRepo.get(h.db, id).password_hash, hash, "the new hash rolled back");

  const revoked = await h.post(h.adminCookie, `/webdav/credentials/${id}/revoke`, { csrf: h.csrf });
  assert.equal(revoked.status, 500);
  assert.ok(credentialsRepo.get(h.db, id), "the credential was not revoked");

  // Repair the path: the table is the truth, so the file is rebuilt from it.
  rmSync(join(h.dir, "webdav"), { force: true });
  syncUsersFile(h.db, h.config);
  assert.ok(readUsersFile(h.dir).record.users[GOOD_USERNAME], "table and file agree again");
});

test("boot rebuilds users.json from the table", async (t) => {
  const h = await start(t);
  assert.equal((await h.create()).status, 201);
  const path = join(h.dir, "webdav", "users.json");

  // A crash between the commit and the file write, or a deleted file.
  rmSync(path);
  syncUsersFile(h.db, h.config);
  assert.deepEqual(Object.keys(readUsersFile(h.dir).record.users), [GOOD_USERNAME],
    "a lost file is rebuilt at boot");
  assert.equal(statSync(path).mode & 0o777, 0o600, "the repaired file is still 0600");

  // A stale file (a revoked user the export never removed) is corrected too.
  writeFileSync(path, JSON.stringify({ version: 1, users: { ghost: { username: "ghost", hash: "x" } } }));
  syncUsersFile(h.db, h.config);
  assert.deepEqual(Object.keys(readUsersFile(h.dir).record.users), [GOOD_USERNAME],
    "boot prefers the table over a stale file");

  // And the boot path really runs it, so the repair is not only theoretical.
  assert.match(readFileSync("src/main.mjs", "utf8"), /^\s*syncUsersFile\(db, config\);$/m,
    "src/main.mjs exports the derived file after openDb");
});

test("an all-accounts credential is created without an account and lists every drive", async (t) => {
  const h = await start(t);
  const page = await h.get(h.adminCookie, "/webdav");
  assert.match(page.html, /所有网盘（全部账号）/);
  assert.match(page.html, /data-scope="all"/);
  assert.match(page.html, /data-dav-account-toggle/);
  assert.doesNotMatch(page.html, /<option value="all"[^>]* selected/,
    "a fresh form still defaults to a real account, not all accounts");
  assert.match(page.html, new RegExp(`<option value="${h.okAccount}"[^>]* selected`),
    "the first real account stays the default");

  const created = await h.create({ account: "all", username: "everything", root: undefined });
  assert.equal(created.status, 201);
  assert.match(created.html, /everything/);

  const row = credentialsRepo.byUsername(h.db, "everything");
  assert.equal(row.scope, "all");
  assert.equal(row.account_id, null);
  assert.equal(row.provider, null);
  assert.equal(row.root_path, "/");

  const listed = await h.get(h.adminCookie, "/webdav");
  assert.match(listed.html, /全部网盘/);
  assert.match(listed.html, /根：\//);

  const file = readUsersFile(h.dir);
  const record = file.record.users.everything;
  assert.deepEqual(Object.keys(record).sort(),
    ["enabled", "hash", "readOnly", "root", "scope", "username"]);
  assert.equal(record.scope, "all");
  assert.ok(!file.record.users.everything.provider);
});
