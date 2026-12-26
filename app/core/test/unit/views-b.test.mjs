import test from "node:test";
import assert from "node:assert/strict";
import { table, menuForm, progressBar } from "../../src/web/views/ui.mjs";
import { fileTable } from "../../src/web/views/file-table.mjs";
import { searchPage } from "../../src/web/views/search.mjs";
import { downloadsPage } from "../../src/web/views/downloads.mjs";
import { relaysPage } from "../../src/web/views/relays.mjs";
import { contentsBlock, subscriptionsPage } from "../../src/web/views/subscriptions.mjs";
import { oauthAdminPage } from "../../src/web/views/oauth.mjs";
import { filesPage, recyclePage, sharesPage } from "../../src/web/views/files.mjs";
import { sessionsPage } from "../../src/web/views/sessions.mjs";
import { describeCron } from "../../src/web/assets/cron-text.js";

// Worker B regression checks: view markup contracts that only showed up in a
// real browser (sort caret on an action column, wrong confirm label, the
// selection engine overwriting a one-item transfer, empty phone pages, …).

test("the action column is not a sortable column", () => {
  const html = table({
    cols: [{ label: "名称" }, { label: "", width: 48, cls: "act" }],
    rows: ["<tr><td>a</td><td>x</td></tr>"],
  });
  const act = html.match(/<th[^>]*class="[^"]*act[^"]*"[^>]*>/)?.[0] ?? "";
  assert.ok(act, "the act header exists");
  assert.doesNotMatch(act, /sortable/, "no sortable class on the row-menu column");
  assert.doesNotMatch(act, /data-sort=/, "no sort key on the row-menu column");

  const files = fileTable({
    columns: [{ label: "名称", sort: 1 }, { label: "", cls: "act" }],
    rows: "<tr><td><input type=\"checkbox\"></td><td>a</td><td>x</td></tr>",
  });
  const actTh = files.match(/<th[^>]*class="[^"]*act[^"]*"[^>]*>/)?.[0] ?? "";
  assert.ok(actTh, "fileTable renders the act header");
  assert.doesNotMatch(actTh, /sortable|data-sort/, "a header without a sort index is not sortable");
});

test("an empty list keeps its empty state on a phone", () => {
  const html = table({ cols: [{ label: "A" }], rows: [], empty: "<div class=\"empty\">没有条目</div>" });
  assert.match(html, /<div class="tw"><div class="empty">/);
  assert.doesNotMatch(html, /hide-m/, "the empty state is not hidden below 720px");
});

test("menu forms carry the confirm label, disabled state and reason", () => {
  const pause = menuForm({
    action: "/subscriptions/1/toggle", csrf: "c", label: "暂停", confirm: "true",
    plain: true, confirmTitle: "暂停？", confirmBody: "b", confirmOk: "暂停",
  });
  assert.match(pause, /data-confirm-ok="暂停"/, "an explicit confirm label wins");

  const cancel = menuForm({
    action: "/downloads/1/cancel", csrf: "c", label: "取消任务…", confirm: "true",
    plain: true, confirmTitle: "取消这个下载任务？", confirmBody: "b",
  });
  assert.match(cancel, /data-confirm-ok="取消任务"/, "the default confirm label follows the action, not 删除");

  const off = menuForm({
    action: "/files/download", csrf: "c", label: "加入下载队列",
    disabled: true, title: "夸克不支持下载",
  });
  assert.match(off, /<button[^>]*disabled[^>]*title="夸克不支持下载"/, "a disabled capability is not clickable");
});

test("search warnings use the amber tone the stylesheet knows", () => {
  const hit = {
    path: "/a.mkv", name: "a.mkv", size: 10, isDir: false, mtime: 1_700_000_000_000, recorded: false,
  };
  const html = searchPage({
    tab: "search", q: "a", provider: "baidu", accountId: "1", providers: [], accounts: [], csrf: "c",
    caps: {}, reasons: {},
    result: { keyword: "a", total: 600, truncated: true, hits: [hit] },
    page: 1, pageCount: 1, hitsTotal: 1, stats: {},
  });
  assert.match(html, /class="st amber"><span class="dot"><\/span>仅搜索发现/);
  assert.doesNotMatch(html, /class="st off"><span class="dot"><\/span>仅搜索发现/);
  assert.match(html, /class="banner amber"[^>]*>[\s\S]*?窗口被打满/);
  assert.doesNotMatch(html, /class="banner warn"/);
});

