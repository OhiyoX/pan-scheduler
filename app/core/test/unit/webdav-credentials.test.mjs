import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { openDb } from "../../src/db/index.mjs";
import * as accounts from "../../src/db/repositories/accounts.mjs";
import * as credentials from "../../src/db/repositories/webdav-credentials.mjs";
import { exportUsersFile } from "../../src/web/webdav-users.mjs";
import { decryptText, deriveKeys, encryptText, hashPassword, verifyPassword } from "../../src/auth/crypto.mjs";

function setup(prefix = "ps-webdav-credentials-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const { db, close } = openDb({ path: join(dir, "hub.db") });
  return { db, close, dir };
}

function seedAccounts(db) {
  return {
    baiduId: accounts.create(db, { provider: "baidu", name: "dav-baidu", credentialEnc: "enc" }),
    quarkId: accounts.create(db, { provider: "quark", name: "dav-quark", credentialEnc: "enc" }),
  };
}

const DAV_KEY = deriveKeys("unit-test-secret").webdavKey;

function make(db, ids, overrides = {}) {
  const password = overrides.password ?? "correct horse";
  return credentials.create(db, {
    username: "alice",
    passwordHash: hashPassword(password),
    passwordEnc: encryptText(DAV_KEY, password),
    provider: "baidu",
    accountId: ids.baiduId,
    rootPath: "/",
    ...overrides,
  });
}

const byCode = (code) => (error) => error?.code === code;

test("create normalises the root path and stores the flags as booleans", () => {
  const { db, close } = setup();
  try {
    const ids = seedAccounts(db);
    const hash = hashPassword("correct horse");
    const id = make(db, ids, { passwordHash: hash, rootPath: "/TV//剧集/", readOnly: true });

    const row = credentials.get(db, id);
    assert.equal(row.username, "alice");
    assert.equal(row.root_path, "/TV/剧集", "trailing and doubled separators collapse");
    assert.equal(row.password_hash, hash, "the hash is stored as given, never a password");
    assert.equal(decryptText(DAV_KEY, row.password_enc), "correct horse",
      "the encrypted copy is the password the page can show again");
    assert.notEqual(row.password_enc, "correct horse", "the copy is encrypted at rest");
    assert.equal(row.readOnly, true);
    assert.equal(row.enabled, true, "a new credential is usable");
    assert.equal(row.account_id, ids.baiduId);
    assert.equal(typeof row.created_at, "number");
    assert.equal(row.updated_at, row.created_at);

    const [listed] = credentials.list(db);
    assert.equal(listed.id, id);
    assert.equal(listed.account_name, "dav-baidu", "list() names the account it maps to");
    assert.equal(listed.readOnly, true);
    assert.equal(credentials.byUsername(db, "alice").id, id);
    assert.equal(credentials.byUsername(db, "ALICE").id, id, "the username lookup ignores case");
    assert.equal(credentials.byUsername(db, "nobody"), null);

    const plain = make(db, ids, { username: "bob", readOnly: false, rootPath: "/" });
    assert.equal(credentials.get(db, plain).readOnly, false);
    assert.equal(credentials.get(db, plain).root_path, "/");
  } finally {
    close();
  }
});

test("create rejects a root path that is relative or escapes the drive", () => {
  const { db, close } = setup();
  try {
    const ids = seedAccounts(db);
    for (const rootPath of ["TV", "/a/../b", "\\TV", "/TV\u0000", "   "]) {
      assert.throws(
        () => make(db, ids, { username: "bad", rootPath }),
        (error) => error.code === "INVALID_PATH" && error.status === 422,
        `root path ${JSON.stringify(rootPath)} is refused`,
      );
    }
    assert.equal(credentials.list(db).length, 0, "no half-valid row is left behind");
  } finally {
    close();
  }
});

