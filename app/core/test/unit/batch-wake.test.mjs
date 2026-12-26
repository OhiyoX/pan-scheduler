import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../../src/db/index.mjs";
import * as accounts from "../../src/db/repositories/accounts.mjs";
import * as subs from "../../src/db/repositories/subscriptions.mjs";
import * as wakers from "../../src/db/repositories/wakers.mjs";
import * as wakeTasks from "../../src/db/repositories/wake-tasks.mjs";
import {
  TEMPLATE_MAX_LENGTH, assertWakerReady, createBatchWake, renderWakeText, validateTemplate,
} from "../../src/pipeline/batch-wake.mjs";

// 全部发送打本地临时 HTTP 服务器：这套测试永远不碰真实 intercom / Hermes / NAS。
const IDLE = 25;

const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

async function waitFor(predicate, { timeout = 3000, step = 5 } = {}) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await wait(step);
  }
  throw new Error("timed out waiting for condition");
}

function setup() {
  const { db } = openDb({ path: join(mkdtempSync(join(tmpdir(), "wake-")), "hub.db") });
  const sourceAccountId = accounts.create(db, { provider: "baidu", name: "src", credentialEnc: "enc" });
  const targetAccountId = accounts.create(db, { provider: "quark", name: "dst", credentialEnc: "enc" });
  const makeSub = (name) => subs.create(db, {
    sourceProvider: "baidu",
    sourceAccountId,
    targetProvider: "quark",
    targetAccountId,
    name,
    shareUrl: `https://example.com/s/${encodeURIComponent(name)}`,
    targetDir: `/TV/${name}`,
    cron: "0 3 * * *",
  });
  return { db, sub12: makeSub("sample issue"), sub23: makeSub("示例剧集S01") };
}

// 记录每次请求的 url / headers / json body；statuses 按第几次请求给状态码。
async function fakeEndpoint({ statuses = [200] } = {}) {
  const requests = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      let body = null;
      try { body = raw ? JSON.parse(raw) : null; } catch { body = raw; }
      requests.push({
        at: Date.now(), url: req.url, method: req.method, headers: req.headers, body,
      });
      const status = statuses[Math.min(requests.length - 1, statuses.length - 1)] ?? 200;
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: status < 300 }));
    });
  });
  await new Promise((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((resolve) => { server.close(resolve); }),
  };
}

// 失败也要收尾：否则一个没关的服务器会把整个测试进程挂住。
async function harness(t, { idleMs = IDLE, statuses, log = null } = {}) {
  const env = setup();
  const endpoint = await fakeEndpoint({ statuses });
  const wake = createBatchWake({ db: env.db, idleMs, retryDelays: [1, 1, 1], log });
  t.after(async () => {
    wake.stop();
    await endpoint.close();
  });
  return { ...env, endpoint, wake, deliveries: () => wakers.listDeliveries(env.db, {}) };
}

test("a saved run wakes once after the quiet window; more notes in the same batch do not wake again", async (t) => {
  const { db, sub12, endpoint, wake, deliveries } = await harness(t);
  const wakerId = wakers.create(db, {
    name: "pocket", kind: "intercom", url: endpoint.url, target: "session-12",
  });

  assert.equal((await wake.flush()).batchId, null, "no batch, nothing to judge");

  wake.note({ subscriptionId: sub12, runId: 300, stats: { newItems: 1, saved: 1, failed: 0 } });
  wake.note({ subscriptionId: sub12, runId: 301, stats: { newItems: 0, saved: 0, failed: 0 } });
  assert.ok(wake.pending(), "the batch is open while the timer runs");

  await waitFor(() => deliveries().length === 1);
  assert.equal(endpoint.requests.length, 1, "one wake per batch");
  const [delivery] = deliveries();
  assert.equal(delivery.status, "sent");
  assert.equal(delivery.http_status, 200);
  assert.equal(delivery.waker_id, wakerId);
  assert.equal(endpoint.requests[0].url, "/v1/inbox");
  assert.equal(endpoint.requests[0].body.id, `${delivery.batch_id}-${wakerId}`);

  await wait(IDLE * 3);
  assert.equal(endpoint.requests.length, 1, "the flushed batch is gone; nothing is resent");
  assert.equal(wake.pending(), null);
});

test("a run with nothing saved and nothing downloaded wakes nobody", async (t) => {
  const { db, sub12, endpoint, wake, deliveries } = await harness(t);
  wakers.create(db, { name: "pocket", kind: "intercom", url: endpoint.url, target: "s" });

  wake.note({ subscriptionId: sub12, runId: 1, stats: { newItems: 0, saved: 0, failed: 2 } });
  await wait(IDLE * 3);
  assert.equal(endpoint.requests.length, 0);
  assert.equal(deliveries().length, 0, "nothing is recorded when nothing is sent");
});

