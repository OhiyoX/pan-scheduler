import test from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../../src/config.mjs";

const base = {
  APP_SECRET: "x".repeat(40),
  ADMIN_PASSWORD: "initial-password",
  BAIDU_ADAPTER_URL: "http://baidu-adapter:8099",
  BAIDU_ADAPTER_TOKEN: "baidu-token",
  QUARK_ADAPTER_URL: "http://quark-adapter:8099",
  QUARK_ADAPTER_TOKEN: "quark-token",
  DATA_DIR: "./tmp-data",
  DOWNLOAD_ROOT: "./tmp-downloads",
};

test("loadConfig applies defaults", () => {
  const cfg = loadConfig(base);
  assert.equal(cfg.port, 5277);
  assert.equal(cfg.sessionTtlMs, 12 * 60 * 60 * 1000);
  // Legacy factory keys are gone: nothing in src/ reads them.
  for (const dead of ["panShareProvider", "panOwnProvider", "baidupcsGoBin", "logLevel"]) {
    assert.equal(dead in cfg, false, `${dead} is not part of the config shape`);
  }
  assert.deepEqual(cfg.providers.map((p) => p.provider), ["baidu", "quark"]);
});

test("loadConfig gives the OAuth fields safe, env-independent defaults", () => {
  const cfg = loadConfig(base);
  assert.equal(cfg.publicBaseUrl, "");
  assert.equal(cfg.production, false);
  assert.equal(cfg.auditRetentionDays, 90);
  assert.equal(cfg.adminSessionTtlMs, 4 * 60 * 60 * 1000);
  assert.equal(cfg.userSessionTtlMs, 12 * 60 * 60 * 1000);
  assert.equal(cfg.oauthFormBytes, 16 * 1024);

  const explicit = loadConfig({
    ...base,
    PUBLIC_BASE_URL: "https://pan.example/",
    NODE_ENV: "production",
    AUDIT_RETENTION_DAYS: "30",
    OAUTH_FORM_BYTES: "8192",
  });
  assert.equal(explicit.publicBaseUrl, "https://pan.example", "the URL is normalised to its origin");
  assert.equal(explicit.production, true);
  assert.equal(explicit.auditRetentionDays, 30);
  assert.equal(explicit.oauthFormBytes, 8192);
});

test("loadConfig reads the WebDAV transfer cap and keeps a long default", () => {
  assert.equal(loadConfig(base).webdavTransferTimeoutMs, 6 * 60 * 60 * 1000);
  assert.equal(
    loadConfig({ ...base, WEBDAV_TRANSFER_TIMEOUT_MS: "7200000" }).webdavTransferTimeoutMs,
    7_200_000,
  );
  // The handler clamps this (src/web/routes/dav-internal.mjs), so a nonsense
  // value never becomes "no cap".
  assert.equal(loadConfig({ ...base, WEBDAV_TRANSFER_TIMEOUT_MS: "abc" }).webdavTransferTimeoutMs, 6 * 60 * 60 * 1000);
});

test("production requires an explicit root PUBLIC_BASE_URL", () => {
  assert.throws(() => loadConfig({ ...base, NODE_ENV: "production" }), /PUBLIC_BASE_URL/);
  assert.throws(
    () => loadConfig({ ...base, PUBLIC_BASE_URL: "https://pan.example/sub" }),
    /PUBLIC_BASE_URL/,
  );
  assert.throws(
    () => loadConfig({ ...base, NODE_ENV: "production", PUBLIC_BASE_URL: "http://pan.example" }),
    /https/,
  );
  const cfg = loadConfig({ ...base, NODE_ENV: "production", PUBLIC_BASE_URL: "https://pan.example" });
  assert.equal(cfg.publicBaseUrl, "https://pan.example");
});

test("loadConfig rejects a short APP_SECRET", () => {
  assert.throws(() => loadConfig({ ...base, APP_SECRET: "short" }), /APP_SECRET/);
});
