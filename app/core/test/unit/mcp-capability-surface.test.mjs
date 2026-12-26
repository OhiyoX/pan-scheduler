import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../../src/db/index.mjs";
import * as accounts from "../../src/db/repositories/accounts.mjs";
import * as providers from "../../src/db/repositories/providers.mjs";
import * as subs from "../../src/db/repositories/subscriptions.mjs";
import * as items from "../../src/db/repositories/items.mjs";
import { createTools } from "../../src/mcp/tools.mjs";
import { TOOL_DEFS, asError } from "../../src/mcp/server.mjs";
import { HubError } from "../../src/util/errors.mjs";

// ---------------------------------------------------------------------------
// 覆盖面：每条 Web 路由要么映射到一个 MCP 工具，要么在下面写明「为什么没有」。
// 加新路由而不加工具时，这条测试会红 —— 这就是「不能有缺口」的机械保证。
// ---------------------------------------------------------------------------
const PAGE = "html page: no data operation of its own";
const EXCLUDED = "excluded: MCP manages MCP itself (owner's boundary)";
// A WebDAV credential is a second door to a drive: the owner hands out Basic
// Auth to another app. MCP must never mint, rotate or revoke one.
const WEBDAV = "excluded: WebDAV credentials are the owner's boundary, not an MCP capability";

