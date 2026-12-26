import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { openDb } from "../../src/db/index.mjs";
import * as settings from "../../src/db/repositories/settings.mjs";
import * as providersRepo from "../../src/db/repositories/providers.mjs";
import * as accountsRepo from "../../src/db/repositories/accounts.mjs";
import { hashPassword } from "../../src/auth/crypto.mjs";
import { createServer } from "../../src/web/server.mjs";
import { createFileRoutes } from "../../src/web/routes/files.mjs";
import { HubError } from "../../src/util/errors.mjs";
import { listenFetchable } from "../helpers/listen.mjs";

const PASSWORD = "pw";
const SECRET = "x".repeat(40);
const ALL_CAPABILITIES = [
  "own.list", "own.meta", "own.mkdir", "own.rename", "own.copy", "own.remove",
  "own.recycle", "own.share", "own.upload", "own.download",
];
const QUARK_CAPABILITIES = ALL_CAPABILITIES.filter((capability) => capability !== "own.recycle");

const DEFAULT_ENTRIES = {
  baidu: () => [
    { name: "TV", path: "/TV", is_dir: true },
    { name: "a.mkv", path: "/a.mkv", is_dir: false, size: 2048, modified_at: 1_700_000_000_000 },
  ],
  quark: () => [{ name: "q.bin", path: "/q.bin", is_dir: false, size: 10 }],
};

let uploadSeq = 0;

function fakeRegistry(options = {}) {
  const calls = [];
  const manifests = new Map([
    ["baidu", new Set(ALL_CAPABILITIES)],
    ["quark", new Set(QUARK_CAPABILITIES)],
  ]);
  for (const [provider, denied] of Object.entries(options.deny ?? {})) {
    for (const capability of denied) manifests.get(provider)?.delete(capability);
  }
  const poll = { states: options.uploadStates ?? ["running", "done"], index: 0 };
  let pollFailures = 0;

  const clients = new Map(["baidu", "quark"].map((provider) => [provider, {
    provider,
    async call(method, path, body) {
      calls.push({ provider, method, path, body });
      const failure = options.fail?.[path];
      if (failure) {
        const error = new HubError(failure.code, failure.message, failure.status);
        if (failure.detail) error.detail = failure.detail;
        throw error;
      }
      if (path === "/v1/own/list") {
        // 第三个参数是页号：跳页/点名翻页的测试要按页给不同的行。
        const entries = options.entries?.[provider]?.(body?.path, body?.page) ?? DEFAULT_ENTRIES[provider]();
        return { ok: true, entries, total: options.totals?.[provider] ?? entries.length };
      }
      if (path === "/v1/own/share/list") return { ok: true, shares: options.shares ?? [] };
      if (path === "/v1/own/recycle/list") return { ok: true, entries: options.recycle ?? [] };
      if (path === "/v1/own/upload" && method === "POST") {
        uploadSeq += 1;
        return { ok: true, handle: options.uploadHandle ?? `up-${uploadSeq}` };
      }
      if (method === "GET" && path.startsWith("/v1/own/upload/")) {
        if (typeof options.uploadPollFailure === "function") {
          const failure = options.uploadPollFailure(pollFailures);
          pollFailures += 1;
          if (failure) throw new HubError(failure.code, failure.message ?? "poll failed", failure.status);
        }
        const state = poll.states[Math.min(poll.index, poll.states.length - 1)];
        poll.index += 1;
        if (state === "running") return { ok: true, state, bytes_done: 12, bytes_total: 24 };
        if (state === "failed") return { ok: true, state, error: "adapter raw failure text" };
        return { ok: true, state };
      }
      return { ok: true };
    },
  }]));

  return {
    calls,
    poll,
    can: (provider, capability) => Boolean(manifests.get(provider)?.has(capability)),
    get: (provider) => clients.get(provider) ?? null,
    list: () => [],
    reset() { calls.length = 0; },
  };
}

async function harness(t, { registry = fakeRegistry(), uploadMaxBytes = 8 * 1024 * 1024 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "files-web-"));
  const uploadDir = join(dir, "tmp");
  mkdirSync(uploadDir, { recursive: true });
  const opened = openDb({ path: join(dir, "hub.db") });
  settings.set(opened.db, "admin_password", hashPassword(PASSWORD));

  const config = {
    appSecret: SECRET,
    sessionTtlMs: 3600_000,
    port: 0,
    adapterUploadRoot: "/uploads",
    uploadMaxBytes,
  };
  const decryptCredential = (blob) => (blob === "enc-baidu" ? "cred-baidu" : "cred-quark");

  const routes = createFileRoutes({
    db: opened.db, registry, config, uploadDir, decryptCredential,
  });
  const app = createServer({ config, db: opened.db, services: { routes, registry, decryptCredential } });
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
    const page = await fetch(`${base}/files`, { headers: { cookie } });
    sessionCsrf = (await page.text()).match(/name="csrf" value="([^"]+)"/)?.[1];
    assert.ok(sessionCsrf, "the page exposes a csrf token");
    return sessionCsrf;
  }

  function get(path) {
    return fetch(`${base}${path}`, { headers: { cookie }, redirect: "manual" });
  }

  function post(path, fields) {
    return fetch(`${base}${path}`, {
      method: "POST",
      redirect: "manual",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields),
    });
  }

  function upload(fields, { filename = "a.mkv", content = "hello", headers = {} } = {}) {
    const form = new FormData();
    for (const [key, value] of Object.entries(fields)) form.set(key, value);
    form.set("file", new Blob([content], { type: "application/octet-stream" }), filename);
    return fetch(`${base}/files/upload`, {
      method: "POST", redirect: "manual", headers: { cookie, ...headers }, body: form,
    });
  }

  return {
    base, cookie, db: opened.db, uploadDir, token, get, post, upload, registry,
    accounts: () => accountsRepo.list(opened.db),
  };
}

