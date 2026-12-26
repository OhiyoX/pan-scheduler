import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../../src/db/index.mjs";
import * as tokens from "../../src/db/repositories/tokens.mjs";
import { hashToken, mintToken } from "../../src/auth/crypto.mjs";
import { createServer } from "../../src/web/server.mjs";
import { listenFetchable } from "../helpers/listen.mjs";

const config = { appSecret: "x".repeat(40), sessionTtlMs: 3600_000, port: 0, uploadRoots: [] };

async function start(t) {
  const dir = mkdtempSync(join(tmpdir(), "mcp-http-"));
  let opened = null;
  let server = null;
  t.after(async () => {
    if (server) {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
    opened?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  opened = openDb({ path: join(dir, "hub.db") });
  const services = {
    registry: {
      can: () => true,
      get: () => null,
      list: () => [{ provider: "baidu", status: "ok" }, { provider: "quark", status: "ok" }],
    },
    runner: { run: async () => ({ runId: 1 }) },
    decryptCredential: (blob) => blob,
  };
  const app = createServer({ config, db: opened.db, services });
  server = await listenFetchable(app);
  const base = `http://127.0.0.1:${server.address().port}`;
  const token = mintToken();
  const tokenId = tokens.create(opened.db, { label: "pi", prefix: token.slice(0, 8), hash: hashToken(token) });
  return { base, db: opened.db, token, tokenId };
}

// The SDK's streamable HTTP transport insists on both content types; JSON mode
// answers with `application/json` instead of an SSE stream.
function rpc(base, token, body) {
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (token) headers.authorization = `Bearer ${token}`;
  return fetch(`${base}/mcp`, { method: "POST", headers, body: JSON.stringify(body) });
}

test("POST /mcp without a bearer token is refused", async (t) => {
  const { base } = await start(t);
  const res = await rpc(base, null, { jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.equal(res.status, 401);
  assert.match(res.headers.get("content-type"), /^application\/json/);
  assert.deepEqual(await res.json(), { error: "unauthorized" });
});

test("POST /mcp with an unknown token is refused", async (t) => {
  const { base } = await start(t);
  const res = await rpc(base, "bp_not-a-real-token", { jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.equal(res.status, 401);
  assert.deepEqual(await res.json(), { error: "unauthorized" });
});

test("POST /mcp with a revoked token is refused", async (t) => {
  const { base, db, token, tokenId } = await start(t);
  tokens.revoke(db, tokenId);
  const res = await rpc(base, token, { jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.equal(res.status, 401);
  assert.deepEqual(await res.json(), { error: "unauthorized" });
});

test("a 401 drains the request body so the JSON response is delivered", async (t) => {
  const { base } = await start(t);
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "get_health", arguments: { pad: "x".repeat(200_000) } },
    }),
  });
  assert.equal(res.status, 401);
  assert.match(res.headers.get("content-type"), /^application\/json/);
  assert.deepEqual(await res.json(), { error: "unauthorized" });
});

test("a valid token can list tools and call get_health", async (t) => {
  const { base, token } = await start(t);

  const listed = await rpc(base, token, { jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.equal(listed.status, 200);
  assert.match(listed.headers.get("content-type"), /^application\/json/);
  const body = await listed.json();
  assert.equal(body.error, undefined);
  const names = body.result.tools.map((tool) => tool.name);
  for (const expected of ["list_providers", "create_subscription", "list_relays", "upload_local", "get_upload_status",
    "preview_subscription", "transfer_share_items", "enqueue_download",
    "search_drive", "list_recycle", "list_revisions", "file_info"]) {
    assert.ok(names.includes(expected), `tools/list includes ${expected}`);
  }
  // 工具数随能力面增长：这条断言的意义是「有人加了工具就必须来这里确认一遍」，
  // 而不是把数字钉死。新加的能力见 test/unit/mcp-capability-surface.test.mjs 的覆盖表。
  // 61 tools minus the 6 admin-only ones: an agent key must not even see them.
  assert.equal(names.length, 55);
  for (const added of ["preview_filters", "set_subscription_filters", "subscription_item_action",
    "native_subscription_action", "import_native_subscriptions", "sweep_search_index",
    "check_provider", "check_account"]) {
    assert.ok(names.includes(added), `${added} covers a route that had no MCP entry`);
  }
  for (const adminOnly of ["list_audit", "create_account", "upload_account_credential",
    "toggle_account_status", "start_account_login", "get_account_login"]) {
    assert.ok(!names.includes(adminOnly), `${adminOnly} is admin-only and must not be advertised`);
  }
  assert.ok(!names.some((name) => /token|grant/i.test(name)), "MCP never manages its own permissions");
  assert.ok(names.includes("suggest_placement"), "agents can ask where a file would go");
  assert.ok(names.includes("apply_placement"), "and record the decision they made");
  assert.ok(names.includes("suggest_save_dirs"), "agents get the same directory advice the form shows");
  const remove = body.result.tools.find((tool) => tool.name === "remove");
  assert.equal(remove.inputSchema.properties.confirm.type, "string");
  const create = body.result.tools.find((tool) => tool.name === "create_subscription");
  assert.ok(create.inputSchema.properties.downloadEnabled, "create_subscription exposes downloadEnabled");
  assert.ok(create.inputSchema.properties.downloadSubdir, "create_subscription exposes downloadSubdir");
  const listDownloads = body.result.tools.find((tool) => tool.name === "list_downloads");
  assert.equal(listDownloads.inputSchema.properties.limit.maximum, 200);
  assert.equal(listDownloads.inputSchema.properties.limit.minimum, 1);

  const called = await rpc(base, token, {
    jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_health", arguments: {} },
  });
  assert.equal(called.status, 200);
  const result = await called.json();
  const payload = result.result.content[0];
  assert.equal(payload.type, "text");
  const health = JSON.parse(payload.text);
  assert.equal(health.status, "ok");
  assert.equal(health.providers.ok, 2);
});

test("a failing tool call reports the error code without a stack", async (t) => {
  const { base, token } = await start(t);

  const called = await rpc(base, token, {
    jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_account", arguments: { id: 999 } },
  });
  assert.equal(called.status, 200);
  const result = await called.json();
  assert.equal(result.result.isError, true);
  const payload = JSON.parse(result.result.content[0].text);
  assert.equal(payload.error, "NOT_FOUND");
  assert.ok(!String(result.result.content[0].text).includes("    at "), "no stack trace");
});

test("GET /mcp is refused with 405 and an allow header", async (t) => {
  const { base, token } = await start(t);
  const res = await fetch(`${base}/mcp`, {
    headers: { authorization: `Bearer ${token}`, accept: "application/json, text/event-stream" },
  });
  assert.equal(res.status, 405);
  assert.equal(res.headers.get("allow"), "POST");
});
