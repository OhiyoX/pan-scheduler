import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../../src/db/index.mjs";
import * as providersRepo from "../../src/db/repositories/providers.mjs";
import * as accountsRepo from "../../src/db/repositories/accounts.mjs";
import * as subsRepo from "../../src/db/repositories/subscriptions.mjs";
import * as itemsRepo from "../../src/db/repositories/items.mjs";
import * as settings from "../../src/db/repositories/settings.mjs";
import { hashPassword } from "../../src/auth/crypto.mjs";
import { deriveKeys, encryptText, decryptText } from "../../src/auth/crypto.mjs";
import { createServer } from "../../src/web/server.mjs";
import { createSubscriptionRoutes } from "../../src/web/routes/subscriptions.mjs";
import { createFileRoutes } from "../../src/web/routes/files.mjs";
import { listenFetchable } from "../helpers/listen.mjs";

const PASSWORD = "pw";
const SECRET = "y".repeat(40);
const SHARE_URL = "https://pan.baidu.com/s/10w-kx-xV5Qzhr5ClSmnNiQ?pwd=4yyv";
const BAIDU_CAPS = [
  "own.list", "own.meta", "own.share", "share.probe", "share.transfer", "share.subscribe",
];

async function harness(t, { capabilities = BAIDU_CAPS, nativeReply, pwd = null, nativeItems = null, ownListReply = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "pan-native-"));
  const opened = openDb({ path: join(dir, "hub.db") });
  const keys = deriveKeys(SECRET);
  const config = {
    appSecret: SECRET,
    port: 0,
    sessionTtlMs: 60_000,
    downloadRoot: join(dir, "downloads"),
    uploadRoots: [join(dir, "uploads")],
  };
  opened.db.prepare("SELECT 1").get();
  settings.set(opened.db, "admin_password", hashPassword(PASSWORD));
  providersRepo.upsert(opened.db, {
    provider: "baidu",
    displayName: "百度网盘",
    manifest: { capabilities },
    status: "ok",
    lastSeenAt: 1_700_000_000_000,
  });
  const calls = [];
  const client = {
    provider: "baidu",
    async call(method, path, body) {
      calls.push({ method, path, body });
      if (path === "/v1/own/list" && ownListReply) return ownListReply(body);
      if (path === "/v1/share/subscribe/list") {
        const items = nativeItems ?? [
          {
            share_url: SHARE_URL, surl: "0w-kx-xV5Qzhr5ClSmnNiQ", title: "MENS", pwd: "4yyv",
            uk: "3526344449", share_id: "19602806298", status: 0, status_tips: "分享有效",
            has_update: true, auto_transfer: false,
            updated_at: 1_793_340_782_000, subscribed_at: 1_772_080_018_000,
          },
          {
            share_url: "https://pan.baidu.com/s/1other", surl: "1other", title: "另一个分享", pwd: "",
            uk: "9", share_id: "30", status: 0, status_tips: "分享有效",
            has_update: false, auto_transfer: false, updated_at: null, subscribed_at: null,
          },
        ];
        return { ok: true, items, total: items.length };
      }
      if (path === "/v1/share/subscribe") {
        return nativeReply
          ? nativeReply(body)
          : {
            ok: true,
            items: [{
              share_url: SHARE_URL,
              uk: "3526344449",
              share_id: "19602806298",
              title: "/MENS",
              status: 0,
              subscribed: true,
              subscribed_at: 1_772_080_018_000,
              updated_at: 1_793_340_782_000,
              notice_type: 0,
            }],
            skipped: [],
          };
      }
      return { ok: true };
    },
  };
  const registry = {
    calls,
    can: (provider, capability) => provider === "baidu" && capabilities.includes(capability),
    get: () => client,
    manifest: () => ({ capabilities }),
  };
  const account = accountsRepo.create(opened.db, {
    provider: "baidu", name: "main", credentialEnc: encryptText(keys.cookieKey, "cred-baidu"),
  });
  const decryptCredential = (blob) => decryptText(keys.cookieKey, blob);
  const uploadDir = join(dir, "uploads");
  const routes = [
    ...createSubscriptionRoutes(),
    ...createFileRoutes({ db: opened.db, registry, config, uploadDir, decryptCredential }),
  ];
  const app = createServer({
    config, db: opened.db, services: { routes, registry, decryptCredential },
  });
  const server = await listenFetchable(app);
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    opened.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const login = await fetch(`${base}/login`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ username: "admin", password: PASSWORD }),
  });
  assert.equal(login.status, 302, "login succeeds");
  const cookie = login.headers.get("set-cookie").split(";")[0];
  let sessionCsrf = null;
  async function token() {
    if (sessionCsrf) return sessionCsrf;
    const page = await fetch(`${base}/subscriptions`, { headers: { cookie } });
    sessionCsrf = (await page.text()).match(/name="csrf" value="([^"]+)"/)?.[1];
    assert.ok(sessionCsrf, "the page exposes a csrf token");
    return sessionCsrf;
  }
  const subscriptionId = subsRepo.create(opened.db, {
    sourceProvider: "baidu",
    sourceAccountId: account,
    targetProvider: "baidu",
    targetAccountId: account,
    name: "MENS",
    shareUrl: SHARE_URL,
    pwdEnc: pwd ? encryptText(keys.cookieKey, pwd) : null,
    targetDir: "/我的转存",
  });
  return {
    base, cookie, db: opened.db, registry, calls, subscriptionId, token,
    get: (path) => fetch(`${base}${path}`, { headers: { cookie }, redirect: "manual" }),
    post: (path, fields) => {
      const body = new URLSearchParams();
      for (const [key, value] of Object.entries(fields)) {
        for (const item of Array.isArray(value) ? value : [value]) body.append(key, String(item));
      }
      return fetch(`${base}${path}`, {
        method: "POST",
        redirect: "manual",
        headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
        body,
      });
    },
  };
}

