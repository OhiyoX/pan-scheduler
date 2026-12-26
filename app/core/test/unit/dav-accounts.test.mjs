import test from "node:test";
import assert from "node:assert/strict";
import { accountMounts } from "../../src/web/dav-accounts.mjs";

test("account folders are cleaned, unique and stable by account id", () => {
  const mounts = accountMounts([
    { id: 2, name: "主号", provider: "quark", status: "ok" },
    { id: 1, name: "主号", provider: "baidu", status: "expired" },
    { id: 3, name: "a/b\\c\u0000", provider: "baidu", status: "ok" },
    { id: 4, name: "..", provider: "baidu", status: "ok" },
  ]);
  assert.deepEqual(mounts.map((m) => m.folder),
    ["主号", "主号 (2)", "a b c", "账号 4"]);
  assert.deepEqual(mounts.map((m) => m.accountId), [1, 2, 3, 4]);
  assert.equal(mounts[2].name, "a/b\\c\u0000", "the original account name is kept in name");
});

test("Windows-illegal characters are removed and long names are bounded", () => {
  const mounts = accountMounts([
    { id: 1, name: "a:b*c?d\"e<f>g|h", provider: "baidu", status: "ok" },
    { id: 2, name: "x".repeat(90), provider: "baidu", status: "ok" },
  ]);
  assert.equal(mounts[0].folder, "a b c d e f g h");
  assert.equal(mounts[1].folder.length, 80, "a folder never exceeds the 80-character cap");
});
