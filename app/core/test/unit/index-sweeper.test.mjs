import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../../src/db/index.mjs";
import * as accounts from "../../src/db/repositories/accounts.mjs";
import * as subs from "../../src/db/repositories/subscriptions.mjs";
import * as settings from "../../src/db/repositories/settings.mjs";
import * as driveIndex from "../../src/db/repositories/drive-index.mjs";
import { createIndexSweeper } from "../../src/pipeline/index-sweeper.mjs";

function setup(prefix = "ps-sweeper-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const opened = openDb({ path: join(dir, "hub.db") });
  return {
    db: opened.db,
    close: () => { opened.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

function addSubscription(db, sourceAccountId) {
  return subs.create(db, {
    sourceProvider: "baidu", sourceAccountId, targetProvider: "baidu", targetAccountId: sourceAccountId,
    name: "sampleShow", shareUrl: "u", pwdEnc: null, targetDir: "/我的转存/示例资料库",
    sourceSaveDir: "", transferMode: "native", cron: null,
  });
}

function registrySupporting(searchable) {
  return {
    can: (provider, capability) => capability === "own.search" && searchable.includes(provider),
    get: () => null,
    list: () => [],
  };
}

test("the sweep picks an account that can actually search", async () => {
  const { db, close } = setup();
  try {
    // quark first and healthy: it has no search, so picking "the first ok account"
    // made every sweep a silent no-op.
    accounts.create(db, { provider: "quark", name: "quark-main", credentialEnc: "enc" });
    const baidu = accounts.create(db, { provider: "baidu", name: "main", credentialEnc: "enc" });
    addSubscription(db, baidu);
    const asked = [];
    const sweeper = createIndexSweeper({
      db,
      registry: registrySupporting(["baidu"]),
      decryptCredential: () => "cred",
      access: {
        async ownCall(provider, accountId, capability, path, body) {
          asked.push({ provider, accountId, path, keyword: body.keyword });
          return { entries: [{ path: `/hit/${body.keyword}.pdf`, name: `${body.keyword}.pdf`, size: 1, md5: "ab" }], total: 1 };
        },
      },
      log: () => {},
    });
    const result = await sweeper.sweep();
    assert.ok(result, "the sweep ran instead of quietly returning nothing");
    assert.ok(asked.length > 0);
    assert.ok(asked.every((call) => call.provider === "baidu" && call.accountId === baidu), "queries go to the searchable account");
    assert.equal(driveIndex.stats(db, { provider: "baidu", accountId: baidu }).rows, asked.length);
    assert.ok(Number(settings.get(db, "drive_index.last_sweep_at")) > 0, "the run is stamped so a restart does not repeat it");
  } finally {
    close();
  }
});

test("a sweep is not due again until the interval passes", async () => {
  const { db, close } = setup();
  try {
    const baidu = accounts.create(db, { provider: "baidu", name: "main", credentialEnc: "enc" });
    addSubscription(db, baidu);
    const sweeper = createIndexSweeper({
      db,
      registry: registrySupporting(["baidu"]),
      decryptCredential: () => "cred",
      access: { async ownCall() { return { entries: [], total: 0 }; } },
      hours: 6,
      log: () => {},
    });
    assert.equal(sweeper.due(), true, "a fresh database is due");
    await sweeper.sweep();
    assert.equal(sweeper.due(), false, "a just-finished sweep is not due");
    settings.set(db, "drive_index.last_sweep_at", Date.now() - 7 * 3_600_000);
    assert.equal(sweeper.due(), true, "seven hours later it is due again");
    assert.ok(baidu > 0);
  } finally {
    close();
  }
});

test("no searchable account is a logged skip, not a crash", async () => {
  const { db, close } = setup();
  try {
    accounts.create(db, { provider: "quark", name: "quark-main", credentialEnc: "enc" });
    const seen = [];
    const sweeper = createIndexSweeper({
      db,
      registry: registrySupporting([]),
      decryptCredential: () => "cred",
      access: { async ownCall() { throw new Error("should not be called"); } },
      log: (level, event) => seen.push(`${level}:${event}`),
    });
    assert.equal(await sweeper.sweep(), null);
    assert.deepEqual(seen, ["warn:index_sweep.no_searchable_account"]);
  } finally {
    close();
  }
});