const COVERAGE = new Map([
  // accounts
  ['path === "/accounts"', PAGE],
  ["/^\\/api\\/v1\\/accounts\\/\\d+\\/check$/.test(path)", "check_account"],
  ['path === "/api/v1/accounts/qr"', "start_account_login"],
  ['path.startsWith("/api/v1/accounts/qr/")', "get_account_login"],
  ['path === "/accounts"', "create_account"],
  ["/^\\/accounts\\/\\d+\\/cookie$/.test(path)", "upload_account_credential"],
  ["/^\\/accounts\\/\\d+\\/disable$/.test(path)", "toggle_account_status"],
  // audit
  ['path === "/audit"', PAGE],
  ['path === "/audit/verify"', PAGE],
  ['path === "/api/v1/audit"', "list_audit"],
  // downloads
  ['path === "/downloads"', PAGE],
  ['path === "/api/v1/downloads"', "list_downloads"],
  ["/^\\/downloads\\/\\d+\\/(retry|cancel)$/.test(path)", "retry_download / cancel_download"],
  ["/^\\/api\\/v1\\/downloads\\/\\d+\\/(retry|cancel)$/.test(path)", "retry_download / cancel_download"],
  // files
  ['path === "/files"', "list_files"],
  ['path === "/api/v1/files/locate"', "list_files"],
  ['path === "/shares"', "list_shares"],
  ['path === "/api/v1/shares"', "list_shares"],
  ['path === "/recycle"', "list_recycle"],
  ['path === "/files/mkdir"', "mkdir"],
  ['path === "/files/rename"', "rename"],
  ['path === "/files/copy"', "copy"],
  ['path === "/files/download"', "enqueue_download"],
  ['path === "/files/remove"', "remove"],
  ['path === "/files/share"', "create_share"],
  ['path === "/files/upload"', "upload_local"],
  ['path === "/shares/cancel"', "cancel_share"],
  ["path === `/recycle/${action}`", "restore_recycle / purge_recycle / clear_recycle"],
  ['path === "/api/v1/uploads"', "get_upload_status"],
  // providers
  ['path === "/providers"', PAGE],
  ['path === "/api/v1/providers"', "list_providers"],
  ["/^\\/api\\/v1\\/providers\\/[A-Za-z0-9_-]+\\/check$/.test(path)", "check_provider"],
  // relays
  ['path === "/relays"', PAGE],
  ['path === "/api/v1/relays"', "list_relays"],
  ["/^\\/relays\\/\\d+\\/(retry|cancel)$/.test(path)", "retry_relay / cancel_relay"],
  ["/^\\/api\\/v1\\/relays\\/\\d+\\/(retry|cancel)$/.test(path)", "retry_relay / cancel_relay"],
  // runs
  ['path === "/runs"', PAGE],
  ["/^\\/runs\\/\\d+$/.test(path)", "get_run"],
  ['path === "/api/v1/runs"', "list_runs"],
  // search
  ['path === "/search"', "search_drive"],
  ['path === "/search/sweep"', "sweep_search_index"],
  // settings
  ['path === "/settings"', "static page: no data to read or write, not a security exclusion"],
  // subscriptions
  ['path === "/subscriptions"', "list_subscriptions"],
  ['path === "/subscriptions/dirs"', "suggest_save_dirs"],
  ['path === "/subscriptions/new"', PAGE],
  ['path === "/subscriptions/import"', PAGE],
  ['path === "/subscriptions"', "create_subscription"],
  ["/^\\/subscriptions\\/\\d+$/.test(path)", "get_subscription / update_subscription"],
  ["/^\\/subscriptions\\/\\d+\\/native$/.test(path)", "native_subscription_action"],
  ["/^\\/subscriptions\\/\\d+\\/toggle$/.test(path)", "update_subscription (enabled)"],
  ["/^\\/subscriptions\\/\\d+\\/placement\\/suggest$/.test(path)", "suggest_placement"],
  ["/^\\/subscriptions\\/\\d+\\/placement\\/apply$/.test(path)", "apply_placement"],
  ["/^\\/subscriptions\\/\\d+\\/preview$/.test(path)", "preview_subscription"],
  ["/^\\/subscriptions\\/\\d+\\/run$/.test(path)", "run_subscription_now"],
  ["/^\\/subscriptions\\/\\d+\\/items\\/(transfer|download)$/.test(path)", "subscription_item_action"],
  ["/^\\/subscriptions\\/\\d+\\/delete$/.test(path)", "delete_subscription"],
  // account: a user manages own password, sessions and grants; MCP never does
  ['path === "/account"', PAGE],
  ['path === "/account/password"', EXCLUDED],
  ['path === "/account/sessions/revoke"', EXCLUDED],
  ['path === "/account/grants/revoke"', EXCLUDED],
  // tokens: the one thing MCP must not touch
  ['path === "/tokens"', EXCLUDED],
  ["/^\\/tokens\\/\\d+\\/grants$/.test(path)", EXCLUDED],
  ["/^\\/tokens\\/\\d+\\/revoke$/.test(path)", EXCLUDED],
  // users / oauth / security / sessions: identity and MCP grants are the
  // owner's boundary, so no MCP tool may manage them.
  ['path === "/users"', EXCLUDED],
  ["/^\\/users\\/\\d+$/.test(path)", EXCLUDED],
  ["/^\\/users\\/\\d+\\/(password|reset-password)$/.test(path)", EXCLUDED],
  ["/^\\/users\\/\\d+\\/(toggle|enable|disable)$/.test(path)", EXCLUDED],
  ["/^\\/users\\/\\d+\\/delete$/.test(path)", EXCLUDED],
  ['path === "/oauth"', EXCLUDED],
  ["/^\\/oauth\\/\\d+\\/grants$/.test(path)", EXCLUDED],
  ["/^\\/oauth\\/\\d+\\/(revoke-tokens|revoke)$/.test(path)", EXCLUDED],
  ["/^\\/oauth\\/\\d+\\/delete$/.test(path)", EXCLUDED],
  ["/^\\/oauth\\/tokens?\\/\\d+\\/grants$/.test(path)", EXCLUDED],
  ['path === "/security"', EXCLUDED],
  ['path === "/security/totp/begin"', EXCLUDED],
  ['path === "/security/totp/enable"', EXCLUDED],
  ['path === "/security/totp/disable"', EXCLUDED],
  ['path === "/security/recovery" || path === "/security/recovery-codes"', EXCLUDED],
  ['path === "/security/password"', EXCLUDED],
  ['path === "/sessions"', EXCLUDED],
  ['path === "/sessions/revoke"', EXCLUDED],
  ["/^\\/sessions\\/[^/]+\\/revoke$/.test(path)", EXCLUDED],
  ['path === "/sessions/revoke-subject" || path === "/sessions/revoke-user"', EXCLUDED],
  ['path === "/sessions/revoke-others"', EXCLUDED],
  ['path === "/sessions/revoke-all"', EXCLUDED],
  // webdav: the list is a page; the three POSTs hand out or remove a way into a
  // drive outside MCP, so no tool may touch them.
  ['path === "/webdav"', PAGE],
  ['path === "/webdav/credentials"', WEBDAV],
  ["/^\\/webdav\\/credentials\\/\\d+\\/rotate$/.test(path)", WEBDAV],
  ["/^\\/webdav\\/credentials\\/\\d+\\/password$/.test(path)", WEBDAV],
  ["/^\\/webdav\\/credentials\\/\\d+\\/revoke$/.test(path)", WEBDAV],
]);

function routePatterns() {
  const dir = "src/web/routes";
  const found = [];
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".mjs")) continue;
    const text = readFileSync(`${dir}/${file}`, "utf8");
    const re = /method: "(GET|POST)",\s*\r?\n(?:\s*\/\/[^\n]*\r?\n)*\s*match: \(path\) => (.*),\r?\n/g;
    let match;
    while ((match = re.exec(text))) found.push({ file: file.replace(/\.mjs$/, ""), method: match[1], match: match[2].trim() });
  }
  return found;
}

