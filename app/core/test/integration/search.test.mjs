import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../../src/db/index.mjs";
import * as settings from "../../src/db/repositories/settings.mjs";
import * as providersRepo from "../../src/db/repositories/providers.mjs";
import * as accountsRepo from "../../src/db/repositories/accounts.mjs";
import * as subsRepo from "../../src/db/repositories/subscriptions.mjs";
import * as itemsRepo from "../../src/db/repositories/items.mjs";
import * as driveIndex from "../../src/db/repositories/drive-index.mjs";
import { hashPassword } from "../../src/auth/crypto.mjs";
import { createServer } from "../../src/web/server.mjs";
import { createSearchRoutes } from "../../src/web/routes/search.mjs";
import { createAccountRoutes } from "../../src/web/routes/accounts.mjs";
import { dashboardData } from "../../src/web/views/dashboard.mjs";
import { listenFetchable } from "../helpers/listen.mjs";

const PASSWORD = "pw";
const config = { appSecret: "x".repeat(40), sessionTtlMs: 3600_000, port: 0 };

function htmlToken(html) {
  return html.match(/name="csrf" value="([^"]+)"/)?.[1];
}

function searchEntries(byKeyword) {
  const asked = [];
  return {
    asked,
    registry: {
      can: () => true,
      list: () => [],
      get: (provider) => ({
        provider,
        async call(method, path, body) {
          if (path !== "/v1/own/search") throw new Error(`unexpected adapter call ${path}`);
          asked.push(body.keyword);
          const answer = byKeyword[body.keyword] ?? { entries: [], total: 0 };
          return typeof answer === "function" ? answer() : answer;
        },
      }),
    },
  };
}

