import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { openDb } from "../../src/db/index.mjs";
import * as settings from "../../src/db/repositories/settings.mjs";
import * as providersRepo from "../../src/db/repositories/providers.mjs";
import * as accountsRepo from "../../src/db/repositories/accounts.mjs";
import * as subsRepo from "../../src/db/repositories/subscriptions.mjs";
import * as itemsRepo from "../../src/db/repositories/items.mjs";
import * as runsRepo from "../../src/db/repositories/runs.mjs";
import * as tokensRepo from "../../src/db/repositories/tokens.mjs";
import { hashPassword } from "../../src/auth/crypto.mjs";
import { createServer } from "../../src/web/server.mjs";
import { createAccountRoutes } from "../../src/web/routes/accounts.mjs";
import { createSubscriptionRoutes } from "../../src/web/routes/subscriptions.mjs";
import { createDownloadRoutes } from "../../src/web/routes/downloads.mjs";
import { createRelayRoutes } from "../../src/web/routes/relays.mjs";
import { createRunRoutes } from "../../src/web/routes/runs.mjs";
import { createTokenRoutes } from "../../src/web/routes/tokens.mjs";
import { createProviderRoutes } from "../../src/web/routes/providers.mjs";
import { createAuditRoutes } from "../../src/web/routes/audit.mjs";
import * as auditRepo from "../../src/db/repositories/audit.mjs";
import { downloadsPage } from "../../src/web/views/downloads.mjs";
import { formatBytes, formatDateTime } from "../../src/web/views/ui.mjs";
import { relaysPage } from "../../src/web/views/relays.mjs";
import { listenFetchable } from "../helpers/listen.mjs";

// The redesign is a set of guarantees that are easy to lose silently: the shell
// renders server-side, row details ship as <template> drawers, actions live in
// a row menu, destructive forms carry a confirm gate, and the CSP-friendly
// markup never emits an inline style attribute. Each has a test here.

const PASSWORD = "pw";
const here = dirname(fileURLToPath(import.meta.url));
const assets = join(here, "../../src/web/assets");

function fakeRegistry() {
  return {
    can: () => true,
    // The QR handshake lives in the adapter; the stub answers the two calls the
    // account routes make so the re-login path can be driven end to end.
    get: () => ({
      call: async (method, path) => {
        if (path === "/v1/account/qr/start") {
          return { token: "a".repeat(32), image: "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", expires_in: 180 };
        }
        if (path === "/v1/account/qr/poll") {
          return { status: "confirmed", credential: "rotated-credential", display_name: "baidu" };
        }
        return { ok: true, entries: [], total: 0, shares: [] };
      },
    }),
    list: () => [],
  };
}

async function harness(t) {
  const dir = mkdtempSync(join(tmpdir(), "ui-redesign-"));
  mkdirSync(join(dir, "tmp"), { recursive: true });
  const opened = openDb({ path: join(dir, "hub.db") });
  settings.set(opened.db, "admin_password", hashPassword(PASSWORD));

  const config = { appSecret: "x".repeat(40), sessionTtlMs: 3600_000, port: 0 };
  const registry = fakeRegistry();
  const db = opened.db;

  providersRepo.upsert(db, {
    provider: "baidu",
    displayName: "百度网盘",
    manifest: { capabilities: ["own.list", "own.share", "own.recycle", "own.upload", "account.qr"] },
    status: "ok",
    lastSeenAt: 1_700_000_000_000,
  });
  const main = accountsRepo.create(db, {
    provider: "baidu", name: "main", credentialEnc: "enc",
    quotaTotal: 2_000_000_000_000, quotaUsed: 500_000_000_000,
  });
  const subId = subsRepo.create(db, {
    sourceProvider: "baidu",
    sourceAccountId: main,
    targetProvider: "baidu",
    targetAccountId: main,
    name: "示例纪录片",
    shareUrl: "https://pan.baidu.com/s/abc",
    targetDir: "/TV",
    transferMode: "native",
    cron: "0 3 * * *",
  });
  const runId = runsRepo.create(db, subId, "manual");
  runsRepo.finish(db, runId, "ok", { discovered: 3, newItems: 1, saved: 1, relayed: 0, skipped: 2, failed: 0 });
  const tokenId = tokensRepo.create(db, { label: "MCP", prefix: "psch_abc", hash: "hash-1" });

  const routes = [
    ...createProviderRoutes(),
    ...createAccountRoutes({ registry }),
    ...createSubscriptionRoutes({ runner: { async run() {} } }),
    ...createDownloadRoutes(),
    ...createRelayRoutes(),
    ...createRunRoutes(),
    ...createTokenRoutes(),
    ...createAuditRoutes(),
  ];
  const app = createServer({ config, db, services: { routes, registry } });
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

  const get = async (path) => {
    const res = await fetch(`${base}${path}`, { headers: { cookie }, redirect: "manual" });
    return { status: res.status, html: await res.text() };
  };

  return { db, base, get, main, subId, tokenId, cookie };
}