function seedAccounts(db) {
  providersRepo.upsert(db, {
    provider: "baidu",
    displayName: "百度网盘",
    manifest: { capabilities: ALL_CAPABILITIES },
    status: "ok",
    lastSeenAt: 1_700_000_000_000,
  });
  providersRepo.upsert(db, {
    provider: "quark",
    displayName: "夸克网盘",
    manifest: { capabilities: QUARK_CAPABILITIES },
    status: "ok",
    lastSeenAt: 1_700_000_000_000,
  });
  const main = accountsRepo.create(db, { provider: "baidu", name: "main", credentialEnc: "enc-baidu" });
  const backup = accountsRepo.create(db, { provider: "quark", name: "backup", credentialEnc: "enc-quark" });
  return { main, backup };
}

function scope(provider, accountId, path = "/") {
  return { provider, account: String(accountId), path };
}

function auditRows(db, action = null) {
  if (action) return db.prepare("SELECT * FROM audit_log WHERE action=? ORDER BY id").all(action);
  return db.prepare("SELECT * FROM audit_log ORDER BY id").all();
}

function tempFiles(dir) {
  const files = [];
  for (const name of readdirSync(dir).filter((entry) => entry.startsWith("upload-"))) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      for (const inner of readdirSync(full)) files.push(`${name}/${inner}`);
    } else {
      files.push(name);
    }
  }
  return files;
}

test("file routes are provider-agnostic and include relay-safe actions", () => {
  const routes = createFileRoutes({ config: {}, uploadDir: "/tmp" });
  for (const path of ["/files", "/shares", "/recycle"]) {
    assert.ok(routes.some((route) => route.method === "GET" && route.match(path)), path);
  }
  for (const path of [
    "/files/mkdir", "/files/rename", "/files/copy", "/files/remove", "/files/share",
    "/files/upload", "/shares/cancel", "/recycle/restore", "/recycle/purge",
  ]) {
    assert.ok(routes.some((route) => route.method === "POST" && route.match(path)), path);
  }
  assert.ok(routes.some((route) => route.method === "GET" && route.match("/api/v1/uploads")));
});

test("files page defaults to a healthy provider and lists entries with selectors", async (t) => {
  const h = await harness(t);
  const { main } = seedAccounts(h.db);

  const page = await h.get("/files");
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /data-provider-select="files"/);
  assert.match(html, new RegExp(`<option value="baidu" selected>`));
  assert.match(html, new RegExp(`<option value="${main}"[^>]*selected`));
  assert.match(html, /data-label="名称"/);
  assert.match(html, /data-label="目录"/);
  assert.match(html, /a\.mkv/);
  assert.match(html, /\/a\.mkv/);
  assert.match(html, /2\.00 KiB/);
  assert.match(html, /文件夹/);
  assert.match(html, /根目录/);
  assert.match(html, /新增|新建目录/);

  const call = h.registry.calls.find((entry) => entry.path === "/v1/own/list");
  assert.deepEqual(call.body, { credential: "cred-baidu", path: "/", page: 1, page_size: 200 });
});

test("files page explains a missing provider capability and keeps the control visible", async (t) => {
  const h = await harness(t, { registry: fakeRegistry({ deny: { baidu: ["own.copy"] } }) });
  const { main } = seedAccounts(h.db);

  const page = await h.get(`/files?provider=baidu&account=${main}`);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /百度网盘不支持复制/);
  assert.match(html, /<button[^>]*disabled[^>]*title="百度网盘不支持复制"[^>]*>复制<\/button>/);
  assert.doesNotMatch(html, /data-open-dialog="op-copy"/);

  const csrfToken = await h.token();
  h.registry.reset();
  const refused = await h.post("/files/copy", {
    csrf: csrfToken, provider: "baidu", account: String(main), path: "/",
    from: "/a.mkv", to: "/b.mkv", confirm: "true",
  });
  assert.equal(refused.status, 403);
  assert.match(await refused.text(), /百度网盘不支持复制/);
  assert.equal(h.registry.calls.length, 0, "a gated action never reaches the adapter");
});

test("files page shows the recycle bin disabled for quark with the reason", async (t) => {
  const h = await harness(t);
  const { backup } = seedAccounts(h.db);

  const page = await h.get(`/files?provider=quark&account=${backup}`);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /夸克网盘没有回收站接口/);
  assert.match(html, /q\.bin/);
  // The file nav keeps the recycle entry visible but inert, with the reason in
  // the title instead of dropping the link entirely.
  assert.match(html, /<span class="ni is-disabled"[^>]*aria-disabled="true"/);
  assert.match(html, /回收站不可用/);
});

test("files page paginates when the adapter total exceeds one page", async (t) => {
  const h = await harness(t, { registry: fakeRegistry({ totals: { baidu: 450 } }) });
  const { main } = seedAccounts(h.db);

  const page = await h.get(`/files?provider=baidu&account=${main}&path=/`);
  const html = await page.text();
  assert.match(html, /共 450 项/);
  assert.match(html, /每页最多 200 项/);
  assert.match(
    html,
    new RegExp(`<a class="btn sm" href="/files\\?provider=baidu&amp;account=${main}&amp;path=%2F&amp;page=2">下一页</a>`),
  );

  h.registry.reset();
  const second = await h.get(`/files?provider=baidu&account=${main}&path=/&page=2`);
  assert.equal(second.status, 200);
  const call = h.registry.calls.find((entry) => entry.path === "/v1/own/list");
  assert.equal(call.body.page, 2);
  assert.match(await second.text(), /上一页/);
});

test("jumping to a named file follows it to the page it lives on", async (t) => {
  // 450 条、每页 200：目标在第二页。点「转存路径」过来时必须翻到那一页，
  // 否则用户看到的是第一页、什么也没高亮。
  const all = Array.from({ length: 450 }, (_, index) => ({
    name: index === 300 ? "later-target.mkv" : `f${index}.bin`,
    path: index === 300 ? "/later-target.mkv" : `/f${index}.bin`,
    is_dir: false, size: 1,
  }));
  const pageOf = (index) => all.slice((index - 1) * 200, index * 200);
  const h = await harness(t, {
    registry: fakeRegistry({
      entries: { baidu: (path, page = 1) => pageOf(page) },
      totals: { baidu: 450 },
    }),
  });
  const { main } = seedAccounts(h.db);

  const first = await h.get(`/files?provider=baidu&account=${main}&path=/&highlight=later-target.mkv`);
  assert.equal(first.status, 200, "the page paints; the browser asks where the row is");
  const locate = await h.get(`/api/v1/files/locate?provider=baidu&account=${main}&path=/&name=later-target.mkv`);
  assert.equal(locate.status, 200);
  assert.equal((await locate.json()).page, 2, "the endpoint finds the page that holds it");

  const second = await h.get(`/files?provider=baidu&account=${main}&path=/&page=2&highlight=later-target.mkv`);
  assert.equal(second.status, 200);
  const html = await second.text();
  // 命中行带 data-hit（app.js 在桌面行与手机卡片里选可见的那个闪一下），
  // 表格一份 + 卡片一份，都指向同一个文件名。
  assert.equal((html.match(/data-hit="1"/g) ?? []).length, 2);
  assert.match(html, /<tr id="hl" data-hit="1"[^>]*data-path="\/later-target\.mkv"/);
  assert.match(html, /<div class="mc file-row click" data-hit="1"[^>]*data-path="\/later-target\.mkv"/);
});