test("a subscription can be paused and resumed from the list", async (t) => {
  const h = await harness(t);
  const csrf = await h.token();
  const pause = await h.post(`/subscriptions/${h.subscriptionId}/toggle`, { csrf });
  assert.equal(pause.status, 302);
  const paused = h.db.prepare("SELECT enabled FROM subscriptions WHERE id=?").get(h.subscriptionId);
  assert.equal(paused.enabled, 0);
  await h.post(`/subscriptions/${h.subscriptionId}/toggle`, { csrf });
  const resumed = h.db.prepare("SELECT enabled FROM subscriptions WHERE id=?").get(h.subscriptionId);
  assert.equal(resumed.enabled, 1);
  const actions = h.db.prepare("SELECT action FROM audit_log ORDER BY id").all().map((row) => row.action);
  assert.deepEqual(actions.slice(-2), ["pause_subscription", "enable_subscription"]);
});

test("the import page lists the account's native subscriptions", async (t) => {
  const h = await harness(t);
  const page = await h.get(`/subscriptions/import?account=1`);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /从网盘原生订阅导入/);
  assert.match(html, /MENS/);
  assert.match(html, /另一个分享/);
  // The seeded hub subscription is already imported, so only the other one is pickable.
  assert.match(html, /name="picks" value="1other"/);
  assert.doesNotMatch(html, /name="picks" value="0w-kx-xV5Qzhr5ClSmnNiQ"/);
  assert.match(html, /已导入/);
  // The page serves every provider, so its wording must not name one of them.
  assert.match(html, /原生状态/);
  assert.doesNotMatch(html, /百度状态/);
  // Each row carries its own directory field, prefilled from its share name.
  assert.match(html, /name="d:1other"/);
  assert.match(html, /data-fill-recs/);
  assert.equal(h.calls.at(-1).path, "/v1/share/subscribe/list");
});

test("importing picked native subscriptions creates hub rows and skips duplicates", async (t) => {
  const h = await harness(t);
  const csrf = await h.token();
  // The first share is already a hub subscription; only the second should land.
  const res = await h.post("/subscriptions/import", {
    csrf, source_account: "1", target_account_id: "1",
    target_dir: "/我的转存", cron: "0 3 * * *", enabled: "on",
    picks: ["0w-kx-xV5Qzhr5ClSmnNiQ", "1other"],
  });
  assert.equal(res.status, 302);
  assert.match(res.headers.get("location"), /imported=1&skipped=1/);
  const rows = h.db.prepare("SELECT * FROM subscriptions ORDER BY id").all();
  assert.equal(rows.length, 2, "the existing MENS row plus the imported one");
  const imported = rows.find((row) => row.name === "另一个分享");
  assert.equal(imported.share_url, "https://pan.baidu.com/s/1other");
  assert.equal(imported.enabled, 1);
  assert.equal(imported.download_enabled, 0);
  const [audit] = h.db.prepare("SELECT * FROM audit_log WHERE action=?").all("import_native_subscriptions");
  const payload = JSON.parse(audit.payload_json);
  assert.equal(payload.imported, 1);
  assert.equal(payload.skipped, 1);
});