const TOOL_NAMES = new Set(TOOL_DEFS.map(([name]) => name));

test("every web route is either covered by an MCP tool or documented as excluded", () => {
  const routes = routePatterns();
  assert.ok(routes.length >= 55, `the parser should still see the routes (saw ${routes.length})`);
  const missing = [];
  for (const route of routes) {
    // 同一个表达式在两处出现（GET/POST 同路径）时，按「方法 + 表达式」查不到就退回表达式。
    const verdict = COVERAGE.get(route.match);
    if (!verdict) missing.push(`${route.file} ${route.method} ${route.match}`);
  }
  assert.deepEqual(missing, [], `routes with no MCP tool and no documented reason:\n  ${missing.join("\n  ")}`);

  // 映射到具体工具的那些，工具必须真的存在（防止表里写了个不存在的能力）。
  for (const [route, tool] of COVERAGE) {
    if (tool === PAGE || tool === EXCLUDED || tool === WEBDAV || tool.startsWith("static page")) continue;
    for (const name of tool.split(" / ")) {
      const clean = name.replace(/\s*\(.*\)$/, "").trim();
      assert.ok(TOOL_NAMES.has(clean), `${route} claims ${clean}, which is not a registered tool`);
    }
  }
});

test("MCP cannot manage MCP: no token or grant tool exists", () => {
  const forbidden = [...TOOL_NAMES].filter((name) => /token|grant|credential_share|mcp_/i.test(name));
  assert.deepEqual(forbidden, [], "the owner's boundary: MCP never manages its own permissions");
});

test("include/exclude rules reach create, update and preview", () => {
  const names = [...TOOL_NAMES];
  for (const required of ["set_subscription_filters", "preview_filters"]) {
    assert.ok(names.includes(required), `${required} must exist`);
  }
  const create = TOOL_DEFS.find(([name]) => name === "create_subscription");
  const update = TOOL_DEFS.find(([name]) => name === "update_subscription");
  assert.ok(create[2].filters, "create_subscription must accept filters");
  assert.ok(update[2].filters, "update_subscription must accept filters");
});

// ---------------------------------------------------------------------------
// 行为：filters 往返、非法正则、preview_filters 的理由
// ---------------------------------------------------------------------------
function env() {
  const { db } = openDb({ path: join(mkdtempSync(join(tmpdir(), "mcp-caps-")), "hub.db") });
  providers.upsert(db, { provider: "baidu", displayName: "百度", manifest: { capabilities: ["share.transfer"] }, status: "ok" });
  providers.upsert(db, { provider: "quark", displayName: "夸克", manifest: { capabilities: [] }, status: "ok" });
  const src = accounts.create(db, { provider: "baidu", name: "src", credentialEnc: "enc-baidu", status: "ok" });
  const dst = accounts.create(db, { provider: "quark", name: "dst", credentialEnc: "enc-quark", status: "ok" });
  const tools = createTools({
    db,
    actor: "pi",
    registry: { can: () => true, get: () => ({ call: async () => ({ ok: true }) }) },
    runner: { run: async () => ({}) },
    config: { appSecret: "s".repeat(40) },
    decryptCredential: (blob) => (blob === "enc-baidu" ? "cred" : "cred"),
  });
  const subId = subs.create(db, {
    sourceProvider: "baidu",
    sourceAccountId: src,
    targetProvider: "quark",
    targetAccountId: dst,
    name: "show",
    shareUrl: "https://pan.baidu.com/s/1",
    targetDir: "/dst/show",
    sourceSaveDir: "/relay/show",
    transferMode: "relay",
    cron: "0 3 * * *",
  });
  return { db, tools, subId };
}

const FILTERS = {
  include_dirs: ["/show/2026"],
  exclude_dirs: ["/show/2026/广告"],
  exclude_pattern: "\\.tmp$",
  apply_to: { transfer: true, download: false },
};

test("filters survive a create, an update and a read", () => {
  const { db, tools, subId } = env();
  tools.updateSubscription({ id: subId, filters: FILTERS });
  // 归一化会补上缺失的键（空字符串 / 空数组），所以比的是「每条规则都还在」，
  // 而不是逐字节相等。
  const stored = tools.getSubscription({ id: subId }).filters;
  assert.equal(stored.include_pattern, "");
  assert.equal(stored.exclude_pattern, FILTERS.exclude_pattern);
  assert.deepEqual(stored.include_dirs, FILTERS.include_dirs);
  assert.deepEqual(stored.exclude_dirs, FILTERS.exclude_dirs);
  assert.deepEqual(stored.apply_to, FILTERS.apply_to);

  // 空对象 = 清空，而不是「保持原样」
  tools.updateSubscription({ id: subId, filters: {} });
  const cleared = tools.getSubscription({ id: subId }).filters;
  assert.equal(cleared.include_dirs.length + cleared.exclude_dirs.length, 0);
  assert.equal(cleared.exclude_pattern, "");
  // 清空后库里是 {}，不是 NULL —— 否则「有没有规则」会变成两种情况
  assert.notEqual(db.prepare("SELECT filters_json FROM subscriptions WHERE id=?").get(subId).filters_json, null);
});

