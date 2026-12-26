import test from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../../src/config.mjs";

const base = {
  APP_SECRET: "x".repeat(40),
  BAIDU_ADAPTER_URL: "http://baidu-adapter:8099",
  BAIDU_ADAPTER_TOKEN: "baidu-token",
  QUARK_ADAPTER_URL: "http://quark-adapter:8099",
  QUARK_ADAPTER_TOKEN: "quark-token",
};

test("parses provider list", () => {
  const cfg = loadConfig({ ...base, PROVIDERS: "baidu,quark" });
  assert.deepEqual(cfg.providers.map((p) => p.provider), ["baidu", "quark"]);
  assert.equal(cfg.providers[0].url, "http://baidu-adapter:8099");
  assert.equal(cfg.providers[1].token, "quark-token");
});

test("rejects a missing adapter token", () => {
  assert.throws(() => loadConfig({ ...base, PROVIDERS: "baidu", BAIDU_ADAPTER_TOKEN: "" }), /BAIDU_ADAPTER_TOKEN/);
});