test("on_saved=0 / on_downloaded=1: only a completed download triggers", async (t) => {
  const { db, sub12, endpoint, wake } = await harness(t);
  wakers.create(db, {
    name: "downloads only", kind: "generic", url: endpoint.url,
    onSaved: false, onDownloaded: true,
  });

  wake.note({ subscriptionId: sub12, runId: 1, stats: { newItems: 2, saved: 2, failed: 0 } });
  await wait(IDLE * 3);
  assert.equal(endpoint.requests.length, 0, "a transfer-only wave does not wake a download watcher");

  wake.noteDownload({ subscriptionId: sub12, itemId: 9 });
  await waitFor(() => endpoint.requests.length === 1);
  const { body } = endpoint.requests[0];
  assert.equal(body.totals.downloaded, 1);
  assert.equal(body.totals.saved, 0);
});

test("a download with no subscriptionId still counts in the totals", async (t) => {
  const { db, endpoint, wake } = await harness(t);
  wakers.create(db, { name: "pocket", kind: "generic", url: endpoint.url });

  wake.noteDownload({ subscriptionId: null, itemId: null });
  await waitFor(() => endpoint.requests.length === 1);
  const { body } = endpoint.requests[0];
  assert.equal(body.totals.downloaded, 1);
  assert.deepEqual(body.subscriptions, [], "the global bucket has no subscription line");
  assert.match(body.text, /已下载 1/);
});

test("subscription_ids narrows both the trigger and the payload", async (t) => {
  const { db, sub12, sub23, endpoint, wake } = await harness(t);
  wakers.create(db, {
    name: "only 12", kind: "generic", url: endpoint.url, subscriptionIds: [sub12],
  });

  wake.note({ subscriptionId: sub23, runId: 7, stats: { newItems: 3, saved: 3, failed: 0 } });
  await wait(IDLE * 3);
  assert.equal(endpoint.requests.length, 0, "subscription 23 is out of scope");

  wake.note({ subscriptionId: sub12, runId: 8, stats: { newItems: 1, saved: 1, failed: 0 } });
  wake.note({ subscriptionId: sub23, runId: 9, stats: { newItems: 5, saved: 5, failed: 0 } });
  await waitFor(() => endpoint.requests.length === 1);
  const { body } = endpoint.requests[0];
  assert.deepEqual(body.subscriptions.map((row) => row.id), [sub12]);
  assert.equal(body.totals.saved, 1, "out-of-scope totals stay out of the payload");
  assert.equal(body.window.runs, 1);
});

test("tag groups scope the wake: outer OR, inner AND", async (t) => {
  const { db, sub12, sub23, endpoint, wake } = await harness(t);
  subs.update(db, sub12, { tags: ["杂志"] });
  subs.update(db, sub23, { tags: ["视频", "4K"] });
  wakers.create(db, {
    name: "video only", kind: "generic", url: endpoint.url, tagGroups: [["视频", "4K"]],
  });

  wake.note({ subscriptionId: sub12, runId: 1, stats: { newItems: 2, saved: 2, failed: 0 } });
  await wait(IDLE * 3);
  assert.equal(endpoint.requests.length, 0, "a subscription without the tags is out of scope");

  wake.note({ subscriptionId: sub23, runId: 2, stats: { newItems: 1, saved: 1, failed: 0 } });
  await waitFor(() => endpoint.requests.length === 1);
  const { body } = endpoint.requests[0];
  assert.deepEqual(body.subscriptions.map((row) => row.id), [sub23]);
  assert.equal(body.totals.saved, 1);
});

test("a partial tag match does not satisfy a group (AND inside the group)", async (t) => {
  const { db, sub12, endpoint, wake } = await harness(t);
  subs.update(db, sub12, { tags: ["视频"] });
  wakers.create(db, {
    name: "4k video", kind: "generic", url: endpoint.url, tagGroups: [["视频", "4K"]],
  });

  wake.note({ subscriptionId: sub12, runId: 1, stats: { newItems: 1, saved: 1, failed: 0 } });
  await wait(IDLE * 3);
  assert.equal(endpoint.requests.length, 0, "视频 alone does not match 视频+4K");
});