test("a row keeps its matched directory on 识别 only, and defaults to the shared one", async (t) => {
  const h = await harness(t);
  subsRepo.create(h.db, {
    sourceProvider: "baidu",
    sourceAccountId: 1,
    targetProvider: "baidu",
    targetAccountId: 1,
    name: "归档",
    shareUrl: "https://pan.baidu.com/s/1elsewhere",
    targetDir: "/另一个",
  });
  const html = await (await h.get(`/subscriptions/import?account=1`)).text();
  assert.match(html, /name="d:1other" value="" data-rec="\/另一个"/, "识别 would offer the matching directory");
  assert.match(html, /name="d:1other"[^>]*placeholder="\/我的转存"/, "by default the row saves into the shared directory");
});

test("importing files a share under the directory typed on its row", async (t) => {
  const h = await harness(t);
  const csrf = await h.token();
  subsRepo.create(h.db, {
    sourceProvider: "baidu", sourceAccountId: 1, targetProvider: "baidu", targetAccountId: 1,
    name: "归档", shareUrl: "https://pan.baidu.com/s/1elsewhere", targetDir: "/另一个",
  });
  const res = await h.post("/subscriptions/import", {
    csrf, source_account: "1", target_account_id: "1",
    target_dir: "/我的转存", cron: "0 3 * * *", picks: ["1other"], "d:1other": "/另一个",
  });
  assert.equal(res.status, 302);
  const imported = h.db.prepare("SELECT target_dir FROM subscriptions WHERE name=?").get("另一个分享");
  assert.equal(imported.target_dir, "/另一个");
});

test("a row left empty falls back to the shared save directory", async (t) => {

  const h2 = await harness(t);
  const csrf2 = await h2.token();
  await h2.post("/subscriptions/import", {
    csrf: csrf2, source_account: "1", target_account_id: "1",
    target_dir: "/统一目录", cron: "0 3 * * *", picks: ["1other"], "d:1other": "",
  });
  const row = h2.db.prepare("SELECT target_dir FROM subscriptions WHERE name=?").get("另一个分享");
  assert.equal(row.target_dir, "/统一目录");
});

test("the import page refuses an empty selection", async (t) => {
  const h = await harness(t);
  const csrf = await h.token();
  const res = await h.post("/subscriptions/import", {
    csrf, source_account: "1", target_account_id: "1", target_dir: "/x", cron: "0 3 * * *",
  });
  assert.equal(res.status, 422);
  assert.match(await res.text(), /没有勾选任何原生订阅/);
});

test("subscription detail shows the native Baidu subscription state", async (t) => {
  const h = await harness(t);
  const page = await h.get(`/subscriptions/${h.subscriptionId}`);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /百度原生订阅/);
  assert.match(html, /已订阅/);
  // Baidu's last_update_time is rendered as a timestamp, not a raw epoch.
  assert.doesNotMatch(html, /1793340782(?!\d)/);
  assert.match(html, /取消原生订阅/);
  assert.equal(h.calls.at(-1).path, "/v1/share/subscribe");
  assert.equal(h.calls.at(-1).body.action, "query");
  assert.deepEqual(h.calls.at(-1).body.share_urls, [{ share_url: SHARE_URL }]);
  assert.equal(h.calls.at(-1).body.credential, "cred-baidu");
});

test("unsubscribed shares offer the native subscribe action", async (t) => {
  const h = await harness(t, {
    nativeReply: () => ({
      ok: true,
      items: [{
        share_url: SHARE_URL, uk: "1", share_id: "2", status: -1,
        subscribed: false, subscribed_at: null, updated_at: null,
      }],
      skipped: [],
    }),
  });
  const html = await (await h.get(`/subscriptions/${h.subscriptionId}`)).text();
  assert.match(html, /未订阅/);
  assert.match(html, /同步为原生订阅/);
});