test("the page jump does not trust a provider's synthetic total", async (t) => {
  // 百度在没有真实总数时回 "start+len+1"（首屏恒为 101），按 total 算页数就永远
  // 只有一页。这个用例钉住「按首页长度判断末页」这条规则。
  const page1 = Array.from({ length: 100 }, (_, index) => ({
    name: `f${index}.bin`, path: `/f${index}.bin`, is_dir: false, size: 1,
  }));
  const page2 = [{ name: "last-one.mkv", path: "/last-one.mkv", is_dir: false, size: 1 }];
  const h = await harness(t, {
    registry: fakeRegistry({
      entries: { baidu: (path, page = 1) => (page === 1 ? page1 : page === 2 ? page2 : []) },
      totals: { baidu: 101 },
    }),
  });
  const { main } = seedAccounts(h.db);

  const first = await h.get(`/files?provider=baidu&account=${main}&path=/&highlight=last-one.mkv`);
  assert.equal(first.status, 200);
  const locate = await h.get(`/api/v1/files/locate?provider=baidu&account=${main}&path=/&name=last-one.mkv`);
  assert.equal(locate.status, 200);
  assert.equal((await locate.json()).page, 2);

  const second = await h.get(`/files?provider=baidu&account=${main}&path=/&page=2&highlight=last-one.mkv`);
  assert.equal(second.status, 200);
  assert.match(await second.text(), /<tr id="hl" data-hit="1"[^>]*data-path="\/last-one\.mkv"/);
});

test("a full 200-entry page offers 下一页 even when total is the page length", async (t) => {
  const entries = Array.from({ length: 200 }, (_, index) => ({
    name: `f${index}.bin`, path: `/f${index}.bin`, is_dir: false, size: 1,
  }));
  const h = await harness(t, {
    registry: fakeRegistry({ entries: { baidu: () => entries }, totals: { baidu: 200 } }),
  });
  const { main } = seedAccounts(h.db);

  const page = await h.get(`/files?provider=baidu&account=${main}&path=/`);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(
    html,
    new RegExp(`<a class="btn sm" href="/files\\?provider=baidu&amp;account=${main}&amp;path=%2F&amp;page=2">下一页</a>`),
    "a Baidu page that reports total === entries.length still offers page 2",
  );
  assert.match(html, /共 200 项/);
  assert.match(html, /可能还有更多/, "the note does not claim the page length is the folder size");
});

test("a prototype-shaped done value renders no banner", async (t) => {
  const h = await harness(t);
  seedAccounts(h.db);

  const unknown = await (await h.get("/files?done=constructor")).text();
  assert.ok(!unknown.includes("[object Object]"), "a prototype value never becomes a message");
  assert.ok(!/<div class="banner" role="status">/.test(unknown));

  const known = await (await h.get("/files?done=mkdir")).text();
  assert.match(known, /已创建目录/);
});

test("mkdir, rename, copy and remove call the adapter and audit the session actor", async (t) => {
  const h = await harness(t);
  const { main } = seedAccounts(h.db);
  const csrfToken = await h.token();

  const mkdir = await h.post("/files/mkdir", {
    csrf: csrfToken, ...scope("baidu", main, "/"), name: "新目录",
  });
  assert.equal(mkdir.status, 303);
  assert.match(mkdir.headers.get("location"), /^\/files\?provider=baidu&account=\d+&path=%2F&done=mkdir$/);
  let call = h.registry.calls.at(-1);
  assert.equal(call.path, "/v1/own/mkdir");
  assert.deepEqual(call.body, { credential: "cred-baidu", path: "/新目录" });

  const rename = await h.post("/files/rename", {
    csrf: csrfToken, ...scope("baidu", main), from: "/a.mkv", to: "/b.mkv", confirm: "true",
  });
  assert.equal(rename.status, 303);
  call = h.registry.calls.at(-1);
  assert.equal(call.path, "/v1/own/rename");
  assert.deepEqual(call.body, { credential: "cred-baidu", from: "/a.mkv", to: "/b.mkv" });

  const copy = await h.post("/files/copy", {
    csrf: csrfToken, ...scope("baidu", main), from: "/a.mkv", to: "/c.mkv", confirm: "true",
  });
  assert.equal(copy.status, 303);
  call = h.registry.calls.at(-1);
  assert.equal(call.path, "/v1/own/copy");
  assert.deepEqual(call.body, { credential: "cred-baidu", from: "/a.mkv", to: "/c.mkv" });

  const remove = await h.post("/files/remove", {
    csrf: csrfToken, ...scope("baidu", main), paths: "/a.mkv, /b.mkv", confirm: "true",
  });
  assert.equal(remove.status, 303);
  call = h.registry.calls.at(-1);
  assert.equal(call.path, "/v1/own/remove");
  assert.deepEqual(call.body, { credential: "cred-baidu", paths: ["/a.mkv", "/b.mkv"] });

  const rows = auditRows(h.db);
  assert.deepEqual(rows.map((row) => row.action), ["mkdir", "rename", "copy", "remove"]);
  for (const row of rows) assert.equal(row.actor, "admin");
  const payloads = rows.map((row) => JSON.parse(row.payload_json));
  assert.deepEqual(payloads[0], { provider: "baidu", accountId: main, paths: ["/新目录"] });
  assert.deepEqual(payloads[1], { provider: "baidu", accountId: main, paths: ["/a.mkv", "/b.mkv"] });
  assert.deepEqual(payloads[3], { provider: "baidu", accountId: main, paths: ["/a.mkv", "/b.mkv"] });
});