test("subscriptionIds and tagGroups are a union", async (t) => {
  const { db, sub12, sub23, endpoint, wake } = await harness(t);
  subs.update(db, sub23, { tags: ["杂志"] });
  wakers.create(db, {
    name: "12 or magazine", kind: "generic", url: endpoint.url,
    subscriptionIds: [sub12], tagGroups: [["杂志"]],
  });

  wake.note({ subscriptionId: sub12, runId: 1, stats: { newItems: 1, saved: 1, failed: 0 } });
  wake.note({ subscriptionId: sub23, runId: 2, stats: { newItems: 1, saved: 1, failed: 0 } });
  await waitFor(() => endpoint.requests.length === 1);
  const { body } = endpoint.requests[0];
  assert.deepEqual(body.subscriptions.map((row) => row.id).sort(), [sub12, sub23].sort());
  assert.equal(body.totals.saved, 2);
});

test("an empty tag group is refused: it would match every subscription", () => {
  const { db } = setup();
  assert.throws(
    () => wakers.create(db, { name: "all via tags", kind: "generic", url: "https://hook.test", tagGroups: [[]] }),
    (error) => error.status === 422 && /标签/.test(error.message),
  );
  assert.throws(
    () => wakers.create(db, { name: "empty", kind: "generic", url: "https://hook.test", tagGroups: [] }),
    (error) => error.status === 422,
  );
});

test("tag groups survive a write and a read", () => {
  const { db } = setup();
  const id = wakers.create(db, {
    name: "grouped", kind: "generic", url: "https://hook.test", tagGroups: [["杂志"], ["视频", "4K"]],
  });
  assert.deepEqual(wakers.get(db, id).tagGroups, [["杂志"], ["视频", "4K"]]);
  wakers.update(db, id, { tagGroups: [["杂志"]] });
  assert.deepEqual(wakers.get(db, id).tagGroups, [["杂志"]]);
  wakers.update(db, id, { tagGroups: null });
  assert.equal(wakers.get(db, id).tagGroups, null, "null means no tag scope, not every tag");
});

test("a waker inherits its task's scope, and its own scope overrides it", async (t) => {
  const { db, sub12, sub23, endpoint, wake } = await harness(t);
  subs.update(db, sub23, { tags: ["杂志"] });
  const taskId = wakeTasks.create(db, { name: "杂志", tagGroups: [["杂志"]] });
  wakers.create(db, {
    name: "inherit", kind: "generic", url: `${endpoint.url}/inherit`, taskId,
  });

  wake.note({ subscriptionId: sub12, runId: 1, stats: { newItems: 1, saved: 1, failed: 0 } });
  await wait(IDLE * 3);
  assert.equal(endpoint.requests.length, 0, "sub12 carries no 杂志 tag, so the task keeps it out");

  const ownId = wakeTasks.create(db, { name: "不限", description: "任务不限范围" });
  wakers.create(db, {
    name: "override", kind: "generic", url: `${endpoint.url}/own`, taskId: ownId, subscriptionIds: [sub12],
  });
  wake.note({ subscriptionId: sub12, runId: 2, stats: { newItems: 1, saved: 1, failed: 0 } });
  await waitFor(() => endpoint.requests.some((request) => request.url === "/own"));
  assert.deepEqual(
    endpoint.requests.find((request) => request.url === "/own").body.subscriptions.map((row) => row.id),
    [sub12],
  );
});

test("a disabled task silences every waker under it, and its skill is inherited", async (t) => {
  const { db, sub12, endpoint, wake } = await harness(t);
  const taskId = wakeTasks.create(db, { name: "停用组", skill: "nas-download-filing", enabled: false });
  wakers.create(db, { name: "muted", kind: "generic", url: endpoint.url, taskId });

  wake.note({ subscriptionId: sub12, runId: 1, stats: { newItems: 1, saved: 1, failed: 0 } });
  await wait(IDLE * 3);
  assert.equal(endpoint.requests.length, 0, "the task is off");

  wakeTasks.update(db, taskId, { enabled: true });
  wake.note({ subscriptionId: sub12, runId: 2, stats: { newItems: 1, saved: 1, failed: 0 } });
  await waitFor(() => endpoint.requests.length === 1);
  assert.match(endpoint.requests[0].body.text, /skill: nas-download-filing/, "skill comes from the task");
});

test("a waker without a task keeps the old defaults: both triggers on, at least 1 item", async (t) => {
  const { db, sub12, endpoint, wake } = await harness(t);
  // 不传 onSaved / onDownloaded / minItems：迁移后这三列是 NULL，但没任务就没有可继承的东西。
  wakers.create(db, { name: "legacy", kind: "generic", url: endpoint.url });
  assert.equal(wakers.get(db, 1).onSaved, null, "stored as NULL, meaning inherit");
  assert.equal(wakers.get(db, 1).minItems, null);

  wake.note({ subscriptionId: sub12, runId: 1, stats: { newItems: 1, saved: 1, failed: 0 } });
  await waitFor(() => endpoint.requests.length === 1);
  assert.equal(endpoint.requests[0].body.totals.saved, 1, "a saved run still wakes it");
});

