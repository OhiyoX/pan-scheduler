import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../../src/db/index.mjs";
import * as accounts from "../../src/db/repositories/accounts.mjs";
import * as subs from "../../src/db/repositories/subscriptions.mjs";
import * as items from "../../src/db/repositories/items.mjs";
import { createSubscriptionRoutes } from "../../src/web/routes/subscriptions.mjs";
import { csrfFor } from "../../src/auth/session.mjs";

// 最小可用 config：csrf 令牌由 appSecret + sid 派生，测试里现算一次。
const CONFIG = { appSecret: "x".repeat(32) };
const SESSION = { username: "admin", sid: "sid-1" };
const TOKEN = csrfFor(CONFIG, SESSION);

// 直接驱动路由处理器：把「选中几条条目单独转存/下载」的行为钉住。
function setup() {
  const { db } = openDb({ path: join(mkdtempSync(join(tmpdir(), "subs-items-")), "hub.db") });
  const src = accounts.create(db, { provider: "baidu", name: "src", credentialEnc: "e" });
  const subId = subs.create(db, {
    sourceProvider: "baidu", sourceAccountId: src, targetProvider: "baidu", targetAccountId: src,
    name: "S", shareUrl: "https://pan.baidu.com/s/1x", pwdEnc: null, targetDir: "/我的转存/S", nextRunAt: 0,
  });
  const a = items.upsert(db, subId, { remoteKey: "11", path: "/S/a.mkv", name: "a.mkv", size: 10, isDir: false });
  const b = items.upsert(db, subId, { remoteKey: "12", path: "/S/b.mkv", name: "b.mkv", size: 20, isDir: false });
  items.updateSave(db, b.id, { status: "saved", savedPath: "/我的转存/S/b.mkv" });
  return { db, subId, a, b, src };
}

function getRoute(routes, path, { db, services = {} }) {
  // 路由按 pathname 匹配（query 在 url.searchParams 里），所以先用 pathname 找。
  const pathname = path.split("?")[0];
  const route = routes.find((entry) => entry.method === "GET" && entry.match(pathname));
  assert.ok(route, `no route for ${pathname}`);
  const holder = {};
  const ctx = {
    config: CONFIG,
    db,
    url: new URL(`http://x${path}`),
    req: { headers: {} },
    res: {
      writeHead: (code, hdrs) => { holder.code = code; Object.assign(holder, hdrs); },
      end: (payload) => { holder.body = payload ?? ""; },
      getHeader: () => undefined,
    },
    session: SESSION,
    csrf: TOKEN,
    services: {
      registry: { can: () => true, get: () => ({ call: async () => ({}) }) },
      decryptCredential: () => "cookie",
      runner: { run: async () => ({}) },
      ...services,
    },
  };
  return Promise.resolve(route.handler(ctx)).then(() => holder);
}

function runRoute(routes, path, { db, formBody, transferred }) {
  const route = routes.find((entry) => entry.method === "POST" && entry.match(path));
  assert.ok(route, `no route for ${path}`);
  const headers = {};
  const form = new URLSearchParams(formBody);
  const ctx = {
    config: CONFIG,
    form: async () => form,
    db,
    url: new URL(`http://x${path}`),
    req: { headers: { "x-csrf-token": TOKEN } },
    res: {
      writeHead: (code, hdrs) => { headers.code = code; Object.assign(headers, hdrs); },
      end: (payload) => { headers.body = payload ?? ""; },
      getHeader: () => undefined,
    },
    session: SESSION,
    services: {
      registry: {
        can: () => true,
        get: () => ({ call: async (_method, _path, body) => transferred(body) }),
      },
      decryptCredential: () => "cookie",
      runner: { run: async () => ({}) },
    },
    csrf: TOKEN,
  };
  return route.handler(ctx).then(() => headers);
}

test("transferring selected items only touches those keys", async () => {
  const { db, subId, a } = setup();
  const seen = [];
  const routes = createSubscriptionRoutes();
  // csrfForm 从 req/form 读取；这里用最小的表单替身
  const res = await runRoute(routes, `/subscriptions/${subId}/items/transfer`, {
    db,
    formBody: { csrf: "t", remote_keys: JSON.stringify(["11"]) },
    transferred: (body) => { seen.push(body); return { saved: [{ remote_key: "11", path: "/我的转存/S/a.mkv" }] }; },
  });
  if (seen.length !== 1) {
    const text = String(res.body).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    assert.fail(`code=${res.code} :: ${text.slice(0, 300)}`);
  }
  assert.deepEqual(seen[0].remote_keys, ["11"]);
  assert.equal(items.get(db, a.id).save_status, "saved");
  assert.equal(res.code, 302);
});

test("downloading selected items queues only rows that already have a saved path", async () => {
  const { db, subId } = setup();
  const routes = createSubscriptionRoutes();
  const res = await runRoute(routes, `/subscriptions/${subId}/items/download`, {
    db,
    // 11 还没转存，12 已转存 —— 只有 12 该进下载队列
    formBody: { csrf: "t", remote_keys: JSON.stringify(["11", "12"]) },
    transferred: () => ({}),
  });
  const queued = db.prepare("SELECT COUNT(*) AS n FROM downloads").get().n;
  assert.equal(queued, 1);
  assert.equal(res.code, 302);
});

test("the drawer of a saved and downloaded item says where it went, and links there", async () => {
  const { db, subId, b } = setup();
  items.updateSave(db, b.id, { status: "saved", savedPath: "/我的转存/S/2026/b.mkv" });
  db.prepare("UPDATE items SET local_path=?, download_status='done' WHERE id=?")
    .run("/downloads/S/2026/b.mkv", b.id);
  const routes = createSubscriptionRoutes();
  const page = String((await getRoute(routes, `/subscriptions/${subId}?dir=/S`, { db })).body);

  // 抽屉里两条路径都要在，而且转存路径要能点进目标网盘的目录
  assert.match(page, /转存路径/);
  assert.match(page, /\/我的转存\/S\/2026\/b\.mkv/);
  assert.match(page, /href="\/files\?provider=baidu&amp;account=\d+&amp;path=%2F%E6%88%91%E7%9A%84%E8%BD%AC%E5%AD%98%2FS%2F2026&amp;highlight=b\.mkv#hl"/);
  assert.match(page, /下载路径/);
  assert.match(page, /\/downloads\/S\/2026\/b\.mkv/);
  assert.match(page, new RegExp(`href="/downloads\\?sub=${subId}"`));

  // 没转存的那条不能说已转存：给的是状态，不是一条假路径
  assert.match(page, /尚未转存/);
});

test("a selection that does not belong to the subscription is refused", async () => {
  const { db, subId } = setup();
  const routes = createSubscriptionRoutes();
  const res = await runRoute(routes, `/subscriptions/${subId}/items/transfer`, {
    db,
    formBody: { csrf: "t", remote_keys: JSON.stringify(["999"]) },
    transferred: () => ({ saved: [] }),
  });
  assert.equal(res.code, 422);
});
