import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { layout } from "../../src/web/views/layout.mjs";
import { moreButton, pageBar, table } from "../../src/web/views/ui.mjs";
import { fileTable } from "../../src/web/views/file-table.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const js = readFileSync(join(here, "../../src/web/assets/app.js"), "utf8");

function slice(from, to) {
  const start = js.indexOf(from);
  assert.notEqual(start, -1, `missing start marker: ${from}`);
  const end = js.indexOf(to, start);
  assert.notEqual(end, -1, `missing end marker: ${to}`);
  return js.slice(start, end);
}

test("signed-in layout hosts a native dialog, GSAP before app.js, and no mscrim", () => {
  const html = layout({
    title: "概览", body: "<div class=\"page\">x</div>", csrf: "c",
    current: "/", signedIn: true, counts: {},
  });
  assert.match(html, /<dialog class="modal" id="modal" aria-labelledby="modal-title"><\/dialog>/);
  assert.doesNotMatch(html, /id="mscrim"/);
  assert.match(html, /<meta name="theme-color" content="#101318">/);
  const gsapAt = html.search(/<script src="\/assets\/gsap\.min\.js\?v=[a-z0-9]+" defer><\/script>/);
  const appAt = html.search(/<script src="\/assets\/app\.js\?v=[a-z0-9]+" defer><\/script>/);
  assert.ok(gsapAt > -1, "GSAP is self-hosted with a cache-busting hash");
  assert.ok(appAt > -1, "app.js is still loaded");
  assert.ok(gsapAt < appAt, "GSAP loads before app.js");
  assert.match(html, /<button class="ibtn" type="button" data-act="theme"/);
});

test("menu triggers start with aria-expanded=false", () => {
  assert.match(moreButton("menu-1"), /^<button[^>]*data-menu-for="menu-1"[^>]*aria-expanded="false"/);
  const html = layout({
    title: "概览", body: "<div class=\"page\">x</div>", csrf: "c",
    current: "/", signedIn: true, counts: {},
  });
  assert.match(html, /<button[^>]*data-menu-for="nav"[^>]*aria-expanded="false"/);
});

test("pageBar wraps non-empty actions in .bar-actions and omits the wrapper when empty", () => {
  const withActions = pageBar({
    title: "订阅", count: 3,
    actions: '<a class="btn primary sm" href="/subscriptions/new">新建</a>',
  });
  assert.match(withActions, /<h1><span class="ttl ell">订阅<\/span><span class="cnt">3<\/span><\/h1>/);
  assert.match(withActions, /<span class="grow"><\/span><div class="bar-actions"><a class="btn primary sm" href="\/subscriptions\/new">新建<\/a><\/div>/);
  const noActions = pageBar({ title: "设置" });
  assert.doesNotMatch(noActions, /bar-actions/);
});

test("sortable table headers use a native button and no th tabindex/role", () => {
  const html = table({
    cols: [{ label: "名称" }, { label: "大小", width: 100 }, { label: "", width: 48, cls: "act" }],
    rows: ["<tr><td>a</td><td>1 B</td><td>x</td></tr>"],
  });
  assert.match(html, /<th class="sortable" data-sort="0" aria-sort="none"><button class="sorth" type="button">名称<\/button><span class="colrs"/);
  assert.match(html, /<th class="c100 sortable" data-sort="1" aria-sort="none"><button class="sorth" type="button">大小<\/button><span class="colrs"/);
  assert.doesNotMatch(html, /<th[^>]*(?:tabindex|role="columnheader")/);
  assert.doesNotMatch(html, /↕/);
  const act = html.match(/<th[^>]*class="[^"]*act[^"]*"[^>]*>[\s\S]*?<\/th>/)?.[0] ?? "";
  assert.ok(act);
  assert.doesNotMatch(act, /sorth|data-sort|tabindex/);
});

test("fileTable sortable headers use the same native button.sorth as table()", () => {
  const html = fileTable({
    sortDefault: "3:desc",
    columns: [{ label: "名称", sort: 1 }, { label: "大小", sort: 3, cls: "c100" }, { label: "", cls: "act" }],
    rows: "<tr><td>x</td></tr>",
  });
  assert.match(html, /<th class="sortable" data-sort="1" aria-sort="none" data-col-min="160"><button class="sorth" type="button">名称<\/button>/);
  assert.match(html, /<th class="sortable c100" data-sort="3" aria-sort="none"><button class="sorth" type="button">大小<\/button>/);
  assert.doesNotMatch(html, /<th[^>]*(?:tabindex|role="columnheader")/);
  assert.doesNotMatch(html, /↕/);
});

