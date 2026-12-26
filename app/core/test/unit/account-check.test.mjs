import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../../src/db/index.mjs";
import * as accountsRepo from "../../src/db/repositories/accounts.mjs";
import { createAccountChecker, ACCOUNT_CHECK_INTERVAL_MS } from "../../src/pan/account-check.mjs";

const HOUR = 3_600_000;

function harness(t, { check = async () => ({ quota_total: 1000, quota_used: 250 }) } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "account-check-"));
  const opened = openDb({ path: join(dir, "hub.db") });
  const calls = [];
  const logs = [];
  const registry = {
    get: (provider) => (provider === "gone" ? null : {
      provider,
      async call(method, path, body) {
        calls.push({ provider, method, path, body });
        return check(provider, body);
      },
    }),
  };
  const sent = [];
  const checker = createAccountChecker({
    notifier: { send: async (event) => { sent.push(event); } },
    db: opened.db,
    registry,
    decryptCredential: (enc) => {
      if (enc === "broken") throw new Error("cannot decrypt");
      return `decrypted:${enc}`;
    },
    log: (level, event, fields) => logs.push({ level, event, ...fields }),
    paceMs: 0,
    now: () => Date.now(),
  });
  t.after(() => {
    opened.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let seq = 0;
  const add = (fields) => accountsRepo.create(opened.db, {
    provider: "baidu", name: `main-${seq += 1}`, credentialEnc: "cookie-blob", ...fields,
  });
  return { db: opened.db, checker, calls, logs, sent, add };
}

test("a stale or never-checked account gets checked, a fresh one is left alone", async (t) => {
  const { db, checker, add } = harness(t);
  const stale = add({ lastCheckedAt: Date.now() - ACCOUNT_CHECK_INTERVAL_MS - HOUR, status: "ok" });
  const never = add({ status: "ok" });
  const fresh = add({ lastCheckedAt: Date.now() - 60_000, status: "ok" });

  const due = checker.dueAccounts().map((row) => row.id);
  assert.deepEqual(due.sort(), [stale, never].sort(), "只有过期/从未检查的账号到期");
  assert.ok(!due.includes(fresh));

  const results = await checker.checkDue();
  assert.equal(results.length, 2);
  assert.ok(results.every((row) => row.status === "ok"));

  const after = accountsRepo.get(db, stale);
  assert.equal(after.status, "ok");
  assert.equal(after.quota_total, 1000);
  assert.equal(after.quota_used, 250);
  assert.ok(Date.now() - after.last_checked_at < 60_000, "上次检查时间被刷新");

  // 第二轮：刚刚查过的都不再到期，不会每 10 分钟打一遍适配器
  assert.deepEqual(checker.dueAccounts().map((row) => row.id), []);
});

test("a dead credential is an auth state, and it is still recorded as checked", async (t) => {
  const { db, checker, add } = harness(t, {
    check: async () => {
      throw Object.assign(new Error("cookie expired"), { code: "AUTH_EXPIRED" });
    },
  });
  const id = add({ status: "ok" });
  const result = await checker.checkOne(id);
  assert.equal(result.status, "auth_error");
  const row = accountsRepo.get(db, id);
  assert.equal(row.status, "auth_error");
  assert.ok(row.last_checked_at > Date.now() - 60_000, "失败也要盖时间，否则每轮重试同一行");
  assert.deepEqual(checker.dueAccounts().map((r) => r.id), [], "刚查过的不再到期");
});

test("a network error is status=error, not auth_error", async (t) => {
  const { db, checker, add } = harness(t, {
    check: async () => {
      throw Object.assign(new Error("connect ETIMEDOUT"), { code: "NETWORK_ERROR" });
    },
  });
  const id = add({ status: "ok" });
  const result = await checker.checkOne(id);
  assert.equal(result.status, "error");
  assert.equal(accountsRepo.get(db, id).status, "error");
});

test("an undecryptable credential never reaches the adapter", async (t) => {
  const { db, checker, calls, add } = harness(t);
  const id = add({ credentialEnc: "broken", status: "ok" });
  const result = await checker.checkOne(id);
  assert.equal(result.status, "auth_error");
  assert.equal(calls.length, 0, "本机都解不开，就不必去问网盘");
  assert.equal(accountsRepo.get(db, id).status, "auth_error");
});

test("a missing adapter skips the account instead of marking it broken", async (t) => {
  const { db, checker, logs, add } = harness(t);
  const id = add({ provider: "gone", status: "ok" });
  const result = await checker.checkOne(id);
  assert.equal(result.status, "skipped");
  assert.equal(accountsRepo.get(db, id).status, "ok", "部署问题不等于账号坏了");
  assert.ok(logs.some((row) => row.event === "account.check.adapter_unavailable"));
});

test("the audit trail records transitions and failures, not every healthy pass", async (t) => {
  const { db, checker, add } = harness(t);
  const healthy = add({ lastCheckedAt: Date.now() - ACCOUNT_CHECK_INTERVAL_MS - HOUR, status: "ok" });

  await checker.checkOne(healthy);
  const steady = db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action='account.check'").get().n;
  assert.equal(steady, 0, "状态没变就不写审计，否则一天十几行");

  // 一个原本报错的账号恢复了：这算事件
  const recovered = add({ status: "error" });
  await checker.checkOne(recovered);
  const rows = db.prepare("SELECT actor,payload_json,result FROM audit_log WHERE action='account.check' ORDER BY id").all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].actor, "scheduler");
  assert.equal(rows[0].result, "ok");
  assert.match(rows[0].payload_json, /"from":"error"/);
});

