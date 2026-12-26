import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { ProviderClient } from "../../src/pan/provider-client.mjs";
import {
  AuthExpired, CapabilityUnsupported, HubError, NotFound, RateLimited, ShareInvalid, UpstreamError,
} from "../../src/util/errors.mjs";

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

test("sends adapter token and maps error codes", async () => {
  const { server, url } = await listen((req, res) => {
    assert.equal(req.headers["x-adapter-token"], "secret");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, items: [] }));
  });
  const client = new ProviderClient({ provider: "baidu", url, token: "secret" });
  assert.deepEqual((await client.call("POST", "/v1/share/probe", {})).items, []);
  close(server);

  const bad = await listen((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: false, code: "AUTH_EXPIRED", message: "expired" }));
  });
  const client2 = new ProviderClient({ provider: "baidu", url: bad.url, token: "secret" });
  await assert.rejects(() => client2.call("POST", "/v1/share/probe", {}), AuthExpired);
  close(bad.server);
});

test("manifest fetches /v1/manifest with the adapter token", async () => {
  let seenPath = null;
  const { server, url } = await listen((req, res) => {
    seenPath = req.url;
    assert.equal(req.headers["x-adapter-token"], "secret");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, provider: "quark", capabilities: ["own.upload"] }));
  });
  const client = new ProviderClient({ provider: "quark", url: `${url}/`, token: "secret" });
  const manifest = await client.manifest();
  assert.equal(seenPath, "/v1/manifest");
  assert.deepEqual(manifest.capabilities, ["own.upload"]);
  close(server);
});

test("error codes map to typed errors", async () => {
  const cases = [
    ["AUTH_EXPIRED", AuthExpired],
    ["SHARE_INVALID", ShareInvalid],
    ["RATE_LIMITED", RateLimited],
    ["NOT_FOUND", NotFound],
    ["CAPABILITY_UNSUPPORTED", CapabilityUnsupported],
    ["UPSTREAM_ERROR", UpstreamError],
  ];
  const { server, url } = await listen((req, res) => {
    const code = req.url.slice(1);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: false, code, message: `mapped ${code}` }));
  });
  const client = new ProviderClient({ provider: "baidu", url, token: "secret" });
  for (const [code, ErrorClass] of cases) {
    await assert.rejects(
      () => client.call("POST", `/${code}`, {}),
      (error) => error instanceof ErrorClass && error.code === code,
    );
  }
  close(server);
});

test("unknown adapter codes surface as HubError carrying the adapter code", async () => {
  const { server, url } = await listen((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: false, code: "TEAPOT", message: "short and stout" }));
  });
  const client = new ProviderClient({ provider: "baidu", url, token: "secret" });
  await assert.rejects(
    () => client.call("POST", "/v1/own/ls", {}),
    (error) => error instanceof HubError && error.code === "TEAPOT" && error.message === "short and stout",
  );
  close(server);
});