test("theme sync updates icon, label, meta and uses view transitions without a toast", () => {
  const theme = slice("// ---------------------------------------------------------------- theme", "// ---------------------------------------------------------------- toast");
  assert.match(theme, /#101318/);
  assert.match(theme, /#f7f7f8/);
  assert.match(theme, /syncThemeControls/);
  assert.match(theme, /#i-sun/);
  assert.match(theme, /#i-moon/);
  assert.match(theme, /setAttribute\("aria-label"/);
  assert.match(theme, /startViewTransition/);
  assert.match(theme, /reduceMotion/);
  assert.doesNotMatch(theme, /\btoast\(/);
  const toggle = slice("function toggleTheme() {", "// ---------------------------------------------------------------- toast");
  assert.doesNotMatch(toggle, /toast\(/);
  assert.match(toggle, /applyTheme\(next\)/);
});

test("native modal opens with showModal, closes with close, and cleanups on close", () => {
  assert.doesNotMatch(js, /mscrim/);
  const modal = slice("// ---------------------------------------------------------------- modal", "// ---------------------------------------------------------------- health checks");
  assert.match(modal, /modal\.showModal\(\)/);
  assert.match(modal, /modal\.close\(\)/);
  assert.match(modal, /heading\.id = "modal-title"|modal-title/);
  assert.match(modal, /modal#close/);
  assert.match(modal, /addEventListener\("close"/);
  assert.match(modal, /cleanupModal/);
  const openConfirm = slice("function openConfirm(", "// ---------------------------------------------------------------- health checks");
  assert.match(openConfirm, /openModalDialog/);
  assert.match(openConfirm, /shared\.modalOnOk/);
});

test("shortcuts and WebDAV password use the native modal helper", () => {
  const shortcuts = slice("function showShortcuts() {", "const GO_TARGETS");
  assert.match(shortcuts, /openModalDialog\(modal, heading, "kbdp"\)/);
  assert.match(shortcuts, /heading\.id = "modal-title"|openModalDialog/);
  const dav = slice("function showWebdavPassword(", "async function revealWebdavPassword");
  assert.match(dav, /openModalDialog\(modal, heading, "dav-modal"\)/);
  assert.match(dav, /heading\.id = "modal-title"|openModalDialog/);
  assert.doesNotMatch(dav, /mscrim/);
});

test("modal backdrop click closes only outside the dialog rectangle", () => {
  const clicks = slice('once("global#612"', 'once("global#750"');
  assert.match(clicks, /target\.closest\("dialog\.modal"\)/);
  assert.match(clicks, /getBoundingClientRect\(\)/);
  assert.match(clicks, /clientX < box\.left/);
  assert.match(clicks, /closeModal\(\)/);
});

test("drawer sets inert and aria-label on open and restores inert/focus on close", () => {
  const open = slice("function openDrawer(", "\n// Set once the operator confirmed");
  assert.match(open, /\.app, \.mnav/);
  assert.match(open, /setAttribute\("inert", ""\)/);
  assert.match(open, /setAttribute\("aria-label", /);
  assert.match(open, /shared\.drawerReturnFocus/);
  assert.match(open, /returnFocus/);
  assert.match(open, /tabindex/);
  const close = slice("function closeDrawer(", "// ---------------------------------------------------------------- typing helpers");
  assert.match(close, /removeAttribute\("inert"\)/);
  assert.match(close, /shared\.drawerReturnFocus/);
  assert.match(close, /\.closest\("\[inert\]"\)/);
  assert.match(close, /focus/);
  assert.match(close, /history\.back\(\)/);
});

test("pointer drawer close quiets returned-focus chrome while keyboard keeps it", () => {
  const close = slice("function closeDrawer(", "// ---------------------------------------------------------------- typing helpers");
  assert.match(close, /shared\.lastInput/);
  assert.match(close, /data-quiet-focus/);
  assert.match(js, /once\("input-modality"/);
  assert.match(js, /pointerdown[^\n]*shared\.lastInput = "pointer"/);
  assert.match(js, /keydown[^\n]*shared\.lastInput = "keyboard"/);
});

test("menu syncs aria-expanded, menuitem role, transform-origin and restoreFocus", () => {
  const menu = slice("function closeMenu(", "// ---------------------------------------------------------------- account context");
  assert.match(menu, /function closeMenu\(\{ restoreFocus = false \} = \{\}\)/);
  assert.match(menu, /\[data-menu-for\]\[aria-expanded="true"\]/);
  assert.match(menu, /setAttribute\("aria-expanded", "false"\)/);
  assert.match(menu, /restoreFocus/);
  assert.match(menu, /setAttribute\("aria-expanded", "true"\)/);
  assert.match(menu, /setAttribute\("role", "menuitem"\)/);
  assert.match(menu, /transformOrigin/);
  assert.match(menu, /shared\.menuTrigger/);
  const clicks = slice('once("global#612"', 'once("global#750"');
  assert.match(clicks, /closeMenu\(\{ restoreFocus: true \}\)/);
  const keydown = slice('once("global#1608"', "// ---------------------------------------------------------------- feedback banner");
  assert.match(keydown, /closeMenu\(\{ restoreFocus: true \}\)/);
  assert.match(keydown, /matches\(":modal"\)/);
});

test("sorting clicks a native button.sorth and global Enter/Space th keydown is gone", () => {
  const sort = slice('once("global#847"', "// ---------------------------------------------------------------- column widths");
  assert.match(sort, /button\.sorth/);
  assert.match(sort, /closest\("th\[data-sort\]"\)/);
  assert.doesNotMatch(js, /global#854/);
  assert.doesNotMatch(js, /event\.key !== "Enter" && event\.key !== " "/);
  const colKeys = slice('once("global#1057"', "initColumns();");
  assert.match(colKeys, /data-col-resize/);
  assert.match(colKeys, /ArrowLeft/);
});

test("busy states keep the icon/label and use classes plus aria-busy", () => {
  const busy = slice("function busy(button, on) {", "async function checkProvider");
  assert.match(busy, /is-busy/);
  assert.match(busy, /aria-busy/);
  assert.match(busy, /disabled/);
  assert.doesNotMatch(busy, /innerHTML|textContent/);
  const submit = slice("function busySubmit(", 'once("submit#busy"');
  assert.match(submit, /is-busy/);
  assert.match(submit, /aria-busy/);
  assert.match(submit, /data-busy-submit/);
  assert.match(submit, /is-busy/);
  assert.doesNotMatch(submit, /textContent\s*=|dataset\.label|处理中/);
  const dav = slice("async function revealWebdavPassword(", "// ---------------------------------------------------------------- clicks");
  assert.match(dav, /busy\(button, true\)/);
  assert.match(dav, /busy\(button, false\)/);
  assert.doesNotMatch(dav, /button\.textContent\s*=/);
});

test("copy success flashes a check on the button while keeping the toast", () => {
  const flash = slice("function flashCopied(", "// The WebDAV password is stored encrypted");
  assert.match(flash, /dataset\.copied/);
  assert.match(flash, /#i-check/);
  assert.match(flash, /setTimeout/);
  const clicks = slice('once("global#612"', 'once("global#750"');
  assert.match(clicks, /if \(ok\) flashCopied\(copyButton\)/);
  assert.match(clicks, /toast\(ok/);
});

test("GSAP entrance is optional, respects reduced motion and is reverted before navigation", () => {
  const motion = slice("// ---------------------------------------------------------------- motion", "// ---------------------------------------------------------------- boot");
  assert.match(motion, /globalThis\.gsap/);
  assert.match(motion, /reduceMotion\(\)/);
  assert.match(motion, /gsap\.context/);
  assert.match(motion, /fromTo/);
  assert.match(motion, /opacity: 0, y: 8/);
  assert.match(motion, /duration: 0\.32/);
  assert.match(motion, /stagger: 0\.04/);
  assert.match(motion, /clearProps/);
  assert.match(motion, /shared\.gsapCtx/);
  assert.match(motion, /skipEntranceOnce/);
  const nav = slice("async function go(", 'once("partial-nav"');
  assert.match(nav, /skipEntranceOnce = usingVT/);
  assert.match(nav, /revertGsap\(\)/);
  assert.match(nav, /startViewTransition/);
  assert.match(nav, /reduceMotion\(\)/);
  assert.match(nav, /syncThemeControls\(currentTheme\(\)\)/);
  assert.match(nav, /mine !== token/);
  assert.match(js, /playPageEntrance\(\);/);
});