test("remove takes a checkbox confirm, because it only reaches the recycle bin", async (t) => {
  const h = await harness(t);
  const { main } = seedAccounts(h.db);
  const csrfToken = await h.token();

  const res = await h.post("/files/remove", {
    csrf: csrfToken, ...scope("baidu", main), paths: "/a.mkv, /b.mkv", confirm: "true",
  });
  assert.equal(res.status, 303);
  assert.deepEqual(h.registry.calls.at(-1).body, {
    credential: "cred-baidu", paths: ["/a.mkv", "/b.mkv"],
  });

  const mismatched = await h.post("/files/remove", {
    csrf: csrfToken, ...scope("baidu", main), paths: "/a.mkv, /b.mkv", confirm: "yes",
  });
  assert.equal(mismatched.status, 400);
});

test("share creation calls the adapter and never audits the password", async (t) => {
  const h = await harness(t);
  const { main } = seedAccounts(h.db);
  const csrfToken = await h.token();

  const res = await h.post("/files/share", {
    csrf: csrfToken, ...scope("baidu", main), paths: "/a.mkv",
    period_days: "3", password: "k3y9", confirm: "true",
  });
  assert.equal(res.status, 303);
  const call = h.registry.calls.at(-1);
  assert.equal(call.path, "/v1/own/share/create");
  assert.deepEqual(call.body, {
    credential: "cred-baidu", paths: ["/a.mkv"], period_days: 3, password: "k3y9",
  });

  const [row] = auditRows(h.db, "create_share");
  assert.equal(row.actor, "admin");
  const payload = JSON.parse(row.payload_json);
  assert.deepEqual(payload, { provider: "baidu", accountId: main, paths: ["/a.mkv"] });
  assert.ok(!row.payload_json.includes("k3y9"));
});

test("a share code Baidu would refuse is rejected here, where it can be fixed", async (t) => {
  // Measured: /share/set answers errno 2 for 2, 8 and non-alphanumeric codes —
  // four ASCII letters/digits is the only shape accepted.
  const h = await harness(t);
  const { main } = seedAccounts(h.db);
  const csrfToken = await h.token();
  for (const password of ["abc", "abcdefgh", "a-1_"]) {
    const res = await h.post("/files/share", {
      csrf: csrfToken, ...scope("baidu", main), paths: "/a.mkv", period_days: "7", password, confirm: "true",
    });
    assert.equal(res.status, 422, password);
    const html = await res.text();
    assert.match(html, /4 位字母或数字/);
    assert.ok(!h.registry.calls.some((call) => call.path === "/v1/own/share/create"), "the adapter is never asked");
  }
});

test("mutations require CSRF and the documented confirm values before the adapter", async (t) => {
  const h = await harness(t);
  const { main } = seedAccounts(h.db);
  const csrfToken = await h.token();
  h.registry.reset();

  const noCsrf = await h.post("/files/mkdir", { ...scope("baidu", main), name: "x" });
  assert.equal(noCsrf.status, 403);
  assert.equal(h.registry.calls.length, 0);

  const renameBad = await h.post("/files/rename", {
    csrf: csrfToken, ...scope("baidu", main), from: "/a", to: "/b", confirm: "yes",
  });
  assert.equal(renameBad.status, 400);
  assert.match(await renameBad.text(), /确认内容与目标不一致/);
  assert.equal(h.registry.calls.length, 0);

  const removeBad = await h.post("/files/remove", {
    csrf: csrfToken, ...scope("baidu", main), paths: "/a", confirm: "yes",
  });
  assert.equal(removeBad.status, 400);
  assert.equal(h.registry.calls.length, 0);

  const uploadBad = await h.upload({
    csrf: csrfToken, ...scope("baidu", main), target_dir: "/dst", confirm: "no",
  });
  assert.equal(uploadBad.status, 400);
  assert.equal(h.registry.calls.length, 0);
  assert.equal(tempFiles(h.uploadDir).length, 0);
});

test("remote path validation rejects traversal, backslashes and relative targets", async (t) => {
  const h = await harness(t);
  const { main } = seedAccounts(h.db);
  const csrfToken = await h.token();
  h.registry.reset();

  for (const [path, fields] of [
    ["/files/remove", { paths: "/a/../b", confirm: "true" }],
    ["/files/rename", { from: "/a\\b", to: "/b", confirm: "true" }],
    ["/files/copy", { from: "/a", to: "relative", confirm: "true" }],
    ["/files/share", { paths: "/a/../../etc", period_days: "7", confirm: "true" }],
  ]) {
    const res = await h.post(path, { csrf: csrfToken, ...scope("baidu", main), ...fields });
    assert.equal(res.status, 422, path);
  }

  const upload = await h.upload({
    csrf: csrfToken, ...scope("baidu", main), target_dir: "dst", confirm: "true",
  });
  assert.equal(upload.status, 422);
  assert.equal(h.registry.calls.length, 0, "invalid paths never reach the adapter");
  assert.equal(tempFiles(h.uploadDir).length, 0, "the rejected upload leaves no temp file");

  const escaped = await h.post("/files/remove", {
    csrf: csrfToken, ...scope("baidu", main), paths: "/a/../b", confirm: "true",
  });
  const escapedHtml = await escaped.text();
  assert.match(escapedHtml, /不能包含|不允许/);
  assert.match(escapedHtml, /value="\/a\/\.\.\/b"/, "the rejected paths stay in the form");

  const rename = await h.post("/files/rename", {
    csrf: csrfToken, ...scope("baidu", main), from: "/a\\b", to: "/b", confirm: "true",
  });
  const renameHtml = await rename.text();
  assert.match(renameHtml, /value="\/a\\b"/, "the rejected source path stays in the form");
});

