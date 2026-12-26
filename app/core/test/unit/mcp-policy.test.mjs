import test from "node:test";
import assert from "node:assert/strict";
import { TOOL_DEFS } from "../../src/mcp/defs.mjs";
import { TOOL_SCOPES } from "../../src/oauth/scopes.mjs";
import {
  ADMIN_ONLY_TOOLS,
  TOOL_POLICY,
  TOOL_POLICY_ENTRIES,
  enforcePolicy,
  listAllowedTools,
  parseAccountIds,
  parsePolicyJson,
  windowsAllow,
} from "../../src/mcp/policy.mjs";
import { principalFromStaticToken } from "../../src/mcp/server.mjs";
import { capabilityAllows, windowAllows } from "../../src/mcp/authorize.mjs";

// 设计 §8.2–§8.5：每个工具恰好一条策略；四层取交集；参数级规则；分时授权。

const principal = (extra = {}) => ({
  kind: "user",
  userId: 1,
  username: "alice",
  scopes: ["mcp.read", "mcp.write"],
  toolPolicies: [],
  windows: [],
  accountIds: null,
  ...extra,
});

const allowList = (...tools) => tools;

test("every TOOL_DEFS tool has exactly one policy entry", () => {
  const names = TOOL_DEFS.map(([name]) => name);
  const entries = TOOL_POLICY_ENTRIES.map(([name]) => name);
  assert.equal(entries.length, names.length, "one entry per tool");
  assert.equal(new Set(entries).size, entries.length, "no duplicate policy entries");
  assert.deepEqual([...entries].sort(), [...names].sort(), "no missing and no extra tools");
  for (const name of names) {
    assert.ok(TOOL_POLICY[name], `${name} has a policy`);
    assert.ok(["global", "admin", "account", "rows"].includes(TOOL_POLICY[name].mode), `${name} has a known mode`);
  }
});

test("the admin-only tool list matches the design", () => {
  assert.deepEqual([...ADMIN_ONLY_TOOLS].sort(), [
    "add_wake_task",
    "add_waker",
    "create_account",
    "delete_wake_task",
    "delete_waker",
    "get_account_login",
    "list_audit",
    "list_wake_deliveries",
    "list_wake_tasks",
    "list_wakers",
    "start_account_login",
    "test_waker",
    "toggle_account_status",
    "update_wake_task",
    "update_waker",
    "upload_account_credential",
  ].sort());
  for (const name of ADMIN_ONLY_TOOLS) {
    assert.equal(TOOL_POLICY[name].mode, "admin");
  }
});

test("a tool missing its policy is denied, not silently allowed", () => {
  const verdict = enforcePolicy({ principal: principal(), tool: "not_a_tool", args: {} });
  assert.equal(verdict.allow, false);
  assert.match(verdict.reason, /没有策略/);
});

test("every policy layer must allow the tool (AND)", () => {
  const allowed = principal({
    toolPolicies: [
      allowList("list_files"),
      [{ tool: "list_files", args: { accountId: 1 } }],
      allowList("list_files", "search_drive"),
    ],
  });
  assert.equal(enforcePolicy({ principal: allowed, tool: "list_files", args: { accountId: 1 } }).allow, true);

  const denied = principal({
    toolPolicies: [allowList("list_files", "search_drive"), allowList("search_drive")],
  });
  const verdict = enforcePolicy({ principal: denied, tool: "list_files", args: { accountId: 1 } });
  assert.equal(verdict.allow, false);
  assert.equal(verdict.stage, "tool");
  assert.match(verdict.reason, /未被授权/);
});

test("a parameter rule hits on the matching account and misses everything else", () => {
  const pinned = principal({
    toolPolicies: [[{ tool: "list_files", args: { accountId: 2 } }]],
  });
  assert.equal(enforcePolicy({ principal: pinned, tool: "list_files", args: { accountId: 2 } }).allow, true);
  assert.equal(enforcePolicy({ principal: pinned, tool: "list_files", args: { accountId: 1 } }).allow, false);
  // A name-only check keeps the tool visible in tools/list even with a rule.
  assert.ok(listAllowedTools(pinned).includes("list_files"));
});