test("an invalid regular expression is refused, with the field name", () => {
  const { tools, subId } = env();
  assert.throws(
    () => tools.updateSubscription({ id: subId, filters: { include_pattern: "([a-z" } }),
    (error) => {
      assert.equal(error.code, "VALIDATION_ERROR");
      assert.match(JSON.stringify(error.details ?? {}), /filters/);
      return true;
    },
  );
});

test("preview_filters says which rule decided each path, and writes nothing", () => {
  const { db, tools, subId } = env();
  const rows = [
    ["k1", "/show/2026/a.pdf"],
    ["k2", "/show/2026/广告/b.pdf"],
    ["k3", "/show/2025/c.pdf"],
    ["k4", "/show/2026/d.tmp"],
    ["k5", "/show/2026/e.mkv"],
  ];
  for (const [key, path] of rows) {
    items.upsert(db, subId, { remoteKey: key, path, name: path.split("/").pop(), size: 1, isDir: false });
  }
  const before = db.prepare("SELECT filters_json FROM subscriptions WHERE id=?").get(subId).filters_json;
  const out = tools.previewFilters({ subscriptionId: subId, filters: FILTERS });
  assert.equal(out.active, true);
  assert.equal(out.total, 5);
  assert.equal(out.allowed, 2, "a.pdf and e.mkv pass; c.pdf is outside include_dirs");
  const byKey = new Map(out.entries.map((entry) => [entry.remoteKey, entry]));
  assert.equal(byKey.get("k2").reason, "exclude_dirs");
  assert.equal(byKey.get("k3").reason, "not_in_include_dirs");
  assert.equal(byKey.get("k4").reason, "exclude_pattern");
  assert.equal(byKey.get("k1").allowed, true);
  assert.equal(
    db.prepare("SELECT filters_json FROM subscriptions WHERE id=?").get(subId).filters_json, before,
    "preview must not save the rules it was asked to try",
  );

  // apply_to 关掉下载时，同一条路径在 download 维度上是放行的（规则不作用于这条链路）
  const asDownload = tools.previewFilters({ subscriptionId: subId, filters: FILTERS, kind: "download" });
  assert.equal(asDownload.entries.find((entry) => entry.remoteKey === "k2").reason, "apply_to_download_off");
});

test("preview_filters explains an empty subscription instead of returning nothing", () => {
  const { tools, subId } = env();
  const out = tools.previewFilters({ subscriptionId: subId });
  assert.equal(out.total, 0);
  assert.match(out.note, /还没有已发现的条目/);
});

test("a provider that asks for a manual check hands the agent the link", () => {
  // Real case: Baidu refuses bulk deletes with SECURITY_VERIFICATION and returns a
  // one-shot verify_url. Before this the MCP payload dropped it, so an agent could
  // only learn "it failed" and had to go find the web page itself.
  const error = new HubError("SECURITY_VERIFICATION", "该操作需要百度人工安全校验（短信验证码）", 409);
  error.detail = { verify_url: "https://pan.baidu.com/disk/main?verify=abc", op: "remove" };
  const payload = JSON.parse(asError(error).content[0].text);
  assert.equal(payload.error, "SECURITY_VERIFICATION");
  assert.equal(payload.verifyUrl, "https://pan.baidu.com/disk/main?verify=abc");
  assert.match(payload.hint, /verifyUrl/);
  assert.equal(payload.op, undefined, "adapter internals stay out of the protocol payload");
});

test("field-level validation errors keep their field names", () => {
  const error = new HubError("VALIDATION_ERROR", "include_pattern 不是合法的正则", 422);
  error.details = { filters: "include_pattern 不是合法的正则：([a-z" };
  const payload = JSON.parse(asError(error).content[0].text);
  assert.equal(payload.details.filters, "include_pattern 不是合法的正则：([a-z");
});

test("listing tools page their results", () => {
  const pageable = ["list_audit"];
  for (const name of pageable) {
    const def = TOOL_DEFS.find(([tool]) => tool === name);
    assert.ok(def[2].limit, `${name} must accept a limit`);
    assert.ok(def[2].offset, `${name} must accept an offset`);
  }
});