test("search tables have a header cell for the row menu column", () => {
  const hit = {
    path: "/a.mkv", name: "a.mkv", size: 10, isDir: false, mtime: 1_700_000_000_000, recorded: true,
    recordedWhy: "path",
  };
  const base = {
    tab: "search", q: "a", provider: "baidu", accountId: "1", providers: [], accounts: [], csrf: "c",
    caps: { rename: true, copy: true, share: true, download: true, remove: true }, reasons: {},
    page: 1, pageCount: 1, hitsTotal: 1, stats: {},
  };
  for (const html of [
    searchPage({ ...base, result: { keyword: "a", total: 1, truncated: false, hits: [hit] } }),
    searchPage({ ...base, tab: "index", result: null, index: { rows: [hit], total: 1 } }),
  ]) {
    const head = html.match(/<thead><tr>([\s\S]*?)<\/tr><\/thead>/)?.[1] ?? "";
    const row = html.match(/<tr class="file-row[^>]*>([\s\S]*?)<\/tr>/)?.[1] ?? "";
    assert.ok(head && row, "table rendered");
    assert.equal((head.match(/<th[^>]*>/g) ?? []).length, (row.match(/<td[^>]*>/g) ?? []).length,
      "header and row have the same number of columns");
  }
});

test("downloads refresh is a real link and the empty state is not phone-hidden", () => {
  const empty = downloadsPage({
    rows: [], csrf: "c", state: "failed", sub: 0, counts: { "": 0, failed: 0 },
  });
  assert.doesNotMatch(empty, /data-act="refresh"/, "no dead button without a handler");
  assert.match(empty, /<a class="btn sm" href="\/downloads\?state=failed">/, "refresh keeps the active filter");
  assert.doesNotMatch(empty, /class="tw hide-m"/, "the empty state is visible on a phone");
});

test("downloads row states use the wording the poller writes", () => {
  const row = {
    id: 1, state: "queued", account_id: 1, provider: "baidu", providerText: "百度网盘",
    accountText: "main", remote_path: "/a.mkv", bytes_done: 0, bytes_total: 100,
  };
  const html = downloadsPage({ rows: [row], csrf: "c", counts: { "": 1, queued: 1 } });
  assert.match(html, /data-field="state"><span class="dot"><\/span>排队</);
  const done = downloadsPage({ rows: [{ ...row, state: "done" }], csrf: "c", counts: { "": 1, done: 1 } });
  assert.match(done, /data-field="state"><span class="dot"><\/span>已完成</);
});

test("relays empty state is visible on a phone", () => {
  const html = relaysPage({ rows: [], csrf: "c", counts: { "": 0 } });
  assert.doesNotMatch(html, /class="tw hide-m"/);
});

test("subscription contents: folder rows fill every column and the one-item form keeps its key", () => {
  const html = contentsBlock(
    { id: 1, name: "Show", target_provider: "baidu", target_account_id: 1 },
    {
      filter: "all", summary: {}, lastRunAt: null, dir: "/", crumbs: [], csrf: "c",
      dirs: [{ path: "/外", name: "外", count: 3 }],
      files: [{
        path: "/外/a.mkv", name: "a.mkv", size: 10, is_dir: false, remote_key: "k1",
        save_status: "pending", download_status: "disabled", first_seen_at: 1_700_000_000_000,
      }],
      counts: { all: 1, new: 0, downloaded: 0, failed: 0 },
      flagsOf: () => "",
    },
  );
  const head = html.match(/<thead><tr>([\s\S]*?)<\/tr><\/thead>/)?.[1] ?? "";
  const dirTr = html.match(/<tr[^>]*data-dir-scope="\/外"[^>]*>([\s\S]*?)<\/tr>/)?.[1] ?? "";
  assert.ok(head && dirTr, "directory row and header rendered");
  assert.equal((dirTr.match(/<td[^>]*>/g) ?? []).length, (head.match(/<th[^>]*>/g) ?? []).length,
    "a folder row has a cell for every header, including 将存入");

  const single = html.match(/<form[^>]*data-items-keys-locked="1"[^>]*>[\s\S]*?只转存这一条/)?.[0] ?? "";
  assert.ok(single, "the one-item transfer form declares its key as locked");
  assert.match(single, /data-items-form/, "it is still the form the selection engine knows");
});

test("pausing from the subscription drawer asks once, like the row menu", () => {
  const row = {
    id: 1, name: "周更", enabled: 1, statusLabel: "正常", statusVariant: "ok", modeLabel: "原生",
    source_provider: "baidu", source_account_id: 1, target_provider: "baidu", target_account_id: 1,
    sourceText: "百度 · main", targetText: "百度 · main", target_dir: "/TV", source_save_dir: "",
    transfer_mode: "native", keep_source_copy: 0, download_enabled: 0, download_subdir: "",
    dedupe_by_md5: 0, tags_json: "[]", cron: "0 3 * * *", share_url: "https://pan.baidu.com/s/a",
    nextRunText: "—", lastRunText: "—", checked_at: 0, updated_at: 0, next_run_at: 0, pwd: null,
  };
  const html = subscriptionsPage({ rows: [row], csrf: "c", counts: { all: 1 } });
  const toggle = html.match(/<form[^>]*action="\/subscriptions\/1\/toggle"[^>]*>/g) ?? [];
  assert.ok(toggle.some((tag) => /data-confirm="true"/.test(tag) && /data-confirm-ok="暂停"/.test(tag)),
    "the drawer's 暂停 button carries the same confirm as the menu");
});

test("the oauth client drawer opens a token drawer instead of closing", () => {
  const client = {
    id: 1, client_id: "cid-1", client_name: "应用", token_endpoint_auth_method: "none",
    redirectUris: ["https://example.test/cb"], created_at: 0, last_used_at: 0, revoked_at: null,
    toolPolicy: null, window: null,
  };
  const token = {
    id: 2, prefix: "oat_ab", kind: "access", client_id: "cid-1", username: "admin",
    expires_at: Date.now() + 3600_000, revoked_at: null, scopes: ["mcp.read"],
    capabilities: null, window: null, client_name: "应用",
  };
  const html = oauthAdminPage({ clients: [client], tokens: [token], csrf: "c" });
  assert.match(html, /<a class="mono" href="#oauth-token-2" data-drawer-open="oauth-token-2">/,
    "the token link is handled by the drawer opener, not a bare hash link");
});

test("the empty features are still reachable on a phone: /files cards open the drawer and select", () => {
  const html = filesPage({
    providers: [{ provider: "baidu", displayName: "百度网盘", status: "ok" }],
    accounts: [{ id: 1, provider: "baidu", name: "main", status: "ok" }],
    provider: "baidu", accountId: 1, path: "/",
    entries: [{ name: "a.mkv", path: "/a.mkv", is_dir: false, size: 10, modified_at: 1_700_000_000_000 }],
    csrf: "c",
    caps: { upload: true, mkdir: true, rename: true, copy: true, share: true, download: true, remove: true },
    reasons: {},
  });
  assert.match(html, /<div class="mcards" data-file-table>/, "the card list is part of the selection engine");
  const card = html.match(/<div class="mc file-row click"[^>]*>/)?.[0] ?? "";
  assert.ok(card, "a file card is clickable");
  assert.match(card, /data-open-drawer="file-\/a\.mkv"/, "tapping the card opens the same file drawer");
});

test("remote paths, share ids and recycle keys are escaped in attributes", () => {
  const evil = "x\" onmouseover=\"alert(1)";
  const share = sharesPage({
    providers: [{ provider: "baidu", displayName: "百度网盘", status: "ok" }],
    accounts: [{ id: 1, provider: "baidu", name: "main", status: "ok" }],
    provider: "baidu", accountId: 1, csrf: "c",
    shares: [{ share_id: evil, share_url: "https://pan.baidu.com/s/x", title: "t" }],
    caps: { share: true }, reasons: {},
  });
  assert.doesNotMatch(share, /data-open-drawer="share-x" onmouseover/);
  assert.match(share, /data-open-drawer="share-x&quot; onmouseover=&quot;alert\(1\)"/);

  const rec = recyclePage({
    providers: [{ provider: "baidu", displayName: "百度网盘", status: "ok" }],
    accounts: [{ id: 1, provider: "baidu", name: "main", status: "ok" }],
    provider: "baidu", accountId: 1, csrf: "c",
    entries: [{ remote_key: evil, name: "n", path: "/n", is_dir: false, deleted_at: 1_700_000_000_000 }],
    caps: { recycle: true }, reasons: {},
  });
  assert.doesNotMatch(rec, /data-open-drawer="rec-x" onmouseover/);

  const files = filesPage({
    providers: [{ provider: "baidu", displayName: "百度网盘", status: "ok" }],
    accounts: [{ id: 1, provider: "baidu", name: "main", status: "ok" }],
    provider: "baidu", accountId: 1, path: "/",
    entries: [{ name: "a.mkv", path: "/a\".mkv", is_dir: false, size: 10 }],
    csrf: "c", caps: { upload: true, mkdir: true, rename: true, copy: true, share: true, download: true, remove: true }, reasons: {},
  });
  assert.doesNotMatch(files, /data-open-drawer="file-\/a"\.mkv"/);
});

test("a recycle row without a provider key still opens its drawer", () => {
  const html = recyclePage({
    providers: [{ provider: "baidu", displayName: "百度网盘", status: "ok" }],
    accounts: [{ id: 1, provider: "baidu", name: "main", status: "ok" }],
    provider: "baidu", accountId: 1, csrf: "c",
    entries: [{ name: "old.mkv", path: "/old.mkv", is_dir: false, deleted_at: 1_700_000_000_000 }],
    caps: { recycle: true }, reasons: {},
  });
  const drawerId = html.match(/<template data-drawer="(rec-[^"]*)">/)?.[1];
  const rowTarget = html.match(/<tr[^>]*data-open-drawer="(rec-[^"]*)"/)?.[1];
  const cardTarget = html.match(/<div class="mc[^"]*"[^>]*data-open-drawer="(rec-[^"]*)"/)?.[1];
  assert.ok(drawerId && rowTarget && cardTarget, "drawer, row and card all name a target");
  assert.equal(rowTarget, drawerId);
  assert.equal(cardTarget, drawerId);
});

test("revoke-others confirm names the action", () => {
  const html = sessionsPage({ sessions: [], users: [], csrf: "c" });
  const form = html.match(/<form[^>]*action="\/sessions\/revoke-others"[^>]*>/)?.[0] ?? "";
  assert.match(form, /data-confirm-ok="吊销其他会话"/);
});

test("progress bars keep aria-valuenow inside 0..100", () => {
  assert.match(progressBar(15, 10), /aria-valuenow="100"/);
  assert.match(progressBar(0, 10), /aria-valuenow="0"/);
});

test("cron descriptions never invent a wrong sentence", () => {
  assert.equal(describeCron("0 3 * * 7"), "每周日 03:00", "7 is Sunday in cron");
  assert.equal(describeCron("0 3 * * 0"), "每周日 03:00");
  assert.equal(describeCron("0 3 * * 9"), null, "9 is not a weekday");
  assert.equal(describeCron("*/15 */6 * * *"), null, "an hour step with a minute list has no sentence");
  assert.equal(describeCron("30 */6 * * *"), "每 6 小时的第 30 分");
});
