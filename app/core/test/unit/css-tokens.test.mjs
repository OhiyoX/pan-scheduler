import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const cssPath = join(dirname(fileURLToPath(import.meta.url)), "../../src/web/assets/app.css");

// An undefined custom property is not a parse error: the declaration is dropped
// at computed-value time, so a dialog styled with `background: var(--white)`
// silently renders transparent. That is invisible in tests and only shows up in
// a screenshot, so the palette reference check lives here.
test("every custom property the stylesheet uses is defined", () => {
  const css = readFileSync(cssPath, "utf8");
  const defined = new Set([...css.matchAll(/(--[a-z0-9-]+)\s*:/g)].map((m) => m[1]));
  const used = [...new Set([...css.matchAll(/var\((--[a-z0-9-]+)/g)].map((m) => m[1]))];
  assert.ok(used.length > 20, "the stylesheet keeps using the palette");
  assert.deepEqual(used.filter((name) => !defined.has(name)), []);
});

test("dialogs paint an opaque surface", () => {
  const css = readFileSync(cssPath, "utf8");
  const block = css.slice(css.indexOf(".dialog{"), css.indexOf(".dialog::backdrop"));
  assert.match(block, /background:\s*var\(--(elev|pane|surface)\)/, "the dialog background resolves to a colour");
});