test("errno 115 says the account may not create shares, not that we broke", async (t) => {
  // Measured 2026-11-01: this account answers 115 for a plain file, a music folder
  // and a permanent share, so the copy must point at the account instead of
  // reading like an adapter bug.
  const h = await harness(t, {
    registry: fakeRegistry({
      fail: {
        "/v1/own/share/create": {
          code: "UPSTREAM_ERROR",
          message: "网盘接口返回异常（error_code: 115，账号异常，禁止分享）",
          status: 502,
        },
      },
    }),
  });
  const { main } = seedAccounts(h.db);
  const csrfToken = await h.token();
  const res = await h.post("/files/share", {
    csrf: csrfToken, ...scope("baidu", main), paths: "/a.mkv", period_days: "7", password: "", confirm: "true",
  });
  assert.equal(res.status, 502);
  const html = await res.text();
  assert.match(html, /errno 115/);
  assert.match(html, /无提取码/, "the measured cause, not a guess about the account");
  assert.match(html, /pan\.baidu\.com/, "it tells the operator where to look when it is really risk control");
  assert.doesNotMatch(html, /网盘适配器返回了异常/, "a known account restriction is not reported as our bug");
});

test("adapter failures render authored copy and keep the submitted input", async (t) => {
  const h = await harness(t, {
    registry: fakeRegistry({ fail: { "/v1/own/remove": { code: "UPSTREAM_ERROR", message: "boom-secret", status: 502 } } }),
  });
  const { main } = seedAccounts(h.db);
  const csrfToken = await h.token();

  const res = await h.post("/files/remove", {
    csrf: csrfToken, ...scope("baidu", main), paths: "/a.mkv", confirm: "true",
  });
  assert.equal(res.status, 502);
  const html = await res.text();
  // The copy names where the failure came from, so nobody hunts in the UI.
  assert.match(html, /网盘适配器返回了异常/);
  assert.ok(!html.includes("boom-secret"), "raw adapter text never reaches the page");
  assert.match(html, /value="\/a\.mkv"/);
  assert.equal(auditRows(h.db).length, 0, "a failed mutation writes no audit");
});

test("shares page lists links and cancels a share with an exact confirm", async (t) => {
  const h = await harness(t, {
    registry: fakeRegistry({
      shares: [{
        share_id: "sh-1",
        share_url: "https://pan.example/s/1?pwd=abcd&x=<b>",
        password: "abcd",
        title: "Lean in",
        path: "/Iread/Lean in",
        created_at: 1_700_000_000_000,
        period_days: 7,
      }],
    }),
  });
  const { main } = seedAccounts(h.db);
  const csrfToken = await h.token();

  const page = await h.get(`/shares?provider=baidu&account=${main}`);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /https:\/\/pan\.example\/s\/1\?pwd=abcd&amp;x=&lt;b&gt;/);
  assert.ok(!html.includes("<b>"), "the share url is escaped");
  assert.match(html, /abcd/);
  assert.match(html, /7 天/);
  // 7 days is the interface fact; the date is that lifetime on top of the share's
  // own creation time, and the drawer says so instead of printing a bare number.
  assert.match(html, /预计 2023-11-2\d \d{2}:\d{2} 到期/);
  assert.match(html, /确认分享|取消分享/);
  // The id must be visible: the cancel form's confirm field asks for it.
  assert.match(html, /data-label="名称"/);
  assert.match(html, /Lean in/, "the shared entry name is shown");
  assert.match(html, /data-reveal/, "the extract code is behind a reveal button");
  assert.match(html, /data-label="标识"/);
  assert.match(html, /<code>sh-1<\/code>/);

  h.registry.reset();
  const refused = await h.post("/shares/cancel", {
    csrf: csrfToken, ...scope("baidu", main), share_id: "sh-1", confirm: "sh-2",
  });
  assert.equal(refused.status, 400);
  assert.ok(
    !h.registry.calls.some((entry) => entry.path === "/v1/own/share/cancel"),
    "a rejected confirm never reaches the mutation",
  );
  assert.match(await refused.text(), /<code>sh-1<\/code>/, "the rejected page keeps the share list");

  const canceled = await h.post("/shares/cancel", {
    csrf: csrfToken, ...scope("baidu", main), share_id: "sh-1", confirm: "sh-1",
  });
  assert.equal(canceled.status, 303);
  const call = h.registry.calls.at(-1);
  assert.equal(call.path, "/v1/own/share/cancel");
  assert.deepEqual(call.body, { credential: "cred-baidu", share_ids: ["sh-1"] });
  assert.equal(auditRows(h.db, "cancel_share")[0].actor, "admin");
});

test("shares page shows a disabled notice when the provider cannot share", async (t) => {
  const h = await harness(t, { registry: fakeRegistry({ deny: { quark: ["own.share"] } }) });
  const { backup } = seedAccounts(h.db);
  h.registry.reset();

  const page = await h.get(`/shares?provider=quark&account=${backup}`);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /夸克网盘不支持创建分享/);
  assert.match(html, /aria-disabled="true"/);
  assert.equal(h.registry.calls.length, 0, "the share list is never requested");
});

test("recycle page lists, restores and purges with an exact confirm", async (t) => {
  const h = await harness(t, {
    registry: fakeRegistry({
      recycle: [{ name: "old.mkv", path: "/old.mkv", remote_key: "k1", is_dir: false }],
    }),
  });
  const { main } = seedAccounts(h.db);
  const csrfToken = await h.token();

  const page = await h.get(`/recycle?provider=baidu&account=${main}`);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /old\.mkv/);
  assert.match(html, /k1/);

  h.registry.reset();
  const badConfirm = await h.post("/recycle/purge", {
    csrf: csrfToken, ...scope("baidu", main), remote_key: "k1", confirm: "k2",
  });
  assert.equal(badConfirm.status, 400);
  assert.match(await badConfirm.text(), /old\.mkv/, "the rejected page keeps the recycle list");
  assert.ok(!h.registry.calls.some((entry) => entry.path === "/v1/own/recycle/delete"));

  const badKey = await h.post("/recycle/restore", {
    csrf: csrfToken, ...scope("baidu", main), remote_key: "k\u0001", confirm: "k\u0001",
  });
  assert.equal(badKey.status, 422);
  h.registry.reset();

  const restore = await h.post("/recycle/restore", {
    csrf: csrfToken, ...scope("baidu", main), remote_key: "k1", confirm: "k1",
  });
  assert.equal(restore.status, 303);
  assert.deepEqual(h.registry.calls.at(-1).body, { credential: "cred-baidu", fs_ids: ["k1"] });

  const purge = await h.post("/recycle/purge", {
    csrf: csrfToken, ...scope("baidu", main), remote_key: "k1", confirm: "k1",
  });
  assert.equal(purge.status, 303);
  const call = h.registry.calls.at(-1);
  assert.equal(call.path, "/v1/own/recycle/delete");
  assert.deepEqual(call.body, { credential: "cred-baidu", fs_ids: ["k1"] });

  const actions = auditRows(h.db).map((row) => row.action);
  assert.deepEqual(actions, ["restore_recycle", "purge_recycle"]);
});