test("the native action reaches the adapter and is audited", async (t) => {
  const h = await harness(t);
  const csrf = await h.token();
  const res = await h.post(`/subscriptions/${h.subscriptionId}/native`, { csrf, action: "add" });
  assert.equal(res.status, 302);
  const call = h.calls.at(-1);
  assert.equal(call.path, "/v1/share/subscribe");
  assert.equal(call.body.action, "add");
  assert.deepEqual(call.body.share_urls, [{ share_url: SHARE_URL }]);
  const [row] = h.db.prepare("SELECT * FROM audit_log WHERE action=?").all("native_subscribe_add");
  assert.equal(row.actor, "admin");
  assert.deepEqual(JSON.parse(row.payload_json), { id: h.subscriptionId, name: "MENS" });
});

test("the stored extract code is forwarded so the adapter can unlock the share", async (t) => {
  const h = await harness(t, { pwd: "4yyv" });
  await h.get(`/subscriptions/${h.subscriptionId}`);
  assert.deepEqual(h.calls.at(-1).body.share_urls, [{ share_url: SHARE_URL, pwd: "4yyv" }]);
});

test("a provider without share.subscribe renders no native panel", async (t) => {
  const h = await harness(t, { capabilities: BAIDU_CAPS.filter((c) => c !== "share.subscribe") });
  const html = await (await h.get(`/subscriptions/${h.subscriptionId}`)).text();
  assert.doesNotMatch(html, /百度原生订阅/);
  assert.equal(h.calls.length, 0);
});

test("adapter failures surface inline instead of breaking the page", async (t) => {
  const h = await harness(t, {
    nativeReply: () => { throw new Error("登录已失效，请重新登录"); },
  });
  const page = await h.get(`/subscriptions/${h.subscriptionId}`);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /暂时无法查询/);
  assert.match(html, /登录已失效/);
});

test("knowledge shares drop the period/password and carry the flags", async (t) => {
  const h = await harness(t);
  const csrf = await h.token();
  const res = await h.post("/files/share", {
    csrf, provider: "baidu", account: "1", path: "/",
    paths: "/a.mkv", period_days: "7", password: "",
    knowledge: "true", auto_transfer: "true", confirm: "true",
  });
  assert.equal(res.status, 303);
  const call = h.calls.at(-1);
  assert.equal(call.path, "/v1/own/share/create");  assert.deepEqual(call.body, {
    credential: "cred-baidu",
    paths: ["/a.mkv"],
    period_days: 0,
    password: null,
    knowledge: true,
    auto_transfer: true,
  });
});

test("knowledge shares refuse an extract code", async (t) => {
  const h = await harness(t);
  const csrf = await h.token();
  const res = await h.post("/files/share", {
    csrf, provider: "baidu", account: "1", path: "/",
    paths: "/a.mkv", knowledge: "true", password: "abcd", confirm: "true",
  });
  assert.equal(res.status, 422);
  const html = await res.text();
  assert.match(html, /知识库分享不接受提取码/);
});

test("the directory picker lists subdirectories once, then serves the cache", async (t) => {
  const h = await harness(t, {
    ownListReply: (body) => {
      const page = Number(body.page) || 1;
      return {
        entries: page === 1
          ? [{ name: "A", path: "/我的转存/A", is_dir: true }]
          : [{ name: "B", path: "/我的转存/B", is_dir: true }, { path: "/我的转存/file.mkv", is_dir: false }],
        page,
        page_size: 100,
        has_more: page === 1,
      };
    },
  });
  const acct = h.db.prepare("SELECT id FROM accounts LIMIT 1").get().id;
  const listCalls = () => h.calls.filter((call) => call.path === "/v1/own/list");

  const first = await h.get(`/subscriptions/dirs?provider=baidu&account=${acct}&path=/我的转存`);
  const body = await first.json();
  assert.equal(first.status, 200, JSON.stringify(body));
  assert.deepEqual(body.dirs, ["/我的转存/A", "/我的转存/B"], "only directories, both pages");
  assert.equal(body.cached, false);
  assert.equal(listCalls().length, 2, "paged until has_more was false");
  assert.equal(listCalls()[0].body.dirs_only, true);
  assert.equal(listCalls()[0].body.page_size, 100, "100 is the provider's real ceiling");

  // Second open is served from the cache: no new adapter call.
  const again = await h.get(`/subscriptions/dirs?provider=baidu&account=${acct}&path=/我的转存`);
  assert.equal((await again.json()).cached, true);
  assert.equal(listCalls().length, 2, "a fresh cache means no round trip");

  // refresh=1 (what a submit does) goes back to the adapter.
  await h.get(`/subscriptions/dirs?provider=baidu&account=${acct}&path=/我的转存&refresh=1`);
  assert.equal(listCalls().length, 4);
});

