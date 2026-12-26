import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const jsPath = join(dirname(fileURLToPath(import.meta.url)), "../../src/web/assets/app.js");
const source = readFileSync(jsPath, "utf8");

function slice(from, to) {
  const start = source.indexOf(from);
  assert.notEqual(start, -1, `missing start marker: ${from}`);
  const end = to === undefined ? source.length : source.indexOf(to, start);
  assert.notEqual(end, -1, `missing end marker: ${to}`);
  return source.slice(start, end);
}

test("download progress text uses the server's compactProgress shape", () => {
  const body = slice("function progressLabel(row) {", "\nfunction formatBytes(value) {");
  assert.match(body, /if \(whole > 0\) return `\$\{formatBytes\(finished\)\}\/\$\{formatBytes\(whole\)\}`;/);
  assert.match(body, /return finished > 0 \? formatBytes\(finished\) : "—";/);
  assert.doesNotMatch(body, /%\s*·/, "no percent-plus-total text left in progressLabel");
});

test("flashHit picks the visible [data-hit] node, not a hidden desktop row", () => {
  const body = slice("function flashHit() {", "\n// 首次进页面");
  assert.match(body, /\$\$\("\[data-hit\]"\)\.find\(\(node\) => node\.getClientRects\(\)\.length > 0\)/);
  assert.doesNotMatch(body, /document\.querySelector\("\[data-hit\]"\)/);
});

test("fileTools and addAccount register document listeners once and read current DOM", () => {
  const fileTools = slice("(function fileTools() {", "\n// ---------------------------------------------------------------- native share picker");
  assert.match(fileTools, /once\("file-tools#listeners", \(\) => \{/);
  assert.equal((fileTools.match(/doc\.addEventListener\("click"/g) ?? []).length, 1);
  assert.equal((fileTools.match(/doc\.addEventListener\("keydown"/g) ?? []).length, 1);
  assert.doesNotMatch(fileTools, /uploadDialog\.open/, "Escape handler must query the current #op-upload");
  assert.match(fileTools, /doc\.getElementById\("op-rename"\)/, "fill-from handler reads the current rename dialog");

  const addAccount = slice("(function addAccount() {", "\n// ---------------------------------------------------------------- build check");
  assert.match(addAccount, /once\("add-account#listeners", \(\) => \{/);
  assert.equal((addAccount.match(/document\.addEventListener\("click"/g) ?? []).length, 1);
  assert.equal((addAccount.match(/document\.addEventListener\("change"/g) ?? []).length, 1);
});

test("QR ticket polling stops when the pane is detached or regenerated", () => {
  const body = slice("const pollTicket = async (pane, token, provider, ttl, seq = 0) => {", "\n  const beginQr = async");
  assert.match(body, /const alive = \(\) => pane\.isConnected && pane\.__qrSeq === seq;/);
  assert.match(body, /clearInterval\(countdown\)/);
  assert.match(body, /clearTimeout\(timer\)/);
  assert.ok((body.match(/if \(!alive\(\)\)/g) ?? []).length >= 4, "tick, countdown and post-await paths check alive()");
  const awaitIndex = body.indexOf("await fetch(");
  assert.ok(body.indexOf("if (!alive())", awaitIndex) > awaitIndex, "fetch result is re-checked after awaiting");
});

test("locateNamedFile re-checks pathname and highlight before navigating or toasting", () => {
  const locate = slice("(function locateNamedFile() {", "\n// The server streams the shell");
  const thenIndex = locate.indexOf(".then((data) => {");
  assert.ok(thenIndex >= 0, "locate response handler exists");
  const thenPart = locate.slice(thenIndex);
  assert.match(thenPart, /location\.pathname !== "\/files"/);
  assert.match(thenPart, /new URLSearchParams\(location\.search\)\.get\("highlight"\) !== name/);
  assert.ok(thenPart.indexOf("location.pathname") < thenPart.indexOf("location.replace"), "the check precedes location.replace");
});

test("leaving a page with a dirty drawer asks first (links, GET forms, g shortcut)", () => {
  const guard = slice("function guardDirtyLeave(action) {", "\nfunction openDrawer(");
  assert.match(guard, /if \(!drawerIsDirty\(\)\)/);
  assert.match(guard, /openConfirm\(/);
  const okPart = guard.slice(guard.indexOf("onOk:"));
  assert.match(okPart, /shared\.drawerDirty = false;[\s\S]*action\(\);/);

  const partial = slice("once(\"partial-nav\", () => {", "\n})();\n})();");
  assert.equal((partial.match(/guardDirtyLeave\(\(\) =>/g) ?? []).length, 2, "link click and GET form submit are guarded");

  const keydown = slice("once(\"global#1608\", () => {", "\n// ---------------------------------------------------------------- feedback banner");
  assert.match(keydown, /guardDirtyLeave\(\(\) => \{ location\.href = href; \}\)/);
});