test("a delete blocked by Baidu's security check surfaces the verify link", async (t) => {
  const verifyUrl = "https://pan.baidu.com/disk/appeal?saferand=rhy1&safesign=ab12&safetpl=filemanager&feature=postMsg&from=web";
  const h = await harness(t, {
    registry: fakeRegistry({
      fail: {
        "/v1/own/remove": {
          code: "SECURITY_VERIFICATION",
          message: "该操作需要百度人工安全校验（短信验证码）",
          status: 409,
          detail: { verify_url: verifyUrl },
        },
      },
    }),
  });
  const { main } = seedAccounts(h.db);
  const csrfToken = await h.token();

  const res = await h.post("/files/remove", {
    csrf: csrfToken, ...scope("baidu", main), paths: "/Show/e01.mkv", confirm: "true",
  });
  assert.equal(res.status, 409);
  const html = await res.text();
  assert.match(html, /人工安全校验/);
  // The href is HTML-escaped, so '&' arrives as '&amp;'.
  assert.match(html, /href="https:\/\/pan\.baidu\.com\/disk\/appeal\?saferand=rhy1&amp;safesign=ab12&amp;safetpl=filemanager/);
  assert.match(html, /rel="noreferrer noopener"/);
  // A blocked delete writes no audit row and leaves no half state.
  assert.equal(auditRows(h.db).length, 0);
});

test("download to NAS queues a row, audits it and never calls the adapter", async (t) => {
  const h = await harness(t);
  const { main } = seedAccounts(h.db);
  const csrfToken = await h.token();
  const scopeRow = scope("baidu", main, "/Show");
  const callsBefore = h.registry.calls.length;

  const res = await h.post("/files/download", {
    csrf: csrfToken, ...scopeRow, paths: "/Show/e01.mkv, /Show/e02.mkv",
    confirm: "true",
  });
  assert.equal(res.status, 303);
  assert.match(res.headers.get("location"), /done=download/);
  assert.equal(h.registry.calls.length, callsBefore, "the queue row is enough; the worker calls the adapter");

  const rows = h.db.prepare("SELECT * FROM downloads ORDER BY id").all();
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((row) => row.remote_path), ["/Show/e01.mkv", "/Show/e02.mkv"]);
  for (const row of rows) {
    assert.equal(row.state, "queued");
    assert.equal(row.item_id, null, "a manual download has no subscription item");
    assert.equal(row.account_id, main);
    assert.equal(row.provider, "baidu");
  }

  const [audit] = auditRows(h.db, "enqueue_download");
  assert.equal(audit.actor, "admin");
  const payload = JSON.parse(audit.payload_json);
  assert.equal(payload.provider, "baidu");
  assert.equal(payload.accountId, main);
  assert.deepEqual(payload.paths, ["/Show/e01.mkv", "/Show/e02.mkv"]);
  assert.deepEqual(payload.downloadIds, rows.map((row) => row.id));

  // Asking again while the rows are still queued reuses them instead of
  // queueing a second copy to the same destination.
  const again = await h.post("/files/download", {
    csrf: csrfToken, ...scopeRow, paths: "/Show/e01.mkv", confirm: "true",
  });
  assert.equal(again.status, 303);
  assert.equal(h.db.prepare("SELECT COUNT(*) AS n FROM downloads").get().n, 2);
  assert.deepEqual(JSON.parse(auditRows(h.db, "enqueue_download").at(-1).payload_json).downloadIds, [rows[0].id]);
});

test("download requires the confirm checkbox and a declared capability", async (t) => {
  const h = await harness(t, { registry: fakeRegistry({ deny: { baidu: ["own.download"] } }) });
  const { main } = seedAccounts(h.db);
  const csrfToken = await h.token();
  const scopeRow = scope("baidu", main, "/Show");

  const mismatch = await h.post("/files/download", {
    csrf: csrfToken, ...scopeRow, paths: "/Show/e01.mkv", confirm: "yes",
  });
  assert.equal(mismatch.status, 400);
  assert.equal(h.db.prepare("SELECT COUNT(*) AS n FROM downloads").get().n, 0);
  assert.equal(auditRows(h.db).length, 0);

  // A provider that does not declare own.download shows the reason instead of
  // writing a row (the denied registry above).
  const gated = await h.post("/files/download", {
    csrf: csrfToken, ...scopeRow, paths: "/Show/e01.mkv", confirm: "true",
  });
  assert.equal(gated.status, 403);
  assert.match(await gated.text(), /下载到本地/);
  assert.equal(h.db.prepare("SELECT COUNT(*) AS n FROM downloads").get().n, 0);
});

test("quark recycle is a 403 explanation and never touches the adapter", async (t) => {
  const h = await harness(t);
  const { backup } = seedAccounts(h.db);
  h.registry.reset();

  const page = await h.get(`/recycle?provider=quark&account=${backup}`);
  assert.equal(page.status, 403);
  assert.match(page.headers.get("content-type"), /text\/html/);
  const html = await page.text();
  assert.match(html, /夸克网盘没有回收站接口，删除不可恢复/);
  assert.match(html, /返回文件/);
  assert.equal(h.registry.calls.length, 0);
});

