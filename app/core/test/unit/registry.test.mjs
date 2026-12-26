import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../../src/db/index.mjs";
import * as providers from "../../src/db/repositories/providers.mjs";
import { ProviderClient } from "../../src/pan/provider-client.mjs";
import { ProviderRegistry } from "../../src/pan/registry.mjs";

function listen(handler) {
  return new Promise((resolve) => {
    const server = createServer(handler).listen(0, "127.0.0.1", () => resolve({
      server, url: `http://127.0.0.1:${server.address().port}`,
    }));
  });
}

function close(server) {
  server.closeAllConnections?.();
  server.close();
}

const manifests = {
  baidu: { provider: "baidu", display_name: "Baidu Pan", version: "1", capabilities: ["share.probe", "own.list"], auth_modes: ["cookie"] },
  quark: { provider: "quark", display_name: "Quark", version: "1", capabilities: ["own.upload"], auth_modes: ["cookie"] },
};

test("refresh caches manifests, capabilities and health, and persists providers", async (t) => {
  let quarkHealthy = false;
  const { server, url } = await listen((req, res) => {
    assert.equal(req.url, "/v1/manifest");
    const token = req.headers["x-adapter-token"];
    const manifest = token === "baidu-token" ? manifests.baidu
      : token === "quark-token" && quarkHealthy ? manifests.quark : null;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(manifest ? { ok: true, ...manifest } : { ok: false, code: "AUTH_EXPIRED", message: "auth failed" }));
  });
  t.after(() => close(server));

  const dir = mkdtempSync(join(tmpdir(), "ps-registry-"));
  const { db, close: closeDb } = openDb({ path: join(dir, "hub.db") });
  t.after(() => closeDb());

  const config = {
    providers: [
      { provider: "baidu", url, token: "baidu-token" },
      { provider: "quark", url, token: "quark-token" },
    ],
  };
  const registry = new ProviderRegistry({ config, db, clientFactory: (item) => new ProviderClient(item) });

  await registry.refresh();

  assert.ok(registry.get("baidu") instanceof ProviderClient);
  assert.equal(registry.get("quark").provider, "quark");
  assert.equal(registry.get("missing"), null);
  assert.equal(registry.can("baidu", "share.probe"), true);
  assert.equal(registry.can("baidu", "own.upload"), false);
  assert.equal(registry.can("quark", "own.upload"), false);
  assert.equal(registry.can("missing", "share.probe"), false);
  assert.equal(registry.manifest("baidu").version, "1");
  assert.deepEqual(registry.manifest("quark").capabilities, []);
  assert.deepEqual(registry.list(), [
    { provider: "baidu", status: "ok", error: null },
    { provider: "quark", status: "down", error: "auth failed" },
  ]);

  let rows = providers.list(db);
  assert.deepEqual(rows.map((row) => row.provider), ["baidu", "quark"]);
  assert.equal(rows[0].display_name, "Baidu Pan");
  assert.equal(rows[0].status, "ok");
  assert.deepEqual(JSON.parse(rows[0].manifest_json).capabilities, ["share.probe", "own.list"]);
  assert.equal(rows[1].display_name, "quark");
  assert.equal(rows[1].status, "down");
  assert.equal(rows[1].error, "auth failed");

  // A later refresh must flip health and capabilities back on.
  quarkHealthy = true;
  await registry.refresh();
  assert.equal(registry.can("quark", "own.upload"), true);
  assert.deepEqual(registry.list(), [
    { provider: "baidu", status: "ok", error: null },
    { provider: "quark", status: "ok", error: null },
  ]);
  rows = providers.list(db);
  assert.equal(rows[1].display_name, "Quark");
  assert.equal(rows[1].status, "ok");
  assert.equal(rows[1].error, null);
  assert.deepEqual(JSON.parse(rows[1].manifest_json).capabilities, ["own.upload"]);
});

test("a later adapter outage keeps the last known capabilities", async (t) => {
  let healthy = true;
  const { server, url } = await listen((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(healthy
      ? { ok: true, ...manifests.baidu }
      : { ok: false, code: "AUTH_EXPIRED", message: "adapter offline" }));
  });
  t.after(() => close(server));

  const dir = mkdtempSync(join(tmpdir(), "ps-registry-"));
  const { db, close: closeDb } = openDb({ path: join(dir, "hub.db") });
  t.after(() => closeDb());

  const config = { providers: [{ provider: "baidu", url, token: "baidu-token" }] };
  const registry = new ProviderRegistry({ config, db, clientFactory: (item) => new ProviderClient(item) });

  await registry.refresh();
  assert.equal(registry.can("baidu", "share.probe"), true);

  healthy = false;
  await registry.refresh();

  // Capabilities survive the outage; only health flips to down.
  assert.equal(registry.can("baidu", "share.probe"), true);
  assert.equal(registry.can("baidu", "own.list"), true);
  assert.equal(registry.can("baidu", "own.upload"), false);
  assert.equal(registry.manifest("baidu").version, "1");
  assert.deepEqual(registry.list(), [{ provider: "baidu", status: "down", error: "adapter offline" }]);

  const [row] = providers.list(db);
  assert.equal(row.status, "down");
  assert.equal(row.error, "adapter offline");
  assert.deepEqual(JSON.parse(row.manifest_json).capabilities, ["share.probe", "own.list"]);
});

test("a failing DB upsert does not mark the provider down or skip later providers", async (t) => {
  const { server, url } = await listen((req, res) => {
    const manifest = req.headers["x-adapter-token"] === "baidu-token" ? manifests.baidu : manifests.quark;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, ...manifest }));
  });
  t.after(() => close(server));

  // Upserting baidu explodes; every other provider must still be refreshed.
  const attempts = [];
  const db = {
    prepare() {
      return {
        run(provider) {
          attempts.push(provider);
          if (provider === "baidu") throw new Error("database is locked");
        },
        get() { return null; },
      };
    },
  };
  const config = {
    providers: [
      { provider: "baidu", url, token: "baidu-token" },
      { provider: "quark", url, token: "quark-token" },
    ],
  };
  const registry = new ProviderRegistry({ config, db, clientFactory: (item) => new ProviderClient(item) });

  await assert.doesNotReject(() => registry.refresh());

  assert.deepEqual(attempts, ["baidu", "quark"]);
  assert.deepEqual(registry.list(), [
    { provider: "baidu", status: "ok", error: null },
    { provider: "quark", status: "ok", error: null },
  ]);
  assert.equal(registry.can("baidu", "share.probe"), true);
  assert.equal(registry.can("quark", "own.upload"), true);
});