test("create refuses an empty username or an empty hash", () => {
  const { db, close } = setup();
  try {
    const ids = seedAccounts(db);
    assert.throws(() => make(db, ids, { username: "   " }), byCode("VALIDATION_ERROR"));
    assert.throws(() => make(db, ids, { passwordHash: "" }), byCode("VALIDATION_ERROR"));
    assert.throws(() => make(db, ids, { passwordEnc: "" }), byCode("VALIDATION_ERROR"));
    assert.equal(credentials.list(db).length, 0);
  } finally {
    close();
  }
});

test("the username is unique, including case and surrounding space", () => {
  const { db, close } = setup();
  try {
    const ids = seedAccounts(db);
    const id = make(db, ids, { username: "alice" });
    assert.throws(() => make(db, ids, { username: "Alice" }), (error) => error.code === "CONFLICT" && error.status === 409);
    assert.throws(() => make(db, ids, { username: "  alice  " }), byCode("CONFLICT"));
    assert.equal(credentials.list(db).length, 1, "the duplicate never lands");
    assert.equal(credentials.byUsername(db, "alice").id, id);
  } finally {
    close();
  }
});

test("create requires an existing account and a provider that matches it", () => {
  const { db, close } = setup();
  try {
    const ids = seedAccounts(db);
    assert.throws(
      () => credentials.create(db, {
        username: "ghost", passwordHash: hashPassword("x"), passwordEnc: encryptText(DAV_KEY, "x"),
        provider: "baidu", accountId: 999_999,
      }),
      byCode("ACCOUNT_NOT_FOUND"),
    );
    assert.throws(() => make(db, ids, { username: "wrong-provider", provider: "quark" }), byCode("VALIDATION_ERROR"));
    assert.equal(credentials.list(db).length, 0);
  } finally {
    close();
  }
});

test("rotate replaces the hash and invalidates the old password", () => {
  const { db, close } = setup();
  try {
    const ids = seedAccounts(db);
    const id = make(db, ids, { passwordHash: hashPassword("old-password"), rootPath: "/TV", readOnly: true });
    const before = credentials.get(db, id);

    assert.equal(
      credentials.rotate(db, id, hashPassword("new-password"), encryptText(DAV_KEY, "new-password")),
      true,
    );
    const after = credentials.get(db, id);
    assert.equal(verifyPassword("new-password", after.password_hash), true, "the new password works");
    assert.equal(verifyPassword("old-password", after.password_hash), false, "the old password is dead");
    assert.equal(decryptText(DAV_KEY, after.password_enc), "new-password",
      "the viewable copy follows the hash");
    assert.notEqual(after.password_hash, before.password_hash);
    assert.equal(credentials.list(db).some((row) => row.password_hash === before.password_hash), false,
      "the old hash is gone from the table");
    assert.equal(after.root_path, "/TV", "rotation touches the hash only");
    assert.equal(after.readOnly, true);
    assert.equal(after.account_id, ids.baiduId);
    assert.ok(after.updated_at >= before.updated_at);
    assert.equal(
      credentials.rotate(db, 999_999, hashPassword("x"), encryptText(DAV_KEY, "x")),
      false,
      "an unknown id rotates nothing",
    );
  } finally {
    close();
  }
});

test("revoke removes the row so the username stops resolving", () => {
  const { db, close } = setup();
  try {
    const ids = seedAccounts(db);
    const id = make(db, ids);
    assert.equal(credentials.revoke(db, id), true);
    assert.equal(credentials.get(db, id), null);
    assert.equal(credentials.byUsername(db, "alice"), null);
    assert.equal(credentials.list(db).length, 0);
    assert.equal(credentials.revoke(db, id), false, "a second revoke reports nothing to do");
    const reused = make(db, ids);
    assert.equal(credentials.byUsername(db, "alice").id, reused, "the name is free again");
  } finally {
    close();
  }
});