test("upload streams a file, returns 202 and polls to done with one completion audit", async (t) => {
  const h = await harness(t);
  const { main, backup } = seedAccounts(h.db);
  const csrfToken = await h.token();

  const res = await h.upload(
    { csrf: csrfToken, ...scope("baidu", main), target_dir: "/dst", confirm: "true" },
    { filename: "../../x.mkv", content: "hello" },
  );
  assert.equal(res.status, 202);
  const html = await res.text();
  const handle = html.match(/up-\d+/)?.[0];
  assert.ok(handle, "the progress page carries the handle");
  assert.match(html, /data-upload-poll/);
  assert.match(html, new RegExp(`/api/v1/uploads\\?provider=baidu&amp;account=${main}&amp;handle=${handle}`));
  assert.match(html, /刷新状态/);

  const call = h.registry.calls.find((entry) => entry.path === "/v1/own/upload");
  const temps = tempFiles(h.uploadDir);
  assert.equal(temps.length, 1);
  // The adapter reads the file the core actually created, not a guessed name.
  assert.equal(call.body.local_path, `/uploads/${temps[0]}`);
  assert.equal(basename(call.body.local_path), basename(join(h.uploadDir, temps[0])));
  assert.equal(call.body.target_path, "/dst/x.mkv", "the remote name stays the sanitized original");
  assert.deepEqual(Object.keys(call.body).sort(), ["credential", "local_path", "target_path"]);
  assert.match(temps[0], /x\.mkv$/);

  const accepted = auditRows(h.db, "upload");
  assert.equal(accepted.length, 1, "acceptance is audited without any poll");
  assert.equal(accepted[0].result, "accepted");
  assert.deepEqual(JSON.parse(accepted[0].payload_json), {
    provider: "baidu", accountId: main, targetPath: "/dst/x.mkv",
  });
  assert.equal(auditRows(h.db, "upload_complete").length, 0);

  // A handle belongs to the account that accepted it.
  const noAccount = await h.get(`/api/v1/uploads?provider=baidu&handle=${handle}`);
  assert.equal(noAccount.status, 404);
  const wrongAccount = await h.get(`/api/v1/uploads?provider=baidu&account=${backup}&handle=${handle}`);
  assert.equal(wrongAccount.status, 404);
  assert.equal(tempFiles(h.uploadDir).length, 1, "a rejected poll does not finalise");

  const pollUrl = `/api/v1/uploads?provider=baidu&account=${main}&handle=${handle}`;
  const running = await h.get(pollUrl);
  assert.equal(running.status, 200);
  const progress = await running.json();
  assert.equal(progress.state, "running");
  assert.equal(progress.bytes_done, 12);
  assert.equal(progress.bytes_total, 24);
  assert.ok(!("tempPath" in progress) && !("local_path" in progress), "the temp path stays private");
  assert.equal(auditRows(h.db, "upload_complete").length, 0);

  const done = await h.get(pollUrl);
  assert.deepEqual(await done.json(), { state: "done", bytes_done: 0, bytes_total: 0 });
  assert.equal(tempFiles(h.uploadDir).length, 0, "the temp file is removed on done");

  assert.equal(auditRows(h.db, "upload").length, 1, "the acceptance row is not duplicated");
  const complete = auditRows(h.db, "upload_complete");
  assert.equal(complete.length, 1);
  assert.equal(complete[0].actor, "admin");
  assert.equal(complete[0].result, "ok");
  assert.deepEqual(JSON.parse(complete[0].payload_json), {
    provider: "baidu", accountId: main, targetPath: "/dst/x.mkv", size: 5,
  });

  const again = await h.get(pollUrl);
  assert.equal((await again.json()).state, "done");
  assert.equal(auditRows(h.db, "upload").length, 1, "a repeated poll never duplicates the audit");
  assert.equal(auditRows(h.db, "upload_complete").length, 1);

  const unknown = await h.get(`/api/v1/uploads?provider=baidu&account=${main}&handle=nope`);
  assert.equal(unknown.status, 404);
  assert.deepEqual(await unknown.json(), { error: "NOT_FOUND" });
});

test("an unsafe adapter handle is refused and the temp file removed", async (t) => {
  const h = await harness(t, { registry: fakeRegistry({ uploadHandle: ".." }) });
  const { main } = seedAccounts(h.db);
  const csrfToken = await h.token();

  const res = await h.upload({
    csrf: csrfToken, ...scope("baidu", main), target_dir: "/dst", confirm: "true",
  });
  assert.equal(res.status, 502);
  assert.equal(tempFiles(h.uploadDir).length, 0);
  assert.equal(auditRows(h.db, "upload").length, 0, "a refused hand-off is not audited");
});

test("a failed upload deletes the temp file and reports authored copy", async (t) => {
  const h = await harness(t, { registry: fakeRegistry({ uploadStates: ["running", "failed"] }) });
  const { main } = seedAccounts(h.db);
  const csrfToken = await h.token();

  const res = await h.upload({
    csrf: csrfToken, ...scope("baidu", main), target_dir: "/dst", confirm: "true",
  });
  const handle = (await res.text()).match(/up-\d+/)?.[0];
  assert.equal(tempFiles(h.uploadDir).length, 1);
  assert.equal(auditRows(h.db, "upload").length, 1, "acceptance is audited before any poll");

  const pollUrl = `/api/v1/uploads?provider=baidu&account=${main}&handle=${handle}`;
  await h.get(pollUrl);
  const failed = await h.get(pollUrl);
  const body = await failed.json();
  assert.equal(body.state, "failed");
  assert.match(body.error, /上传失败|网盘/);
  assert.ok(!body.error.includes("raw failure"), "the adapter error text is replaced");
  assert.equal(tempFiles(h.uploadDir).length, 0);
  assert.equal(auditRows(h.db, "upload").length, 1, "failure adds no second acceptance row");

  const complete = auditRows(h.db, "upload_complete");
  assert.equal(complete.length, 1, "exactly one completion row");
  assert.equal(complete[0].result, "failed");
  assert.equal(JSON.parse(complete[0].payload_json).size, 5);

  await h.get(pollUrl);
  assert.equal(auditRows(h.db, "upload_complete").length, 1, "repeated polls do not duplicate");
});