test("trigger conditions are inherited from the task, and a waker overrides its own", async (t) => {
  const { db, sub12, endpoint, wake } = await harness(t);
  // 任务只关心下载完成，门槛 2 条。
  const taskId = wakeTasks.create(db, { name: "只看下载", onSaved: false, onDownloaded: true, minItems: 2 });
  wakers.create(db, { name: "inherit", kind: "generic", url: `${endpoint.url}/inherit`, taskId });

  wake.note({ subscriptionId: sub12, runId: 1, stats: { newItems: 5, saved: 5, failed: 0 } });
  await wait(IDLE * 3);
  assert.equal(endpoint.requests.length, 0, "the task does not wake on a transfer alone");

  // 自己填 null 以外的值就覆盖任务：这一条只想要下载，门槛 1。
  wakers.create(db, {
    name: "own", kind: "generic", url: `${endpoint.url}/own`, taskId,
    onSaved: false, onDownloaded: true, minItems: 1,
  });
  wake.noteDownload({ subscriptionId: sub12, itemId: 7 });
  await waitFor(() => endpoint.requests.some((request) => request.url === "/own"));
  assert.ok(!endpoint.requests.some((request) => request.url === "/inherit"), "the inheriting one needs 2 items");
});

test("deleting a task leaves its wakers working on their own settings", async (t) => {
  const { db, sub12, endpoint, wake } = await harness(t);
  const taskId = wakeTasks.create(db, { name: "临时", subscriptionIds: [sub12] });
  const wakerId = wakers.create(db, { name: "survivor", kind: "generic", url: endpoint.url, taskId });
  assert.ok(wakeTasks.remove(db, taskId));
  assert.equal(wakers.get(db, wakerId).taskId, null, "the waker is not deleted with the task");

  wake.note({ subscriptionId: sub12, runId: 1, stats: { newItems: 1, saved: 1, failed: 0 } });
  await waitFor(() => endpoint.requests.length === 1);
  assert.equal(endpoint.requests[0].body.totals.saved, 1);
});

test("min_items holds the wake back until enough items moved", async (t) => {
  const { db, sub12, endpoint, wake, deliveries } = await harness(t);
  wakers.create(db, { name: "big only", kind: "generic", url: endpoint.url, minItems: 3 });

  wake.note({ subscriptionId: sub12, runId: 1, stats: { newItems: 2, saved: 2, failed: 0 } });
  await wait(IDLE * 3);
  assert.equal(endpoint.requests.length, 0, "2 items is below min_items=3");
  assert.equal(deliveries().length, 0);

  wake.note({ subscriptionId: sub12, runId: 2, stats: { newItems: 3, saved: 3, failed: 0 } });
  await waitFor(() => endpoint.requests.length === 1);
  assert.equal(endpoint.requests[0].body.totals.saved, 3);
});

test("the three adapters send the documented url, headers and body; the token stays out of records and logs", async (t) => {
  const { db, sub12, endpoint } = await harness(t);
  const token = "tok-abc-123";
  const tokenEnc = Buffer.from(token, "utf8").toString("base64");
  wakers.create(db, {
    name: "pocket", kind: "intercom", url: `${endpoint.url}/`, target: "session-12", tokenEnc,
  });
  wakers.create(db, {
    name: "hermes", kind: "hermes", url: endpoint.url, target: "hermes-session", tokenEnc,
  });
  wakers.create(db, {
    name: "hook", kind: "generic", url: `${endpoint.url}/hook`, tokenEnc,
    headers: { "x-custom": "1" },
  });
  const logLines = [];
  const wake = createBatchWake({
    db,
    idleMs: IDLE,
    retryDelays: [1, 1, 1],
    log: (level, event, fields) => logLines.push(JSON.stringify([level, event, fields ?? {}])),
    decryptToken: (blob) => Buffer.from(blob, "base64").toString("utf8"),
  });
  t.after(() => { wake.stop(); });

  wake.note({ subscriptionId: sub12, runId: 300, stats: { newItems: 1, saved: 1, failed: 0 } });
  await waitFor(() => wakers.listDeliveries(db, {}).length === 3);

  const byUrl = new Map(endpoint.requests.map((request) => [request.url, request]));
  const intercom = byUrl.get("/v1/inbox");
  assert.equal(intercom.method, "POST");
  assert.equal(intercom.headers.authorization, `Bearer ${token}`);
  assert.equal(intercom.body.to_session, "session-12");
  assert.match(intercom.body.text, /^pan-scheduler 批次 /);
  assert.equal("x-custom" in intercom.headers, false, "a preset does not read headers_json");

  const hermes = byUrl.get("/v1/runs");
  assert.equal(hermes.headers.authorization, `Bearer ${token}`);
  assert.equal(hermes.body.session_id, "hermes-session");
  assert.match(hermes.body.input, /^pan-scheduler 批次 /);
  assert.equal("x-custom" in hermes.headers, false, "a preset does not read headers_json");

  const generic = byUrl.get("/hook");
  assert.equal(generic.headers.authorization, `Bearer ${token}`);
  assert.equal(generic.headers["x-custom"], "1");
  assert.equal(generic.body.kind, "batch");
  assert.equal(generic.body.totals.saved, 1);
  assert.match(generic.body.text, /^pan-scheduler 批次 /);

  // Token 只出现在请求头：日志、投递记录、行视图都没有它。
  assert.equal(logLines.some((line) => line.includes(token)), false, "no token in logs");
  for (const row of wakers.listDeliveries(db, {})) {
    assert.equal(String(row.payload).includes(token), false);
    assert.equal(String(row.response).includes(token), false);
    assert.equal(String(row.error).includes(token), false);
  }
  for (const waker of wakers.list(db)) {
    assert.equal(waker.hasToken, true);
    assert.equal("tokenEnc" in waker, false, "the row view never carries the ciphertext");
    assert.equal(JSON.stringify(waker).includes(token), false);
  }
});

