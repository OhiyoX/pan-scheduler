import test from "node:test";
import assert from "node:assert/strict";
import { authorizeCall, capabilityAllows, windowAllows } from "../../src/mcp/authorize.mjs";

// 授权语义对齐 mcp-admin-kit：主体 × 工具 × 资源 × 时间窗；未配置 = 全权。

const tokenRow = (extra = {}) => ({ label: "pi", capabilities_json: null, window_json: null, ...extra });

test("NULL and [] both keep every tool; a non-array is invalid", () => {
  assert.equal(capabilityAllows(null, "purge_recycle", {}).allow, true);
  assert.equal(capabilityAllows([], "purge_recycle", {}).allow, true);
  assert.equal(capabilityAllows({}, "purge_recycle", {}).allow, false);
  assert.equal(capabilityAllows("purge_recycle", "purge_recycle", {}).allow, false);
});

test("a capability list narrows the tool set", () => {
  const caps = ["search_drive", "list_recycle"];
  assert.equal(capabilityAllows(caps, "search_drive", {}).allow, true);
  const denied = capabilityAllows(caps, "purge_recycle", {});
  assert.equal(denied.allow, false);
  assert.match(denied.reason, /未被授权/);
});

test("a resource rule also pins arguments", () => {
  const caps = [{ tool: "search_drive", args: { accountId: 2 } }];
  assert.equal(capabilityAllows(caps, "search_drive", { accountId: 2 }).allow, true);
  assert.equal(capabilityAllows(caps, "search_drive", { accountId: 1 }).allow, false);
});

test("periodic window honours the timezone and rejects outside hours", () => {
  const window = { tz: "Asia/Shanghai", days: [1, 2, 3, 4, 5], start: "09:00", end: "18:00" };
  // 2026-10-30 是周五；03:00Z = 11:00 +08:00 → 允许
  assert.equal(windowAllows(window, new Date("2026-10-30T03:00:00Z")).allow, true);
  // 13:00Z = 21:00 +08:00 → 拒绝
  assert.equal(windowAllows(window, new Date("2026-10-30T13:00:00Z")).allow, false);
  // 周六 03:00Z → 不在授权日
  const weekend = windowAllows(window, new Date("2026-10-31T03:00:00Z"));
  assert.equal(weekend.allow, false);
  assert.match(weekend.reason, /授权日/);
});

test("a window that crosses midnight stays open on both sides", () => {
  const window = { tz: "Asia/Shanghai", start: "22:00", end: "06:00" };
  assert.equal(windowAllows(window, new Date("2026-10-30T15:00:00Z")).allow, true); // 23:00 +08
  assert.equal(windowAllows(window, new Date("2026-10-30T21:00:00Z")).allow, true); // 05:00 +08
  assert.equal(windowAllows(window, new Date("2026-10-30T06:00:00Z")).allow, false); // 14:00 +08
});

test("absolute from/until bound a one-off grant", () => {
  const window = { tz: "UTC", from: "2026-11-01T00:00:00Z", until: "2026-11-02T00:00:00Z" };
  assert.equal(windowAllows(window, new Date("2026-10-31T23:00:00Z")).allow, false);
  assert.equal(windowAllows(window, new Date("2026-11-01T12:00:00Z")).allow, true);
  assert.equal(windowAllows(window, new Date("2026-11-03T00:00:00Z")).allow, false);
});

test("a denied call writes an audit row and never reaches the tool", () => {
  const rows = [];
  const db = {
    prepare: () => ({ run: (...args) => rows.push(args) }),
  };
  const verdict = authorizeCall({
    db,
    tokenRow: tokenRow({ capabilities_json: JSON.stringify(["list_files"]) }),
    tool: "purge_recycle",
    args: {},
  });
  assert.equal(verdict.allow, false);
  assert.equal(rows.length, 1, "denial is audited");
  assert.ok(rows[0].includes("mcp.deny"));
});

test("a syntactically corrupt policy or window column denies at call time", () => {
  for (const extra of [
    { capabilities_json: "{bad" },
    { capabilities_json: "{}" },
    { window_json: "[bad" },
    { window_json: "[]" },
  ]) {
    const rows = [];
    const db = { prepare: () => ({ run: (...args) => rows.push(args) }) };
    const verdict = authorizeCall({
      db,
      tokenRow: tokenRow(extra),
      tool: "list_accounts",
      args: {},
    });
    assert.equal(verdict.allow, false, `${JSON.stringify(extra)} must deny`);
    assert.equal(rows.length, 1, "denial is audited");
  }
});

test("a resource rule accepts an array of allowed values", () => {
  const caps = [{ tool: "list_files", args: { provider: ["baidu", "quark"], accountId: 2 } }];
  assert.equal(capabilityAllows(caps, "list_files", { provider: "quark", accountId: 2 }).allow, true);
  assert.equal(capabilityAllows(caps, "list_files", { provider: "google", accountId: 2 }).allow, false);
});