test("a failing account writes an error audit row every time it is checked", async (t) => {
  const { db, checker, add } = harness(t, {
    check: async () => {
      throw Object.assign(new Error("boom"), { code: "UPSTREAM_ERROR" });
    },
  });
  const id = add({ status: "ok" });
  await checker.checkOne(id);
  const rows = db.prepare("SELECT result FROM audit_log WHERE action='account.check'").all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].result, "error");
});

test("start/stop only schedules, and stop leaves nothing behind", () => {
  const { checker } = harness({ after: () => {} });
  checker.start();
  checker.start(); // idempotent: a second start must not double the timers
  checker.stop();
  checker.stop();
});

test("a paused (disabled) account is never checked back to life", async (t) => {
  const { db, checker, calls, add } = harness(t);
  const id = add({ status: "disabled", lastCheckedAt: Date.now() - ACCOUNT_CHECK_INTERVAL_MS - HOUR });

  assert.ok(!checker.dueAccounts().some((row) => row.id === id), "停用的账号不在到期集合里");
  const result = await checker.checkOne(id);
  assert.equal(result.status, "disabled");
  assert.equal(calls.length, 0, "停用就不该去问网盘");
  assert.equal(accountsRepo.get(db, id).status, "disabled", "定时检查不能把停用改成正常");
});

test("an expiring credential notifies once, not every six hours", async (t) => {
  const { checker, sent, add } = harness(t, {
    check: async () => {
      throw Object.assign(new Error("cookie expired"), { code: "AUTH_EXPIRED" });
    },
  });
  const id = add({ status: "ok" });
  await checker.checkOne(id);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].kind, "account_auth_error");
  assert.equal(sent[0].accountId, id);

  // 已经是 auth_error 的账号再查一次，不再推送
  await checker.checkOne(id);
  assert.equal(sent.length, 1);
});

test("a transient failure does not page anyone", async (t) => {
  const { checker, sent, add } = harness(t, {
    check: async () => {
      throw Object.assign(new Error("ETIMEDOUT"), { code: "NETWORK_ERROR" });
    },
  });
  await checker.checkOne(add({ status: "ok" }));
  assert.equal(sent.length, 0, "网络抖一下不该推送");
});