test("NULL and [] layers restrict nothing, as before", () => {
  const open = principal({
    toolPolicies: [null, [], allowList("search_drive")],
  });
  assert.equal(enforcePolicy({ principal: open, tool: "search_drive", args: { accountId: 9 } }).allow, true);
  assert.equal(enforcePolicy({ principal: open, tool: "list_files", args: { accountId: 9 } }).allow, false);

  const wrongShape = principal({ toolPolicies: [{ not: "an array" }] });
  assert.equal(enforcePolicy({ principal: wrongShape, tool: "search_drive", args: { accountId: 9 } }).allow, false);
});

test("all time windows must be open (AND), and admin bypasses them", () => {
  const closed = { tz: "UTC", days: [1], start: "09:00", end: "10:00" };
  const outside = new Date("2026-11-02T12:00:00Z"); // Monday, 12:00 UTC
  const inside = new Date("2026-11-02T09:30:00Z");

  assert.equal(windowsAllow([null, closed, null], inside).allow, true);
  const shut = windowsAllow([null, closed, null], outside);
  assert.equal(shut.allow, false);
  assert.match(shut.reason, /授权时段|授权日/);

  const user = principal({ windows: [null, closed] });
  assert.equal(enforcePolicy({ principal: user, tool: "search_drive", args: { accountId: 1 }, now: outside }).allow, false);
  assert.equal(enforcePolicy({ principal: user, tool: "search_drive", args: { accountId: 1 }, now: inside }).allow, true);

  const admin = principal({ kind: "admin", windows: [closed] });
  assert.equal(enforcePolicy({ principal: admin, tool: "search_drive", args: { accountId: 1 }, now: outside }).allow, true);
});

test("account arguments must be visible; admin-only and scope denials have their own reason", () => {
  const user = principal({ accountIds: [1] });
  const hidden = enforcePolicy({ principal: user, tool: "list_files", args: { accountId: 2 } });
  assert.equal(hidden.allow, false);
  assert.equal(hidden.stage, "account");
  assert.match(hidden.reason, /不在可见范围/);
  assert.equal(enforcePolicy({ principal: user, tool: "list_files", args: { accountId: 1 } }).allow, true);
  // A NULL account list means every account.
  assert.equal(enforcePolicy({ principal: principal({ accountIds: null }), tool: "list_files", args: { accountId: 2 } }).allow, true);

  const adminTool = enforcePolicy({ principal: user, tool: "create_account", args: {} });
  assert.equal(adminTool.allow, false);
  assert.equal(adminTool.stage, "admin");
  assert.match(adminTool.reason, /仅管理员/);
  assert.equal(enforcePolicy({ principal: principal({ kind: "admin" }), tool: "create_account", args: {} }).allow, true);

  const readOnly = principal({ scopes: ["mcp.read"] });
  const write = enforcePolicy({ principal: readOnly, tool: "mkdir", args: { accountId: 1 } });
  assert.equal(write.allow, false);
  assert.equal(write.stage, "scope");
  assert.match(write.reason, /scope/);
});

test("a static token with role admin is admin for admin-only tools; an agent token is not", () => {
  const adminRow = { capabilities_json: null, window_json: null, allowed_accounts_json: null };
  const admin = principalFromStaticToken({ label: "root", role: "admin", row: adminRow });
  assert.equal(admin.kind, "admin");
  assert.equal(enforcePolicy({ principal: admin, tool: "list_audit", args: {} }).allow, true);

  const agent = principalFromStaticToken({ label: "pi", role: "agent", row: adminRow });
  assert.equal(agent.kind, "token");
  assert.equal(enforcePolicy({ principal: agent, tool: "list_audit", args: {} }).allow, false);
});

test("a static token keeps its capability list, window and account list", () => {
  const row = {
    capabilities_json: JSON.stringify([{ tool: "list_files", args: { accountId: 1 } }]),
    window_json: JSON.stringify({ tz: "UTC", days: [1], start: "00:00", end: "23:59" }),
    allowed_accounts_json: JSON.stringify([1]),
  };
  const token = principalFromStaticToken({ label: "pi", role: "agent", row });
  assert.deepEqual(token.accountIds, [1]);
  assert.equal(enforcePolicy({ principal: token, tool: "list_files", args: { accountId: 1 }, now: new Date("2026-11-02T12:00:00Z") }).allow, true);
  assert.equal(enforcePolicy({ principal: token, tool: "list_files", args: { accountId: 2 }, now: new Date("2026-11-02T12:00:00Z") }).allow, false);
  assert.equal(enforcePolicy({ principal: token, tool: "search_drive", args: { accountId: 1 } }).allow, false);
});