test("every page refuses inline styles (the CSP has no unsafe-inline)", async (t) => {
  const h = await harness(t);
  for (const path of ["/", "/subscriptions", "/subscriptions/new", "/runs", "/downloads",
    "/relays", "/accounts", "/providers", "/tokens", "/subscriptions/import"]) {
    const { status, html } = await h.get(path);
    assert.equal(status, 200, `${path} renders`);
    assert.doesNotMatch(html, /\sstyle="/, `${path} carries no inline style attribute`);
  }
});

test("the shell renders the grouped sidebar, mobile bar and overlay hosts", async (t) => {
  const h = await harness(t);
  const { html } = await h.get("/");
  assert.match(html, /<div class="app">/);
  assert.match(html, /<aside class="side">/);
  for (const group of ["工作台", "网盘", "订阅与账号", "系统"]) {
    assert.match(html, new RegExp(`<div class="sec-h">${group}</div>`), `nav group ${group}`);
  }
  assert.match(html, /<nav class="mnav" aria-label="主导航">/);
  assert.match(html, /<template data-menu="nav">/, "the mobile 更多 menu is a template");
  assert.match(html, /<template data-menu="nav">[\s\S]*?class="mi-h">工作台/, "the 更多 menu is grouped like the sidebar");
  // The sidebar is display:none below 720px, so the overflow menu has to carry
  // sign-out (with the session csrf) or mobile users get stuck.
  assert.match(html, /<template data-menu="nav">[\s\S]*?action="\/logout"[\s\S]*?name="csrf"[\s\S]*?退出登录/);
  assert.match(html, /<aside class="drawer" id="drawer"/);
  assert.match(html, /<div class="menu" id="menu"/);
  assert.match(html, /<div class="toast" id="toast"/);
  // The brand is a home link so signing in always has a way back.
  assert.match(html, /<a class="bar brand" href="\/">/);
});

test("the overview renders stat cards and the recent-run drawers", async (t) => {
  const h = await harness(t);
  const { html } = await h.get("/");
  assert.match(html, /<div class="stats">/);
  assert.match(html, new RegExp('<a class="stat" href="/subscriptions">'));
  assert.match(html, /示例纪录片/);
  assert.match(html, new RegExp(`<tr class="click" data-open-drawer="run-\\d+"`));
  assert.match(html, new RegExp(`<template data-drawer="run-\\d+">`));
  assert.match(html, /服务商健康/);
  assert.match(html, /百d?度网盘/);
});

test("subscriptions ship a row drawer, a row menu and a one-click delete", async (t) => {
  const h = await harness(t);
  const { html } = await h.get("/subscriptions");
  assert.match(html, /<div class="seg" role="tablist" data-tab-group="sub-state">/, "status filters are a segmented control");
  assert.match(html, /<a class="btn sm" href="\/subscriptions\/import" aria-label="从原生订阅导入"><svg[^>]*>.*?<\/svg><span class="hide-m">从原生订阅<\/span>导入<\/a>/, "the import action shortens on a phone");
  assert.match(html, /data-filter/, "the search box filters client-side");
  assert.match(html, new RegExp(`<tr class="click[^"]*" data-open-drawer="sub-${h.subId}"`));
  assert.match(html, new RegExp(`<template data-drawer="sub-${h.subId}">`));
  assert.match(html, new RegExp(`<button class="ibtn" type="button" data-menu-for="menu-sub-${h.subId}"`));
  assert.match(html, new RegExp(`<template data-menu="menu-sub-${h.subId}">`));
  // The delete path keeps the CSRF field and the server's own confirm value;
  // the dialog asks once, and nothing is typed.
  assert.match(html, new RegExp(`action="/subscriptions/${h.subId}/delete" data-confirm="示例纪录片"`));
  assert.match(html, /name="confirm" value="1"/);
  assert.doesNotMatch(html, /data-confirm-hint=/, "no phrase to type any more");
  // Actions are real forms/links, not javascript: URLs.
  assert.doesNotMatch(html, /javascript:/);
});

test("subscription detail lists its contents and marks what the last run found", async (t) => {
  const h = await harness(t);
  const db = h.db;

  // Two items: one from the latest run, one older, one of them failed.
  const lastRunAt = 1_700_000_500_000;
  db.prepare(`INSERT INTO items(subscription_id,remote_key,source_path,name,size,is_dir,first_seen_at,save_status)
    VALUES(?,?,?,?,?,?,?,?)`).run(h.subId, "k-new", "/Show/e01.mkv", "e01.mkv", 10, 0, lastRunAt + 1000, "saved");
  db.prepare(`INSERT INTO items(subscription_id,remote_key,source_path,name,size,is_dir,first_seen_at,save_status,save_error)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(h.subId, "k-old", "/Show/e02.mkv", "e02.mkv", 20, 0, lastRunAt - 100_000, "failed", "分享已失效");
  db.prepare(`INSERT INTO runs(subscription_id,trigger,status,started_at) VALUES(?,?,?,?)`)
    .run(h.subId, "cron", "ok", lastRunAt);

  const { html } = await h.get(`/subscriptions/${h.subId}?items=all`);
  assert.match(html, /data-subs-contents/, "the contents block is present");
  // The block is a browser: the root lists /Show as a directory to enter.
  assert.match(html, /href="\/subscriptions\/\d+\?dir=%2FShow"/, "a directory row links into it");
  const inside = await (await h.get(`/subscriptions/${h.subId}?dir=%2FShow&items=all`)).html;
  assert.match(inside, /e01\.mkv/);
  assert.match(inside, /e02\.mkv/);
  assert.match(inside, /aria-current="page"/, "the breadcrumb ends at the current directory");
  // Status badges and the failure reason live on the file rows one level down.
  assert.match(inside, /新增/, "an item from the latest run is badged");
  assert.match(inside, /转存失败/, "a failed save is visible with its reason");
  assert.match(inside, /分享已失效/);
  // Tabs filter in place: the rows stay in the page and carry flags the client
  // switches on, so no request (and no scroll reset) is needed.
  assert.match(inside, /data-tab-flags="all new"/, "the fresh row is flagged new");
  assert.match(inside, /data-tab-flags="all failed"/, "the failed row is flagged failed");
  assert.match(inside, /data-tab-count="items:new"/);

  // 时间 is the file's own date when the provider gave one: the row for e01 is
  // stamped in 2019 even though we first saw it during the latest run.
  const ownDate = 1_560_000_000_000;
  db.prepare("UPDATE items SET mtime=? WHERE remote_key='k-new'").run(ownDate);
  const dated = await (await h.get(`/subscriptions/${h.subId}?dir=%2FShow&items=all`)).html;
  const row = dated.match(/<tr[^>]*data-name="e01\.mkv"[\s\S]*?<\/tr>/)?.[0] ?? "";
  assert.ok(row, "the file row is on the page");
  assert.ok(row.includes(formatDateTime(ownDate)), "the file's own date is shown");
  assert.ok(!row.includes(formatDateTime(lastRunAt + 1000)), "the discovery time is not passed off as the file date");

});

test("the contents table shows where a file would land, neutrally, and accepts a choice", async (t) => {
  const h = await harness(t);
  const db = h.db;
  const created = itemsRepo.upsert(db, h.subId, {
    remoteKey: "k-place", path: "/Show/e01.mkv", name: "e01.mkv", size: 10, isDir: false,
  });
  itemsRepo.setPlacement(db, created.id, {
    dir: "/字母表", score: 82, algorithm: "relevance-v1",
    reasonJson: JSON.stringify({ signals: { lex: "tail", siblings: 3, series: 0.5, depth: 1 }, coverage: { dirs: 4 } }),
  });

  const page = await h.get(`/subscriptions/${h.subId}?dir=%2FShow&items=all`);
  const html = page.html;
  assert.match(html, /将存入/);
  const row = html.match(/<tr[^>]*data-remote-key="k-place"[\s\S]*?<\/tr>/)?.[0] ?? "";
  assert.ok(row, "the row is on the page");
  assert.match(row, /\/字母表/);
  assert.match(row, /接尾/);
  // Neutral wording inside the cell: the number and its signals, never a verdict.
  assert.doesNotMatch(row, /推荐|最佳|强|弱/, row);
  assert.match(html, /relevance-v1/, "the page says which algorithm produced the order");

  const token = html.match(/name="csrf" value="([^"]+)"/)?.[1];
  assert.ok(token, "the page carries a csrf token");
  const applied = await fetch(`${h.base}/subscriptions/${h.subId}/placement/apply`, {
    method: "POST", redirect: "manual",
    headers: { cookie: h.cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ csrf: token, targets: JSON.stringify({ "k-place": "/字母表" }) }),
  });
  assert.equal(applied.status, 302);
  assert.match(applied.headers.get("location"), /done=placement\.apply/);
  const state = db.prepare("SELECT save_target, save_target_by FROM items WHERE id=?").get(created.id);
  assert.equal(state.save_target, "/字母表");
  assert.equal(state.save_target_by, "admin", "the session's username is recorded as the decider");

  const audit = db.prepare("SELECT action FROM audit_log ORDER BY id DESC LIMIT 1").get();
  assert.equal(audit.action, "placement.apply");

  const refused = await fetch(`${h.base}/subscriptions/${h.subId}/placement/apply`, {
    method: "POST", redirect: "manual",
    headers: { cookie: h.cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ csrf: token, targets: JSON.stringify({ "not-mine": "/x" }) }),
  });
  assert.equal(refused.status, 422, "a key from another subscription is refused");
});

test("the subscription form keeps its field contract inside the new chrome", async (t) => {
  const h = await harness(t);
  const { html } = await h.get("/subscriptions/new");
  assert.match(html, /class="page narrow"/, "a form page stays a readable measure");
  for (const name of ["name", "cron", "share_url", "pwd", "target_dir", "transfer_mode", "source_provider", "target_account_id"]) {
    assert.match(html, new RegExp(`name="${name}"`), `field ${name} survives`);
  }
  assert.match(html, /data-share-import/);
  assert.match(html, /id="share-import"/);
  assert.match(html, /data-share-list/);
  assert.match(html, /name="csrf"/);
});

test("accounts render quota bars and a drawer per row", async (t) => {
  const h = await harness(t);
  const { html } = await h.get("/accounts");
  assert.match(html, new RegExp(`<template data-drawer="acc-${h.main}">`));
  assert.match(html, /class="quota"/);
  assert.match(html, /466 GiB \/ 1\.82 TiB/, "quota text uses the real numbers");
  // Used/total answers "how full"; the drawer also states what is left, which is
  // the number an operator wants before queueing a big transfer.
  assert.match(html, /<div class="k">剩余<\/div><div><span data-acc-free>1\.36 TiB<\/span>/, "free space is derived, not left as a dash");
  assert.match(html, /<div class="k">最近检查<\/div>/, "the last check time is on screen");
  assert.match(html, /<form class="stack" method="post" action="\/accounts\/\d+\/cookie">/);
});

test("tokens keep the one-time secret banner and the revoke confirm", async (t) => {
  const h = await harness(t);
  const { html } = await h.get("/tokens");
  assert.match(html, new RegExp(`<template data-drawer="tok-${h.tokenId}">`));
  assert.match(html, new RegExp(`action="/tokens/${h.tokenId}/revoke" data-confirm="MCP"`));
  assert.match(html, /MCP \/ API|MCP 与自动化调用/);
});

test("progress and quota meters use width classes, never inline styles", () => {
  const css = readFileSync(join(assets, "app.css"), "utf8");
  for (const width of ["w-0", "w-25", "w-50", "w-75", "w-100"]) {
    assert.match(css, new RegExp(`\\.${width}\\{width:`), `${width} exists`);
  }
  const js = readFileSync(join(assets, "app.js"), "utf8");
  // Menus are positioned from script, which the CSP allows; markup styles are not.
  assert.doesNotMatch(js, /setAttribute\(\s*["']style/);
  assert.match(js, /localStorage/);
});

test("the theme is a data-theme token set with a light palette", () => {
  const css = readFileSync(join(assets, "app.css"), "utf8");
  assert.match(css, /:root,\[data-theme=dark\]\{/);
  assert.match(css, /\[data-theme=light\]\{/);
  assert.match(css, /@media \(prefers-color-scheme:light\)/);
  for (const token of ["--bg", "--pane", "--tx", "--accent", "--danger"]) {
    assert.match(css, new RegExp(`${token}:`), `${token} is defined`);
  }
  // Every custom property used is defined: an undefined one renders as nothing.
  const defined = new Set([...css.matchAll(/(--[a-z0-9-]+)\s*:/g)].map((m) => m[1]));
  const used = [...new Set([...css.matchAll(/var\((--[a-z0-9-]+)/g)].map((m) => m[1]))];
  assert.deepEqual(used.filter((name) => !defined.has(name)), []);
});

test("the mobile bar keeps the frozen order and the context switch is flat", async (t) => {
  const h = await harness(t);
  const { html } = await h.get("/");
  const order = [...html.matchAll(/<a href="[^"]*"[^>]*>(?:<svg[^>]*>.*?<\/svg>)?([^<]+)<\/a>/g)]
    .map((m) => m[1].trim());
  const mnav = html.slice(html.indexOf('<nav class="mnav"'), html.indexOf('<template data-menu="nav">'));
  const labels = [...mnav.matchAll(/>([^<>]+)<\/a>/g)].map((m) => m[1].trim());
  assert.deepEqual(labels, ["概览", "下载", "文件", "订阅"], "§3.4 order");
  assert.match(mnav, /更多/, "the fifth key is 更多");

  // §3.3 / §6.17: one flat list of accounts plus 全部 -- never provider→account.
  // The switch shows only where a list actually filters by account context.
  assert.doesNotMatch(html, /<button class="ctx-switch"/, "the dashboard does not filter by context, so it carries no switch");
  const accountsHtml = (await h.get("/accounts")).html;
  assert.match(accountsHtml, /<button class="ctx-switch"/);
  assert.doesNotMatch((await h.get("/settings")).html, /<button class="ctx-switch"/, "settings has nothing to filter");
  const ctxMenu = accountsHtml.slice(accountsHtml.indexOf('<template data-menu="ctx">'), accountsHtml.indexOf("</template>", accountsHtml.indexOf('<template data-menu="ctx">')));
  assert.match(ctxMenu, /data-ctx="all"[\s\S]*全部账号/);
  const accountEntries = [...ctxMenu.matchAll(/data-ctx="(\d+)"/g)].map((m) => m[1]);
  assert.equal(accountEntries.length, 1, "every account is one entry");
  assert.doesNotMatch(ctxMenu, /data-menu="ctx-/, "no nested provider menu");
  assert.ok(order.length > 0);
});

test("the stylesheet follows the design-system hard rules", () => {
  const css = readFileSync(join(assets, "app.css"), "utf8");
  // §4.1 / §4.1.1: both stacks end in a generic family, never serif.
  const font = /--font:\s*([^;]+);/.exec(css)?.[1] ?? "";
  const mono = /--mono:\s*([^;]+);/.exec(css)?.[1] ?? "";
  assert.match(font, /sans-serif\s*$/, "--font ends with sans-serif");
  assert.match(mono, /monospace\s*$/, "--mono ends with monospace");
  assert.doesNotMatch(css, /(^|[^-])serif\s*[,;]/, "no serif family");
  // §4.4: only 400 and 600.
  const weights = [...css.matchAll(/font-weight:\s*(\d+)/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(weights)].sort(), ["400", "600"]);
  // §4.3: the three chrome heights share one token.
  assert.match(css, /--hh:52px/);
  assert.match(css, /\.bar\{height:var\(--hh\)/);
  // §4.2: no arbitrary spacing outside the scale is enforced by review; here we
  // pin the one rule that made `hidden` unreliable (§6 no author display wins).
  assert.match(css, /\[hidden\]\{display:none!important\}/);
});

test("the account context filters rows through data-ctx-accounts", async (t) => {
  const h = await harness(t);
  const subscriptions = await h.get("/subscriptions");
  assert.match(subscriptions.html, /data-ctx-accounts="\d+,\d+"/);
  const accounts = await h.get("/accounts");
  assert.match(accounts.html, /data-ctx-accounts="\d+"/);
  // Downloads/relays only carry the attribute when there is a row; the harness
  // has none, so this checks the page still renders its empty state.
  const downloads = await h.get("/downloads");
  assert.match(downloads.html, /class="empty"/);
});

test("检查 posts to the health endpoints and never fakes a latency", async (t) => {
  const h = await harness(t);
  const providers = await h.get("/providers");
  // §10.11: the card carries a real button plus a slot the measured latency
  // lands in; nothing is pre-filled, because nothing measured it yet.
  assert.match(providers.html, /data-check-provider="baidu"/);
  assert.match(providers.html, /data-latency="prov-baidu"><span class="muted">检查后显示<\/span>/);
  assert.match(providers.html, /data-check-result="prov-baidu"/);
  // §10.11 版本: the manifest version is shown when the adapter reports one and
  // says 未上报 (never 0) when it does not.
  assert.match(providers.html, /<div class="k">版本<\/div>/);
  assert.match(providers.html, /<div class="k">版本<\/div><div><span class="muted">未上报<\/span><\/div>/);

  const accounts = await h.get("/accounts");
  // §10.10: the drawer checks the stored credential and reports the outcome.
  assert.match(accounts.html, /data-check-account="\d+"/);
  assert.match(accounts.html, /data-reauth/, "a dead cookie has a place to say so");
  // A passing check refreshes the quota, so the drawer marks the cells it repaints.
  assert.match(accounts.html, /data-acc-quota-bar/);
  assert.match(accounts.html, /data-acc-checked/);

  // The endpoints are qoder's; the UI must call the documented paths.
  const js = readFileSync(join(assets, "app.js"), "utf8");
  assert.match(js, /\/api\/v1\/providers\/\$\{encodeURIComponent\(provider\)\}\/check/);
  assert.match(js, /\/api\/v1\/accounts\/\$\{encodeURIComponent\(id\)\}\/check/);
  assert.match(js, /"x-csrf-token": csrf/);
});

test("an account with a dead credential offers 重新登录 instead of a plain update", async (t) => {
  const h = await harness(t);
  accountsRepo.setStatus(h.db, h.main, "auth_error");
  const { html } = await h.get("/accounts");
  assert.match(html, /<h3>重新登录<\/h3>/);
  assert.match(html, /重新登录（更新 Cookie）/);
  // The banner explains the consequence; it is not hidden behind a hover.
  assert.match(html, /<div class="banner danger" data-reauth><svg[\s\S]{0,200}凭据已失效/);
});

test("monospace elements wear our stack, not the browser's", () => {
  const css = readFileSync(join(assets, "app.css"), "utf8");
  // <code>/<pre>/<samp> come with `font-family: monospace` from the UA
  // stylesheet. The generic resolves to Courier New on Windows -- a slab face --
  // and our --mono never applies unless an author rule says so. That is exactly
  // how the 标识 column ended up looking like a serif while everything else was
  // fine, so each monospace element needs to be named.
  for (const tag of ["code", "samp", "pre", "kbd"]) {
    const rule = new RegExp(`(?:^|[},\\s])${tag}[^{}]*\\{[^}]*font(?:-family)?:[^;}]*var\\(--mono\\)`, "m");
    assert.match(css, rule, `<${tag}> is given var(--mono) by an author rule`);
  }
});

test("no font stack can fall back to a serif, CJK included", () => {
  const css = readFileSync(join(assets, "app.css"), "utf8");
  const font = css.match(/--font:\s*([^;]+);/)[1];
  const mono = css.match(/--mono:\s*([^;]+);/)[1];
  // The generic suffixes are the contract (§4.1); a stack that ends anywhere
  // else can resolve to the browser default, which is a serif.
  assert.match(font.trim(), /sans-serif$/);
  assert.match(mono.trim(), /monospace$/);
  assert.doesNotMatch(font, /serif(?!-)/, "--font carries no serif generic");
  assert.doesNotMatch(mono, /serif(?!-)/, "--mono carries no serif generic");
  for (const banned of ["SimSun", "宋体", "Georgia", "Times", "Noto Serif", "Source Han Serif", "FangSong", "KaiTi"]) {
    assert.ok(!font.includes(banned) && !mono.includes(banned), `${banned} is not a UI font`);
  }
  // No Latin mono face carries CJK: without a CJK destination before
  // `monospace`, Chinese in mono context renders in 宋体 on Windows.
  const monoFaces = mono.split(",").map((face) => face.trim().replace(/^"|"$/g, ""));
  const cjkSans = ["Sarasa Mono SC", "Noto Sans Mono CJK SC", "Microsoft YaHei"];
  const cjkAt = Math.min(...cjkSans.map((face) => monoFaces.indexOf(face)).filter((i) => i >= 0));
  assert.ok(cjkAt > -1, "--mono names a CJK sans face");
  assert.ok(cjkAt < monoFaces.indexOf("monospace"), "the CJK face comes before the monospace generic");
});

test("tables offer a column resizer on every column but the row menu", async (t) => {
  const h = await harness(t);
  const { html } = await h.get("/subscriptions");
  assert.match(html, /<table class="tbl"[^>]*data-cols-key="/);
  // 8 columns, one of them the 48px ⋯ cell: 7 handles, none on the menu column.
  const handles = html.match(/data-col-resize="\d+"/g) || [];
  assert.equal(handles.length, 7);
  assert.match(html, /class="colrs" role="separator" aria-orientation="vertical" tabindex="0"/);
  assert.doesNotMatch(html, /data-col-resize="7"/);

  const css = readFileSync(join(assets, "app.css"), "utf8");
  assert.match(css, /\.tbl \.colrs\{position:absolute/);
  // Whitespace is not the subject: match the rule however it is wrapped.
  assert.match(css.replace(/\s+/g, " "), /@media \(max-width:720px\) ?\{ ?\.tbl \.colrs\{ ?display:none;? ?\}/);
  const js = readFileSync(join(assets, "app.js"), "utf8");
  // Widths are remembered per table and a widened table scrolls, not squeezes.
  assert.match(js, /pan-scheduler\.cols/);
  assert.match(js, /table\.style\.minWidth/);
  assert.match(js, /data-col-resize/);
});

test("runs never grow a chip per subscription", async (t) => {
  const h = await harness(t);
  const other = subsRepo.create(h.db, {
    sourceProvider: "baidu",
    sourceAccountId: h.main,
    targetProvider: "baidu",
    targetAccountId: h.main,
    name: "另一部",
    shareUrl: "https://pan.baidu.com/s/xyz",
    targetDir: "/TV2",
    transferMode: "native",
    cron: "0 4 * * *",
  });
  const run = runsRepo.create(h.db, other, "cron");
  runsRepo.finish(h.db, run, "ok", { discovered: 1, newItems: 0, saved: 0, relayed: 0, skipped: 1, failed: 0 });
  // A failed run on the first subscription, so both statuses exist.
  const bad = runsRepo.create(h.db, h.subId, "cron");
  runsRepo.finish(h.db, bad, "failed", { discovered: 0, newItems: 0, saved: 0, relayed: 0, skipped: 0, failed: 1 });

  const list = await h.get("/runs");
  // The strip carries statuses -- bounded at five however many subscriptions
  // exist -- and the names live in a picker, never in the strip.
  assert.doesNotMatch(list.html, /data-tab-group="runs-sub"/, "no subscription chip strip");
  assert.doesNotMatch(list.html, /data-tab-flags="sub-/, "no per-subscription row flags");
  const strip = list.html.match(/<div class="seg" role="tablist" aria-label="按状态筛选">[\s\S]*?<\/div>/)[0];
  assert.equal((strip.match(/role="tab"/g) ?? []).length, 3, "全部 + the two statuses that occur");
  assert.match(strip, /href="\/runs">全部<span class="n">3/);
  assert.match(strip, /href="\/runs\?status=failed">失败<span class="n">1/);
  assert.match(strip, /href="\/runs\?status=ok">成功<span class="n">2/);
  assert.match(list.html, /<select class="sel sm" name="sub" aria-label="按订阅筛选">/);
  assert.match(list.html, /<option value="">全部订阅<\/option>/);

  // Filters are URL state and the server applies them, so a deep link's first
  // paint is already filtered instead of flashing the full list.
  const bySub = await h.get(`/runs?sub=${other}`);
  assert.match(bySub.html, new RegExp(`<option value="${other}" selected>另一部`));
  assert.equal((bySub.html.match(/<tr class="click[^"]*" data-open-drawer/g) ?? []).length, 1, "only this subscription's run");
  // The status links keep the subscription filter, so the two axes compose.
  assert.ok(bySub.html.includes(`/runs?sub=${other}&amp;status=ok`), "status links keep ?sub=");

  const byStatus = await h.get("/runs?status=ok");
  assert.match(byStatus.html, /class="on" role="tab" aria-selected="true" href="\/runs\?status=ok"/);
  assert.doesNotMatch(byStatus.html, /<span class="st danger">失败</, "the failed run is filtered out server-side");
  assert.equal((byStatus.html.match(/<tr class="click[^"]*" data-open-drawer/g) ?? []).length, 2);

  // Choosing a subscription keeps the status filter: the picker carries it as a
  // hidden field, so the two axes compose in the URL.
  const both = await h.get(`/runs?sub=${other}&status=failed`);
  assert.match(both.html, /<input type="hidden" name="status" value="failed">/);
  assert.match(both.html, /没有符合条件的运行记录/, "an empty result says why instead of showing an empty table");
});

test("the subscription picker cannot squeeze itself off the page", () => {
  const css = readFileSync(join(assets, "app.css"), "utf8").replace(/\s+/g, " ");
  // Measured on the live page: the form shrank to 86px while its <select> kept
  // 260px, so the picker poked 174px past the layout and the page scrolled
  // sideways -- which cut the 时间 column at the right edge.
  assert.match(css, /\.subpick\{[^}]*width:260px[^}]*flex:0 0 auto/, "the picker keeps one control width instead of shrinking");
  // .sel.sm{width:auto} is later in the file; the picker's rule must outrank it
  // or the select keeps its widest option and paints outside the form.
  // A <select> here ignores percentage widths (measured: `width:100%` and
  // `min-width:100%` both left it at 86px inside a 260px form), so the width is
  // absolute and equal to the form's.
  assert.match(css, /\.subpick \.sel\.sm\{[^}]*width:260px;max-width:260px/, "the select matches its form, so it cannot overflow it");
});

test("runs filter by what the run did, not only by how it ended", async (t) => {
  const h = await harness(t);
  // A second subscription: the picker only appears when there is a choice.
  subsRepo.create(h.db, {
    sourceProvider: "baidu", sourceAccountId: h.main, targetProvider: "baidu",
    targetAccountId: h.main, name: "另一部", shareUrl: "https://pan.baidu.com/s/xyz2",
    targetDir: "/TV2", transferMode: "native", cron: "0 4 * * *",
  });
  // The harness run saved 1 and found 1 new item. Add the other two shapes.
  const relayed = runsRepo.create(h.db, h.subId, "cron");
  runsRepo.finish(h.db, relayed, "ok", { discovered: 5, newItems: 2, saved: 0, relayed: 2, skipped: 3, failed: 0 });
  const idle = runsRepo.create(h.db, h.subId, "cron");
  runsRepo.finish(h.db, idle, "ok", { discovered: 4, newItems: 0, saved: 0, relayed: 0, skipped: 4, failed: 0 });

  const list = await h.get("/runs");
  const strip = list.html.match(/<div class="seg" role="tablist" aria-label="按事件筛选">([\s\S]*?)<\/div>/);
  assert.ok(strip, "the event strip exists next to the status tabs");
  assert.match(strip[1], /href="\/runs\?event=saved"/);
  assert.match(strip[1], /href="\/runs\?event=relay"/);

  const count = (html) => (html.match(/<tr class="click[^"]*" data-open-drawer="run-/g) ?? []).length;
  assert.equal(count((await h.get("/runs?event=saved")).html), 1, "only the run that saved something");
  assert.equal(count((await h.get("/runs?event=relay")).html), 1, "only the run that relayed");
  assert.equal(count((await h.get("/runs?event=new")).html), 2, "the two runs that found something new");
  assert.equal(count((await h.get("/runs?event=saved&status=failed")).html), 0, "the axes compose");

  // Every link keeps the other axes, and the picker carries the event along.
  const composed = await h.get("/runs?status=ok&event=new");
  assert.match(composed.html, /href="\/runs\?status=ok">任何事/, "「任何事」drops only the event axis");
  assert.match(composed.html, /href="\/runs\?status=ok&amp;event=new"/, "a status chip keeps the event");
  assert.match(composed.html, /<input type="hidden" name="event" value="new">/, "the picker carries the event");
  assert.match(composed.html, /<input type="hidden" name="status" value="ok">/, "and the status");
});

test("the named-row flash reaches the sticky name cell", () => {
  const css = readFileSync(join(assets, "app.css"), "utf8").replace(/\s+/g, " ");
  // The row background is painted under the sticky name cell, which has its own
  // opaque background; without a rule for it the flash starts at 目录.
  assert.match(css, /\.tbl tbody tr#hl:target \.stick, ?\.tbl tbody tr\.hit-flash \.stick\{[^}]*animation:row-hit-stick/,
    "the sticky cell runs the flash too");
  assert.match(css, /@keyframes row-hit-stick\{/, "the sticky cell has its own flash");
  assert.match(css, /100%\{background-color:var\(--pane\)\}/,
    "and lands back on its opaque pane, not on a hard-coded colour");
  // Hover, current and fail rows set one inherited tint; the sticky cell layers
  // that same tint once over the opaque pane instead of doubling a translucent
  // background on both the row and the pinned cell.
  assert.match(css, /\.tbl tbody tr:hover\{--row-tint:var\(--hover\)\}/);
  assert.match(css, /\.tbl tbody tr\.cur\{--row-tint:var\(--sel\)\}/);
  assert.match(css, /\.tbl tbody tr\.fail\{--row-tint:var\(--danger-bg\)\}/);
  assert.match(css, /\.tbl \.stick\{[^}]*background-color:var\(--pane\);background-image:linear-gradient\(var\(--row-tint,transparent\),var\(--row-tint,transparent\)\)\}/);
});

test("a run's 时间 column reads a clock, not the same date twice", async (t) => {
  const h = await harness(t);
  const done = runsRepo.create(h.db, h.subId, "cron");
  runsRepo.finish(h.db, done, "failed", { discovered: 1, newItems: 0, saved: 0, relayed: 0, skipped: 0, failed: 1 });
  const open = runsRepo.create(h.db, h.subId, "manual");

  const page = await h.get("/runs");
  const rows = [...page.html.matchAll(/<td class="cellt num">([\s\S]*?)<\/td>/g)].map((m) => m[1]);
  assert.ok(rows.length >= 2, "both runs are on the page");
  // Every timestamp: MM-DD HH:mm (same year) or YYYY-MM-DD HH:mm (another year).
  for (const cell of rows) {
    assert.match(cell, /\d{4}-\d{2}-\d{2} \d{2}:\d{2}/, cell);
  }
  // The second line is the end: a clock on the same day, 进行中 while running.
  assert.match(page.html, /<div class="muted">→ \d{2}:\d{2}<\/div>/);
  assert.match(page.html, /<div class="muted">进行中<\/div>/);
  assert.doesNotMatch(page.html, /1970-01-01/, "an unfinished run has no end time to print");
});

test("downloads and relays filter by subscription server-side, like /runs", () => {
  const download = (id, state, sub, name, account = 1) => ({
    id, state, account_id: account, provider: "baidu", providerText: "百度网盘", accountText: "main",
    remote_path: `/f${id}.mkv`, bytes_done: 0, bytes_total: 100, speed_bps: null,
    created_at: 1, updated_at: 1, item_id: id, subscription_id: sub, subscriptionName: name,
  });
  const rows = [download(1, "downloading", 7, "甲"), download(2, "failed", 9, "乙")];
  const html = downloadsPage({
    rows, csrf: "c", subs: [{ id: 7, name: "甲" }, { id: 9, name: "乙" }], sub: 9,
    counts: { "": 1, failed: 1 },
  });
  // A row carries the state flags and the account, never a subscription chip key:
  // which subscription is a server-side filter now.
  assert.match(html, /data-tab-row="dl-state"/);
  assert.doesNotMatch(html, /dl-sub/);
  // 下载中 must also match a row whose state is literally "downloading".
  assert.match(html, /data-tab-flags="running downloading acct-1"/);
  assert.match(html, /data-subpick/);
  assert.match(html, /<option value="9" selected>乙</);

  // The drawer answers "how big, how far, how fast, will it retry" from fields the
  // row already carried: paths alone left that unanswerable.
  const moving = {
    ...download(3, "running", 7, "甲"),
    bytes_done: 5_000_000, bytes_total: 20_000_000, speed_bps: 1_048_576,
    attempts: 2, next_retry_at: Date.UTC(2026, 10, 1, 12, 0), updated_at: Date.UTC(2026, 10, 1, 11, 59),
  };
  const drawer = downloadsPage({ rows: [moving], csrf: "c", subs: [{ id: 7, name: "甲" }], sub: 7, counts: { "": 1 } });
  for (const label of ["大小", "已下载", "速率", "尝试", "下次重试", "更新"]) {
    assert.ok(drawer.includes(`<div class="k">${label}</div>`), `the drawer shows ${label}`);
  }
  assert.match(drawer, /1\.00 MiB\/s/, "the rate is human bytes per second");
  assert.ok(drawer.includes(formatBytes(5_000_000)), "downloaded bytes are shown");
  // A download the provider has not sized yet says so instead of showing a dash.
  const unsized = downloadsPage({
    rows: [{ ...download(4, "queued", 7, "甲"), bytes_total: null }],
    csrf: "c", subs: [{ id: 7, name: "甲" }], sub: 7, counts: { "": 1 },
  });
  assert.match(unsized, /服务端尚未报告/);

  const relay = (id, state, sub, name) => ({
    id, state, subscription_id: sub, subscriptionName: name,
    source_provider: "baidu", target_provider: "quark", sourceText: "百度 · main", targetText: "夸克 · quark-main",
    source_account_id: 1, target_account_id: 3, target_path: `/t${id}.mkv`,
    bytes_done: 0, bytes_total: 10, error: null,
  });
  const relayHtml = relaysPage({
    rows: [relay(1, "uploading", 7, "甲"), relay(2, "uploaded", 9, "乙")],
    csrf: "c", subs: [{ id: 7, name: "甲" }, { id: 9, name: "乙" }], sub: 7,
    counts: { "": 1, uploading: 1 },
  });
  assert.match(relayHtml, /data-tab-row="relay-state"/);
  assert.doesNotMatch(relayHtml, /relay-sub/);
  assert.match(relayHtml, /data-tab-flags="uploading acct-1 acct-3"/);
  assert.match(relayHtml, /<option value="7" selected>甲</);

  const relaying = relaysPage({
    rows: [{ ...relay(3, "uploading", 7, "甲"), bytes_done: 2_000_000, bytes_total: 8_000_000, attempts: 1, updated_at: Date.UTC(2026, 10, 1, 12, 0) }],
    csrf: "c", subs: [{ id: 7, name: "甲" }], sub: 7, counts: { "": 1 },
  });
  for (const label of ["大小", "已传输", "尝试", "更新"]) {
    assert.ok(relaying.includes(`<div class="k">${label}</div>`), `the relay drawer shows ${label}`);
  }
});

test("a parked subscription says why, and the four tabs stay a partition", async (t) => {
  const h = await harness(t);
  subsRepo.update(h.db, h.subId, { enabled: false, status: "invalid" });
  const paused = await h.get("/subscriptions?state=paused");
  assert.equal(paused.status, 200);
  // 「已暂停」 alone hides that the runner parked a dead share link on purpose.
  assert.match(paused.html, /<span class="st off"><span class="dot"><\/span>已暂停<\/span><span class="st danger"><span class="dot"><\/span>分享失效<\/span>/);
  // 异常 means 「still scheduled but unhealthy」; a parked row belongs to 已暂停 only.
  const attention = await h.get("/subscriptions?state=attention");
  assert.doesNotMatch(attention.html, /data-open-drawer="sub-/);
  const all = await h.get("/subscriptions");
  const counts = [...all.html.matchAll(/data-tab-count="sub-state:(\w+)">(\d+)</g)]
    .map(([, key, value]) => [key, Number(value)]);
  const asMap = Object.fromEntries(counts);
  assert.equal(asMap.all, 1);
  assert.equal(asMap.paused, 1);
  assert.equal(asMap.attention, 0);
  assert.equal(asMap.active + asMap.paused + asMap.attention, asMap.all, "tabs partition the list");
});

test("dedupe by md5 is a checkbox on both forms and survives a save", async (t) => {
  const h = await harness(t);
  const created = await h.get("/subscriptions/new");
  assert.match(created.html, /name="dedupe_by_md5" type="checkbox"/);
  assert.match(created.html, /同一份文件只存一份（按 md5 去重）/);
  // Unchecked by default: dedupe changes what gets saved, so it is opt-in.
  assert.doesNotMatch(created.html, /name="dedupe_by_md5" type="checkbox" checked/);

  const imported = await h.get("/subscriptions/import");
  assert.match(imported.html, /name="dedupe_by_md5"/);

  // Turn it on through the edit form the way the browser would.
  const editPage = await h.get(`/subscriptions/${h.subId}?tab=settings`);
  const csrf = editPage.html.match(/name="csrf" value="([^"]+)"/)[1];
  const saved = await fetch(`${h.base}/subscriptions/${h.subId}`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie: h.cookie },
    body: new URLSearchParams({
      csrf,
      name: "示例纪录片",
      share_url: "https://pan.baidu.com/s/abc",
      target_dir: "/TV",
      source_provider: "baidu",
      source_account_id: String(h.main),
      target_provider: "baidu",
      target_account_id: String(h.main),
      transfer_mode: "native",
      cron: "0 3 * * *",
      dedupe_by_md5: "on",
    }),
  });
  assert.ok([302, 303].includes(saved.status), `save redirects (${saved.status})`);
  const stored = subsRepo.get(h.db, h.subId);
  assert.equal(Number(stored.dedupe_by_md5), 1);
  const detail = await h.get(`/subscriptions/${h.subId}?tab=settings`);
  assert.match(detail.html, /name="dedupe_by_md5" type="checkbox" checked/);
  assert.match(detail.html, /<div class="k">内容去重<\/div><div>按 md5 去重<\/div>/);
});

test("tags are typed once, saved, and shown on the row and in the drawer", async (t) => {
  const h = await harness(t);
  const created = await h.get("/subscriptions/new");
  assert.match(created.html, /name="tags"/, "the create form has a tags field");

  const editPage = await h.get(`/subscriptions/${h.subId}?tab=settings`);
  const csrf = editPage.html.match(/name="csrf" value="([^"]+)"/)[1];
  const saved = await fetch(`${h.base}/subscriptions/${h.subId}`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie: h.cookie },
    body: new URLSearchParams({
      csrf,
      name: "示例纪录片",
      share_url: "https://pan.baidu.com/s/abc",
      target_dir: "/TV",
      source_provider: "baidu",
      source_account_id: String(h.main),
      target_provider: "baidu",
      target_account_id: String(h.main),
      transfer_mode: "native",
      cron: "0 3 * * *",
      tags: "杂志, 时尚 杂志",
    }),
  });
  assert.ok([302, 303].includes(saved.status), `save redirects (${saved.status})`);
  assert.deepEqual(JSON.parse(subsRepo.get(h.db, h.subId).tags_json), ["杂志", "时尚"]);

  const list = await h.get("/subscriptions");
  assert.match(list.html, /杂志/, "the row shows its tags");
  assert.match(list.html, /href="\/subscriptions\?tag=/, "a tag is a link to its filter");
  const filtered = await h.get(`/subscriptions?tag=${encodeURIComponent("杂志")}`);
  assert.match(filtered.html, /示例纪录片/, "the tag filter keeps the matching row");
  const other = await h.get(`/subscriptions?tag=${encodeURIComponent("不存在")}`);
  assert.doesNotMatch(other.html, /示例纪录片/, "an unknown tag leaves nothing");
  const detail = await h.get(`/subscriptions/${h.subId}?tab=settings`);
  assert.match(detail.html, /name="tags" value="杂志, 时尚"/, "the edit form prefills them");
});

test("scanning again re-logs the existing account instead of adding one", async (t) => {
  const h = await harness(t);
  const before = accountsRepo.list(h.db).length;

  const page = await h.get("/accounts");
  assert.match(page.html, /data-qr-account="\d+"/, "the drawer offers a QR re-login");
  assert.match(page.html, /扫码重新登录/);
  const csrf = page.html.match(/name="csrf" value="([^"]+)"/)[1];

  const started = await fetch(`${h.base}/api/v1/accounts/qr`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-csrf-token": csrf, cookie: h.cookie },
    body: JSON.stringify({ provider: "baidu" }),
  });
  assert.equal(started.status, 200);
  const { token } = await started.json();
  assert.ok(token, "a ticket came back");

  accountsRepo.setStatus(h.db, h.main, "auth_error");
  const polled = await fetch(`${h.base}/api/v1/accounts/qr/${token}?provider=baidu&account=${h.main}`, {
    headers: { cookie: h.cookie },
  });
  assert.equal(polled.status, 200);
  const data = await polled.json();
  assert.equal(data.status, "confirmed");
  assert.equal(data.updated, true, "this is a re-login, not an add");
  assert.equal(data.accountId, h.main);

  assert.equal(accountsRepo.list(h.db).length, before, "no second account was created");
  const row = accountsRepo.get(h.db, h.main);
  assert.equal(row.status, "ok", "a fresh credential clears auth_error");
  assert.notEqual(row.credential_enc, "enc", "the credential was replaced");
});

test("the audit page reads a row without dumping raw JSON", async (t) => {
  const h = await harness(t);
  auditRepo.write(h.db, { actor: "admin", action: "subscription.update", payload: { subscriptionId: 7, dedupeByMd5: 1, name: "周更" }, result: "ok" });
  auditRepo.write(h.db, { actor: "token:MCP", action: "mcp.call", payload: { tool: "list_subscriptions", args: { limit: 20 } }, result: "denied" });

  const page = await h.get("/audit");
  assert.equal(page.status, 200);
  assert.match(page.html, /data-open-drawer="audit-\d+"/, "rows open a drawer");
  assert.match(page.html, /<span class="mono">subscription\.update<\/span>/);
  // The column shows keys and short values, not a 160-character JSON slice.
  assert.match(page.html, /<span class="muted">subscriptionId<\/span> <span class="mono">7<\/span>/);
  assert.doesNotMatch(page.html, /\{"subscriptionId"/, "raw JSON never lands in the table cell");
  // Result tabs carry counts and keep the current filters in their links.
  assert.match(page.html, /role="tablist" aria-label="按结果筛选"/);
  assert.match(page.html, /data-tab-count="audit-result:ok">1</, "the 通过 tab counts one row");
  // Read-only apart from the explicit chain check: the other POST form on the
  // page is the sidebar sign-out, so no row can be mutated here.
  const posts = [...page.html.matchAll(/<form[^>]*method="post"[^>]*>/g)]
    .map((match) => (/action="([^"]+)"/.exec(match[0]) ?? [])[1]);
  assert.ok(posts.length > 0, "the shell still has its sign-out form");
  assert.ok(posts.every((action) => action === "/logout" || action === "/audit/verify"),
    `no mutating form on /audit (${posts.join(", ")})`);
  assert.match(page.html, /<form class="inline-form" method="post" action="\/audit\/verify">/);
  assert.match(page.html, /<form class="inline-form" method="get" action="\/audit">/);
  assert.match(page.html, /导出本页 JSON/);

  const drawer = page.html.slice(page.html.indexOf('data-drawer="audit-'));
  assert.match(drawer, /<h3>明细<\/h3>/);
  assert.match(drawer, /data-copy-text=/, "the detail offers a copy of the payload");
});

test("the audit page filters by result and pages without losing the filter", async (t) => {
  const h = await harness(t);
  for (let i = 0; i < 3; i += 1) {
    auditRepo.write(h.db, { actor: "admin", action: `subscription.run${i}`, payload: { i }, result: "ok" });
  }
  auditRepo.write(h.db, { actor: "admin", action: "mcp.call", payload: {}, result: "denied" });

  const denied = await h.get("/audit?result=denied");
  assert.match(denied.html, /<span class="mono">mcp\.call<\/span>/);
  assert.doesNotMatch(denied.html, /subscription\.run0/);
  // Counts answer "how many rows carry this result", ignoring the result filter
  // itself: 全部 2 (one ok + one denied), 通过 1, 拒绝 1, 异常 0.
  // The facet strip is rendered server-side and the same filter reaches the JSON
  // API the dashboard uses, so the two can never disagree.
  assert.match(denied.html, /aria-label="按结果筛选"/);
  const api = await h.get("/api/v1/audit?result=denied");
  const parsed = JSON.parse(api.html);
  assert.equal(parsed.total, 1);
  assert.deepEqual(parsed.rows.map((row) => row.action), ["mcp.call"]);

  // Filtering keeps the actor when it is set, so a narrowed view stays narrow.
  const byActor = await h.get("/audit?actor=admin&result=ok");
  assert.match(byActor.html, /name="actor" value="admin"/);
  assert.match(byActor.html, /data-tab-value="denied"><\/a>|data-tab-value="denied"/);
});

test("a legacy row with a junk result still reads as something", async (t) => {
  const h = await harness(t);
  // The log carries rows written before callers stopped putting run ids in the
  // result column; the page must not render a bare "9" as an outcome.
  h.db.prepare("INSERT INTO audit_log(actor,action,payload_json,result,created_at) VALUES(?,?,?,?,?)")
    .run("pi-pc", "run_subscription_now", "{}", "9", Date.now());
  h.db.prepare("INSERT INTO audit_log(actor,action,payload_json,result,created_at) VALUES(?,?,?,?,?)")
    .run("admin", "import_native_subscriptions", "{}", null, Date.now());

  const page = await h.get("/audit");
  assert.match(page.html, /title="9">其他</, "an unknown result is labelled, raw value kept in the tooltip");
  assert.match(page.html, /未记录/, "a NULL result says so instead of rendering nothing");

  // A new write without an explicit result is an ok, not a NULL.
  const id = auditRepo.write(h.db, { actor: "admin", action: "subscription.update", payload: { id: 1 } });
  const row = h.db.prepare("SELECT result FROM audit_log WHERE id = ?").get(id);
  assert.equal(row.result, "ok");
});

test("the audit vocabulary is one list shared by the writer and the page", async (t) => {
  const h = await harness(t);
  // An unknown result is still written (history is history) but it is reported,
  // so the next new word cannot slip in unnoticed.
  const id = auditRepo.write(h.db, { actor: "admin", action: "mystery.op", payload: {}, result: "weird" });
  assert.ok(id > 0);
  const row = h.db.prepare("SELECT result FROM audit_log WHERE id = ?").get(id);
  assert.equal(row.result, "weird", "the writer never rewrites what happened");
  const page = await h.get("/audit");
  assert.match(page.html, /title="weird">其他</, "the page labels it instead of inventing an outcome");
});

test("adapter pages stream a skeleton first and animate the swap", () => {
  const css = readFileSync(join(assets, "app.css"), "utf8");
  assert.match(css, /\.async-region\{/);
  assert.match(css, /\.async-region:has\(\.async-data\) \.async-skeleton\{display:none\}/);
  assert.doesNotMatch(css, /\.nav-progress\{/, "no fake progress line: it pushed the page down for 2px on every navigation");
  assert.match(css, /\.skel-card\{border:1px solid var\(--line\)/, "skeleton rows sit in the table's card");
  assert.match(css, /\.skel-row\{[^}]*border-bottom:1px solid var\(--line\)/, "a skeleton row keeps the metric of a real row");
  assert.match(css, /\.skel-row::after\{content:"";position:absolute;inset:16px var\(--s3\)/, "each row bar keeps the cells' inset");
  assert.match(css, /\.page\.is-leaving\{/);
  const js = readFileSync(join(assets, "app.js"), "utf8");
  assert.match(js, /nav-skeleton/, "navigation paints a skeleton while the next page loads");
  assert.doesNotMatch(js, /progressBar/, "the fake progress line is gone");
});

test("the mobile layout hides the sidebar and shows the bottom bar", () => {
  const css = readFileSync(join(assets, "app.css"), "utf8");
  const mobile = css.slice(css.indexOf("@media (max-width:720px)"));
  assert.match(mobile, /\.side\{display:none\}/);
  assert.match(mobile, /\.mnav\{display:flex/);
  assert.match(mobile, /\.mnav a,\.mnav button\{[^}]*flex-direction:column/, "更多 uses the same vertical key as the links");
  assert.match(mobile, /\.menu\.navmenu\{/, "the 更多 menu scrolls above the bottom bar");
  assert.match(mobile, /\.mcards\{display:flex/);
  assert.match(mobile, /\.drawer\{width:100vw/);
  assert.match(css, /\.mcards\{display:none\}/, "cards stay hidden on desktop");
});