test("update can disable a credential without deleting it", () => {
  const { db, close } = setup();
  try {
    const ids = seedAccounts(db);
    const id = make(db, ids, { rootPath: "/TV" });
    credentials.update(db, id, { enabled: false, readOnly: true, rootPath: "/TV/新/" });

    assert.equal(db.prepare("SELECT enabled FROM webdav_credentials WHERE id=?").get(id).enabled, 0);
    const row = credentials.get(db, id);
    assert.equal(row.enabled, false);
    assert.equal(row.readOnly, true);
    assert.equal(row.root_path, "/TV/新", "update normalises the root path too");

    credentials.update(db, id, { unrelated: "ignored" });
    assert.equal(credentials.get(db, id).enabled, false, "an unknown field changes nothing");
    credentials.update(db, id, { enabled: true });
    assert.equal(credentials.get(db, id).enabled, true);
  } finally {
    close();
  }
});

test("update cannot move a credential to another provider or account", () => {
  const { db, close } = setup();
  try {
    const ids = seedAccounts(db);
    const id = make(db, ids, { rootPath: "/TV" });
    credentials.update(db, id, { provider: "quark", accountId: ids.quarkId });
    const row = credentials.get(db, id);
    assert.equal(row.provider, "baidu", "the provider is bound at creation");
    assert.equal(row.account_id, ids.baiduId, "so is the account");
    assert.equal(row.root_path, "/TV", "an ignored field changes nothing else");

    credentials.update(db, id, { accountId: 999_999 });
    assert.equal(credentials.get(db, id).account_id, ids.baiduId, "a missing account is never reached");
  } finally {
    close();
  }
});

test("update validates the hash it writes", () => {
  const { db, close } = setup();
  try {
    const ids = seedAccounts(db);
    const id = make(db, ids, { passwordHash: hashPassword("old-password") });

    assert.throws(() => credentials.update(db, id, { passwordHash: "" }), byCode("VALIDATION_ERROR"));
    assert.throws(() => credentials.update(db, id, { passwordHash: null }), byCode("VALIDATION_ERROR"));
    assert.equal(verifyPassword("old-password", credentials.get(db, id).password_hash), true,
      "a refused write leaves the old hash in place");

    credentials.update(db, id, { passwordHash: hashPassword("new-password") });
    assert.equal(verifyPassword("new-password", credentials.get(db, id).password_hash), true);
    assert.equal(verifyPassword("old-password", credentials.get(db, id).password_hash), false);
  } finally {
    close();
  }
});

test("the users file carries only enabled credentials, and never a password", () => {
  const { db, close, dir } = setup();
  try {
    const ids = seedAccounts(db);
    const password = "s3cret-do-not-write";
    const hash = hashPassword(password);
    const alice = make(db, ids, { passwordHash: hash, passwordEnc: encryptText(DAV_KEY, password), rootPath: "/TV//", readOnly: true });
    const bob = make(db, ids, {
      username: "bob", provider: "quark", accountId: ids.quarkId, rootPath: "/",
    });
    const carol = make(db, ids, { username: "carol" });
    credentials.update(db, carol, { enabled: false });

    const path = join(dir, "webdav", "users.json");
    assert.deepEqual(exportUsersFile(db, path), { count: 2 });

    const body = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(body.version, 1);
    assert.deepEqual(Object.keys(body.users).sort(), ["alice", "bob"]);
    assert.deepEqual(body.users.alice, {
      username: "alice",
      hash,
      provider: "baidu",
      accountId: ids.baiduId,
      root: "/TV",
      readOnly: true,
      enabled: true,
    });
    assert.equal(body.users.bob.readOnly, false);
    assert.equal(body.users.bob.accountId, ids.quarkId);
    assert.equal(body.users.carol, undefined, "a disabled credential is not exported");

    const text = readFileSync(path, "utf8");
    assert.equal(text.includes(password), false, "the plaintext password never reaches the file");
    assert.equal(text.toLowerCase().includes("password"), false, "no field even names a password");
    assert.ok(text.includes(hash), "the hash is what the container verifies");

    credentials.revoke(db, alice);
    exportUsersFile(db, path);
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(path, "utf8")).users), ["bob"],
      "a revoked credential leaves the file at the next export");
  } finally {
    close();
  }
});