test("a failing target is retried with backoff and finally recorded as failed", async (t) => {
  const { db, sub12, endpoint } = await harness(t, { statuses: [500] });
  wakers.create(db, { name: "broken", kind: "generic", url: endpoint.url });
  const wake = createBatchWake({ db, idleMs: IDLE, retryDelays: [20, 40, 60] });
  t.after(() => { wake.stop(); });

  wake.note({ subscriptionId: sub12, runId: 1, stats: { newItems: 1, saved: 1, failed: 0 } });
  await waitFor(() => wakers.listDeliveries(db, {}).length === 1, { timeout: 5000 });

  assert.equal(endpoint.requests.length, 4, "1 attempt + 3 retries");
  const gaps = endpoint.requests.slice(1).map((request, index) => request.at - endpoint.requests[index].at);
  assert.ok(gaps[0] >= 18, `first backoff was ${gaps[0]}ms`);
  assert.ok(gaps[1] >= 38, `second backoff was ${gaps[1]}ms`);
  assert.ok(gaps[2] >= 58, `third backoff was ${gaps[2]}ms`);
  const [delivery] = wakers.listDeliveries(db, {});
  assert.equal(delivery.status, "failed");
  assert.equal(delivery.http_status, 500);
  assert.match(delivery.error, /HTTP 500/);
  assert.ok(delivery.payload.includes(delivery.batch_id));
});

test("a retry that succeeds is recorded as sent, once", async (t) => {
  const { db, sub12, endpoint } = await harness(t, { statuses: [503, 200] });
  wakers.create(db, { name: "flaky", kind: "generic", url: endpoint.url });
  const wake = createBatchWake({ db, idleMs: IDLE, retryDelays: [5, 5, 5] });
  t.after(() => { wake.stop(); });

  wake.note({ subscriptionId: sub12, runId: 1, stats: { newItems: 1, saved: 1, failed: 0 } });
  await waitFor(() => wakers.listDeliveries(db, {}).length === 1);
  assert.equal(endpoint.requests.length, 2);
  assert.equal(wakers.listDeliveries(db, {})[0].status, "sent");
  assert.equal(wakers.listDeliveries(db, {})[0].http_status, 200);
});

test("every note restarts the quiet window, so the batch flushes only once", async (t) => {
  const { db, sub12, endpoint } = await harness(t);
  wakers.create(db, { name: "pocket", kind: "generic", url: endpoint.url });
  const wake = createBatchWake({ db, idleMs: 60, retryDelays: [1, 1, 1] });
  t.after(() => { wake.stop(); });

  wake.note({ subscriptionId: sub12, runId: 1, stats: { newItems: 1, saved: 1, failed: 0 } });
  await wait(30);
  wake.note({ subscriptionId: sub12, runId: 2, stats: { newItems: 0, saved: 0, failed: 0 } });
  await wait(40);
  assert.equal(endpoint.requests.length, 0, "the second note pushed the deadline out");
  await waitFor(() => endpoint.requests.length === 1);
  await wait(120);
  assert.equal(endpoint.requests.length, 1, "one wave, one wake");
});

