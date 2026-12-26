import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../../src/db/index.mjs";
import * as accounts from "../../src/db/repositories/accounts.mjs";
import { encryptText, decryptText } from "../../src/auth/crypto.mjs";
import { bootstrapAccount } from "../../src/maintenance/account-bootstrap.mjs";

const COOKIE_KEY = Buffer.alloc(32, 7);

function setup(calls = []) {
  const { db } = openDb({ path: join(mkdtempSync(join(tmpdir(), "bootstrap-")), "hub.db") });
  const registry = {
    get: (provider) => (provider === "baidu" ? {
      call: async (method, path, body) => {
        calls.push({ provider, method, path, body });
        if (body.credential === "bad") throw Object.assign(new Error("expired"), { code: "AUTH_EXPIRED" });
        return { name: "测试账号", quota_total: 100, quota_used: 25 };
      },
    } : null),
    can: (provider, capability) => provider === "baidu" && capability === "account.check",
  };
  return { db, registry, calls };
}

test("bootstraps an encrypted account and audits without the cookie", async () => {
  const { db, registry, calls } = setup();
  const out = await bootstrapAccount({
    db, registry, cookieKey: COOKIE_KEY, provider: "baidu", name: "main", cookie: "BDUSS=secret",
  });
  assert.equal(out.created, true);
  assert.equal(out.quotaTotal, 100);
  const row = accounts.get(db, out.id);
  assert.equal(row.provider, "baidu");
  assert.equal(row.name, "main");
  assert.notEqual(row.credential_enc, "BDUSS=secret");
  assert.equal(decryptText(COOKIE_KEY, row.credential_enc), "BDUSS=secret");
  assert.equal(calls[0].path, "/v1/account/check");
  const auditRow = db.prepare("SELECT actor,action,payload_json FROM audit_log ORDER BY id DESC LIMIT 1").get();
  assert.equal(auditRow.actor, "bootstrap");
  assert.equal(auditRow.action, "account.create");
  assert.doesNotMatch(auditRow.payload_json, /BDUSS|secret/);
});

test("a second bootstrap with the same name updates instead of duplicating", async () => {
  const { db, registry } = setup();
  const first = await bootstrapAccount({
    db, registry, cookieKey: COOKIE_KEY, provider: "baidu", name: "main", cookie: "BDUSS=one",
  });
  const second = await bootstrapAccount({
    db, registry, cookieKey: COOKIE_KEY, provider: "baidu", name: "main", cookie: "BDUSS=two",
  });
  assert.equal(second.id, first.id);
  assert.equal(second.created, false);
  assert.equal(accounts.list(db).length, 1);
  assert.equal(decryptText(COOKIE_KEY, accounts.get(db, first.id).credential_enc), "BDUSS=two");
});

test("rejects missing input, unknown providers and auth failures before writing", async () => {
  const { db, registry } = setup();
  await assert.rejects(
    () => bootstrapAccount({ db, registry, cookieKey: COOKIE_KEY, provider: "baidu", name: "", cookie: "x" }),
    (error) => error.code === "VALIDATION_ERROR",
  );
  await assert.rejects(
    () => bootstrapAccount({ db, registry, cookieKey: COOKIE_KEY, provider: "quark", name: "q", cookie: "x" }),
    (error) => error.code === "NOT_FOUND",
  );
  await assert.rejects(
    () => bootstrapAccount({ db, registry, cookieKey: COOKIE_KEY, provider: "baidu", name: "main", cookie: "bad" }),
    (error) => error.code === "AUTH_EXPIRED",
  );
  assert.equal(accounts.list(db).length, 0);
});
