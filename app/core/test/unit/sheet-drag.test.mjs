import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { drawerTemplate } from "../../src/web/views/ui.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const css = readFileSync(join(here, "../../src/web/assets/app.css"), "utf8");
const js = readFileSync(join(here, "../../src/web/assets/app.js"), "utf8");

function slice(from, to) {
  const start = js.indexOf(from);
  assert.notEqual(start, -1, `missing start marker: ${from}`);
  const end = js.indexOf(to, start);
  assert.notEqual(end, -1, `missing end marker: ${to}`);
  return js.slice(start, end);
}

function mediaBlocks(predicate) {
  const out = [];
  let at = 0;
  while ((at = css.indexOf("@media", at)) !== -1) {
    const open = css.indexOf("{", at);
    const head = css.slice(at, open);
    if (!(typeof predicate === "function" ? predicate(head) : predicate.test(head))) {
      at = open + 1;
      continue;
    }
    let depth = 0;
    for (let i = open; i < css.length; i += 1) {
      if (css[i] === "{") depth += 1;
      else if (css[i] === "}") {
        depth -= 1;
        if (depth === 0) {
          out.push(css.slice(open + 1, i));
          at = i + 1;
          break;
        }
      }
    }
  }
  return out;
}

test("drawer templates start with a real mobile sheet handle button", () => {
  const html = drawerTemplate("run-1", '<header class="bar"><h1>x</h1></header>');
  assert.match(
    html,
    /^<template data-drawer="run-1"><button class="sheet-handle" type="button" data-sheet-handle aria-label="收起详情"><span aria-hidden="true"><\/span><\/button><header/,
  );
});

test("mobile sheet handle is touch-ready and drag state disables transitions", () => {
  const mobile = mediaBlocks((head) => /max-width:\s*720px/.test(head)).join("\n");
  assert.match(css, /\.sheet-handle\{display:none\}/);
  assert.match(mobile, /\.sheet-handle\{[^}]*display:flex/);
  assert.match(mobile, /\.sheet-handle\{[^}]*touch-action:none/);
  assert.match(mobile, /\.sheet-handle\{[^}]*user-select:none/);
  assert.match(mobile, /\.sheet-handle\{[^}]*cursor:grab/);
  assert.match(mobile, /\.sheet-handle>span\{[^}]*width:36px[^}]*height:4px/);
  assert.match(css, /\.drawer\.dragging\{transition:none\}/);
  assert.doesNotMatch(css, /\.drawer::before\{/);
});

test("drawer open initializes drag and the handler supports drag, dismiss and snap back", () => {
  const open = slice("function openDrawer(", "\n// Set once the operator confirmed");
  assert.match(open, /initSheetDrag\(drawer\)/);
  const drag = slice("function initSheetDrag(", "// ---------------------------------------------------------------- typing helpers");
  assert.match(drag, /matchMedia\("\(max-width:\s*720px\)"\)/);
  assert.match(drag, /pointerdown/);
  assert.match(drag, /setPointerCapture/);
  assert.match(drag, /pointermove/);
  assert.match(drag, /pointerup/);
  assert.match(drag, /pointercancel/);
  assert.match(drag, /classList\.add\("dragging"\)/);
  assert.match(drag, /translateY\(/);
  assert.match(drag, /closeDrawer\(\)/);
  assert.match(drag, /style\.transform|removeProperty\("transform"\)/);
});

test("drawer item and error text wraps instead of overflowing horizontally", () => {
  assert.match(css, /\.ditem\{[^}]*overflow-wrap:anywhere/);
  const rule = css.match(/\.ditem \.st\.danger,\s*\.kv \.st\.danger,\s*\.mcards \.mc \.b > div\.st\.danger\{([^}]*)\}/)?.[1] ?? "";
  assert.match(rule, /white-space:normal/);
  assert.match(rule, /overflow-wrap:anywhere/);
  assert.match(rule, /max-width:100%/);
});