test("the users file is mode 0600 and replaced in place", () => {
  const { db, close, dir } = setup();
  try {
    const ids = seedAccounts(db);
    const path = join(dir, "webdav", "users.json");
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, "stale\n");
    chmodSync(path, 0o644);

    make(db, ids, { username: "alice" });
    exportUsersFile(db, path);
    assert.equal(statSync(path).mode & 0o777, 0o600, "the file is owner-only, whatever it was before");
    assert.equal(statSync(dirname(path)).mode & 0o777, 0o700, "its directory stays private");
    assert.deepEqual(readdirSync(dirname(path)), ["users.json"], "no temporary file survives the rename");

    make(db, ids, { username: "bob" });
    exportUsersFile(db, path);
    const body = JSON.parse(readFileSync(path, "utf8"));
    assert.deepEqual(Object.keys(body.users).sort(), ["alice", "bob"], "the new export replaces the old one");
    assert.equal(body.users.alice.enabled, true);
  } finally {
    close();
  }
});

test("an empty credential table exports an empty user set", () => {
  const { db, close, dir } = setup();
  try {
    const path = join(dir, "webdav", "users.json");
    assert.deepEqual(exportUsersFile(db, path), { count: 0 });
    const body = JSON.parse(readFileSync(path, "utf8"));
    assert.deepEqual(body, { version: 1, users: {} });
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(statSync(dirname(path)).mode & 0o777, 0o700, "the export creates a private directory");
  } finally {
    close();
  }
});

test("an all-accounts credential has no account and exports scope=all", () => {
  const { db, close, dir } = setup();
  try {
    const ids = seedAccounts(db);
    const id = credentials.create(db, {
      username: "everything",
      passwordHash: hashPassword("pw"),
      passwordEnc: encryptText(DAV_KEY, "pw"),
      scope: "all",
    });
    const row = credentials.get(db, id);
    assert.equal(row.scope, "all");
    assert.equal(row.account_id, null);
    assert.equal(row.provider, null);
    assert.equal(row.root_path, "/");
    const listed = credentials.list(db).find((entry) => entry.id === id);
    assert.equal(listed.account_name, null);

    const path = join(dir, "webdav", "users.json");
    exportUsersFile(db, path);
    const record = JSON.parse(readFileSync(path, "utf8")).users.everything;
    assert.deepEqual(Object.keys(record).sort(),
      ["enabled", "hash", "readOnly", "root", "scope", "username"]);
    assert.equal(record.scope, "all");
    assert.equal(record.root, "/");

    // A single-account row keeps the old shape.
    make(db, ids, { username: "single" });
    exportUsersFile(db, path);
    const single = JSON.parse(readFileSync(path, "utf8")).users.single;
    assert.deepEqual(Object.keys(single).sort(),
      ["accountId", "enabled", "hash", "provider", "readOnly", "root", "username"]);
  } finally {
    close();
  }
});

test("the database refuses an all row with an account or an account row without one", () => {
  const { db, close } = setup();
  try {
    const ids = seedAccounts(db);
    assert.throws(() => db.prepare(`INSERT INTO webdav_credentials(
      username,password_hash,password_enc,scope,provider,account_id,root_path,read_only,enabled,created_at,updated_at
    ) VALUES('bad','h','e','all','baidu',?, '/',0,1,1,1)`).run(ids.baiduId));
    assert.throws(() => db.prepare(`INSERT INTO webdav_credentials(
      username,password_hash,password_enc,scope,provider,account_id,root_path,read_only,enabled,created_at,updated_at
    ) VALUES('bad2','h','e','account',NULL,NULL,'/',0,1,1,1)`).run());
    assert.throws(() => db.prepare(`INSERT INTO webdav_credentials(
      username,password_hash,password_enc,scope,provider,account_id,root_path,read_only,enabled,created_at,updated_at
    ) VALUES('bad3','h','e','all',NULL,NULL,'/anime',0,1,1,1)`).run());
    assert.throws(() => db.prepare(`INSERT INTO webdav_credentials(
      username,password_hash,password_enc,scope,provider,account_id,root_path,read_only,enabled,created_at,updated_at
    ) VALUES('bad4','h','e','all','baidu',NULL,'/',0,1,1,1)`).run());
  } finally {
    close();
  }
});