test("a missing directory answers with the contract's code, not a 500", async (t) => {
  const h = await harness(t, {
    ownListReply: () => {
      const error = new Error("目录不存在");
      error.code = "NOT_FOUND";
      throw error;
    },
  });
  const acct = h.db.prepare("SELECT id FROM accounts LIMIT 1").get().id;
  const res = await h.get(`/subscriptions/dirs?provider=baidu&account=${acct}&path=/不存在`);
  assert.equal(res.status, 404);
  const body = await res.json();
  assert.equal(body.error, "NOT_FOUND");
  assert.equal(body.retryable, false, "only a network error is worth retrying");
});

test("the contents table can transfer or download just the picked rows", async (t) => {
  const h = await harness(t);
  itemsRepo.upsert(h.db, h.subscriptionId, {
    remoteKey: "11", path: "/a.mkv", name: "a.mkv", size: 10, isDir: false,
  });
  itemsRepo.upsert(h.db, h.subscriptionId, {
    remoteKey: "12", path: "/b.mkv", name: "b.mkv", size: 20, isDir: false,
  });

  const html = await (await h.get(`/subscriptions/${h.subscriptionId}`)).text();

  // The table is the one the client enhances: rows carry their remote key, the
  // header can select all, and both one-click actions point at the row.
  assert.match(html, /data-items-table/, "the contents table is addressable");
  assert.match(html, /data-select-all/, "the shared select-all is in the header");
  for (const kind of ["transfer", "download"]) {
    assert.match(
      html,
      new RegExp(`<form method="post" action="/subscriptions/${h.subscriptionId}/items/${kind}" data-items-form>`),
      `the ${kind} action posts to its own route`,
    );
  }
  assert.match(html, /name="remote_keys" value="\[\]" data-items-keys/, "keys start empty");
  assert.match(html, /data-items-action disabled/, "the actions stay off until something is picked");
  assert.match(html, /data-remote-key="11"/, "a file row carries its remote key");
  assert.match(html, /data-remote-key="12"/, "every file row carries its remote key");

  // §7.4: transfer/download are one click, so no dialog and no type-to-confirm.
  assert.doesNotMatch(html, /data-confirm-title="[^"]*转存/, "picking files is not gated by a dialog");
  // CSP: the client positions things through CSSOM, never inline styles.
  assert.doesNotMatch(html, /style="/, "no inline style attributes");
});

test("a folder row can be picked, and the action expands it into its items", async (t) => {
  const h = await harness(t);
  // 两个文件在同一条订阅的两个目录下，再加一个不该被带上的兄弟文件。
  itemsRepo.upsert(h.db, h.subscriptionId, {
    remoteKey: "21", path: "/课程/01.mkv", name: "01.mkv", size: 10, isDir: false,
  });
  itemsRepo.upsert(h.db, h.subscriptionId, {
    remoteKey: "22", path: "/课程/02.mkv", name: "02.mkv", size: 20, isDir: false,
  });
  itemsRepo.upsert(h.db, h.subscriptionId, {
    remoteKey: "23", path: "/其他/03.mkv", name: "03.mkv", size: 30, isDir: false,
  });

  const html = await (await h.get(`/subscriptions/${h.subscriptionId}`)).text();
  // 目录行是可勾选的，并且带的是「范围」而不是 remote key。
  assert.match(html, /<input type="checkbox" class="row-select"[^>]*aria-label="选择 课程"/,
    "文件夹有勾选框");
  assert.match(html, /data-dir-scope="\/课程"/, "文件夹行带它的路径范围");
  assert.match(html, /name="dir_scopes" value="\[\]" data-items-scopes/, "表单接收范围列表");

  const csrf = await h.token();
  const res = await h.post(`/subscriptions/${h.subscriptionId}/items/transfer`, {
    csrf, remote_keys: "[]", dir_scopes: JSON.stringify(["/课程"]),
  });
  assert.equal(res.status, 302, "转存后回到详情页");
  const call = h.calls.at(-1);
  assert.equal(call.path, "/v1/share/transfer");
  // 行序跟列表一致（按时间倒序），只断言集合：范围展开只覆盖这个目录
  assert.deepEqual([...call.body.remote_keys].sort(), ["21", "22"], "只带这个目录下的条目");
});