test("tools/list keeps only names every layer allows and honours scope", () => {
  const shrunk = principal({
    toolPolicies: [allowList("list_files", "search_drive", "list_providers"), allowList("list_files", "list_providers")],
  });
  const names = listAllowedTools(shrunk);
  assert.deepEqual(names.sort(), ["list_files", "list_providers"]);

  const readOnly = principal({ scopes: ["mcp.read"] });
  const readNames = listAllowedTools(readOnly);
  assert.ok(readNames.includes("list_files"));
  assert.ok(!readNames.includes("mkdir"));
  for (const name of readNames) assert.equal(TOOL_SCOPES.get(name), "mcp.read");

  // Admin-only tools are hidden from every non-admin, however permissive their
  // policy layers are.
  const agentStatic = principalFromStaticToken({
    label: "pi", role: "agent", row: { capabilities_json: null, window_json: null, allowed_accounts_json: null },
  });
  const adminStatic = principalFromStaticToken({
    label: "root", role: "admin", row: { capabilities_json: null, window_json: null, allowed_accounts_json: null },
  });
  for (const name of ADMIN_ONLY_TOOLS) {
    assert.ok(!listAllowedTools(principal()).includes(name), `${name} hidden from a user`);
    assert.ok(!listAllowedTools(agentStatic).includes(name), `${name} hidden from an agent key`);
    assert.ok(listAllowedTools(adminStatic).includes(name), `${name} visible to an admin key`);
    assert.ok(listAllowedTools(principal({ kind: "admin" })).includes(name), `${name} visible to an admin principal`);
  }

  // No principal = no filtering (legacy/offline callers).
  assert.equal(listAllowedTools(null).length, TOOL_DEFS.length);
});

test("a legacy static key with capabilities_json=[] remains unrestricted", () => {
  const legacy = principalFromStaticToken({
    label: "legacy", role: "agent",
    row: { capabilities_json: "[]", window_json: null, allowed_accounts_json: null },
  });
  assert.equal(enforcePolicy({ principal: legacy, tool: "list_accounts", args: {} }).allow, true);

  const wrong = principalFromStaticToken({
    label: "wrong", role: "agent",
    row: { capabilities_json: "{}", window_json: null, allowed_accounts_json: null },
  });
  assert.equal(enforcePolicy({ principal: wrong, tool: "list_accounts", args: {} }).allow, false);
});

test("capability and window shapes fail closed instead of widening", () => {
  assert.equal(capabilityAllows(null, "list_accounts", {}).allow, true);
  assert.equal(capabilityAllows([], "list_accounts", {}).allow, true, "[] is the legacy unrestricted value");
  assert.deepEqual(capabilityAllows(["list_accounts"], "list_accounts", {}).allow, true);
  for (const value of [{}, "list_accounts", 42]) {
    assert.equal(capabilityAllows(value, "list_accounts", {}).allow, false,
      `policy shape ${JSON.stringify(value)} must deny`);
  }
  assert.equal(windowAllows(null).allow, true);
  assert.equal(windowAllows({ tz: "UTC" }).allow, true);
  assert.equal(windowAllows([]).allow, false, "[] is invalid for a window");
  for (const value of [[], "UTC", 42, { days: "1" }, { start: "bad", end: "22:00" },
    { start: "09:00" }, { from: "not-a-date" }, { tz: "Not/AZone" }]) {
    assert.equal(windowAllows(value).allow, false, `window shape ${JSON.stringify(value)} must deny`);
  }
});

test("policy columns parse safely: NULL/[] are kept for legacy callers, corrupt account lists fail closed", () => {
  assert.equal(parsePolicyJson(null), null);
  assert.deepEqual(parsePolicyJson("[]"), []);
  assert.equal(parsePolicyJson("{not json"), null);
  assert.equal(parseAccountIds(null), null);
  assert.deepEqual(parseAccountIds("[]"), []);
  assert.deepEqual(parseAccountIds("[1,2]"), [1, 2]);
  assert.deepEqual(parseAccountIds("{broken"), [], "a corrupt account list grants no accounts");
});
