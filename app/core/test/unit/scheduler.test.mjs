import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../../src/db/index.mjs";
import * as accounts from "../../src/db/repositories/accounts.mjs";
import * as subs from "../../src/db/repositories/subscriptions.mjs";
import { partsShanghai } from "../../src/util/time.mjs";
import { nextRunMs } from "../../src/pipeline/cron.mjs";
import { createScheduler } from "../../src/pipeline/scheduler.mjs";

function setup(cron = "0 3 * * *") {
  const { db } = openDb({ path: join(mkdtempSync(join(tmpdir(), "sched-")), "hub.db") });
  const sourceAccountId = accounts.create(db, { provider: "baidu", name: "src", credentialEnc: "enc" });
  const targetAccountId = accounts.create(db, { provider: "quark", name: "dst", credentialEnc: "enc" });
  const subId = subs.create(db, {
    sourceProvider: "baidu",
    sourceAccountId,
    targetProvider: "quark",
    targetAccountId,
    name: "show",
    shareUrl: "u",
    targetDir: "/TV/show",
    cron,
    nextRunAt: 0,
  });
  return { db, subId };
}

test("claims one due subscription, runs it once and clears its lease", async () => {
  const { db, subId } = setup();
  const calls = [];
  const scheduler = createScheduler({
    db,
    log: () => {},
    runner: {
      run: async (id, trigger) => {
        calls.push([id, trigger]);
      },
    },
  });

  const before = Date.now();
  await scheduler.tick();

  assert.deepEqual(calls, [[subId, "cron"]]);
  const row = subs.get(db, subId);
  assert.equal(row.lease_until, null);
  assert.ok(row.last_run_at >= before);
  assert.ok(row.next_run_at > row.last_run_at, "next run recomputed from the cron");
  const next = partsShanghai(row.next_run_at);
  assert.equal(next.hour, 3);
  assert.equal(next.minute, 0);

  await scheduler.tick();
  assert.equal(calls.length, 1, "not due again before next_run_at");
});

test("clears the lease and reschedules when the runner throws", async () => {
  const { db, subId } = setup("*/5 * * * *");
  const events = [];
  const scheduler = createScheduler({
    db,
    log: (level, event, fields) => events.push({ level, event, fields }),
    runner: {
      run: async () => {
        throw new Error("boom");
      },
    },
  });

  await scheduler.tick();

  const row = subs.get(db, subId);
  assert.equal(row.lease_until, null, "lease released after failure");
  assert.ok(row.last_run_at > 0);
  assert.ok(row.next_run_at > row.last_run_at, "failure reschedules instead of wedging");
  assert.ok(row.next_run_at - row.last_run_at <= 6 * 60_000);
  assert.equal(row.enabled, 1);
  assert.equal(row.status, "active");
  assert.equal(events.length, 1);
  assert.equal(events[0].level, "error");
  assert.equal(events[0].event, "scheduler.run_failed");
  assert.deepEqual(events[0].fields, { subscription: subId, error: "boom" });

  // The subscription is claimable again once rescheduled: not wedged, not
  // stranded on a stale lease.
  await scheduler.tick();
  assert.equal(events.length, 1);
});

test("a malformed stored cron puts the subscription to sleep instead of wedging", async () => {
  const { db, subId } = setup("bad");
  const calls = [];
  const scheduler = createScheduler({
    db,
    log: () => {},
    runner: {
      run: async (id, trigger) => {
        calls.push([id, trigger]);
      },
    },
  });

  await scheduler.tick();

  assert.deepEqual(calls, [[subId, "cron"]]);
  const row = subs.get(db, subId);
  assert.equal(row.lease_until, null, "lease released even though the cron is invalid");
  assert.equal(row.status, "error");
  assert.match(row.status_reason, /bad/);
  assert.equal(row.next_run_at, null, "dormant, not retried on the next tick");

  await scheduler.tick();
  assert.equal(calls.length, 1, "no retry loop for an unparseable cron");
});

test("a network failure retries in minutes instead of waiting for the next cron slot", async () => {
  const { db, subId } = setup();
  const scheduler = createScheduler({
    db,
    log: () => {},
    runner: { run: async () => ({ runId: 1, error: "无法连接网盘服务", errorCode: "NETWORK_ERROR" }) },
  });

  const before = Date.now();
  await scheduler.tick();
  const after = subs.get(db, subId);
  const waitMs = after.next_run_at - before;
  // 5 分钟（第一次网络失败），而不是明天 03:00。
  assert.ok(waitMs >= 4 * 60_000 && waitMs <= 6 * 60_000, `waitMs=${waitMs}`);
  assert.equal(after.status, "active");

  // 连续失败会拉长间隔：第二次 15 分钟。
  subs.update(db, subId, { next_run_at: 0 });
  await scheduler.tick();
  const second = subs.get(db, subId).next_run_at - Date.now();
  assert.ok(second >= 13 * 60_000 && second <= 16 * 60_000, `second=${second}`);
});

test("a successful run clears the network retry streak", async () => {
  const { db, subId } = setup();
  let fail = true;
  const scheduler = createScheduler({
    db,
    log: () => {},
    runner: {
      run: async () => (fail
        ? { runId: 1, error: "无法连接网盘服务", errorCode: "NETWORK_ERROR" }
        : { runId: 2, newItems: 1 }),
    },
  });
  await scheduler.tick();
  fail = false;
  subs.update(db, subId, { next_run_at: 0 });
  const beforeSuccess = Date.now();
  await scheduler.tick();
  // 成功后回到 cron：下一次 03:00，而不是几分钟后的重试。比「现在到 03:00 还剩几小时」
  // 可靠 —— 21:00 之后跑这条断言时，距 03:00 本来就不足 6 小时（这是测试自身的时钟依赖，
  // 2026-11-01 20:59 实测到 next=5.98h 而误报）。
  const next = subs.get(db, subId).next_run_at;
  const expected = nextRunMs("0 3 * * *", beforeSuccess);
  assert.ok(Math.abs(next - expected) < 60_000, `next=${next} expected≈${expected}`);
  // The exact cron result above is the assertion. Do not also require it to be
  // more than an hour away: between 02:00 and 03:00 Asia/Shanghai the next 03:00
  // is legitimately closer than that, and the old extra check made this test
  // fail by wall-clock time.
});