test("stop() clears the timer and closes the batch: no leak, no late wake", async (t) => {
  const logLines = [];
  const { db, sub12, endpoint, wake, deliveries } = await harness(t, {
    log: (level, event, fields) => logLines.push([level, event, fields]),
  });
  wakers.create(db, { name: "pocket", kind: "generic", url: endpoint.url });

  wake.note({ subscriptionId: sub12, runId: 1, stats: { newItems: 1, saved: 1, failed: 0 } });
  wake.stop();
  assert.equal(wake.pending(), null);
  assert.deepEqual(
    logLines.filter(([level, event]) => level === "warn" && event === "wake.batch_dropped").length,
    1,
    "a restart drops the open batch and says so",
  );
  await wait(IDLE * 4);
  assert.equal(endpoint.requests.length, 0);
  assert.equal(deliveries().length, 0);

  // 停止后的 note 不再开新批次。
  wake.note({ subscriptionId: sub12, runId: 2, stats: { newItems: 1, saved: 1, failed: 0 } });
  assert.equal(wake.pending(), null);
});

test("templates: whitelist, length limit, default body, and a batchId first line nobody can remove", () => {
  assert.equal(validateTemplate("{{waker}} · {{newItems}}"), "{{waker}} · {{newItems}}");
  assert.equal(validateTemplate("   "), null, "an empty template means the built-in one");
  assert.throws(
    () => validateTemplate("hello {{items}}"),
    (error) => error.status === 422 && /\{\{items\}\}/.test(error.message),
    "an unknown variable is rejected and named",
  );
  assert.throws(
    () => validateTemplate("x".repeat(TEMPLATE_MAX_LENGTH + 1)),
    (error) => error.status === 422 && /4000/.test(error.message),
  );

  const facts = {
    kind: "batch",
    batchId: "2026-11-13T02:10:00Z-7f3a",
    window: { from: Date.parse("2026-11-13T02:10:00Z"), to: Date.parse("2026-11-13T02:11:30Z"), runs: 2 },
    totals: { newItems: 4, saved: 4, downloaded: 3, downloading: 1, failed: 1 },
    subscriptions: [
      {
        id: 12, name: "sample issue", newItems: 1, saved: 1, downloaded: 2,
        downloading: 0, failed: 0, lastRunId: 300,
      },
      {
        id: 23, name: "示例剧集S01", newItems: 3, saved: 3, downloaded: 1,
        downloading: 1, failed: 1, lastRunId: 301,
      },
    ],
  };

  const builtin = renderWakeText({ name: "pocket", skill: null, template: null }, facts);
  assert.equal(
    builtin,
    [
      "pan-scheduler 批次 2026-11-13T02:10:00Z-7f3a",
      "2 个订阅跑完：新增 4 · 转存 4 · 已下载 3 · 在下载 1 · 失败 1",
      "- #12 sample issue：新增 1 · 转存 1 · 已下载 2",
      "- #23 示例剧集S01：新增 3 · 转存 3 · 已下载 1 · 在下载 1 · 失败 1",
    ].join("\n"),
    "the built-in facts template, with the empty skill line gone",
  );

  const withSkill = renderWakeText({ name: "hermes", skill: "nas-download-filing", template: null }, facts);
  assert.match(withSkill, /^pan-scheduler 批次 /);
  assert.match(withSkill, /skill: nas-download-filing$/);

  // 模板写得再自由，第一行仍是批次标识。
  const custom = renderWakeText(
    { name: "pi", skill: null, template: "{{waker}} 在 {{from}} 到 {{to}} 间看见 {{newItems}} 条" },
    facts,
  );
  assert.equal(
    custom,
    `pan-scheduler 批次 2026-11-13T02:10:00Z-7f3a\npi 在 2026-11-13T02:10:00.000Z 到 2026-11-13T02:11:30.000Z 间看见 4 条`,
  );
});

test("renderWakeText 对 0 新增批次追加一句「别复核旧文件」", () => {
  const idle = {
    kind: "batch",
    batchId: "2026-11-14T04:25:19Z-c26f",
    window: { from: 0, to: 1, runs: 0 },
    totals: { newItems: 0, saved: 0, downloaded: 1, downloading: 0, failed: 0 },
    subscriptions: [],
  };
  const text = renderWakeText({ name: "pocket", skill: "nas-download-filing", template: null }, idle);
  assert.match(text, /本批 0 新增：只核 list_runs 与 list_downloads 各一次就结束/);

  const busy = { ...idle, totals: { ...idle.totals, newItems: 1, saved: 1 } };
  const busyText = renderWakeText({ name: "pocket", skill: "nas-download-filing", template: null }, busy);
  assert.equal(/本批 0 新增/.test(busyText), false, "有新增时不加这句");
});