test("a transient upload-status error keeps the entry and the temp file", async (t) => {
  const h = await harness(t, {
    registry: fakeRegistry({
      uploadPollFailure: (attempt) => (attempt < 2
        ? { code: "ADAPTER_UNAVAILABLE", message: "timeout", status: 503 }
        : null),
      uploadStates: ["done"],
    }),
  });
  const { main } = seedAccounts(h.db);
  const csrfToken = await h.token();

  const res = await h.upload({
    csrf: csrfToken, ...scope("baidu", main), target_dir: "/dst", confirm: "true",
  });
  const handle = (await res.text()).match(/up-\d+/)?.[0];
  const pollUrl = `/api/v1/uploads?provider=baidu&account=${main}&handle=${handle}`;
  assert.equal(tempFiles(h.uploadDir).length, 1);

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const failed = await h.get(pollUrl);
    assert.equal(failed.status, 503);
    const body = await failed.json();
    assert.equal(body.message, "状态查询失败，正在重试");
    assert.equal(tempFiles(h.uploadDir).length, 1, "a transient failure never deletes the temp file");
    assert.equal(auditRows(h.db, "upload_complete").length, 0, "nothing is finalized yet");
  }

  const done = await h.get(pollUrl);
  assert.equal(done.status, 200);
  assert.equal((await done.json()).state, "done");
  assert.equal(tempFiles(h.uploadDir).length, 0, "the retry reaches the real terminal state");
  const complete = auditRows(h.db, "upload_complete");
  assert.equal(complete.length, 1);
  assert.equal(complete[0].result, "ok");
});

test("persistent upload-status errors finalize once after the failure cap", async (t) => {
  const h = await harness(t, {
    registry: fakeRegistry({
      uploadPollFailure: () => ({ code: "UPSTREAM_ERROR", message: "boom", status: 502 }),
    }),
  });
  const { main } = seedAccounts(h.db);
  const csrfToken = await h.token();

  const res = await h.upload({
    csrf: csrfToken, ...scope("baidu", main), target_dir: "/dst", confirm: "true",
  });
  const handle = (await res.text()).match(/up-\d+/)?.[0];
  const pollUrl = `/api/v1/uploads?provider=baidu&account=${main}&handle=${handle}`;

  for (let attempt = 1; attempt < 10; attempt += 1) {
    const retrying = await h.get(pollUrl);
    assert.equal(retrying.status, 503, `poll ${attempt} keeps retrying`);
    assert.equal(tempFiles(h.uploadDir).length, 1);
  }
  assert.equal(auditRows(h.db, "upload_complete").length, 0);

  const capped = await h.get(pollUrl);
  assert.equal(capped.status, 200, "the cap is a final answer, not another retry");
  const body = await capped.json();
  assert.equal(body.state, "failed");
  assert.match(body.error, /连续失败/);
  assert.equal(tempFiles(h.uploadDir).length, 0, "the temp file is removed at the cap");
  const complete = auditRows(h.db, "upload_complete");
  assert.equal(complete.length, 1, "exactly one completion row");
  assert.equal(complete[0].result, "failed");

  // A repeated poll after the cap never deletes or audits a second time.
  const again = await h.get(pollUrl);
  assert.equal((await again.json()).state, "failed");
  assert.equal(auditRows(h.db, "upload_complete").length, 1);
});

test("a 404 status query finalizes the upload immediately", async (t) => {
  const h = await harness(t, {
    registry: fakeRegistry({
      uploadPollFailure: () => ({ code: "NOT_FOUND", message: "handle gone", status: 404 }),
    }),
  });
  const { main } = seedAccounts(h.db);
  const csrfToken = await h.token();

  const res = await h.upload({
    csrf: csrfToken, ...scope("baidu", main), target_dir: "/dst", confirm: "true",
  });
  const handle = (await res.text()).match(/up-\d+/)?.[0];
  const pollUrl = `/api/v1/uploads?provider=baidu&account=${main}&handle=${handle}`;

  const gone = await h.get(pollUrl);
  assert.equal(gone.status, 200);
  assert.equal((await gone.json()).state, "failed");
  assert.equal(tempFiles(h.uploadDir).length, 0);
  assert.equal(auditRows(h.db, "upload_complete")[0].result, "failed");
});

test("an oversized upload is rejected with 413 and leaves no temp file", async (t) => {
  const h = await harness(t, { uploadMaxBytes: 2048 });
  const { main } = seedAccounts(h.db);
  const csrfToken = await h.token();

  const res = await h.upload(
    { csrf: csrfToken, ...scope("baidu", main), target_dir: "/dst", confirm: "true" },
    { content: "x".repeat(8192) },
  );
  assert.equal(res.status, 413);
  assert.match(await res.text(), /超过大小限制/);
  assert.equal(tempFiles(h.uploadDir).length, 0);
  assert.ok(!h.registry.calls.some((entry) => entry.path === "/v1/own/upload"));
});

test("upload without CSRF is refused and cleans up its temp file", async (t) => {
  const h = await harness(t);
  const { main } = seedAccounts(h.db);

  const res = await h.upload({
    ...scope("baidu", main), target_dir: "/dst", confirm: "true",
  });
  assert.equal(res.status, 403);
  assert.equal(tempFiles(h.uploadDir).length, 0);
  assert.ok(!h.registry.calls.some((entry) => entry.path === "/v1/own/upload"));

  // A header token, when present, is validated before the body is parsed: a
  // valid field token cannot rescue an invalid header.
  const csrfToken = await h.token();
  const badHeader = await h.upload(
    { csrf: csrfToken, ...scope("baidu", main), target_dir: "/dst", confirm: "true" },
    { headers: { "x-csrf-token": "not-the-token" } },
  );
  assert.equal(badHeader.status, 403);
  assert.equal(tempFiles(h.uploadDir).length, 0);
  assert.ok(!h.registry.calls.some((entry) => entry.path === "/v1/own/upload"));
});

test("files page without accounts shows an actionable empty state", async (t) => {
  const h = await harness(t);
  providersRepo.upsert(h.db, {
    provider: "baidu", displayName: "百度网盘", manifest: { capabilities: ALL_CAPABILITIES }, status: "ok",
  });

  const page = await h.get("/files");
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /还没有账号/);
  assert.match(html, /href="\/accounts"/);
});

test("native shares API returns the provider share list", async (t) => {
  const shares = [{
    share_url: "https://pan.baidu.com/s/abc", share_id: "abc", title: "TV",
    password: "1234", expired: 3600, created_at: 1_700_000_000_000,
  }];
  const h = await harness(t, { registry: fakeRegistry({ shares }) });
  const { main } = seedAccounts(h.db);

  const res = await h.get(`/api/v1/shares?provider=baidu&account=${main}`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { shares });

  const missing = await h.get("/api/v1/shares?provider=baidu");
  assert.equal(missing.status, 400);
});