async function harness(t, byKeyword) {
  const dir = mkdtempSync(join(tmpdir(), "ps-search-"));
  const opened = openDb({ path: join(dir, "hub.db") });
  settings.set(opened.db, "admin_password", hashPassword(PASSWORD));
  providersRepo.upsert(opened.db, {
    provider: "baidu",
    displayName: "百度网盘",
    manifest: { provider: "baidu", capabilities: ["own.search", "own.list"] },
    status: "ok",
    lastSeenAt: 1_700_000_000_000,
  });
  const accountId = accountsRepo.create(opened.db, { provider: "baidu", name: "main", credentialEnc: "enc" });
  const subId = subsRepo.create(opened.db, {
    sourceProvider: "baidu", sourceAccountId: accountId, targetProvider: "baidu", targetAccountId: accountId,
    name: "sampleShow", shareUrl: "u", pwdEnc: null, targetDir: "/我的转存/示例资料库",
    sourceSaveDir: "", transferMode: "native", cron: null,
  });

  const { asked, registry } = searchEntries(byKeyword);
  const routes = [
    ...createAccountRoutes({ config }),
    ...createSearchRoutes({ db: opened.db, registry, decryptCredential: (enc) => `decrypted:${enc}` }),
  ];
  const app = createServer({
    config,
    db: opened.db,
    services: { routes, registry, dashboard: dashboardData, decryptCredential: (enc) => `decrypted:${enc}` },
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
  assert.equal(login.status, 302);
  const cookie = login.headers.get("set-cookie").split(";")[0];

  let csrf = null;
  async function token() {
    if (csrf) return csrf;
    const page = await fetch(`${base}/search`, { headers: { cookie } });
    csrf = htmlToken(await page.text());
    assert.ok(csrf);
    return csrf;
  }
  const get = (path) => fetch(`${base}${path}`, { headers: { cookie }, redirect: "manual" });
  const post = (path, fields) => fetch(`${base}${path}`, {
    method: "POST",
    redirect: "manual",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields),
  });

  return { db: opened.db, accountId, subId, asked, registry, token, get, post };
}

test("the search page says what a search can and cannot answer", async (t) => {
  const h = await harness(t, {});
  const page = await h.get("/search");
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /搜索网盘/);
  assert.match(html, /按关键词查到的并集，不是全盘索引/, "coverage is stated on the page, not implied");
  assert.match(html, /不能翻页/);
  assert.match(html, /name="q"/);
  assert.match(html, /href="\/search\?tab=index/, "the index tab exists");
});

test("a query lists hits and marks which ones we already recorded", async (t) => {
  const h = await harness(t, {
    sample: {
      entries: [
        { path: "/我的转存/示例资料库/kept.pdf", name: "kept.pdf", size: 10, md5: "aaa", mtime: 1_600_000_000_000 },
        { path: "/别人放的/stranger.pdf", name: "stranger.pdf", size: 20, md5: "bbb", mtime: 1_600_000_000_000 },
      ],
      total: 2,
    },
  });
  const row = itemsRepo.upsert(h.db, h.subId, {
    remoteKey: "r1", path: "/share/kept.pdf", name: "kept.pdf", size: 10, md5: "aaa", isDir: false,
  });
  itemsRepo.updateSave(h.db, row.id, { status: "saved", savedPath: "/我的转存/示例资料库/kept.pdf" });

  const page = await h.get("/search?q=sample");
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.deepEqual(h.asked, ["sample"], "the keyword reaches the adapter once");
  assert.match(html, /kept\.pdf/);
  assert.match(html, /stranger\.pdf/);
  assert.match(html, /我们记录过/, "an md5 match is called out");
  assert.match(html, /仅搜索发现/, "a hit we never saved is called out");
  assert.match(html, /「sample」查到 2 条/, "the window size is stated");
  assert.match(html, /服务端报告共 2 条/);

  // The window is persisted, with the keyword that surfaced it.
  const index = driveIndex.listIndex(h.db, { provider: "baidu", accountId: h.accountId });
  assert.equal(index.total, 2);
  assert.ok(index.rows.every((r) => r.keyword === "sample"));
  const [query] = driveIndex.recentQueries(h.db, { provider: "baidu", accountId: h.accountId });
  assert.equal(query.keyword, "sample");
  assert.equal(query.truncated, 0);
});

test("只看未记录 hides what we already have; a full window is flagged", async (t) => {
  const hits = [];
  for (let i = 0; i < 500; i += 1) {
    hits.push({ path: `/别人放的/f${i}.pdf`, name: `f${i}.pdf`, size: i + 1, md5: `h${i}`, mtime: 1_600_000_000_000 });
  }
  const h = await harness(t, { pdf: { entries: hits, total: 500 } });
  const page = await h.get("/search?q=pdf&only=unrecorded");
  const html = await page.text();
  assert.match(html, /窗口被打满/, "a filled window is not presented as a complete answer");
  assert.match(html, /这个结果不完整/);
  assert.equal(driveIndex.stats(h.db, { provider: "baidu", accountId: h.accountId }).truncated, 1);
});

test("a sweep runs the keywords we already know and records who asked", async (t) => {
  const h = await harness(t, {
    sampleShow: { entries: [{ path: "/我的转存/sampleShow/a.pdf", name: "a.pdf", size: 1, md5: "aa" }], total: 1 },
    "示例资料库": { entries: [], total: 0 },
  });
  const csrf = await h.token();
  const res = await h.post("/search/sweep", { csrf, provider: "baidu", account: String(h.accountId) });
  assert.equal(res.status, 302);
  assert.match(res.headers.get("location"), /tab=index/);
  assert.match(res.headers.get("location"), /done=search\.sweep/);
  assert.deepEqual(h.asked, ["sampleShow", "示例资料库"], "the plan comes from subscription names and target folders");

  const index = driveIndex.listIndex(h.db, { provider: "baidu", accountId: h.accountId });
  assert.equal(index.total, 1);
  assert.equal(index.rows[0].keyword, "sampleShow");
  const queries = driveIndex.recentQueries(h.db, { provider: "baidu", accountId: h.accountId, limit: 10 });
  assert.ok(queries.every((row) => row.source === "sweep"));
  const audit = h.db.prepare("SELECT action, result FROM audit_log ORDER BY id DESC LIMIT 1").get();
  assert.equal(audit.action, "drive_index.sweep");
});

test("a sweep without a valid csrf token is refused", async (t) => {
  const h = await harness(t, {});
  const res = await h.post("/search/sweep", { csrf: "wrong", provider: "baidu", account: String(h.accountId) });
  assert.equal(res.status, 403);
  assert.equal(h.asked.length, 0, "nothing was asked of the provider");
});