test("a preset's required field is rejected at save time, not at send time", () => {
  assert.throws(
    () => assertWakerReady({ kind: "intercom", url: "https://x.test" }),
    (error) => error.status === 422 && /target/.test(error.message),
  );
  assert.equal(assertWakerReady({ kind: "intercom", url: "https://x.test", target: "s" }).kind, "intercom");
  assert.equal(assertWakerReady({ kind: "hermes", url: "https://x.test" }).kind, "hermes");
  assert.throws(
    () => assertWakerReady({ kind: "generic", url: "" }),
    (error) => error.status === 422 && /url/.test(error.message),
  );
  assert.throws(
    () => assertWakerReady({ kind: "email", url: "https://x.test" }),
    (error) => error.status === 422 && /kind/.test(error.message),
  );
});

test("two wakers with different templates each get their own text", async (t) => {
  const { db, sub12, endpoint, wake } = await harness(t);
  wakers.create(db, {
    name: "filer", kind: "generic", url: `${endpoint.url}/a`,
    template: "{{waker}} 看到 {{saved}} 条要归位\n{{subscriptions}}",
  });
  wakers.create(db, {
    name: "watcher", kind: "generic", url: `${endpoint.url}/b`,
    template: "{{newItems}} 条新增",
  });

  wake.note({ subscriptionId: sub12, runId: 300, stats: { newItems: 1, saved: 1, failed: 0 } });
  await waitFor(() => endpoint.requests.length === 2);

  const a = endpoint.requests.find((request) => request.url === "/a").body.text;
  const b = endpoint.requests.find((request) => request.url === "/b").body.text;
  assert.match(a, /filer 看到 1 条要归位/);
  assert.match(a, /- #\d+ sample issue/);
  assert.match(b, /^pan-scheduler 批次 .+\n1 条新增$/);
  assert.notEqual(a, b, "each waker gets its own rendering");
});

// ---------------------------------------------------------------------------
// 保存路径（MCP 工具）：必填项、模板白名单、token 只写不读、test_waker 真发一次
// ---------------------------------------------------------------------------
test("add_waker / update_waker reject a missing preset field and an unknown template variable", async (t) => {
  const { db } = setup();
  const { createTools } = await import("../../src/mcp/tools.mjs");
  const tools = createTools({
    db,
    actor: "pi",
    registry: { can: () => true, get: () => ({ call: async () => ({ ok: true }) }) },
    runner: { run: async () => ({}) },
    config: { appSecret: "s".repeat(40) },
    decryptCredential: (blob) => blob,
  });

  assert.throws(
    () => tools.addWaker({ name: "no target", kind: "intercom", url: "https://intercom.test" }),
    (error) => error.status === 422 && /target/.test(error.message),
  );
  assert.throws(
    () => tools.addWaker({
      name: "bad template", kind: "generic", url: "https://hook.test", template: "hi {{items}}",
    }),
    (error) => error.status === 422 && /\{\{items\}\}/.test(error.message),
  );
  assert.throws(
    () => tools.addWaker({
      name: "empty scope", kind: "generic", url: "https://hook.test", subscriptionIds: [],
    }),
    (error) => error.status === 422 && /subscriptionIds/.test(error.message),
    "an empty list is not 'all subscriptions'",
  );
  assert.throws(
    () => wakers.create(db, { name: "empty scope", kind: "generic", url: "https://hook.test", subscriptionIds: [] }),
    (error) => error.status === 422 && /空数组/.test(error.message),
  );

  const created = tools.addWaker({
    name: "hook", kind: "generic", url: "https://hook.test", token: "plain-token",
  });
  assert.equal(created.hasToken, true);
  assert.equal(JSON.stringify(created).includes("plain-token"), false);
  assert.equal(wakers.get(db, created.id, { withToken: true }).tokenEnc === null, false);

  // 改成 intercom 却不给 target：按合并后的条目判，保存就拒。
  assert.throws(
    () => tools.updateWaker({ id: created.id, kind: "intercom" }),
    (error) => error.status === 422 && /target/.test(error.message),
  );
  assert.equal(tools.listWakers().length, 1);
  tools.deleteWaker({ id: created.id });
  assert.equal(tools.listWakers().length, 0);
});

test("test_waker really posts once and records the delivery", async (t) => {
  const { db } = setup();
  const endpoint = await fakeEndpoint();
  t.after(() => endpoint.close());
  const { createTools } = await import("../../src/mcp/tools.mjs");
  const tools = createTools({
    db,
    actor: "pi",
    registry: { can: () => true, get: () => ({ call: async () => ({ ok: true }) }) },
    runner: { run: async () => ({}) },
    config: { appSecret: "s".repeat(40) },
    decryptCredential: (blob) => blob,
  });

  const waker = tools.addWaker({
    name: "pocket", kind: "intercom", url: endpoint.url, target: "session-12", token: "t-1",
  });
  const outcome = await tools.testWaker({ id: waker.id });
  assert.equal(outcome.status, "sent");
  assert.equal(outcome.httpStatus, 200);
  assert.equal(endpoint.requests.length, 1);
  assert.equal(endpoint.requests[0].url, "/v1/inbox");
  assert.equal(endpoint.requests[0].headers.authorization, "Bearer t-1", "the token is decrypted only for the request");
  assert.equal(endpoint.requests[0].body.to_session, "session-12");

  const { rows } = tools.listWakeDeliveries({ wakerId: waker.id });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "sent");
  assert.match(rows[0].payload, /^pan-scheduler 批次 test-/);
  assert.equal(String(rows[0].payload).includes("t-1"), false);
});

test("min_items counts only the events the waker listens to", async (t) => {
  const { db, sub12, endpoint, wake } = await harness(t);
  wakers.create(db, {
    name: "two downloads", kind: "generic", url: endpoint.url,
    onSaved: false, onDownloaded: true, minItems: 2,
  });

  wake.noteDownload({ subscriptionId: sub12, itemId: 1 });
  await wait(IDLE * 3);
  assert.equal(endpoint.requests.length, 0, "saved events are not counted for a download watcher");
  assert.equal(wake.pending(), null, "the quiet wave was judged and dropped");

  wake.noteDownload({ subscriptionId: sub12, itemId: 2 });
  wake.noteDownload({ subscriptionId: sub12, itemId: 3 });
  await waitFor(() => endpoint.requests.length === 1);
  assert.equal(endpoint.requests[0].body.totals.downloaded, 2);
});

test("the global bucket only counts for a waker without a subscription scope", async (t) => {
  const { db, sub12, endpoint, wake } = await harness(t);
  wakers.create(db, {
    name: "only 12", kind: "generic", url: `${endpoint.url}/scoped`, subscriptionIds: [sub12],
  });
  wakers.create(db, {
    name: "everything", kind: "generic", url: `${endpoint.url}/all`,
  });

  // 一个拿不到订阅的手工下载：对只盯 #12 的条目不构成事实。
  wake.noteDownload({ subscriptionId: null, itemId: null });
  await waitFor(() => endpoint.requests.length === 1);
  assert.deepEqual(endpoint.requests.map((request) => request.url), ["/all"]);
  assert.equal(endpoint.requests[0].body.totals.downloaded, 1);

  // 手工下载 + #12 的下载混在同一浪：两条都该醒，各自的 totals 不同。
  wake.noteDownload({ subscriptionId: null, itemId: null });
  wake.noteDownload({ subscriptionId: sub12, itemId: 5 });
  await waitFor(() => endpoint.requests.length === 3);
  const scoped = endpoint.requests.filter((request) => request.url === "/scoped").pop();
  assert.equal(scoped.body.totals.downloaded, 1, "the global download stays out of a scoped payload");
});

test("test_waker probes once: no retry on a failure", async (t) => {
  const { db, endpoint } = await harness(t, { statuses: [500] });
  const { createTools } = await import("../../src/mcp/tools.mjs");
  const tools = createTools({
    db,
    actor: "pi",
    registry: { can: () => true, get: () => ({ call: async () => ({ ok: true }) }) },
    runner: { run: async () => ({}) },
    config: { appSecret: "s".repeat(40) },
    decryptCredential: (blob) => blob,
  });
  const waker = tools.addWaker({ name: "probe", kind: "generic", url: endpoint.url });

  const outcome = await tools.testWaker({ id: waker.id });
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.httpStatus, 500);
  assert.equal(endpoint.requests.length, 1, "a probe is one request, never a retry burst");
  const { rows } = tools.listWakeDeliveries({ wakerId: waker.id });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "failed");
});

test("skills: a line that starts with skill: disappears when the waker has no skill", () => {
  const facts = {
    kind: "batch",
    batchId: "2026-11-13T02:10:00Z-7f3a",
    window: { from: 1, to: 2, runs: 1 },
    totals: { newItems: 1, saved: 1, downloaded: 0, downloading: 0, failed: 0 },
    subscriptions: [],
  };
  const text = renderWakeText(
    { name: "pi", skill: null, template: "第一行\n   skill: {{skill}}\n最后一行" },
    facts,
  );
  assert.equal(text, `pan-scheduler 批次 2026-11-13T02:10:00Z-7f3a\n第一行\n最后一行`);

  const withSkill = renderWakeText(
    { name: "pi", skill: "nas-download-filing", template: "a\n  skill: {{skill}}" },
    facts,
  );
  assert.equal(withSkill, `pan-scheduler 批次 2026-11-13T02:10:00Z-7f3a\na\n  skill: nas-download-filing`);
});
