// A classic script shares the global scope with itself: partial navigation
// re-executes this file, and a second `const doc = ...` would be a redeclaration
// error. The whole file lives in one IIFE so it can run again on a fresh DOM.
(function () {
// Progressive enhancement only: every page works as a plain server-rendered
// document. This file adds the drawer, the row menus, the confirm dialog, the
// theme toggle and the polling that keeps long-running work visible.
//
// The CSP forbids inline scripts and inline styles, so nothing here depends on
// either: panels arrive in <template> elements rendered by the server.

const doc = document;
const $ = (selector, root = doc) => root.querySelector(selector);
const $$ = (selector, root = doc) => [...root.querySelectorAll(selector)];
const THEME_KEY = "pan-scheduler.theme";

// ---------------------------------------------------------------- once per page life
// A partial navigation (bottom of this file) re-executes this script instead of
// reloading the document. Page-scoped modules rebind to the fresh DOM, but a
// listener on `document`/`window` or a timer would stack up once per navigation --
// so the globals register through `once`, keyed on a name that survives the
// re-execution (the key set lives on `window`).
const onceKeys = (globalThis.__panOnce ??= new Set());
function once(key, fn) {
  if (onceKeys.has(key)) return;
  onceKeys.add(key);
  fn();
}
// Mutable state shared by every execution of this file: a once-registered
// listener keeps its first closure, while a partial navigation swaps the DOM
// and runs the rest again.
const shared = (globalThis.__panShared ??= {
  drawerDirty: false,
  drawerDirtyPrompt: false,
  currentSheetId: null,
  allowPopClose: false,
  modalOnOk: null,
  toastTimer: null,
  goPending: 0,
  picks: [],
  tabActive: new Map(),
  baseWidths: new WeakMap(),
  menuTrigger: null,
  drawerReturnFocus: null,
  gsapCtx: null,
  skipEntranceOnce: false,
  lastInput: "pointer",
});

once("input-modality", () => {
  doc.addEventListener("pointerdown", () => { shared.lastInput = "pointer"; }, true);
  doc.addEventListener("keydown", () => { shared.lastInput = "keyboard"; }, true);
});

// ---------------------------------------------------------------- theme
const THEME_META = { dark: "#101318", light: "#f7f7f8" };

function storedTheme() {
  try {
    return localStorage.getItem(THEME_KEY);
  } catch {
    return null;
  }
}

function currentTheme() {
  return doc.documentElement.dataset.theme
    || (matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark");
}

function reduceMotion() {
  return matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function syncThemeControls(theme) {
  const nextLabel = theme === "dark" ? "浅色" : "深色";
  const iconHref = theme === "dark" ? "#i-sun" : "#i-moon";
  const roots = [doc];
  for (const template of $$("template[data-menu]")) roots.push(template.content);
  for (const root of roots) {
    for (const button of root.querySelectorAll("[data-act=theme]")) {
      for (const use of button.querySelectorAll("use")) use.setAttribute("href", iconHref);
      button.setAttribute("aria-label", `切换到${nextLabel}主题`);
      button.title = `切换到${nextLabel}主题（t）`;
    }
  }
}

function applyTheme(theme) {
  doc.documentElement.dataset.theme = theme;
  const meta = $('meta[name="theme-color"]');
  if (meta) meta.content = THEME_META[theme] ?? THEME_META.dark;
  try {
    localStorage.setItem(THEME_KEY, theme);
  } catch {
    // private mode: the choice simply does not survive a reload
  }
  syncThemeControls(theme);
}

const saved = storedTheme();
if (saved === "light" || saved === "dark") {
  applyTheme(saved);
} else {
  const initialTheme = currentTheme();
  const meta = $('meta[name="theme-color"]');
  if (meta) meta.content = THEME_META[initialTheme] ?? THEME_META.dark;
  syncThemeControls(initialTheme);
}

function toggleTheme() {
  const next = currentTheme() === "dark" ? "light" : "dark";
  if (typeof doc.startViewTransition === "function" && !reduceMotion()) {
    try {
      doc.startViewTransition(() => applyTheme(next));
      return;
    } catch {
      // fall through to an immediate update
    }
  }
  applyTheme(next);
}

// ---------------------------------------------------------------- toast
function toast(message, { err = false, ms = 3200 } = {}) {
  const node = $("#toast");
  if (!node) return;
  node.className = `toast on${err ? " err" : ""}`;
  const glyph = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
  glyph.setAttribute("class", "i");
  const use = doc.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", err ? "#i-alert" : "#i-checkc");
  glyph.append(use);
  const text = doc.createElement("span");
  text.textContent = message;
  node.replaceChildren(glyph, text);
  clearTimeout(shared.toastTimer);
  shared.toastTimer = setTimeout(() => node.classList.remove("on"), ms);
}

// ---------------------------------------------------------------- modal
function cleanupModal(modal) {
  if (!modal) return;
  modal.className = "modal";
  modal.replaceChildren();
  modal.removeAttribute("open");
  delete modal.dataset.type;
  shared.modalOnOk = null;
}

function closeModal() {
  const modal = $("#modal");
  if (!modal) return;
  if (modal.open && typeof modal.close === "function") {
    try {
      modal.close();
    } catch {
      // fall through to the manual cleanup
    }
  }
  cleanupModal(modal);
}

function openModalDialog(modal, heading, className = "") {
  if (heading) heading.id = "modal-title";
  modal.className = `modal on${className ? ` ${className}` : ""}`;
  if (typeof modal.showModal === "function") {
    if (!modal.open) {
      try {
        modal.showModal();
      } catch {
        modal.setAttribute("open", "");
      }
    }
  } else {
    modal.setAttribute("open", "");
  }
}

once("modal#close", () => {
  doc.addEventListener("close", (event) => {
    const modal = event.target;
    if (!(modal instanceof Element) || modal.id !== "modal") return;
    if (modal.open) return;
    cleanupModal(modal);
  }, true);
});

// typeToConfirm: the operator has to retype `value` before the action runs.
// The server keeps its own confirmation field, so this is purely the guard
// against a stray click.
function openConfirm({
  title, body = "", okLabel = "确认", danger = true, type = "", hint = "", onOk,
}) {
  const modal = $("#modal");
  if (!modal) return;
  const heading = doc.createElement("h3");
  heading.textContent = title;
  const parts = [heading];
  if (body) {
    const paragraph = doc.createElement("p");
    paragraph.textContent = body;
    parts.push(paragraph);
  }
  // syncTypeConfirm() reads the expected value back off the modal, so it has to
  // be recorded before the input can fire.
  modal.dataset.type = type;
  let input = null;
  if (type) {
    const note = doc.createElement("div");
    note.className = "tc";
    note.append(doc.createTextNode(`输入 ${hint || "确认文本"} 以确认：`));
    const code = doc.createElement("code");
    code.textContent = type;
    note.append(code);
    input = doc.createElement("input");
    input.className = "inp";
    input.autocomplete = "off";
    input.dataset.typeconf = "";
    parts.push(note, input);
  }
  const acts = doc.createElement("div");
  acts.className = "acts";
  const cancel = doc.createElement("button");
  cancel.type = "button";
  cancel.className = "btn ghost";
  cancel.dataset.act = "mcancel";
  cancel.textContent = "取消";
  const ok = doc.createElement("button");
  ok.type = "button";
  ok.className = `btn ${danger ? "danger" : "primary"}`;
  ok.dataset.act = "mok";
  ok.textContent = okLabel;
  ok.disabled = Boolean(type);
  acts.append(cancel, ok);
  parts.push(acts);
  modal.replaceChildren(...parts);
  shared.modalOnOk = onOk ?? null;
  openModalDialog(modal, heading);
  // §6.11: never park focus on the destructive button -- the input when a value
  // must be typed, otherwise 取消.
  setTimeout(() => {
    if (modal.open) (input ?? cancel).focus();
  }, 30);
}

// ---------------------------------------------------------------- health checks
// §10.11 / §10.10: 检查 runs the same manifest / account.check the backend uses
// and reports the measured latency. Nothing is faked: while the request is in
// flight the button says so, and a failure prints the upstream reason.
// Same shape as the server's formatBytes, so an in-place refresh matches a reload.
function fmtBytes(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return "—";
  if (n < 1024) return `${Math.round(n)} B`;
  // Binary units, same list and digits as formatBytes() in views/ui.mjs.
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let size = n;
  let index = 0;
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024;
    index += 1;
  }
  const digits = size >= 100 ? 0 : size >= 10 ? 1 : 2;
  return `${size.toFixed(digits)} ${units[index]}`;
}

function widthClass(percent) {
  return `w-${Math.round(Math.max(0, Math.min(100, Number(percent) || 0)) / 5) * 5}`;
}

// A check refreshes the quota server-side; showing the pre-check numbers next to
// 「刚检查」 would be a small lie, so the drawer updates them too.
function paintQuota(drawer, used, total) {
  const whole = Number(total) || 0;
  const taken = Number(used) || 0;
  const barSlot = drawer?.querySelector("[data-acc-quota-bar]");
  const textSlot = drawer?.querySelector("[data-acc-quota]");
  const checked = drawer?.querySelector("[data-acc-checked]");
  if (textSlot) textSlot.textContent = whole > 0 ? `${fmtBytes(taken)} / ${fmtBytes(whole)}` : "—";
  if (barSlot) {
    if (!(whole > 0)) {
      barSlot.innerHTML = `<span class="muted">—</span>`;
    } else {
      const percent = Math.min(100, (taken / whole) * 100);
      const tone = percent > 90 ? " danger" : percent > 75 ? " amber" : "";
      barSlot.innerHTML = `<div class="quota"><div class="bar"><i class="${widthClass(percent)}${tone}"></i></div><span class="muted num">${fmtBytes(taken)} / ${fmtBytes(whole)}</span></div>`;
    }
  }
  if (checked) {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    checked.textContent = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
  }
}

function setChip(scope, label, variant) {
  const chip = scope?.querySelector(".st");
  if (!chip) return;
  chip.className = `st ${variant}`;
  chip.textContent = label;
}

async function postCheck(url, csrf) {
  const res = await fetch(url, {
    method: "POST",
    headers: { accept: "application/json", "x-csrf-token": csrf },
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

function busy(button, on) {
  if (!button) return;
  button.classList.toggle("is-busy", on);
  button.disabled = on;
  if (on) button.setAttribute("aria-busy", "true");
  else button.removeAttribute("aria-busy");
}

async function checkProvider(button) {
  const provider = button.dataset.checkProvider;
  const scope = button.closest(".vcard");
  const out = document.querySelector(`[data-check-result="prov-${CSS.escape(provider)}"]`);
  const latency = document.querySelector(`[data-latency="prov-${CSS.escape(provider)}"]`);
  busy(button, true);
  try {
    const { ok, data } = await postCheck(`/api/v1/providers/${encodeURIComponent(provider)}/check`, button.dataset.csrf);
    const ms = Number(data.latencyMs);
    const took = Number.isFinite(ms) ? `${ms} ms` : "—";
    if (latency) latency.textContent = took;
    if (ok) {
      setChip(scope, "在线", "ok");
      if (out) out.textContent = `${took} · 刚检查`;
      toast(`${provider} 正常 · ${took}`);
    } else {
      setChip(scope, "离线", "danger");
      const why = data.error || data.message || "adapter 无响应";
      if (out) out.textContent = `${took} · 检查失败`;
      toast(`${provider} 检查失败：${why}`, { err: true });
    }
  } catch {
    toast("检查请求没有发出去，稍后再试", { err: true });
  } finally {
    busy(button, false);
  }
}

async function checkAccount(button) {
  const id = button.dataset.checkAccount;
  const out = document.querySelector(`[data-acc-result="acc-${CSS.escape(id)}"]`);
  const drawer = document.querySelector("#drawer");
  busy(button, true);
  try {
    const { ok, data } = await postCheck(`/api/v1/accounts/${encodeURIComponent(id)}/check`, button.dataset.csrf);
    const ms = Number(data.latencyMs);
    const took = Number.isFinite(ms) ? `${ms} ms` : "—";
    if (ok) {
      if (out) out.textContent = `${took} · 刚检查`;
      setChip(drawer, "正常", "ok");
      // A passing check clears the 「凭据失效」 banner it may have raised and
      // repaints the quota it just refreshed.
      const banner = drawer?.querySelector("[data-reauth]");
      if (banner) banner.hidden = true;
      paintQuota(drawer, data.quotaUsed, data.quotaTotal);
      toast(`账号 #${id} 正常 · ${took}`);
    } else {
      // A dead cookie is the common failure: say what to do, not just what broke.
      const dead = data.status === "auth_error" || data.status === "expired";
      const why = data.error || data.message || "检查失败";
      if (out) out.textContent = `${took} · ${dead ? "凭据失效" : "检查失败"}`;
      setChip(drawer, dead ? "认证失效" : "失败", "danger");
      const banner = drawer?.querySelector("[data-reauth]");
      const text = drawer?.querySelector("[data-reauth-text]");
      if (dead && banner) {
        if (text) text.textContent = `凭据已失效（${why}）：检查会一直失败。粘贴新的 Cookie 重新登录即可恢复；百度账号也可以到「添加账号」用扫码登录。`;
        banner.hidden = false;
        banner.scrollIntoView({ block: "nearest" });
      }
      toast(dead ? `凭据失效：请重新登录（更新 Cookie 或扫码）` : `检查失败：${why}`, { err: true });
    }
  } catch {
    toast("检查请求没有发出去，稍后再试", { err: true });
  } finally {
    busy(button, false);
  }
}

// ---------------------------------------------------------------- menu
function closeMenu({ restoreFocus = false } = {}) {
  const menu = $("#menu");
  if (menu) {
    menu.className = "menu";
    menu.replaceChildren();
  }
  for (const anchor of $$('[data-menu-for][aria-expanded="true"]')) {
    anchor.setAttribute("aria-expanded", "false");
  }
  const trigger = shared.menuTrigger;
  shared.menuTrigger = null;
  if (restoreFocus && trigger instanceof HTMLElement && trigger.isConnected && !trigger.closest("[inert]")) {
    trigger.focus?.();
  }
}

function openMenu(anchor, id) {
  const template = $(`template[data-menu="${CSS.escape(id)}"]`);
  const menu = $("#menu");
  if (!template || !menu || !anchor) return;
  menu.replaceChildren(template.content.cloneNode(true));
  for (const item of $$(".mi", menu)) {
    if (!item.hasAttribute("role")) item.setAttribute("role", "menuitem");
  }
  // 手机上的「更多」是完整导航：项多，必须贴着底栏上沿、限制高度并在菜单
  // 内部滚动。按锚点算 top 会把最后几项（主题/退出）压到底栏下面。
  const bottomNav = id === "nav" && matchMedia("(max-width: 720px)").matches;
  menu.className = `menu on${bottomNav ? " navmenu" : ""}`;
  menu.style.minWidth = "";
  menu.style.right = "";
  menu.style.bottom = "";
  menu.style.maxHeight = "";
  menu.style.overflowY = "";
  menu.style.transformOrigin = "";
  const rect = anchor.getBoundingClientRect();
  if (bottomNav) {
    menu.style.left = "8px";
    menu.style.right = "8px";
    menu.style.top = "auto";
    menu.style.bottom = "calc(56px + env(safe-area-inset-bottom) + 8px)";
    menu.style.maxHeight = "calc(100dvh - 56px - env(safe-area-inset-bottom) - 24px)";
    menu.style.overflowY = "auto";
  } else {
    const width = Math.max(200, menu.offsetWidth);
    menu.style.minWidth = `${width}px`;
    menu.style.left = `${Math.max(8, Math.min(innerWidth - width - 8, rect.right - width))}px`;
    const height = menu.offsetHeight;
    menu.style.top = `${rect.bottom + 4 + height > innerHeight ? Math.max(8, rect.top - height - 4) : rect.bottom + 4}px`;
  }
  const box = menu.getBoundingClientRect();
  if (box.width && box.height) {
    const originX = Math.max(0, Math.min(box.width, rect.left + rect.width / 2 - box.left));
    const originY = Math.max(0, Math.min(box.height, rect.top + rect.height / 2 - box.top));
    menu.style.transformOrigin = `${Math.round(originX)}px ${Math.round(originY)}px`;
  }
  anchor.setAttribute("aria-expanded", "true");
  shared.menuTrigger = anchor;
  const first = menu.querySelector(".mi:not(:disabled)");
  first?.focus?.();
}

// ---------------------------------------------------------------- account context
// §3.3: the switch filters the file browser and account-related lists. It never
// replaces the page's own account pickers (files, new subscription).
const CTX_KEY = "pan-scheduler.ctx";

function ctxValue() {
  try {
    return localStorage.getItem(CTX_KEY) || "";
  } catch {
    return "";
  }
}

function applyContextFilter() {
  const value = ctxValue();
  const rows = $$("[data-ctx-accounts]");
  let shown = 0;
  for (const row of rows) {
    if (!value) {
      row.hidden = false;
      shown += 1;
      continue;
    }
    const ids = row.dataset.ctxAccounts.split(",").map((id) => id.trim());
    row.hidden = !ids.includes(String(value));
    if (!row.hidden) shown += 1;
  }
  // Filtering everything out must say why, otherwise it reads as 「数据没了」.
  const scope = document.querySelector("[data-filter-scope]") ?? document.querySelector(".page");
  const existing = document.querySelector("[data-ctx-note]");
  if (value && rows.length && !shown) {
    if (!existing && scope) {
      const note = doc.createElement("div");
      note.className = "banner";
      note.dataset.ctxNote = "";
      note.dataset.toastKind = "info";
      note.innerHTML = `<svg class="i" aria-hidden="true"><use href="#i-info"/></svg><div>当前账号上下文里没有条目。<button class="btn ghost sm" type="button" data-ctx="all">显示全部账号</button></div>`;
      scope.prepend(note);
    }
  } else {
    existing?.remove();
  }
}

// The account entries live in a <template> until the menu is opened, so the
// label has to be read from the template content on a fresh page load.
function ctxLabel(value) {
  const id = String(value);
  const fromMenu = document.querySelector(`[data-ctx="${CSS.escape(id)}"]`);
  const fromTemplate = document.querySelector('template[data-menu="ctx"]')
    ?.content.querySelector(`[data-ctx="${CSS.escape(id)}"]`);
  return (fromMenu ?? fromTemplate)?.textContent.replace(/\s+/g, " ").trim() || "全部账号";
}

function setContext(value) {
  try {
    if (value) localStorage.setItem(CTX_KEY, String(value));
    else localStorage.removeItem(CTX_KEY);
  } catch {
    // private mode: the choice simply does not survive a reload
  }
  for (const node of $$("[data-ctx-label]")) node.textContent = value ? ctxLabel(value) : "全部账号";
  // The file browser owns its own account picker, so the context drives it by
  // navigating; every other list filters in place.
  const fileAccount = $('select[data-account-select="files"]');
  if (fileAccount && location.pathname === "/files" && value) {
    if (fileAccount.value !== String(value)) {
      fileAccount.value = String(value);
      fileAccount.form?.submit();
      return;
    }
  }
  applyContextFilter();
}

function initContext() {
  const value = ctxValue();
  if (value) {
    for (const node of $$("[data-ctx-label]")) node.textContent = ctxLabel(value);
    applyContextFilter();
  }
}

// ---------------------------------------------------------------- dirty forms
// §7.7: an edited form must not disappear because a click landed on the scrim.
function serializeForm(form) {
  return [...form.elements]
    .filter((el) => el.name && !el.disabled && el.type !== "submit" && el.type !== "button")
    .map((el) => `${el.name}=${el.type === "checkbox" ? (el.checked ? "1" : "0") : el.value}`)
    .join("&");
}

// An edit, not a diff. Comparing the drawer against a snapshot taken on open
// meant any later DOM write -- a select filled in, a checkbox synced, a hidden
// field normalised -- asked "discard unsaved changes?" for a form nobody
// touched. A flag set by the operator's own input cannot do that.
function drawerIsDirty() {
  const drawer = $("#drawer");
  if (!drawer || !drawer.classList.contains("on")) return false;
  return shared.drawerDirty;
}

// Saving a form nobody edited is a round trip that can only fail; the button
// wakes up on the first real change. Forms with only hidden fields are action
// buttons (run/pause/delete), not editable forms: never gate those.
function syncSaveButtons(root) {
  for (const button of $$('button[type="submit"]', root)) {
    const form = button.closest("form");
    if (!form || !form.closest("#drawer")) continue;
    if (!form.querySelector('input:not([type="hidden"]):not([type="submit"]):not([type="button"]), select, textarea')) continue;
    button.disabled = !shared.drawerDirty;
  }
}

once("drawer#dirty", () => {
  for (const type of ["input", "change"]) {
    doc.addEventListener(type, (event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (!target.closest("#drawer") || !target.closest("form")) return;
      if (!shared.drawerDirty) {
        shared.drawerDirty = true;
        syncSaveButtons($("#drawer"));
      }
    });
  }
});

// ---------------------------------------------------------------- drawer
function hashId() {
  return decodeURIComponent(location.hash.replace(/^#/, ""));
}

// Leaving the page (a link, a GET filter form or the `g` shortcut) must not
// bypass the drawer's unsaved-edits confirmation. Cancel keeps the sheet.
function guardDirtyLeave(action) {
  if (!drawerIsDirty()) {
    action();
    return;
  }
  openConfirm({
    title: "离开这个页面？",
    body: "抽屉里有还没保存的编辑。离开页面会丢失它们。",
    okLabel: "放弃并离开",
    danger: true,
    onOk: () => {
      shared.drawerDirty = false;
      shared.drawerDirtyPrompt = false;
      action();
    },
  });
}

function openDrawer(id, { replace = false, skipDirty = false, returnFocus = null } = {}) {
  const template = $(`template[data-drawer="${CSS.escape(id)}"]`);
  const drawer = $("#drawer");
  if (!template || !drawer) return false;
  if (!skipDirty && drawer.classList.contains("on") && drawerIsDirty() && hashId() !== id) {
    openConfirm({
      title: "放弃未保存的更改？",
      body: "切换到另一条记录会丢失这个抽屉里未保存的编辑。",
      okLabel: "放弃并切换",
      danger: true,
      onOk: () => {
        shared.drawerDirty = false;
        shared.drawerDirtyPrompt = false;
        openDrawer(id, { replace: true, skipDirty: true });
      },
    });
    return false;
  }
  closeMenu();
  const wasOpen = drawer.classList.contains("on");
  if (!wasOpen) {
    const active = doc.activeElement;
    const back = returnFocus
      ?? (active instanceof HTMLElement && active !== doc.body ? active : null);
    // Clickable rows are not natively focusable; make the clicked row a
    // programmatic focus target so closing the sheet can return focus to it.
    if (back instanceof HTMLElement && !back.matches("a[href],button,input,select,textarea,summary,[tabindex]")) {
      back.setAttribute("tabindex", "-1");
    }
    shared.drawerReturnFocus = back;
  }
  drawer.replaceChildren(template.content.cloneNode(true));
  drawer.classList.remove("dragging");
  drawer.style.removeProperty("transform");
  initSheetDrag(drawer);
  const title = drawer.querySelector(".bar h1")?.textContent?.trim();
  drawer.setAttribute("aria-label", title || "详情");
  drawer.classList.add("on");
  for (const node of $$(".app, .mnav")) node.setAttribute("inert", "");
  shared.currentSheetId = id;
  shared.drawerDirty = false;
  syncSaveButtons(drawer);
  shared.drawerDirtyPrompt = false;
  shared.allowPopClose = false;
  $("#dscrim")?.classList.add("on");
  $$(".tbl tr.cur, .mc.cur").forEach((row) => row.classList.remove("cur"));
  $$(`[data-open-drawer="${CSS.escape(id)}"]`).forEach((row) => row.classList.add("cur"));
  // §7.6: the sheet owns one history entry, so 系统返回 closes it instead of
  // leaving the app. The entry carries its id so popstate can tell sheets apart.
  // A hash that already points at this sheet (an in-page deep link) created that
  // entry itself -- adopt it instead of stacking a second one.
  if (replace) {
    history.replaceState({ sheet: id }, "", `#${encodeURIComponent(id)}`);
  } else if (hashId() !== id) {
    history.pushState({ sheet: id }, "", `#${encodeURIComponent(id)}`);
  } else if (history.state?.sheet !== id) {
    history.replaceState({ sheet: id }, "", location.href);
  }
  drawer.querySelector("[data-act=dclose]")?.focus();
  return true;
}

// Set once the operator confirmed discarding edits, so the pop that follows
// does not ask again; also used when closing a pop we triggered ourselves.
function closeDrawer({ silent = false, force = false, fromPop = false } = {}) {
  const drawer = $("#drawer");
  if (!drawer || !drawer.classList.contains("on")) return;
  // §7.7: ask before anything is torn down, whichever gesture asked to close.
  if (!force && !fromPop && !shared.drawerDirtyPrompt && drawerIsDirty()) {
    openConfirm({
      title: "放弃未保存的更改？",
      body: "这个抽屉里有还没保存的编辑。关闭会丢失它们。",
      okLabel: "放弃更改",
      danger: true,
      onOk: () => {
        shared.drawerDirtyPrompt = true;
        shared.drawerDirty = false;
        closeDrawer({ force: true });
      },
    });
    return;
  }
  // §7.6: the sheet owns one history entry; a user close pops it and lets
  // popstate do the teardown, so 系统返回 and the × button behave the same.
  if (!fromPop && !silent && history.state?.sheet) {
    if (shared.allowPopClose) return;
    shared.allowPopClose = true;
    history.back();
    return;
  }
  shared.allowPopClose = false;
  shared.currentSheetId = null;
  // Whatever route led here (× / Esc / back), a leftover hash would reopen the
  // sheet on reload: clear it in place, without adding an entry.
  if (!silent && location.hash) {
    history.replaceState(history.state, "", location.pathname + location.search);
  }
  drawer.classList.remove("on");
  $("#dscrim")?.classList.remove("on");
  for (const node of $$(".app, .mnav")) node.removeAttribute("inert");
  const back = shared.drawerReturnFocus;
  shared.drawerReturnFocus = null;
  if (back instanceof HTMLElement && back.isConnected && !back.closest("[inert]")) {
    // A mouse close must return focus for accessibility, but a row is not an
    // interactive control: Chrome still matches :focus-visible on the
    // programmatic focus. Keep that ring only when the operator used keys.
    const quiet = shared.lastInput !== "keyboard";
    back.toggleAttribute("data-quiet-focus", quiet);
    if (quiet) back.addEventListener("blur", () => back.removeAttribute("data-quiet-focus"), { once: true });
    back.focus?.();
  }
  $$(".tbl tr.cur, .mc.cur").forEach((row) => row.classList.remove("cur"));
  window.setTimeout(() => {
    if (!drawer.classList.contains("on")) {
      drawer.replaceChildren();
      drawer.classList.remove("dragging");
      drawer.style.removeProperty("transform");
    }
  }, 260);
}

// Mobile bottom sheet: drag the visible handle down to dismiss; releasing
// short of the threshold snaps back. The sheet owns one history entry, so a
// drag dismiss goes through closeDrawer and the same back/dirty guards as ×.
function initSheetDrag(drawer) {
  const handle = drawer.querySelector("[data-sheet-handle]");
  if (!handle) return;
  let active = false;
  let pointerId = null;
  let startY = 0;
  let lastY = 0;
  let lastT = 0;
  let velocity = 0;
  let suppressClick = false;

  function cleanup() {
    if (!active) return;
    active = false;
    drawer.classList.remove("dragging");
    handle.classList.remove("dragging");
    handle.removeEventListener("pointermove", onMove);
    handle.removeEventListener("pointerup", onUp);
    handle.removeEventListener("pointercancel", onCancel);
    handle.removeEventListener("lostpointercapture", onLost);
    if (pointerId != null && handle.hasPointerCapture?.(pointerId)) {
      try { handle.releasePointerCapture(pointerId); } catch { /* already gone */ }
    }
    pointerId = null;
  }

  function onMove(event) {
    if (event.pointerId !== pointerId) return;
    const now = performance.now();
    const dt = now - lastT;
    if (dt > 0) velocity = (event.clientY - lastY) / dt;
    lastY = event.clientY;
    lastT = now;
    const dy = Math.max(0, event.clientY - startY);
    if (Math.abs(event.clientY - startY) > 3) suppressClick = true;
    drawer.style.transform = `translateY(${dy}px)`;
  }

  function onUp(event) {
    if (event.pointerId !== pointerId) return;
    const dy = Math.max(0, event.clientY - startY);
    const fling = performance.now() - lastT < 120 ? velocity : 0;
    cleanup();
    if (dy < 4) {
      drawer.style.removeProperty("transform");
      return;
    }
    // A touch drag normally has no trailing click; clear the guard so the
    // next keyboard activation of the handle is not swallowed.
    window.setTimeout(() => { suppressClick = false; }, 500);
    const height = drawer.getBoundingClientRect().height || innerHeight;
    const threshold = Math.min(120, height * 0.25);
    if (dy >= threshold || (fling > 0.5 && dy >= 24)) {
      if (drawerIsDirty()) {
        drawer.style.removeProperty("transform");
        closeDrawer();
        return;
      }
      drawer.style.transform = "translateY(102%)";
      closeDrawer();
    } else {
      drawer.style.removeProperty("transform");
    }
  }

  function onCancel(event) {
    if (event.pointerId !== pointerId) return;
    suppressClick = false;
    cleanup();
    drawer.style.removeProperty("transform");
  }

  function onLost(event) {
    if (event.pointerId !== pointerId) return;
    suppressClick = false;
    cleanup();
    drawer.style.removeProperty("transform");
  }

  handle.addEventListener("pointerdown", (event) => {
    if (!matchMedia("(max-width: 720px)").matches) return;
    if (!event.isPrimary || event.button !== 0 || active) return;
    active = true;
    pointerId = event.pointerId;
    suppressClick = false;
    startY = event.clientY;
    lastY = startY;
    lastT = performance.now();
    velocity = 0;
    drawer.classList.add("dragging");
    handle.classList.add("dragging");
    handle.setPointerCapture?.(pointerId);
    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("pointerup", onUp);
    handle.addEventListener("pointercancel", onCancel);
    handle.addEventListener("lostpointercapture", onLost);
  });

  handle.addEventListener("click", (event) => {
    if (suppressClick) {
      suppressClick = false;
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    closeDrawer();
  });
}

// ---------------------------------------------------------------- typing helpers
function syncTypeConfirm(input) {
  const modal = $("#modal");
  if (!modal) return;
  const ok = modal.querySelector("[data-act=mok]");
  if (!ok) return;
  ok.disabled = input.value !== modal.dataset.type;
}

// The menu that owned the form is emptied when the confirm opens, so the form
// can be detached by the time the operator confirms. Re-post its action and
// fields through a fresh form instead of relying on the detached node.
function resubmitDetached(source, submitter) {
  const form = doc.createElement("form");
  form.method = source.method || "post";
  form.action = source.action;
  form.hidden = true;
  for (const field of source.querySelectorAll("input[name]")) {
    const copy = doc.createElement("input");
    copy.type = "hidden";
    copy.name = field.name;
    copy.value = field.value;
    form.append(copy);
  }
  if (submitter?.name) {
    const copy = doc.createElement("input");
    copy.type = "hidden";
    copy.name = submitter.name;
    copy.value = submitter.value;
    form.append(copy);
  }
  doc.body.append(form);
  form.submit();
}

function runConfirmed(form, submitter = null) {
  if (form.isConnected) {
    form.dataset.confirmed = "1";
    if (form.requestSubmit) {
      if (!submitter?.isConnected) return form.requestSubmit();
      try {
        return form.requestSubmit(submitter);
      } catch {
        return form.requestSubmit();
      }
    }
    return form.submit();
  }
  return resubmitDetached(form, submitter);
}

once("global#546", () => {
  doc.addEventListener("submit", (event) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement)) return;
    if (form.dataset.confirmed === "1") return;
    const name = form.dataset.confirm;
    if (!name) return;
    event.preventDefault();
    const submitter = event.submitter ?? null;
    closeMenu({ restoreFocus: true });
    openConfirm({
      title: form.dataset.confirmTitle || "确认执行？",
      body: form.dataset.confirmBody || "",
      okLabel: form.dataset.confirmOk || "确认删除",
      // One click, named consequence. Typing a phrase proved nothing a button
      // press did not: the dialog already says what will be destroyed, and the
      // server still compares its own confirmation value, which this fills in.
      type: "",
      // Some forms carry the confirmation themselves (share id, recycle key).
      // A pre-filled hidden value (like the subscription delete's "1") stays.
      onOk: () => {
        const field = form.querySelector('[name="confirm"]');
        if (field && !field.value) field.value = name;
        runConfirmed(form, submitter);
      },
    });
  });
});

// Clipboard: navigator.clipboard only exists in a secure context, and the hub is
// served over plain http on the LAN -- so keep a textarea + execCommand path.
const SECRET_MASK = "••••••••••••";

async function copyToClipboard(value) {
  if (!value) return false;
  if (window.isSecureContext && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch {
      // fall through to the legacy path
    }
  }
  const area = document.createElement("textarea");
  area.value = value;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.top = "-1000px";
  area.style.opacity = "0";
  document.body.appendChild(area);
  const selection = document.getSelection();
  const previous = selection && selection.rangeCount ? selection.getRangeAt(0) : null;
  area.select();
  area.setSelectionRange(0, value.length);
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  area.remove();
  if (previous && selection) {
    selection.removeAllRanges();
    selection.addRange(previous);
  }
  return ok;
}

function flashCopied(button) {
  const use = button?.querySelector("use");
  if (!use) return;
  const idle = button.dataset.copiedIdle || use.getAttribute("href") || "";
  button.dataset.copiedIdle = idle;
  use.setAttribute("href", "#i-check");
  button.dataset.copied = "1";
  clearTimeout(button._copiedTimer);
  button._copiedTimer = setTimeout(() => {
    if (!button.isConnected) return;
    delete button.dataset.copied;
    if (idle) use.setAttribute("href", idle);
    delete button.dataset.copiedIdle;
  }, 1600);
}

// The WebDAV password is stored encrypted, so the page fetches it only when the
// operator asks. It opens in the shared modal: the table row keeps its shape and
// a phone gets one readable column instead of a squeezed action cell.
function iconUse(name) {
  const svg = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "i");
  svg.setAttribute("aria-hidden", "true");
  const use = doc.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `#i-${name}`);
  svg.append(use);
  return svg;
}

function showWebdavPassword(username, password) {
  const modal = $("#modal");
  if (!modal) return;
  const heading = doc.createElement("h3");
  heading.textContent = `WebDAV 密码 · ${username}`;
  const note = doc.createElement("p");
  note.className = "small muted";
  note.textContent = "这个密码对绑定的网盘账号有效；修改后旧密码立即失效。";
  const secret = doc.createElement("div");
  secret.className = "row";
  secret.dataset.secret = "";
  const value = doc.createElement("div");
  value.className = "mono dav-modal-secret";
  value.dataset.secretText = "";
  value.dataset.secretValue = password;
  value.dataset.shown = "0";
  value.textContent = SECRET_MASK;
  const toggle = doc.createElement("button");
  toggle.type = "button";
  toggle.className = "ibtn";
  toggle.dataset.secretToggle = "";
  toggle.setAttribute("aria-pressed", "false");
  toggle.setAttribute("aria-label", "显示密码");
  toggle.title = "显示密码";
  toggle.append(iconUse("eye"));
  const copy = doc.createElement("button");
  copy.type = "button";
  copy.className = "ibtn";
  copy.dataset.copyText = password;
  copy.dataset.copySecret = "1";
  copy.setAttribute("aria-label", "复制密码");
  copy.title = "复制密码";
  copy.append(iconUse("copy"));
  secret.append(value, toggle, copy);
  const acts = doc.createElement("div");
  acts.className = "acts";
  const close = doc.createElement("button");
  close.type = "button";
  close.className = "btn primary";
  close.dataset.act = "mcancel";
  close.textContent = "关闭";
  acts.append(close);
  modal.replaceChildren(heading, note, secret, acts);
  shared.modalOnOk = null;
  openModalDialog(modal, heading, "dav-modal");
  setTimeout(() => {
    if (modal.open) close.focus();
  }, 30);
}

async function revealWebdavPassword(button) {
  const id = button.dataset.davPassword;
  busy(button, true);
  try {
    const response = await fetch(`/webdav/credentials/${id}/password`, {
      headers: { accept: "application/json" },
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      toast(payload.message ?? "无法读取密码。", { err: true });
      return;
    }
    showWebdavPassword(payload.username, payload.password);
  } catch {
    toast("网络错误，请稍后重试。", { err: true });
  } finally {
    busy(button, false);
  }
}

// ---------------------------------------------------------------- clicks
once("global#612", () => {
  doc.addEventListener("click", (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
  
    const themeButton = target.closest("[data-act=theme]");
    if (themeButton) {
      closeMenu({ restoreFocus: true });
      toggleTheme();
      return;
    }
  
    const pwToggle = target.closest("[data-act=pwtoggle]");
    if (pwToggle) {
      const input = pwToggle.parentElement?.querySelector("input");
      if (input) input.type = input.type === "password" ? "text" : "password";
      return;
    }
  
    const kbdButton = target.closest("[data-act=kbd]");
    if (kbdButton) {
      closeMenu({ restoreFocus: true });
      showShortcuts();
      return;
    }
  
    if (target.closest("[data-act=mcancel]")) {
      closeModal();
      return;
    }
    if (target.closest("[data-act=mok]")) {
      const run = shared.modalOnOk;
      const typed = $("#modal")?.querySelector("[data-typeconf]")?.value ?? "";
      closeModal();
      run?.(typed);
      return;
    }
    if (target.closest("[data-act=dclose]")) {
      closeDrawer();
      return;
    }
  
    const drawerAnchor = target.closest("[data-drawer-open]");
    if (drawerAnchor) {
      event.preventDefault();
      closeMenu();
      openDrawer(drawerAnchor.dataset.drawerOpen, { returnFocus: drawerAnchor });
      return;
    }
  
    const menuAnchor = target.closest("[data-menu-for]");
    if (menuAnchor) {
      event.preventDefault();
      event.stopPropagation();
      const id = menuAnchor.dataset.menuFor;
      if ($("#menu")?.classList.contains("on") && shared.menuTrigger === menuAnchor) {
        closeMenu({ restoreFocus: true });
        return;
      }
      closeMenu();
      openMenu(menuAnchor, id);
      return;
    }
    const ctxItem = target.closest("[data-ctx]");
    if (ctxItem) {
      event.preventDefault();
      closeMenu({ restoreFocus: true });
      const value = ctxItem.dataset.ctx === "all" ? "" : ctxItem.dataset.ctx;
      setContext(value);
      toast(value ? `已切换到 ${ctxItem.textContent.trim()}` : "已切换到全部账号");
      return;
    }
    if (!target.closest("#menu")) closeMenu();
  
    const providerCheck = target.closest("[data-check-provider]");
    if (providerCheck) {
      event.preventDefault();
      event.stopPropagation();
      checkProvider(providerCheck);
      return;
    }
  
    const accountCheck = target.closest("[data-check-account]");
    if (accountCheck) {
      event.preventDefault();
      event.stopPropagation();
      checkAccount(accountCheck);
      return;
    }
  
    const davPassword = target.closest("[data-dav-password]");
    if (davPassword) {
      event.preventDefault();
      event.stopPropagation();
      void revealWebdavPassword(davPassword);
      return;
    }

    const secretToggle = target.closest("[data-secret-toggle]");
    if (secretToggle) {
      event.preventDefault();
      const holder = secretToggle.closest("[data-secret]");
      const text = holder?.querySelector("[data-secret-text]");
      if (text) {
        const shown = text.dataset.shown === "1";
        text.textContent = shown ? SECRET_MASK : (text.dataset.secretValue ?? "");
        text.dataset.shown = shown ? "0" : "1";
        secretToggle.setAttribute("aria-label", shown ? "显示密码" : "隐藏密码");
        secretToggle.title = shown ? "显示密码" : "隐藏密码";
        secretToggle.setAttribute("aria-pressed", shown ? "false" : "true");
      }
      return;
    }

    const copyButton = target.closest("[data-copy-text]");
    if (copyButton) {
      event.preventDefault();
      event.stopPropagation();
      const value = copyButton.dataset.copyText || "";
      const secret = copyButton.dataset.copySecret === "1";
      const inMenu = Boolean(copyButton.closest("#menu"));
      copyToClipboard(value).then((ok) => {
        if (ok) flashCopied(copyButton);
        toast(ok
          ? (secret ? "密码已复制" : `已复制 ${value.length > 40 ? `${value.slice(0, 40)}…` : value}`)
          : "复制失败，请长按/选中文本手动复制", ok ? {} : { err: true });
        if (inMenu && ok) {
          // Keep the menu open just long enough for the check mark to paint;
          // if the operator opened another menu first, leave it alone.
          setTimeout(() => {
            if (copyButton.isConnected) closeMenu({ restoreFocus: true });
          }, 450);
        } else {
          closeMenu({ restoreFocus: true });
        }
      });
      return;
    }
  
    // A masked value (share extract code) reveals in place; the row itself opens
    // a drawer, so this must win and stop propagation.
    const reveal = target.closest("[data-reveal]");
    if (reveal) {
      event.preventDefault();
      event.stopPropagation();
      const value = reveal.dataset.secretValue ?? "";
      const shown = reveal.dataset.state === "shown";
      reveal.dataset.state = shown ? "hidden" : "shown";
      reveal.textContent = shown ? "••••" : value;
      reveal.setAttribute("aria-pressed", shown ? "false" : "true");
      reveal.title = shown ? "点击显示提取码" : "点击隐藏提取码";
      return;
    }
  
    if (target.id === "dscrim") {
      closeDrawer();
      return;
    }
    const dialogHost = target.closest("dialog.modal");
    if (dialogHost) {
      if (dialogHost.open && target === dialogHost) {
        const box = dialogHost.getBoundingClientRect();
        if (event.clientX < box.left || event.clientX > box.right
          || event.clientY < box.top || event.clientY > box.bottom) {
          closeModal();
        }
      }
      return;
    }
  
    // Row click opens the server-rendered drawer; links and controls inside the
    // row keep working as usual.
    const row = target.closest("[data-open-drawer]");
    if (row && !target.closest("a, button, input, label, select, textarea")) {
      event.preventDefault();
      openDrawer(row.dataset.openDrawer, { returnFocus: row });
    }
  });
});

once("global#750", () => {
  doc.addEventListener("input", (event) => {
    const target = event.target;
    if (target instanceof HTMLInputElement && target.dataset.typeconf !== undefined && target.closest("#modal")) {
      syncTypeConfirm(target);
      return;
    }
    if (target instanceof HTMLInputElement && target.dataset.filter !== undefined) {
      // §6.3: debounce the filter so a fast typist does not re-walk the list on
      // every keystroke.
      clearTimeout(target._filterTimer);
      target._filterTimer = setTimeout(() => applyFilter(target), 180);
    }
  });
});

// ---------------------------------------------------------------- client-side filter
function applyFilter(input) {
  const scope = input.closest("[data-filter-scope]") ?? doc;
  const rows = $$("[data-filter-row]", scope);
  const needle = input.value.trim().toLowerCase();
  let shown = 0;
  for (const row of rows) {
    const match = !needle || row.textContent.toLowerCase().includes(needle);
    row.hidden = !match;
    if (match) shown += 1;
  }
  for (const counter of $$("[data-filter-count]", scope)) counter.textContent = String(shown);
  const empty = $("[data-filter-empty]", scope);
  if (empty) empty.hidden = shown > 0;
  // The footer said "最近 5 条" while one row was visible -- the server total,
  // which stopped being true the moment the filter ran.
  const label = $("[data-count-label]", scope);
  if (label) {
    const total = label.dataset.countTotal ?? label.textContent.replace(/[^\d]/g, "");
    label.dataset.countTotal = total;
    label.textContent = needle ? `${shown} 条匹配` : `最近 ${total} 条`;
  }
}


// ---------------------------------------------------------------- table sort
// Click a header to sort. The value comes from the rendered cell, so it works
// for every table without the page shipping sort keys: `data-sort` wins when a
// cell's text is not what should be compared (a badge, a status word).
function sortValue(cell) {
  if (!cell) return "";
  const raw = cell.dataset.sort ?? cell.textContent ?? "";
  const text = String(raw).trim();
  // 1.75 GiB / 230 MiB / 12.0 TiB -> bytes, so sizes compare numerically.
  const size = text.match(/^([\d.]+)\s*(B|KiB|MiB|GiB|TiB)$/i);
  if (size) {
    const unit = { b: 0, kib: 1, mib: 2, gib: 3, tib: 4 }[size[2].toLowerCase()];
    return Number(size[1]) * 1024 ** unit;
  }
  // YYYY-MM-DD [HH:mm] compares lexicographically; a missing value sorts last.
  if (/^\d{4}-\d{2}-\d{2}/.test(text)) return text === "—" ? "" : text;
  const numeric = Number(text.replace(/[,\s]/g, ""));
  if (text && Number.isFinite(numeric)) return numeric;
  return text.toLowerCase();
}

function applySort(table, colIndex, dir) {
  const body = table.tBodies[0];
  if (!body) return;
  const rows = [...body.rows];
  const sign = dir === "asc" ? 1 : -1;
  rows.sort((a, b) => {
    const av = sortValue(a.cells[colIndex]);
    const bv = sortValue(b.cells[colIndex]);
    const aEmpty = av === "" || av === "—";
    const bEmpty = bv === "" || bv === "—";
    if (aEmpty && bEmpty) return 0;
    if (aEmpty) return 1;   // blanks always sink, whatever the direction
    if (bEmpty) return -1;
    if (typeof av === "number" && typeof bv === "number") return (av - bv) * sign;
    return String(av).localeCompare(String(bv), "zh-CN", { numeric: true }) * sign;
  });
  for (const row of rows) body.appendChild(row);
  for (const th of table.tHead?.rows[0]?.cells ?? []) {
    if (th.hasAttribute("data-sort")) th.setAttribute("aria-sort", "none");
  }
  const th = table.tHead?.rows[0]?.cells[colIndex];
  th?.setAttribute("aria-sort", dir === "asc" ? "ascending" : "descending");
}

function sortByHeader(th) {
  const table = th.closest("table");
  const colIndex = Number(th.dataset.sort);
  if (!table || !Number.isInteger(colIndex)) return;
  const current = th.getAttribute("aria-sort");
  const dir = current === "descending" ? "asc" : "desc";
  applySort(table, colIndex, dir);
}

// Default order: the page declares it (最新更新在前 for most lists).
for (const table of $$("table[data-sort-default]")) {
  const [col, dir] = table.dataset.sortDefault.split(":");
  if (col !== undefined) applySort(table, Number(col), dir === "asc" ? "asc" : "desc");
}

once("global#847", () => {
  document.addEventListener("click", (event) => {
    const button = event.target.closest?.("button.sorth");
    if (button) {
      const th = button.closest("th[data-sort]");
      if (!th) return;
      event.preventDefault();
      sortByHeader(th);
      return;
    }
    // Legacy headers (file tables still rendered without a button) keep mouse sorting.
    const th = event.target.closest?.("th[data-sort]");
    if (!th || event.target.closest?.("[data-col-resize]")) return;
    event.preventDefault();
    sortByHeader(th);
  });
});

// ---------------------------------------------------------------- column widths
// Drag a header edge to resize; double-click resets. Widths live in localStorage
// per table (keyed by path + column labels), so a reload keeps the layout the
// operator chose. `style` is set through CSSOM, which the CSP allows -- the
// server never emits a style attribute.
const COLS_KEY = "pan-scheduler.cols";
const COL_MIN = 64;
const COL_MAX = 720;

function colsStore() {
  try {
    return JSON.parse(localStorage.getItem(COLS_KEY) || "{}") || {};
  } catch {
    return {};
  }
}

function saveCol(match, index, width) {
  try {
    const all = colsStore();
    const key = match.key;
    const widths = all[key] || {};
    if (width === null) delete widths[index];
    else widths[index] = Math.round(width);
    if (Object.keys(widths).length) all[key] = widths;
    else delete all[key];
    localStorage.setItem(COLS_KEY, JSON.stringify(all));
  } catch { /* private mode: the drag still works for this page view */ }
}

function tableKey(table) {
  if (!table.dataset.colsKeyPath) {
    table.dataset.colsKeyPath = `${location.pathname}::${table.dataset.colsKey || ""}`;
  }
  return table.dataset.colsKeyPath;
}

function thOf(handle) {
  return handle.closest("th");
}

// Widths seen before the first drag, so an untouched column keeps its share
// instead of being crushed when another column grows.
function rememberBase(table) {
  if (shared.baseWidths.has(table)) return shared.baseWidths.get(table);
  const ths = [...table.querySelectorAll("thead th")];
  const map = new Map(ths.map((th, index) => [index, th.getBoundingClientRect().width]));
  shared.baseWidths.set(table, map);
  return map;
}

// Pin the measured widths during a manual resize so fixed-table layout
// cannot redistribute a change to neighbouring columns.
function syncTableWidth(table) {
  const base = rememberBase(table);
  let total = 0;
  table.querySelectorAll("thead th").forEach((th, index) => {
    const initial = base.get(index);
    th.style.setProperty("--col-base", `${initial}px`);
    total += th.style.width ? parseFloat(th.style.width) : initial;
  });
  table.classList.add("cols-sized");
  const room = table.parentElement?.clientWidth ?? 0;
  if (room <= 0 || total <= room) {
    // Narrower than its wrapper (or not laid out yet): fill it, or the table
    // stops short of the right edge and the last columns stay truncated.
    table.style.width = "100%";
    table.style.minWidth = "";
    return;
  }
  table.style.width = `${total}px`;
  table.style.minWidth = table.style.width;
}

// 名称列等关键列可以在 th 上声明更高的下限；本机保存的旧宽度也不能突破它。
function colMinOf(th) {
  return Number(th?.dataset?.colMin) || COL_MIN;
}

function applyColWidth(handle, width) {
  const th = thOf(handle);
  if (!th) return;
  const table = th.closest("table");
  const applied = Math.max(colMinOf(th), Number(width) || 0);
  th.style.width = `${applied}px`;
  th.style.minWidth = `${applied}px`;
  th.style.maxWidth = `${applied}px`;
  // `table` used to be an undeclared name here, so every drag threw
  // "ReferenceError: table is not defined" after setting the width: the column
  // grew while the table stayed 100% wide, and the neighbour was squeezed to
  // make room. Widths now go through syncTableWidth (table grows, .tw scrolls).
  syncTableWidth(table);
  applySticky(table);
}

function resetCol(handle) {
  const th = thOf(handle);
  if (!th) return;
  th.style.width = "";
  th.style.minWidth = "";
  th.style.maxWidth = "";
  const table = th.closest("table");
  saveCol({ key: tableKey(table) }, handle.dataset.colResize, null);
  const stillSized = [...table.querySelectorAll("thead th")].some((cell) => cell.style.width);
  if (stillSized) syncTableWidth(table);
  else {
    table.style.width = "";
    table.style.minWidth = "";
    table.classList.remove("cols-sized");
    shared.baseWidths.delete(table);
  }
}

// Every table gets its grips here, not in the server renderer: the file browser,
// the subscription contents and the share list build their <table> by hand, and
// two of them shipped without a single handle. Injecting on the client means a
// new hand-written table cannot be forgotten -- the last column (the ⋯ menu) and
// the selection column are skipped, as the design says.
function ensureColumnHandles(table) {
  const head = table.tHead?.rows[0];
  if (!head) return;
  const cells = [...head.cells];
  cells.forEach((th, index) => {
    if (th.querySelector("[data-col-resize]")) return;
    if (index === cells.length - 1 || th.classList.contains("act") || th.classList.contains("select-cell")) return;
    if (th.dataset.colResizeSkipped === "1") return;
    const handle = doc.createElement("span");
    handle.className = "colrs";
    handle.setAttribute("role", "separator");
    handle.setAttribute("aria-orientation", "vertical");
    handle.setAttribute("tabindex", "0");
    handle.dataset.colResize = String(index);
    const label = th.textContent.trim().replace(/[↑↓↕]/g, "").trim();
    handle.setAttribute("aria-label", `调整「${label}」列宽`);
    handle.title = "拖动调整列宽，双击复位";
    th.appendChild(handle);
  });
}

function initColumns() {
  for (const table of $$("table.tbl")) {
    ensureColumnHandles(table);
    const stored = colsStore()[tableKey(table)];
    if (!stored) continue;
    rememberBase(table); // before any width lands, or the base is already squeezed
    for (const [index, width] of Object.entries(stored)) {
      const handle = table.querySelector(`[data-col-resize="${CSS.escape(index)}"]`);
      if (handle && Number(width) > 0) applyColWidth(handle, Number(width));
    }
    syncTableWidth(table);
  }
}

function startDrag(handle, event) {
  const th = thOf(handle);
  if (!th) return;
  event.preventDefault();
  event.stopPropagation();
  const table = th.closest("table");
  rememberBase(table); // measure the untouched columns before the drag moves them
  const startX = event.clientX ?? 0;
  const startWidth = th.getBoundingClientRect().width;
  let width = Math.round(startWidth);
  handle.classList.add("drag");
  document.body.classList.add("col-dragging");

  const onMove = (moveEvent) => {
    const clientX = moveEvent.clientX ?? startX;
    width = Math.max(colMinOf(th), Math.min(COL_MAX, Math.round(startWidth + clientX - startX)));
    applyColWidth(handle, width);
  };
  const onUp = () => {
    handle.classList.remove("drag");
    document.body.classList.remove("col-dragging");
    document.removeEventListener("pointermove", onMove);
    document.removeEventListener("pointerup", onUp);
    document.removeEventListener("pointercancel", onUp);
    if (width !== Math.round(startWidth)) saveCol({ key: tableKey(table) }, handle.dataset.colResize, width);
  };
  document.addEventListener("pointermove", onMove);
  document.addEventListener("pointerup", onUp);
  document.addEventListener("pointercancel", onUp);
}

// Keyboard path: the handle is focusable and steps like a splitter.
function nudgeCol(handle, delta) {
  const th = thOf(handle);
  if (!th) return;
  const current = Math.round(th.getBoundingClientRect().width);
  const width = Math.max(colMinOf(th), Math.min(COL_MAX, current + delta));
  applyColWidth(handle, width);
  const table = th.closest("table");
  saveCol({ key: tableKey(table) }, handle.dataset.colResize, width);
  if (typeof applySticky === "function") applySticky(table);
}

once("global#1045", () => {
  doc.addEventListener("pointerdown", (event) => {
    const handle = event.target.closest?.("[data-col-resize]");
    if (handle) startDrag(handle, event);
  }, { passive: false });
});

// The header cell sorts on click; grabbing its grip must not sort.
once("global#1051", () => {
  doc.addEventListener("click", (event) => {
    if (!event.target.closest?.("[data-col-resize]")) return;
    event.preventDefault();
    event.stopPropagation();
  }, true);
});

once("global#1057", () => {
  doc.addEventListener("dblclick", (event) => {
    const handle = event.target.closest?.("[data-col-resize]");
    if (!handle) return;
    event.preventDefault();
    event.stopPropagation();
    resetCol(handle);
  });
});

once("global#1065", () => {
  doc.addEventListener("keydown", (event) => {
    const handle = event.target.closest?.("[data-col-resize]");
    if (!handle) return;
    const step = event.shiftKey ? 64 : 16;
    if (event.key === "ArrowLeft") { event.preventDefault(); nudgeCol(handle, -step); }
    else if (event.key === "ArrowRight") { event.preventDefault(); nudgeCol(handle, step); }
    else if (event.key === "Home" || event.key === "Escape") { event.preventDefault(); resetCol(handle); }
  });
});

initColumns();

// ---------------------------------------------------------------- cron field
// The sentence, the presets and the crontab.guru link all come from the module
// the server renders with (/assets/cron-text.js), imported here instead of
// copied: a description that says one thing in the list and another in the form
// is worse than no description.
// Runs on every execution: a partial navigation swaps in fresh cron inputs.
(() => {
  const inputs = $$('input[id$="-cron"]');
  if (!inputs.length) return;
  const fields = inputs.map((input) => {
    const hint = doc.createElement("span");
    hint.className = "help";
    const text = doc.createElement("span");
    const link = doc.createElement("a");
    link.target = "_blank";
    link.rel = "noreferrer noopener";
    link.textContent = "crontab.guru ↗";
    hint.append(text, " · ", link);
    const row = doc.createElement("div");
    row.className = "actions mt-3";
    input.after(hint);
    hint.after(row);
    return { input, text, link, row, explain: null };
  });

  const paint = (field) => {
    field.text.textContent = field.explain ? (field.explain(field.input.value) ?? "自定义表达式") : "";
    field.link.href = `https://crontab.guru/#${field.input.value.trim().replace(/\s+/g, "_")}`;
  };

  import("/assets/cron-text.js").then((mod) => {
    for (const field of fields) {
      field.explain = mod.describeCron;
      paint(field);
      field.input.addEventListener("input", () => paint(field));
      for (const [label, expr] of mod.CRON_PRESETS) {
        const chip = doc.createElement("button");
        chip.type = "button";
        chip.className = "btn ghost sm";
        chip.textContent = label;
        chip.addEventListener("click", () => {
          field.input.value = expr;
          field.input.dispatchEvent(new Event("input", { bubbles: true }));
        });
        field.row.append(chip);
      }
    }
  }).catch(() => { /* the field still works without the sentence */ });
})();

// 「识别勾选行的目录」：把勾选的每一行填回它自己的推荐目录（行内仍可手改）。
once("import#recs", () => {
  // Delegated: the table streams in after this script runs. Delegation also keeps
  // the default simple -- every row saves into the shared directory until someone
  // asks for a suggestion, per row or for the checked rows.
  const fill = (row) => {
    const field = row?.querySelector("[data-rec]");
    if (field) field.value = field.dataset.rec || "";
  };
  doc.addEventListener("click", (event) => {
    const known = event.target.closest?.("[data-fill-rec]");
    if (known) return fill(known.closest("tr"));
    if (!event.target.closest?.("[data-fill-recs]")) return;
    for (const row of $$("tbody tr.file-row")) {
      if (row.querySelector('input[name="picks"]')?.checked) fill(row);
    }
  });
  // The placeholder is the real fallback, so it follows the shared field.
  doc.addEventListener("input", (event) => {
    const shared = event.target.closest?.("#import-dir");
    if (!shared) return;
    for (const field of $$("[data-rec]")) field.placeholder = shared.value || "/";
  });
});

// ---------------------------------------------------------------- directory browser
// 保存目录 opens on the hub's own suggestions and can walk the provider's tree:
// cached listing first, adapter refresh behind it. On submit the chosen directory
// is re-checked with refresh=1, so a folder deleted in the browser cannot be
// saved silently.
const DIR_ERRORS = {
  NOT_FOUND: "目录不存在（可能已被删除或改名）。",
  AUTH_EXPIRED: "账号凭据已失效，请先在账号页重新登录。",
  SECURITY_VERIFICATION: "网盘要求人机校验，请到网盘侧完成后再试。",
  NETWORK_ERROR: "网络错误，稍后重试。",
};

function dirPanel(field) {
  const wrap = doc.createElement("div");
  wrap.className = "pick dir-browser";
  wrap.hidden = true;
  const crumbs = doc.createElement("div");
  crumbs.className = "dir-crumbs";
  const list = doc.createElement("div");
  list.className = "pick-panel dir-list";
  const search = doc.createElement("input");
  search.className = "inp sm dir-search";
  search.type = "search";
  search.placeholder = "在这个目录里搜子目录";
  search.setAttribute("aria-label", "在这个目录里搜子目录");
  search.dataset.dirSearch = "1";
  const status = doc.createElement("div");
  status.className = "small muted";
  wrap.append(crumbs, search, list, status);
  field.parentNode.insertBefore(wrap, field.nextSibling);
  return { wrap, crumbs, search, list, status, path: "/", field, entries: [] };
}

function renderBrowser(browser, payload) {
  const { provider, accountId } = browser;
  browser.list.textContent = "";
  browser.crumbs.textContent = "";
  const jump = (to) => {
    browser.path = to;
    void loadDirs(browser, { provider, accountId, refresh: false });
  };
  const root = doc.createElement("button");
  root.type = "button";
  root.className = "crumb";
  root.textContent = "根目录";
  root.addEventListener("click", () => jump("/"));
  browser.crumbs.appendChild(root);
  const parts = String(browser.path).split("/").filter(Boolean);
  parts.forEach((part, index) => {
    const sep = doc.createElement("span");
    sep.className = "muted";
    sep.textContent = "/";
    const button = doc.createElement("button");
    button.type = "button";
    button.className = "crumb";
    button.textContent = part;
    button.addEventListener("click", () => jump(`/${parts.slice(0, index + 1).join("/")}`));
    browser.crumbs.append(sep, button);
  });
  browser.entries = payload.dirs ?? [];
  const needle = (browser.search?.value ?? "").trim().toLowerCase();
  const matches = needle
    ? browser.entries.filter((dir) => String(dir).toLowerCase().includes(needle))
    : browser.entries;
  for (const dir of matches) {
    const item = doc.createElement("div");
    item.className = "mi dir-row";
    const name = doc.createElement("button");
    name.type = "button";
    name.className = "dir-name";
    name.textContent = String(dir).split("/").filter(Boolean).pop() ?? dir;
    name.title = `选择 ${dir}`;
    name.addEventListener("click", () => {
      browser.field.value = dir;
      browser.field.dispatchEvent(new Event("input", { bubbles: true }));
      browser.wrap.hidden = true;
    });
    const enter = doc.createElement("button");
    enter.type = "button";
    enter.className = "dir-enter small muted";
    enter.textContent = "进入";
    enter.addEventListener("click", () => jump(dir));
    item.append(name, enter);
    browser.list.appendChild(item);
  }
  if (!browser.list.childElementCount) {
    const none = doc.createElement("div");
    none.className = "none";
    none.textContent = needle ? "没有匹配的子目录。" : "这个目录下没有子目录。";
    browser.list.appendChild(none);
  }
  const counts = needle
    ? `${browser.entries.length} 个子目录中匹配 ${matches.length} 个`
    : `${browser.entries.length} 个子目录`;
  browser.status.textContent = [payload.cached ? "来自本地缓存，正在刷新…" : "", counts].filter(Boolean).join(" · ");
}

async function loadDirs(browser, { provider, accountId, refresh }) {
  browser.provider = provider;
  browser.accountId = accountId;
  const url = new URL("/subscriptions/dirs", location.origin);
  url.searchParams.set("provider", provider);
  url.searchParams.set("account", accountId);
  url.searchParams.set("path", browser.path);
  if (refresh) url.searchParams.set("refresh", "1");
  try {
    const response = await fetch(url, { headers: { accept: "application/json" } });
    const payload = await response.json();
    if (!response.ok) {
      browser.status.textContent = DIR_ERRORS[payload.error] ?? payload.message ?? "列目录失败。";
      // Only a network error is worth one silent retry; the rest need the operator.
      if (payload.retryable) setTimeout(() => loadDirs(browser, { provider, accountId, refresh: true }), 1500);
      return false;
    }
    renderBrowser(browser, payload);
    return true;
  } catch {
    browser.status.textContent = DIR_ERRORS.NETWORK_ERROR;
    return false;
  }
}

for (const trigger of $$("[data-dir-browse]")) {
  const scope = trigger.dataset.dirBrowse;
  const field = trigger.dataset.dirField
    ? doc.getElementById(trigger.dataset.dirField)
    : doc.getElementById(scope === "source" ? "sub-source-save-dir" : "sub-target-dir");
  const providerSelect = trigger.dataset.dirProvider
    ? doc.getElementById(trigger.dataset.dirProvider)
    : $(`[data-provider-select="${scope === "source" ? "source" : "target"}"]`);
  const accountSelect = trigger.dataset.dirAccount
    ? doc.getElementById(trigger.dataset.dirAccount)
    : $(`[data-account-select="${scope === "source" ? "source" : "target"}"]`);
  if (!field || !accountSelect) continue;
  // A form may choose only an account (WebDAV), with the provider on its
  // option; the subscription form has an explicit provider select.
  const selectedProvider = () => providerSelect?.value
    || accountSelect.selectedOptions?.[0]?.dataset.provider
    || "";
  const browser = dirPanel(field);
  browser.search.addEventListener("input", () => renderBrowser(browser, {
    dirs: browser.entries,
    cached: browser.status.textContent.includes("缓存"),
  }));
  browser.search.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    const first = browser.search.value.trim();
    if (!first) return;
    const match = browser.entries.find((dir) => String(dir).toLowerCase().includes(first.toLowerCase()));
    if (!match) return;
    field.value = match;
    field.dispatchEvent(new Event("input", { bubbles: true }));
    browser.wrap.hidden = true;
  });
  trigger.addEventListener("click", () => {
    browser.wrap.hidden = !browser.wrap.hidden;
    if (browser.wrap.hidden) return;
    const start = field.value.trim();
    browser.path = start.startsWith("/") && start !== "/" ? start.replace(/\/[^/]+$/, "") || "/" : "/";
    const provider = selectedProvider();
    const accountId = accountSelect.value;
    if (!provider || !accountId) {
      browser.status.textContent = "请先选择网盘账号。";
      return;
    }
    void loadDirs(browser, { provider, accountId, refresh: false }).then((ok) => {
      if (ok) void loadDirs(browser, { provider, accountId, refresh: true });
    });
  });
}

// Confirm-time validation: a directory that no longer exists is refused here,
// not discovered by a failed run an hour later.
for (const form of $$('form[action="/subscriptions/new"], form[action^="/subscriptions/"]')) {
  const dirField = form.querySelector('[name="target_dir"]');
  const providerSelect = form.querySelector('[data-provider-select="target"]');
  const accountSelect = form.querySelector('[data-account-select="target"]');
  if (!dirField || !providerSelect || !accountSelect) continue;
  form.addEventListener("submit", (event) => {
    const value = dirField.value.trim();
    if (!value.startsWith("/") || value === "/") return; // shape is the server's job
    if (form.dataset.dirChecked === value) return;
    event.preventDefault();
    const parent = value.replace(/\/[^/]+$/, "") || "/";
    const leaf = value.split("/").filter(Boolean).pop() ?? "";
    const url = new URL("/subscriptions/dirs", location.origin);
    url.searchParams.set("provider", providerSelect.value);
    url.searchParams.set("account", accountSelect.value);
    url.searchParams.set("path", parent);
    url.searchParams.set("refresh", "1");
    const go = () => {
      form.dataset.dirChecked = value;
      if (form.requestSubmit) form.requestSubmit();
      else form.submit();
    };
    form.querySelector("[data-dir-error]")?.remove();
    const hint = doc.createElement("p");
    hint.className = "field-error";
    hint.dataset.dirError = "1";
    fetch(url, { headers: { accept: "application/json" } })
      .then(async (response) => {
        const payload = await response.json();
        if (!response.ok) {
          // No answer is not a "no": a network error must not block a save.
          if (payload.error === "NETWORK_ERROR") return go();
          hint.textContent = DIR_ERRORS[payload.error] ?? payload.message ?? "目录校验失败。";
          dirField.after(hint);
          return undefined;
        }
        if (leaf && !(payload.dirs ?? []).includes(value)) {
          hint.textContent = "这个目录在网盘里已经不存在，请重新选择。";
          dirField.after(hint);
          return undefined;
        }
        return go();
      })
      .catch(() => go());
  });
}

// ---------------------------------------------------------------- live downloads
// The row says 下载中, so the numbers next to it have to move: poll the same
// endpoint the page was rendered from, update progress and speed in place, and
// reload once if a state actually changed (queued → downloading → done) so the
// chips, menus and counts stay honest. Stops when nothing is in flight.
function startDownloadPolling() {
  globalThis.__panStopDownloadPoll?.();
  const scope = $("[data-downloads]");
  if (!scope) return;
  const rows = () => $$("tr[data-id]", scope);
  const active = () => rows().filter((row) => {
    const state = row.querySelector("[data-field='state']")?.textContent ?? "";
    return state.includes("下载中") || state.includes("排队");
  });
  if (!active().length) return;
  let stopped = false;
  let timer = 0;
  const stop = () => {
    stopped = true;
    clearTimeout(timer);
  };
  globalThis.__panStopDownloadPoll = stop;

  const tick = async () => {
    if (stopped) return;
    if (!scope.isConnected) return stop();
    try {
      const response = await fetch("/api/v1/downloads", { headers: { accept: "application/json" } });
      if (!response.ok) throw new Error(String(response.status));
      const { downloads = [] } = await response.json();
      if (stopped || !scope.isConnected) return stop();
      const byId = new Map(downloads.map((row) => [Number(row.id), row]));
      let reload = false;
      for (const tr of rows()) {
        const row = byId.get(Number(tr.dataset.id));
        if (!row) continue;
        const printed = tr.querySelector("[data-field='state']")?.textContent?.trim() ?? "";
        const expected = { queued: "排队", running: "下载中", downloading: "下载中", done: "已完成", failed: "失败", canceled: "已取消" }[row.state];
        if (expected && printed && !printed.includes(expected)) reload = true;
        const progress = tr.querySelector("[data-field='progress']");
        if (progress) progress.textContent = formatCompact(row.bytes_done, row.bytes_total);
        const speed = tr.querySelector("[data-field='speed']");
        if (speed) {
          const moving = row.state === "running" || row.state === "downloading";
          speed.textContent = Number(row.speed_bps) > 0
            ? `${formatRate(row.speed_bps)}/s`
            : moving ? "计算中…" : "未在传输";
        }
        const bar = tr.querySelector(".prog");
        if (bar) {
          const percent = Number(row.bytes_total) > 0
            ? Math.max(0, Math.min(100, Math.round((Number(row.bytes_done) / Number(row.bytes_total)) * 100)))
            : 0;
          bar.setAttribute("aria-valuenow", String(percent));
          const fill = bar.querySelector("i");
          if (fill) fill.className = `w-${Math.round(percent / 5) * 5}`;
        }
      }
      if (reload) {
        stopped = true;
        location.reload();
        return;
      }
    } catch {
      // A failed poll is not worth interrupting the page for; the next tick retries.
    }
    if (stopped) return;
    if (!scope.isConnected) return stop();
    if (!active().length) {
      stopped = true;
      return;
    }
    timer = setTimeout(tick, 4000);
  };

  timer = setTimeout(tick, 4000);
}

function formatRate(value) {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let size = Number(value) || 0;
  let index = 0;
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024;
    index += 1;
  }
  return `${size >= 100 ? size.toFixed(0) : size >= 10 ? size.toFixed(1) : size.toFixed(2)} ${units[index]}`;
}

// 与 views/ui.mjs 的 compactProgress 同一口径（server-rendered 文案不能被轮询悄悄
// 换成另一种写法）。两处字符串改动要一起改。
function formatCompact(done, total) {
  const whole = Number(total) || 0;
  const finished = Number(done) || 0;
  if (!(whole > 0)) return finished > 0 ? formatRate(finished) : "—";
  return `${formatRate(finished)}/${formatRate(whole)}`;
}

startDownloadPolling();

// ---------------------------------------------------------------- sticky columns
// The tables scroll horizontally now, so the column that says what the row *is*
// has to stay put. The first content column is pinned (plus the selection column
// when there is one, so it does not slide under the name). Offsets are set through
// CSSOM -- the CSP forbids inline style attributes, not element.style.
function applySticky(table) {
  const head = table.tHead?.rows[0];
  if (!head) return;
  const cells = [...head.cells];
  const pinned = [];
  cells.forEach((th, index) => {
    const isSelect = th.classList.contains("select-cell");
    if (index === 0 || (index === 1 && cells[0]?.classList.contains("select-cell") && !isSelect)) {
      pinned.push(index);
    }
  });
  for (const index of pinned) {
    for (const row of table.rows) {
      const cell = row.cells[index];
      if (!cell) continue;
      cell.classList.add("stick");
    }
  }
  const offsets = [];
  let left = 0;
  for (const index of pinned) {
    offsets.push(left);
    left += cells[index].getBoundingClientRect().width;
  }
  pinned.forEach((index, position) => {
    for (const row of table.rows) {
      const cell = row.cells[index];
      if (cell) cell.style.left = `${offsets[position]}px`;
    }
  });
}

function initSticky() {
  for (const table of $$("table.tbl")) {
    if (!table.closest(".tw")) continue;
    applySticky(table);
  }
}

initSticky();
once("global#1411", () => {
  globalThis.addEventListener("resize", () => {
    for (const table of $$("table.tbl")) {
      if (table.closest(".tw")) applySticky(table);
    }
  });
});

// ---------------------------------------------------------------- tabs
// Filter tabs (订阅状态 / 订阅内容 / 分享 / 按订阅…) filter the rows already on
// the page instead of navigating: a re-render loses scroll position and the open
// drawer. A row may belong to several groups at once (`data-tab-row="dl-state
// dl-sub"`), and the groups combine with AND -- 状态 × 订阅.
const TAB_PARAMS = {
  "sub-state": "state",
  "dl-state": "state",
  "relay-state": "state",
  "items": "items",
  "runs-sub": "sub",
  "dl-sub": "sub",
  "relay-sub": "sub",
};

function rowGroups(row) {
  return (row.dataset.tabRow || "").split(" ").filter(Boolean);
}

function rowFlags(row) {
  return new Set((row.dataset.tabFlags || "").split(" ").filter(Boolean));
}

function rowKey(row) {
  return row.dataset.openDrawer ?? row.dataset.path ?? row.dataset.id ?? row.dataset.tabFlags ?? "row";
}

// A row survives a group when that group is on 全部 or the row carries its flag.
function rowPasses(row, group, value = shared.tabActive.get(group) ?? "all") {
  return value === "all" || rowFlags(row).has(value);
}

function paintRows() {
  const visibleCount = new Map();
  for (const row of $$("[data-tab-row]")) {
    const groups = rowGroups(row);
    const visible = groups.every((group) => rowPasses(row, group));
    row.hidden = !visible;
    if (!visible) continue;
    for (const group of groups) {
      const seen = visibleCount.get(group) ?? new Set();
      seen.add(rowKey(row));
      visibleCount.set(group, seen);
    }
  }
  return visibleCount;
}

// Faceted counts: a group's number answers "how many rows would I see if I picked
// this value", i.e. it respects the other groups but not its own button.
function paintCounts() {
  const rows = $$("[data-tab-row]");
  for (const bar of $$("[data-tab-group]")) {
    const group = bar.dataset.tabGroup;
    if (bar.dataset.tabKind === "panes") continue;
    const counted = new Map();
    for (const row of rows) {
      if (!rowGroups(row).includes(group)) continue;
      const others = rowGroups(row).filter((name) => name !== group);
      if (!others.every((name) => rowPasses(row, name))) continue;
      for (const value of rowFlags(row)) {
        const seen = counted.get(value) ?? new Set();
        seen.add(rowKey(row));
        counted.set(value, seen);
      }
      counted.set("all", (counted.get("all") ?? new Set()).add(rowKey(row)));
    }
    for (const button of bar.querySelectorAll("[data-tab-value]")) {
      const value = button.dataset.tabValue;
      const count = counted.get(value)?.size ?? 0;
      const counter = bar.querySelector(`[data-tab-count="${group}:${value}"]`);
      if (counter) counter.textContent = String(count);
    }
  }
}

function syncTabUrl(group, value) {
  const param = TAB_PARAMS[group];
  if (!param) return;
  try {
    const url = new URL(window.location.href);
    if (value === "all") url.searchParams.delete(param);
    else url.searchParams.set(param, value.replace(/^(sub|acct)-/, ""));
    window.history.replaceState({}, "", url);
  } catch { /* a stale query is not worth breaking the tab over */ }
}

// 换 tab 之后让内容淡入一次：重挂 class 才会重新播放动画。只动 opacity/transform，
// 布局不变；系统要求减少动效时 CSS 那边已经关掉了。
function flashSwap(node) {
  if (!node) return;
  node.classList.remove("just-swapped");
  void node.offsetWidth;
  node.classList.add("just-swapped");
}

function applyTab(group, value, { focus = false, initial = false } = {}) {
  const bar = document.querySelector(`[data-tab-group="${group}"]`);
  for (const button of $$(`[data-tab-group="${group}"] [data-tab-value]`)) {
    const on = button.dataset.tabValue === value;
    button.classList.toggle("on", on);
    button.setAttribute("aria-selected", on ? "true" : "false");
  }
  // A pane group swaps sections (subscription detail); a row group filters the
  // table that is already on the page.
  if (bar?.dataset.tabKind === "panes") {
    for (const pane of $$("[data-pane]")) {
      const show = pane.dataset.pane === value;
      pane.hidden = !show;
      if (show) flashSwap(pane);
    }
    try {
      const url = new URL(window.location.href);
      if (value === "files") url.searchParams.delete("tab");
      else url.searchParams.set("tab", value);
      window.history.replaceState({}, "", url);
    } catch { /* the tab still switched */ }
    if (focus) {
      const first = document.querySelector(`[data-pane="${value}"] input:not([type=hidden]), [data-pane="${value}"] a`);
      first?.focus?.({ preventScroll: true });
    }
    return;
  }
  shared.tabActive.set(group, value);
  const visibleCount = paintRows();
  paintCounts();
  for (const empty of $$("[data-tab-empty]")) {
    const owner = empty.dataset.tabEmpty;
    const shown = visibleCount.get(owner)?.size ?? 0;
    empty.hidden = shown > 0;
  }
  if (!initial) {
    syncTabUrl(group, value);
    const scope = bar?.closest(".sect") ?? document.querySelector("[data-filter-scope]");
    flashSwap(scope?.querySelector(".tw, .mcards") ?? null);
  }
}

// The subscription picker on /runs is a plain GET form, so it works without
// JavaScript; this only saves the extra click when there is JS.
for (const picker of $$("[data-subpick] select")) {
  picker.addEventListener("change", () => picker.form?.submit());
}

// Boot: the server marks the active tab (from ?state= / ?sub=), so the first
// paint is already filtered; this only syncs the counters.
for (const group of $$("[data-tab-group]")) {
  const active = group.querySelector("[data-tab-value].on")?.dataset.tabValue
    ?? group.querySelector("[data-tab-value]")?.dataset.tabValue;
  if (active) applyTab(group.dataset.tabGroup, active, { initial: true });
}

once("global#1553", () => {
  document.addEventListener("click", (event) => {
    const button = event.target.closest?.("[data-tab-group] [data-tab-value]");
    if (!button) return;
    event.preventDefault();
    applyTab(button.closest("[data-tab-group]").dataset.tabGroup, button.dataset.tabValue, { focus: true });
  });
});

// ---------------------------------------------------------------- shortcuts
function showShortcuts() {
  const modal = $("#modal");
  if (!modal) return;
  const rows = [
    ["g 后接字母", "跳转到分区"],
    ["/", "聚焦搜索"],
    ["t", "切换主题"],
    ["Esc", "关闭抽屉 / 菜单 / 弹窗"],
    ["?", "本面板"],
  ];
  const heading = doc.createElement("h3");
  heading.textContent = "键盘快捷键";
  const list = doc.createElement("ul");
  for (const [key, label] of rows) {
    const item = doc.createElement("li");
    item.textContent = `${key} · ${label}`;
    list.append(item);
  }
  const acts = doc.createElement("div");
  acts.className = "acts";
  const close = doc.createElement("button");
  close.type = "button";
  close.className = "btn";
  close.dataset.act = "mcancel";
  close.textContent = "关闭";
  acts.append(close);
  modal.replaceChildren(heading, list, acts);
  shared.modalOnOk = null;
  openModalDialog(modal, heading, "kbdp");
}

const GO_TARGETS = {
  o: "/", r: "/runs", d: "/downloads", y: "/relays", f: "/files",
  h: "/shares", e: "/recycle", s: "/subscriptions", a: "/accounts",
  p: "/providers", k: "/tokens", g: "/settings",
};

// §7.8 `n`: the current page's create action, where one exists.
const NEW_TARGETS = {
  "/subscriptions": () => { location.href = "/subscriptions/new"; },
  "/accounts": () => openDrawer("new-account"),
  "/tokens": () => openDrawer("new-token"),
};

once("global#1608", () => {
  doc.addEventListener("keydown", (event) => {
    const target = event.target;
    if (event.key === "Escape" && $("#modal")?.open) {
      // Native modal dialogs cancel/close themselves; the attribute-only
      // fallback (no showModal) needs an explicit close.
      if (!$("#modal").matches(":modal")) closeModal();
      return;
    }
    if (target instanceof HTMLElement && target.matches("input, textarea, select")) {
      if (event.key === "Escape") target.blur();
      return;
    }
    if (event.key === "Escape") {
      if ($("#menu")?.classList.contains("on")) return closeMenu({ restoreFocus: true });
      return closeDrawer();
    }
    const menu = $("#menu");
    if (menu?.classList.contains("on") && ["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      const items = [...menu.querySelectorAll(".mi:not(:disabled)")];
      if (!items.length) return;
      event.preventDefault();
      const index = items.indexOf(document.activeElement);
      const next = event.key === "Home" ? 0
        : event.key === "End" ? items.length - 1
          : event.key === "ArrowDown" ? (index + 1 + items.length) % items.length
            : (index - 1 + items.length) % items.length;
      items.forEach((item) => item.classList.remove("kb"));
      items[next].classList.add("kb");
      items[next].focus();
      return;
    }
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === "t" || event.key === "T") return toggleTheme();
    if (event.key === "?") {
      event.preventDefault();
      return showShortcuts();
    }
    if (event.key === "/") {
      const search = $("[data-filter]");
      if (search) {
        event.preventDefault();
        search.focus();
      }
      return;
    }
    if (event.key === "n" || event.key === "N") {
      const create = NEW_TARGETS[location.pathname.replace(/\/$/, "") || "/"];
      if (create) {
        event.preventDefault();
        create();
      }
      return;
    }
    if (event.key === "g") {
      shared.goPending = Date.now();
      return;
    }
    if (shared.goPending && Date.now() - shared.goPending < 1200) {
      shared.goPending = 0;
      const href = GO_TARGETS[event.key];
      if (href) {
        event.preventDefault();
        guardDirtyLeave(() => { location.href = href; });
      }
    }
  });
});

// ---------------------------------------------------------------- feedback banner
// ?done=<code> renders a banner; dismissing it also drops the code from the URL,
// so a refresh does not replay a message about an operation from ten minutes ago.
for (const banner of $$("[data-done][data-done-dismiss], [data-done]")) {
  const dismiss = banner.querySelector("[data-done-dismiss]");
  if (!dismiss) continue;
  dismiss.addEventListener("click", () => {
    banner.remove();
    const url = new URL(location.href);
    url.searchParams.delete("done");
    history.replaceState(history.state, "", `${url.pathname}${url.search}${url.hash}`);
  });
}

// A POST that takes a second gets a label immediately: without it the button
// looks dead and the operator clicks again. Delegated so drawer/menu templates
// cloned after boot get it too; event.defaultPrevented keeps an unconfirmed
// data-confirm form untouched, so cancelling never leaves a disabled button.
function busySubmit(form, submitter) {
  const button = submitter ?? form.querySelector('button[type="submit"], button:not([type])');
  if (!button || button.dataset.busy === "1") return;
  button.dataset.busy = "1";
  // Disabling the submitter removes its name/value from the form data; mirror
  // them into a hidden field so the server still receives them.
  if (button.name && !form.querySelector("input[data-busy-submit]")) {
    const copy = doc.createElement("input");
    copy.type = "hidden";
    copy.name = button.name;
    copy.value = button.value;
    copy.dataset.busySubmit = "1";
    form.append(copy);
  }
  button.classList.add("is-busy");
  button.disabled = true;
  button.setAttribute("aria-busy", "true");
  // Re-enable if the browser restores this page from the history cache.
  setTimeout(() => {
    if (document.body.contains(button) && button.dataset.busy === "1" && !button.form?.checkValidity?.()) {
      button.disabled = false;
      button.classList.remove("is-busy");
      button.removeAttribute("aria-busy");
      delete button.dataset.busy;
    }
  }, 4000);
}

once("submit#busy", () => {
  doc.addEventListener("submit", (event) => {
    if (event.defaultPrevented) return;
    const form = event.target;
    if (!(form instanceof HTMLFormElement)) return;
    if (form.method?.toLowerCase() !== "post") return;
    busySubmit(form, event.submitter ?? null);
  });
});

// ---------------------------------------------------------------- dropdowns
// Every select.sel becomes a button + panel: the native popup is the one piece
// of the UI a stylesheet cannot reach, and it was the last place where the app
// looked like a browser default. The <select> stays in the form (1px, opacity 0)
// so the value still submits and the no-JS page keeps working.
function pickLabel(pick) {
  const option = pick.select.selectedOptions[0];
  pick.text.textContent = option ? option.textContent : "";
  pick.text.title = option ? option.textContent : "";
}

function closePick(pick) {
  pick.panel.hidden = true;
  pick.button.classList.remove("on");
  pick.button.setAttribute("aria-expanded", "false");
}

function closeAllPicks(except) {
  for (const pick of shared.picks) if (pick !== except) closePick(pick);
}

function openPick(pick) {
  closeAllPicks(pick);
  pick.panel.textContent = "";
  // Rebuilt on open, so options hidden by the provider/account sync (or by a
  // later server render) are respected without another observer.
  for (const option of pick.select.options) {
    if (option.hidden || option.disabled) continue;
    const item = doc.createElement("button");
    item.type = "button";
    item.className = `mi${option.value === pick.select.value ? " on" : ""}`;
    item.setAttribute("role", "option");
    item.setAttribute("aria-selected", String(option.value === pick.select.value));
    item.dataset.value = option.value;
    item.innerHTML = `<span class="ell"></span>`;
    item.firstChild.textContent = option.textContent;
    item.addEventListener("click", () => choosePick(pick, option.value));
    pick.panel.appendChild(item);
  }
  if (!pick.panel.childElementCount) {
    const none = doc.createElement("div");
    none.className = "none";
    none.textContent = "没有可选项";
    pick.panel.appendChild(none);
  }
  pick.panel.hidden = false;
  pick.button.classList.add("on");
  pick.button.setAttribute("aria-expanded", "true");
  pick.panel.querySelector(".mi")?.focus();
}

function choosePick(pick, value) {
  if (pick.select.value !== value) {
    pick.select.value = value;
    pick.select.dispatchEvent(new Event("input", { bubbles: true }));
    pick.select.dispatchEvent(new Event("change", { bubbles: true }));
  }
  pickLabel(pick);
  closePick(pick);
  pick.button.focus();
}

function upgradeSelect(select) {
  if (select.dataset.upgraded === "1") return;
  select.dataset.upgraded = "1";
  const wrap = doc.createElement("div");
  wrap.className = `pick${select.classList.contains("sm") ? " sm" : ""}`;
  select.parentNode.insertBefore(wrap, select);
  wrap.appendChild(select);

  const button = doc.createElement("button");
  button.type = "button";
  button.className = "pick-btn";
  button.setAttribute("aria-haspopup", "listbox");
  button.setAttribute("aria-expanded", "false");
  const text = doc.createElement("span");
  text.className = "ell";
  button.appendChild(text);

  const panel = doc.createElement("div");
  panel.className = "pick-panel";
  panel.setAttribute("role", "listbox");
  panel.hidden = true;

  wrap.append(button, panel);
  const pick = { select, button, panel, text };
  shared.picks.push(pick);
  pickLabel(pick);

  button.addEventListener("click", () => (panel.hidden ? openPick(pick) : closePick(pick)));
  button.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown" || event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      openPick(pick);
    }
  });
  panel.addEventListener("keydown", (event) => {
    const items = [...panel.querySelectorAll(".mi")];
    const index = items.indexOf(doc.activeElement);
    if (event.key === "Escape") {
      event.preventDefault();
      closePick(pick);
      button.focus();
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      (items[index + 1] ?? items[0])?.focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      (items[index - 1] ?? items[items.length - 1])?.focus();
    } else if (event.key === "Tab") {
      closePick(pick);
    }
  });
  // A programmatic change (the provider→account sync, an autosubmit) must move
  // the visible label too, not just the hidden select.
  select.addEventListener("change", () => pickLabel(pick));
}

// ---------------------------------------------------------------- directory pickers
// 保存目录 and friends were free-text: every subscription meant typing a path from
// memory. The input keeps accepting a typed path, and now also offers the
// directories this hub already knows about (plus whatever the operator used).
const combos = [];

// Same ordering the MCP tool returns (src/domain/dir-suggest.mjs): the name of
// the subscription being typed is the query, so the folder that already holds
// this show is offered first instead of an alphabetical wall.
function scoreDir(dir, tokens, raw) {
  const norm = (text) => String(text ?? "").normalize("NFKC").toLowerCase().replace(/[^\p{Letter}\p{Number}]+/gu, " ").trim();
  const path = norm(dir);
  const leaf = norm(String(dir).split("/").filter(Boolean).pop() ?? "");
  if (!tokens.length) return 0;
  let total = 0;
  let matched = 0;
  for (const token of tokens) {
    if (leaf === token) total += 100;
    else if (leaf.includes(token)) total += 60;
    else if (path.includes(token)) total += 30;
    else {
      const head = token.slice(0, Math.max(3, Math.ceil(token.length / 2)));
      if (leaf.includes(head)) total += 12;
      else if (path.includes(head)) total += 6;
      else continue;
    }
    matched += 1;
  }
  if (!matched) return 0;
  total += Math.round((matched / tokens.length) * 40);
  total -= String(dir).split("/").filter(Boolean).length * 2;
  if (raw && path.includes(raw)) total += 20;
  return total;
}

function rankCombos(combo, typed) {
  const norm = (text) => String(text ?? "").normalize("NFKC").toLowerCase().replace(/[^\p{Letter}\p{Number}]+/gu, " ").trim();
  const query = `${combo.nameSource?.value ?? ""} ${typed}`.trim();
  const tokens = norm(query).split(" ").filter((token) => token.length > 1);
  const raw = norm(typed || combo.nameSource?.value || "").replace(/ /g, "");
  const scored = combo.options
    .map((dir) => ({ dir, score: scoreDir(dir, tokens, raw) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.dir.length - b.dir.length || a.dir.localeCompare(b.dir, "zh-CN"))
    .map((entry) => entry.dir);
  return scored.length ? scored.slice(0, 10) : combo.options.slice(0, 5);
}

function openCombo(combo) {
  const typed = combo.input.value.trim();
  const matches = rankCombos(combo, typed);
  combo.panel.textContent = "";
  if (!matches.length) {
    closeCombo(combo);
    return;
  }
  matches.forEach((value, index) => {
    const item = doc.createElement("button");
    item.type = "button";
    item.className = `mi mono${value === typed ? " on" : ""}`;
    item.setAttribute("role", "option");
    item.innerHTML = `<span class="ell"></span>`;
    item.firstChild.textContent = value;
    if (index === 0 && typed !== value) {
      // The recommendation is the first row; say so, so it reads as advice and
      // not as the only option.
      const badge = doc.createElement("span");
      badge.className = "small muted";
      badge.textContent = "推荐";
      item.appendChild(badge);
    }
    item.addEventListener("mousedown", (event) => {
      event.preventDefault();
      combo.input.value = value;
      combo.input.dispatchEvent(new Event("input", { bubbles: true }));
      combo.input.dispatchEvent(new Event("change", { bubbles: true }));
      closeCombo(combo);
    });
    combo.panel.appendChild(item);
  });
  combo.panel.hidden = false;
}

function closeCombo(combo) {
  combo.panel.hidden = true;
}

function upgradeComboInput(input) {
  if (input.dataset.combo === "1") return;
  let options = [];
  try {
    options = JSON.parse(input.dataset.dirOptions || "[]");
  } catch {
    options = [];
  }
  if (!Array.isArray(options) || !options.length) return;
  input.dataset.combo = "1";
  const wrap = doc.createElement("div");
  wrap.className = "pick";
  input.parentNode.insertBefore(wrap, input);
  wrap.appendChild(input);
  const panel = doc.createElement("div");
  panel.className = "pick-panel";
  panel.setAttribute("role", "listbox");
  panel.hidden = true;
  wrap.appendChild(panel);
  const combo = {
    input,
    panel,
    options: options.map(String),
    nameSource: doc.querySelector('[name="name"]'),
  };
  combo.nameSource?.addEventListener("input", () => {
    if (!panel.hidden) openCombo(combo);
  });
  combos.push(combo);
  input.setAttribute("autocomplete", "off");
  input.addEventListener("focus", () => openCombo(combo));
  input.addEventListener("input", () => openCombo(combo));
  input.addEventListener("keydown", (event) => {
    if (event.key === "Escape") closeCombo(combo);
  });
  input.addEventListener("blur", () => setTimeout(() => closeCombo(combo), 120));
}

function bootDavScopeToggles() {
  for (const form of $$("[data-dav-account-toggle]")) {
    const select = form.querySelector("#dav-account");
    const rootField = form.querySelector("[data-dav-root-field]");
    if (!select || !rootField) continue;
    const input = rootField.querySelector('input[name="root"]');
    let previousRoot = input?.value || "/";
    const sync = () => {
      const all = select.selectedOptions?.[0]?.dataset.scope === "all";
      rootField.hidden = all;
      if (!input) return;
      if (all) {
        if (input.value !== "/") previousRoot = input.value;
        input.value = "/";
      } else if (input.value === "/") {
        input.value = previousRoot;
      }
    };
    select.addEventListener("change", sync);
    sync();
  }
}

function bootPickers() {
  shared.picks.length = 0;
  for (const select of $$("select.sel")) upgradeSelect(select);
  for (const input of $$("input[data-dir-options]")) upgradeComboInput(input);
  bootDavScopeToggles();
}

once("global#1957", () => {
  doc.addEventListener("click", (event) => {
    if (!event.target.closest?.(".pick")) closeAllPicks(null);
  });
});

// ---------------------------------------------------------------- provider/account sync
const ACCOUNT_SCOPES = ["source", "target", "files", "shares", "recycle"];

function syncAccounts(scope) {
  const providerSelect = $(`[data-provider-select="${scope}"]`);
  const accountSelect = $(`[data-account-select="${scope}"]`);
  if (!providerSelect || !accountSelect) return;

  const provider = providerSelect.value;
  let firstMatch = null;
  for (const option of accountSelect.options) {
    if (!option.value) continue;
    const matches = !provider || option.dataset.provider === provider;
    option.hidden = provider ? !matches : false;
    option.disabled = provider ? !matches : false;
    if (matches && !firstMatch) firstMatch = option;
  }
  const current = accountSelect.selectedOptions[0];
  if (provider && (!current || current.hidden || !current.value)) {
    accountSelect.value = firstMatch ? firstMatch.value : "";
  }
  // The visible label lives on the picker, and setting .value by hand does not
  // fire change: without this the provider switched to 夸克 while the account
  // button still read 「baidu · 百度网盘」.
  accountSelect.dataset.syncing = "1";
  accountSelect.dispatchEvent(new Event("change", { bubbles: true }));
  delete accountSelect.dataset.syncing;
}

bootPickers();

for (const scope of ACCOUNT_SCOPES) {
  const providerSelect = $(`[data-provider-select="${scope}"]`);
  if (!providerSelect) continue;
  providerSelect.addEventListener("change", () => syncAccounts(scope));
  syncAccounts(scope);
  // On the pages whose whole table is scoped by provider+account, switching the
  // provider must reload: the 切换 button stays for no-JS, but nobody should have
  // to press it.
  const form = providerSelect.closest("form[method='get']");
  if (form) {
    for (const select of form.querySelectorAll("select")) {
      select.addEventListener("change", () => {
        // A change this script made itself (the provider→account sync) must not
        // reload the page: only a real pick does.
        if (select.dataset.syncing === "1") return;
        if (form.dataset.submitting === "1") return;
        form.dataset.submitting = "1";
        if (form.requestSubmit) form.requestSubmit();
        else form.submit();
      });
    }
  }
}

const modeSelect = $("[data-transfer-mode]");
const sourceSaveField = $("[data-source-save-field]");
if (modeSelect && sourceSaveField) {
  const syncMode = () => {
    sourceSaveField.hidden = modeSelect.value === "native";
  };
  modeSelect.addEventListener("change", syncMode);
  syncMode();
}

// ---------------------------------------------------------------- downloads queue
const POLL_MS = 5000;
const DOWNLOAD_STATES = {
  queued: ["排队", "off"],
  running: ["下载中", "ok"],
  downloading: ["下载中", "ok"],
  done: ["已完成", "ok"],
  failed: ["失败", "danger"],
  canceled: ["已取消", "off"],
};

function progressLabel(row) {
  // Same compact shape the server renders in the table cell: 已下/总.
  const finished = Number(row.bytes_done) || 0;
  const whole = Number(row.bytes_total) || 0;
  if (whole > 0) return `${formatBytes(finished)}/${formatBytes(whole)}`;
  return finished > 0 ? formatBytes(finished) : "—";
}

function formatBytes(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return "—";
  if (n < 1024) return `${Math.round(n)} B`;
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let size = n;
  let index = 0;
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024;
    index += 1;
  }
  const digits = size >= 100 ? 0 : size >= 10 ? 1 : 2;
  return `${size.toFixed(digits)} ${units[index]}`;
}

// A download's detail lives in a <template> until it is opened, so the poll
// updates both the visible row and the template the drawer will clone.
function downloadsQueue() {
  const node = $("[data-downloads]");
  return node?.tagName === "TBODY" ? node : null;
}

function updateFields(row) {
  const queue = downloadsQueue();
  if (!queue) return;
  const roots = [];
  const tr = queue.querySelector(`tr[data-id="${Number(row.id)}"]`);
  if (tr) roots.push(tr);
  const template = doc.querySelector(`template[data-drawer="dl-${Number(row.id)}"]`);
  if (template) roots.push(template.content);
  for (const root of roots) {
    const state = root.querySelector('[data-field="state"]');
    if (state) {
      const [label, tone] = DOWNLOAD_STATES[row.state] ?? [row.state, "off"];
      state.className = `st ${tone}`;
      state.innerHTML = `<span class="dot"></span>${label}`;
    }
    const progress = root.querySelector('[data-field="progress"]');
    if (progress) progress.textContent = progressLabel(row);
    const local = root.querySelector('[data-field="local_path"]');
    if (local) local.textContent = row.local_path || "—";
    const error = root.querySelector('[data-field="error"]');
    if (error) {
      error.textContent = row.error || "—";
      error.className = row.error ? "st danger" : "muted";
    }
  }
}

function updateRow(row) {
  updateFields(row);
}

async function poll() {
  if (doc.hidden || !downloadsQueue()) return;
  try {
    const res = await fetch("/api/v1/downloads", { headers: { accept: "application/json" } });
    if (!res.ok) return;
    const data = await res.json();
    for (const row of data.downloads ?? []) updateRow(row);
  } catch {
    // Offline: keep what is on screen, try again next tick.
  }
}

once("poll-drawer", () => {
  setInterval(poll, POLL_MS);
  doc.addEventListener("visibilitychange", () => {
    if (!doc.hidden) poll();
  });
});

// ---------------------------------------------------------------- upload progress
clearInterval(globalThis.__panUploadTimer);
globalThis.__panUploadTimer = 0;
const uploadWatch = $("[data-upload-poll]");

function uploadProgressText(data) {
  const done = Number(data.bytes_done) || 0;
  const total = Number(data.bytes_total) || 0;
  if (total > 0) return `${Math.min(100, Math.floor((done / total) * 100))}% · ${formatBytes(done)} / ${formatBytes(total)}`;
  return done > 0 ? formatBytes(done) : "—";
}

if (uploadWatch) {
  const pollUrl = uploadWatch.dataset.pollUrl;
  const redirectUrl = uploadWatch.dataset.redirect;
  let stopped = false;
  const alive = () => !stopped && uploadWatch.isConnected;

  const setText = (selector, value) => {
    const node = $(selector);
    if (node) node.textContent = value;
  };

  async function pollUpload() {
    if (!alive() || doc.hidden) return;
    try {
      const res = await fetch(pollUrl, { headers: { accept: "application/json" } });
      const data = await res.json().catch(() => ({}));
      if (!alive()) return;
      if (!res.ok) throw new Error(data.message || "读取上传状态失败");
      setText('[data-field="upload-progress"]', uploadProgressText(data));
      setText('[data-field="upload-state"]', data.state === "done" ? "已上传完成" : "网盘处理中");
      if (data.state === "done") {
        stopped = true;
        clearInterval(globalThis.__panUploadTimer);
        location.replace(redirectUrl);
        return;
      }
      if (data.state === "failed") {
        stopped = true;
        clearInterval(globalThis.__panUploadTimer);
        const error = $('[data-field="upload-error"]');
        if (error) {
          error.textContent = data.error || "上传失败";
          error.hidden = false;
        }
        const retry = $('[data-field="upload-retry"]');
        if (retry) retry.hidden = false;
      }
    } catch (error) {
      if (alive()) setText('[data-field="upload-state"]', error?.message || "读取上传状态失败");
    }
  }

  pollUpload();
  globalThis.__panUploadTimer = setInterval(pollUpload, 3000);
}

// ---------------------------------------------------------------- file tables (selection)
// One selection engine for every file table: the file browser, a subscription's
// 内容 and search results use the same rows, so they use the same selection.
// A table only declares what its picked rows are *for*:
//   data-file-table  → the toolbar dialog actions (files page)
//   data-items-table → the picked remote keys fill the bulk-action forms
// It owns the header select-all, the row checkbox, the 「已选择 N 项」 line and
// enabling the buttons that say how many rows they need.
(function fileTables() {
  const tables = () => $$("[data-file-table], [data-items-table]");
  // `table` may be null (a page-level refresh with no table in hand), and
  // `document.closest` does not exist: this used to throw on *every* page load,
  // which silently killed everything after this block -- the dialog bindings and
  // the download poller never ran.
  const scopeOf = (node) => (typeof node?.closest === "function" ? node.closest(".content") : null) ?? doc;
  // 同一份行数据可能同时以表格和卡片出现（≤720px 只显示卡片）。选择引擎按
  // `data-file-table` / `data-items-table` 容器工作，`.file-row` 既可能是 <tr>
  // 也可能是 <div class="mc">。
  const boxesOf = (table) => $$(".file-row", table).filter((row) => row.querySelector(".row-select"));
  // A tab filter hides rows; hidden rows are outside the selection, or a bulk
  // action would quietly include files the operator filtered out.
  const pickedRows = (table) => boxesOf(table)
    .filter((row) => !row.hidden && row.querySelector(".row-select").checked);
  const picked = (table) => {
    const rows = table ? pickedRows(table) : tables().flatMap(pickedRows);
    const unique = new Map();
    for (const row of rows) {
      const item = {
        path: row.dataset.path,
        name: row.dataset.name,
        isDir: row.dataset.isdir === "1",
        key: row.dataset.remoteKey ?? null,
        // 订阅内容页把文件夹当作「范围」而不是条目：勾一个目录等于勾它下面的所有
        // 条目，由服务端按路径前缀展开。
        scope: row.dataset.dirScope ?? null,
      };
      // 表格与卡片是同一行的两份 DOM；没有 table 上下文时只保留一份。
      const id = item.key ? `k:${item.key}` : item.scope ? `s:${item.scope}` : `p:${item.path}`;
      unique.set(id, item);
    }
    return [...unique.values()];
  };

  const statusOf = (table) => scopeOf(table).querySelector("[data-selection-status]");

  function refresh(table) {
    const chosen = picked(table);
    const keys = chosen.map((item) => item.key).filter(Boolean);
    for (const node of [table, ...(table ? [] : tables())]) {
      const status = node && statusOf(node);
      if (status) status.textContent = chosen.length ? `已选择 ${chosen.length} 项` : "未选择";
    }
    for (const button of $$("[data-requires-selection]", scopeOf(table))) {
      const need = button.dataset.requiresSelection;
      const enough = need === "single" ? chosen.length === 1 : chosen.length > 0;
      button.disabled = !enough || button.dataset.capabilityDisabled === "1";
    }
    const scopes = chosen.map((item) => item.scope).filter(Boolean);
    for (const button of $$("[data-items-action]", scopeOf(table))) {
      button.disabled = keys.length === 0 && scopes.length === 0;
    }
    for (const input of $$("[data-items-keys]", scopeOf(table))) {
      if (input.closest("[data-items-form]")?.dataset.itemsKeysLocked === "1") continue;
      input.value = JSON.stringify(keys);
    }
    for (const input of $$("[data-items-scopes]", scopeOf(table))) {
      input.value = JSON.stringify(scopes);
    }
    for (const all of $$("[data-select-all]", table ?? doc)) {
      const boxes = boxesOf(table ?? all.closest("table")).filter((row) => !row.hidden);
      const on = boxes.filter((row) => row.querySelector(".row-select").checked).length;
      all.checked = boxes.length > 0 && on === boxes.length;
      all.indeterminate = on > 0 && on < boxes.length;
    }
  }

  once("file-tables", () => {
  doc.addEventListener("change", (event) => {
    const table = event.target.closest("table")
      || event.target.closest("[data-file-table], [data-items-table]");
    if (!table) return;
    if (event.target.matches("[data-select-all]")) {
      for (const row of boxesOf(table)) {
        if (row.hidden) continue;
        row.querySelector(".row-select").checked = event.target.checked;
      }
    } else if (!event.target.matches(".row-select")) {
      return;
    }
    refresh(table);
  });

  // Row click belongs to the drawer when the row has one (that is what opens the
  // file's details); selection is the checkbox's job. Rows without a drawer
  // (nothing to open) still toggle on click.
  doc.addEventListener("click", (event) => {
    if (event.target.closest("a, button, input, label, select, textarea")) return;
    const row = event.target.closest(".file-row");
    if (!row || row.hasAttribute("data-open-drawer")) return;
    const box = row.querySelector(".row-select");
    if (!box) return;
    box.checked = !box.checked;
    refresh(row.closest("table") || row.closest("[data-file-table], [data-items-table]"));
  });

  // The bulk forms recompute on submit: a tab may have changed since the last
  // change event.
  doc.addEventListener("submit", (event) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement) || !form.matches("[data-items-form]")) return;
    const chosen = picked();
    const input = form.querySelector("[data-items-keys]");
    if (input && form.dataset.itemsKeysLocked !== "1") {
      input.value = JSON.stringify(chosen.map((item) => item.key).filter(Boolean));
    }
    const scopesInput = form.querySelector("[data-items-scopes]");
    if (scopesInput) {
      scopesInput.value = JSON.stringify(chosen.map((item) => item.scope).filter(Boolean));
    }
  }, true);

  });
  globalThis.__panFiles = { picked: () => picked(), refresh: () => refresh(), status: (table, text) => { const node = table && statusOf(table); if (node) node.textContent = text; } };
  refresh();
})();

// ---------------------------------------------------------------- file selection
(function fileTools() {
  // The listing exists twice: a table for the desktop layout and cards below
  // 720px. Both carry .file-row, so selection state is shared.
  const table = $("[data-file-table]");
  const cardList = $(".mcards");
  if (!table && !cardList) return;

  const selection = globalThis.__panFiles;
  const openButtons = $$("[data-open-dialog]");
  // Selection itself lives in `fileTables()` above: this block only turns a
  // selection into a dialog.
  const selected = () => selection?.picked() ?? [];
  const setStatus = (text) => selection?.status(null, text);

  function openDialog(key, picked) {
    const dialog = doc.getElementById(`op-${key}`);
    if (!dialog) return;
    // 单行选中时，重命名/复制把原路径填进去，`to` 也预填成同一个值——操作员只改
    // 尾段就行。以前这两个对话框要求手打完整路径，选了半天也没用上。
    if ((key === "rename" || key === "copy") && picked.length === 1) {
      const from = dialog.querySelector('[name="from"]');
      const to = dialog.querySelector('[name="to"]');
      if (from) from.value = picked[0].path;
      if (to && !to.value.trim()) to.value = picked[0].path;
    }
    if (key === "share" || key === "remove" || key === "download") {
      // A download only addresses files: a directory path would fail in the
      // worker after taking a queue slot, so folders are dropped here.
      const pool = key === "download" ? picked.filter((item) => !item.isDir) : picked;
      const paths = pool.map((item) => item.path).join(",");
      const input = dialog.querySelector('[name="paths"]');
      if (input) input.value = paths;
      // A checkbox carries the confirmation for 删除 and 下载; nothing to type.
      if (key === "download" && !pool.length) setStatus("文件夹不能下载，请选择文件");
    }
    dialog.showModal();
    dialog.querySelector("input:not([type=hidden]), select, textarea")?.focus();
  }

  table?.querySelector("tbody")?.addEventListener("dblclick", (event) => {
    const row = event.target.closest("tr.file-row");
    if (!row || row.dataset.isdir !== "1") return;
    row.querySelector("a")?.click();
  });

  for (const button of openButtons) {
    button.addEventListener("click", () => {
      const key = button.dataset.openDialog?.replace(/^op-/, "");
      if (!key) return;
      const picked = selected();
      const need = button.dataset.requiresSelection;
      if (need === "single" && picked.length !== 1) return setStatus("请先选择 1 项");
      if (need === "any" && picked.length === 0) return setStatus("请先选择至少 1 项");
      openDialog(key, picked);
    });
  }

  // A row menu can point at its own file: 「重命名 / 移动」 from the menu opens the
  // same dialog with that path already in it. Delegated once: partial navigation
  // re-runs this file, and the handler reads the current DOM on every click.
  once("file-tools#listeners", () => {
    doc.addEventListener("click", (event) => {
      const trigger = event.target.closest?.("[data-fill-from]");
      if (!trigger) return;
      const dialog = doc.getElementById("op-rename");
      if (!dialog) return;
      const value = trigger.dataset.fillFrom ?? "";
      const from = dialog.querySelector('[name="from"]');
      const to = dialog.querySelector('[name="to"]');
      if (from) from.value = value;
      if (to) to.value = value;
      if (!dialog.open) dialog.showModal();
      to?.focus();
      to?.setSelectionRange?.(value.lastIndexOf("/") + 1, value.length);
    });
    doc.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      const dialog = doc.getElementById("op-upload");
      if (dialog?.open) dialog.close();
    });
  });

  for (const button of $$("[data-close-dialog]")) {
    button.addEventListener("click", () => button.closest("dialog")?.close());
  }

  const dropZone = doc.getElementById("op-upload-drop");
  const fileInput = doc.getElementById("op-upload-file");
  if (dropZone && fileInput) {
    dropZone.addEventListener("dragover", (event) => {
      event.preventDefault();
      dropZone.classList.add("is-dragging");
    });
    dropZone.addEventListener("dragleave", () => dropZone.classList.remove("is-dragging"));
    dropZone.addEventListener("drop", (event) => {
      event.preventDefault();
      dropZone.classList.remove("is-dragging");
      if (event.dataTransfer?.files?.length) fileInput.files = event.dataTransfer.files;
    });
  }
})();

// ---------------------------------------------------------------- native share picker
(function shareImport() {
  const trigger = $("[data-share-import]");
  const dialog = doc.getElementById("share-import");
  if (!trigger || !dialog) return;

  const list = dialog.querySelector("[data-share-list]");
  const note = dialog.querySelector("[data-share-note]");
  const providerSelect = $('[data-provider-select="source"]');
  const accountSelect = $('[data-account-select="source"]');

  function useShare(share) {
    const url = doc.getElementById("sub-share-url");
    const pwd = doc.getElementById("sub-pwd");
    const name = doc.getElementById("sub-name");
    if (url) url.value = share.share_url || "";
    if (pwd) pwd.value = share.password || "";
    if (name && !name.value) name.value = share.title || share.name || `分享 ${share.share_id || ""}`.trim();
    dialog.close();
    toast("已填入分享链接");
  }

  async function load() {
    if (!list || !note) return;
    const provider = providerSelect?.value || "";
    const account = accountSelect?.value || "";
    list.replaceChildren();
    note.textContent = "正在读取分享列表…";
    if (!provider || !account) {
      note.textContent = "请先选择源服务商和源账号。";
      return;
    }
    try {
      const res = await fetch(`/api/v1/shares?provider=${encodeURIComponent(provider)}&account=${encodeURIComponent(account)}`, {
        headers: { accept: "application/json" },
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || "读取分享列表失败");
      const shares = Array.isArray(data.shares) ? data.shares : [];
      if (!shares.length) {
        note.textContent = "该账号还没有分享。先在文件页选择文件并创建分享，再回来订阅。";
        return;
      }
      const expired = (share) => Number(share.expired) === -1
        || (share.expired_at && Number(share.expired_at) < Date.now());
      shares.sort((a, b) => Number(expired(a)) - Number(expired(b)));
      note.textContent = `共 ${shares.length} 个分享，选择一项填入表单。`;
      for (const share of shares) {
        const item = doc.createElement("button");
        item.type = "button";
        item.className = "share-item";
        const title = doc.createElement("span");
        title.className = "nm";
        const strong = doc.createElement("b");
        strong.textContent = share.title || share.name || share.share_url || "未命名分享";
        title.append(strong);
        const meta = doc.createElement("span");
        meta.className = "small muted";
        const expiredValue = Number(share.expired);
        const expiry = expiredValue === -1
          ? "已过期"
          : (expiredValue > 0 ? `剩余约 ${Math.ceil(expiredValue / 86400)} 天` : "");
        meta.textContent = [share.share_url, share.password ? `提取码 ${share.password}` : "", expiry]
          .filter(Boolean).join(" · ");
        item.append(title, meta);
        if (expired(share)) {
          item.disabled = true;
          item.title = "该分享已过期，无法作为订阅来源";
        } else {
          item.addEventListener("click", () => useShare(share));
        }
        list.append(item);
      }
    } catch (error) {
      note.textContent = error?.message || "读取分享列表失败";
    }
  }

  trigger.addEventListener("click", () => {
    dialog.showModal();
    load();
  });
  dialog.querySelector("[data-close-dialog]")?.addEventListener("click", () => dialog.close());
  for (const select of [providerSelect, accountSelect]) {
    select?.addEventListener("change", () => {
      if (dialog.open) load();
    });
  }
})();

// A full-page form that carries data-dirty-guard warns before leaving.
const pageForms = $$("form[data-dirty-guard]");
if (pageForms.length) {
  const initial = pageForms.map((form) => serializeForm(form)).join("|");
  addEventListener("beforeunload", (event) => {
    const current = pageForms.map((form) => serializeForm(form)).join("|");
    if (current === initial) return;
    event.preventDefault();
    event.returnValue = "";
  });
}

// ---------------------------------------------------------------- motion
// GSAP is optional: the page is fully readable without it, with reduced motion,
// or when the asset fails to load. It only staggers the page's own top blocks in.
function revertGsap() {
  try {
    shared.gsapCtx?.revert?.();
  } catch {
    // a disposed context is already harmless
  }
  shared.gsapCtx = null;
}

function playPageEntrance() {
  if (shared.skipEntranceOnce) {
    shared.skipEntranceOnce = false;
    return;
  }
  revertGsap();
  if (reduceMotion()) return;
  const gsap = globalThis.gsap;
  const page = $(".page");
  if (!page || page.classList.contains("nav-skeleton")) return;
  if (!gsap || typeof gsap.fromTo !== "function" || typeof gsap.context !== "function") return;
  const nodes = [...page.children];
  if (!nodes.length) return;
  try {
    let ctx = null;
    ctx = gsap.context(() => {
      gsap.fromTo(nodes, { opacity: 0, y: 8 }, {
        opacity: 1, y: 0, duration: 0.32, stagger: 0.04, ease: "power2.out",
        clearProps: "opacity,transform",
        onComplete: () => {
          if (shared.gsapCtx !== ctx) return;
          try {
            ctx?.revert?.();
          } catch {
            // already disposed
          }
          shared.gsapCtx = null;
        },
      });
    }, page);
    shared.gsapCtx = ctx;
  } catch {
    revertGsap();
    for (const node of nodes) {
      node.style.opacity = "";
      node.style.transform = "";
    }
  }
}

// ---------------------------------------------------------------- boot
for (const node of $$("[data-toast]")) {
  const message = node.dataset.toast;
  if (message) toast(message, { err: node.dataset.toastKind === "err" });
}

initContext();
playPageEntrance();

if (hashId()) {
  // Baseline without the hash, then the sheet pushes its own entry: first back
  // closes the sheet, second leaves the page.
  const id = hashId();
  history.replaceState(null, "", location.pathname + location.search);
  openDrawer(id);
}

// §7.6: back closes the sheet. A deep link (page opened at #sub-3) is turned
// into a baseline + one pushed entry on boot, so the first back closes the
// sheet and the second leaves the page -- never stuck inside it.
once("drawer#history", () => {
  addEventListener("popstate", () => {
    const drawer = $("#drawer");
    const open = drawer?.classList.contains("on");
    if (open) {
      // Back arrived while the sheet is open. With unsaved edits, restore the
      // entry and ask first instead of dropping them.
      if (!shared.allowPopClose && drawerIsDirty()) {
        // Put the entry (and its hash) back so the URL keeps matching the open
        // sheet; closing then asks, exactly like the × button.
        history.pushState({ sheet: shared.currentSheetId }, "", `#${encodeURIComponent(shared.currentSheetId ?? "")}`);
        closeDrawer();
        return;
      }
      closeDrawer({ fromPop: true, force: true });
      return;
    }
    const id = hashId();
    if (id) openDrawer(id);
  });

  addEventListener("hashchange", () => {
    const id = hashId();
    if (id && !$("#drawer")?.classList.contains("on")) openDrawer(id);
  });
});

// Add-account drawer: pick a provider first, then the method.
// A provider that declares account.qr offers two methods (paste Cookie, scan);
// any other provider offers only the cookie form, so no choice is shown.
// The drawer markup comes from a <template> clone, hence delegation.
(function addAccount() {
  const say = (pane, text, tone = "") => {
    const status = pane?.querySelector("[data-qr-status]");
    if (!status) return;
    status.textContent = text;
    status.dataset.tone = tone;
  };

  const drawerOf = (node) => node?.closest("aside, dialog, .drawer") || document;

  function selectMode(root, mode) {
    for (const tab of root.querySelectorAll("[data-add-mode]")) {
      const on = tab.dataset.addMode === mode;
      tab.classList.toggle("on", on);
      tab.setAttribute("aria-selected", on ? "true" : "false");
    }
    for (const pane of root.querySelectorAll("[data-add-pane]")) {
      pane.hidden = pane.dataset.addPane !== mode;
    }
  }

  // The provider decides which methods exist; a single-method provider shows no
  // tabs at all and lands straight in the cookie form.
  function syncProvider(select) {
    const root = drawerOf(select);
    const option = select.selectedOptions?.[0] ?? null;
    const provider = select.value || "";
    const canQr = option?.dataset.qr === "1";
    const tabs = root.querySelector("[data-add-tabs]");
    const qrTab = root.querySelector("[data-add-qr-tab]");
    const hint = root.querySelector("[data-add-hint]");
    if (hint) hint.hidden = Boolean(provider);
    if (qrTab) qrTab.hidden = !canQr;
    if (tabs) tabs.hidden = !canQr; // one method -> no switch to offer
    const active = root.querySelector("[data-add-mode].on")?.dataset.addMode ?? "cookie";
    if (!canQr && active === "qr") selectMode(root, "cookie");
    if (!provider) selectMode(root, "cookie");
  }

  // Regenerating a code must retire the previous loop: otherwise every click
  // leaves another poller behind and a scan answers a ticket nobody is showing.
  const pollTicket = async (pane, token, provider, ttl, seq = 0) => {
    // A re-login block names its account; the poll then refreshes that row
    // instead of adding one.
    const account = pane.dataset.qrAccount || "";
    const startedAt = Date.now();
    let waiting = "";
    let timer = 0;
    let countdown = 0;
    const alive = () => pane.isConnected && pane.__qrSeq === seq;
    const finish = () => {
      clearInterval(countdown);
      clearTimeout(timer);
    };
    // A countdown is the difference between "scan when you get a chance" and a
    // QR that silently expires while the operator is still reading the drawer.
    countdown = setInterval(() => {
      if (!alive()) { finish(); return; }
      const left = Math.max(0, Math.round((ttl - (Date.now() - startedAt)) / 1000));
      if (waiting && left > 0) say(pane, `${waiting} · 还剩 ${left} 秒`, "");
    }, 1000);
    // One request in flight at a time: the adapter's poll is a long poll (tens of
    // seconds), so firing every 1.5 s piled requests behind its lock and the
    // drawer went silent for minutes.
    let inFlight = false;
    const tick = async () => {
      if (!alive()) { finish(); return; }
      if (inFlight) {
        timer = window.setTimeout(tick, 1500);
        return;
      }
      if (Date.now() - startedAt > ttl + 5000) {
        finish();
        say(pane, "二维码已过期，请重新生成", "warn");
        return;
      }
      inFlight = true;
      try {
        const query = new URLSearchParams({ provider });
        if (account) query.set("account", account);
        const res = await fetch(`/api/v1/accounts/qr/${encodeURIComponent(token)}?${query}`, {
          headers: { accept: "application/json" },
        });
        const data = await res.json().catch(() => ({}));
        if (!alive()) { finish(); return; }
        if (data.status === "confirmed") {
          finish();
          say(pane, data.updated ? "已确认，账号凭据已更新" : "已确认，账号已添加", "ok");
          window.location.href = data.updated ? "/accounts?done=relogin" : "/accounts?done=login";
          return;
        }
        if (data.status === "scanned") {
          waiting = "已扫码，请在手机上确认";
          say(pane, waiting, "info");
        } else if (data.status === "expired") { finish(); say(pane, "二维码已过期，请重新生成", "warn"); return; }
        else if (data.status === "canceled") { finish(); say(pane, "已取消登录，请重新生成二维码", "warn"); return; }
        else if (data.status === "error") say(pane, data.message || "校验失败，请重试", "warn");
        else {
          waiting = "等待扫码";
          const left = Math.max(0, Math.round((ttl - (Date.now() - startedAt)) / 1000));
          say(pane, `${waiting}… · 还剩 ${left} 秒`, "");
        }
      } catch {
        // Network hiccup: keep the ticket, try again on the next tick.
      } finally {
        inFlight = false;
      }
      if (!alive()) { finish(); return; }
      timer = window.setTimeout(tick, 1500);
    };
    timer = window.setTimeout(tick, 500);
  };

  const beginQr = async (pane, button) => {
    if (!pane || button.dataset.busy === "1") return;
    const select = drawerOf(pane).querySelector("[data-add-provider]");
    const provider = pane.dataset.qrProvider || select?.value || "";
    if (!provider) {
      say(pane, "请先选择服务商", "warn");
      return;
    }
    button.dataset.busy = "1";
    say(pane, "正在生成二维码…");
    try {
      const res = await fetch("/api/v1/accounts/qr", {
        method: "POST",
        headers: { "content-type": "application/json", "x-csrf-token": pane.dataset.qrCsrf || "" },
        body: JSON.stringify({ provider }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.token) {
        say(pane, data.message || "无法生成二维码，请稍后重试", "warn");
        return;
      }
      const img = pane.querySelector("[data-qr-img]");
      const body = pane.querySelector("[data-qr-body]");
      if (img) img.src = data.image;
      if (body) body.hidden = false;
      say(pane, "等待扫码…");
      button.textContent = "重新生成二维码";
      const seq = (pane.__qrSeq = (pane.__qrSeq || 0) + 1);
      pollTicket(pane, data.token, data.provider || provider, (Number(data.expires_in) || 180) * 1000, seq);
    } catch {
      say(pane, "无法生成二维码，请检查网络后重试", "warn");
    } finally {
      delete button.dataset.busy;
    }
  };

  once("add-account#listeners", () => {
    document.addEventListener("click", (event) => {
      const tab = event.target.closest?.("[data-add-mode]");
      if (tab) {
        event.preventDefault();
        selectMode(drawerOf(tab), tab.dataset.addMode);
        return;
      }
      const begin = event.target.closest?.("[data-qr-begin]");
      if (begin) {
        event.preventDefault();
        beginQr(begin.closest("[data-qr-inline]"), begin);
      }
    });

    document.addEventListener("change", (event) => {
      if (event.target.matches?.("[data-add-provider]")) syncProvider(event.target);
    });

    window.addEventListener("DOMContentLoaded", () => {
      for (const select of document.querySelectorAll("[data-add-provider]")) {
        select.dataset.synced = "1";
        syncProvider(select);
      }
    });
  });

  // A drawer opened from the template starts with an empty provider: apply the
  // initial state as soon as the clone appears.
  const observer = once("add-account-observer", () => new MutationObserver(() => {
    for (const select of document.querySelectorAll("[data-add-provider]")) {
      if (select.dataset.synced === "1") continue;
      select.dataset.synced = "1";
      syncProvider(select);
    }
  }));
  observer?.observe(document.body, { childList: true, subtree: true });
})();

// ---------------------------------------------------------------- build check
// /settings shows which build the server is running. That is only half the
// answer: the page in front of the operator may itself be an older build (a
// tab left open across a deploy). `/version` is no-store, so compare its asset
// hashes with the ones this document actually loaded and say which it is.
(function buildCheck() {
  const box = $("[data-build-check]");
  if (!box) return;
  const assetHash = (value) => String(value ?? "").split("v=")[1] ?? "";
  const css = assetHash(document.querySelector('link[rel="stylesheet"]')?.getAttribute("href"));
  const js = assetHash([...document.querySelectorAll("script[src]")]
    .map((tag) => tag.getAttribute("src"))
    .find((src) => src.includes("/assets/app.js")) ?? "");

  fetch("/version", { cache: "no-store" })
    .then((response) => response.json())
    .then((published) => {
      const staleCss = published.assetCss && css && published.assetCss !== css;
      const staleJs = published.assetJs && js && published.assetJs !== js;
      if (staleCss || staleJs) {
        box.dataset.state = "stale";
        box.textContent = `旧构建（${css || "?"}）· 服务端已是 ${published.assetCss}，刷新即可`;
        return;
      }
      box.dataset.state = "ok";
      box.textContent = `与 ${published.version} · ${String(published.commit).slice(0, 7)} 一致`;
    })
    .catch(() => {
      box.dataset.state = "unknown";
      box.textContent = "读不到 /version";
    });
})();

// ---------------------------------------------------------------- the named row
// 从别处跳进某个具体条目时（订阅抽屉的「转存路径」带 &highlight=<文件名>），服务端会给那一行
// 加 data-hit。局部导航只换 body、不重新加载文档，所以 `:target` 不会生效 —— 滚动与高亮
// 都得由这里做。类名会在 2.6s 后摘掉，动画本身 2.2s，闪一次就安静下来。
function flashHit() {
  const row = $$("[data-hit]").find((node) => node.getClientRects().length > 0);
  if (!row) return;
  row.scrollIntoView({ block: "center", inline: "nearest" });
  row.classList.remove("hit-flash");
  void row.offsetWidth; // 重新触发动画：同一个类反复加是不会重播的
  row.classList.add("hit-flash");
  clearTimeout(flashHit.timer);
  flashHit.timer = setTimeout(() => row.classList.remove("hit-flash"), 2600);
}
// 首次进页面，以及 hash 变了（粘贴 #hl 的 URL）时也闪一次。
once("hit-flash", () => {
  addEventListener("hashchange", flashHit);
});
flashHit();

// A subscription's 「转存路径」 link names a file and a directory. The file may be
// on a later page; the page cannot answer with a 302 once its shell is streaming,
// so it paints first and asks this endpoint where the row is, then replaces the
// URL with that page. No highlight on this page means no work.
(function locateNamedFile() {
  if (location.pathname !== "/files") return;
  const params = new URLSearchParams(location.search);
  const name = params.get("highlight");
  if (!name || document.querySelector('[data-hit="1"]')) return;
  const url = new URL("/api/v1/files/locate", location.origin);
  for (const key of ["provider", "account", "path"]) {
    const value = params.get(key);
    if (value) url.searchParams.set(key, value);
  }
  url.searchParams.set("name", name);
  fetch(url, { credentials: "same-origin", headers: { accept: "application/json" } })
    .then((response) => (response.ok ? response.json() : null))
    .then((data) => {
      if (!data) return;
      // A slow lookup can outlive the page or the highlight query it started
      // for: only act when the URL still names this file on /files.
      if (location.pathname !== "/files") return;
      if (new URLSearchParams(location.search).get("highlight") !== name) return;
      const current = Number(new URLSearchParams(location.search).get("page") ?? 1) || 1;
      if (data.page && Number(data.page) !== current) {
        const next = new URL(location.href);
        next.searchParams.set("page", String(data.page));
        location.replace(next);
        return;
      }
      if (!data.page) toast(`没有在当前目录找到 ${name}`, { err: true });
    })
    .catch(() => {});
})();

// The server streams the shell, then the data. `:has` hides the skeleton as soon
// as `.async-data` arrives; this is the fallback for browsers without it.
for (const region of $$(".async-region")) {
  if (region.querySelector(".async-data")) region.querySelector(".async-skeleton")?.remove();
}
for (const count of $$("[data-async-count]")) {
  const shown = $(".main > .bar .cnt");
  if (shown) shown.textContent = count.dataset.asyncCount;
  count.remove();
}

// ---------------------------------------------------------------- partial navigation
// Every link and GET form in the app is a page render, and a page render does not
// need a document reload: fetch the same URL, swap the body, and re-execute this
// script against the fresh DOM (`once` keeps the globals single). That is what
// makes 搜索 / 切 tab / 翻页 / 换筛选 feel instant instead of flashing white.
//
// Kept deliberately dumb and fail-safe: any doubt (POST, upload, external, a
// download link, a fetch that does not come back) falls back to a real
// navigation, so a broken case costs one reload, never a dead page.
(function partialNavigation() {
  const SIDE_SCROLL_KEY = "pan-scheduler.sidebar-scroll";
  function saveSidebarScroll() {
    const top = document.querySelector(".side-body")?.scrollTop ?? 0;
    try { sessionStorage.setItem(SIDE_SCROLL_KEY, String(top)); } catch {}
    return top;
  }
  function restoreSidebarScroll(top) {
    const side = document.querySelector(".side-body");
    if (side && Number.isFinite(top) && top >= 0) side.scrollTop = top;
  }
  try {
    const stored = sessionStorage.getItem(SIDE_SCROLL_KEY);
    if (stored !== null) restoreSidebarScroll(Number(stored));
  } catch {}
  once("sidebar-scroll", () => {
    addEventListener("pagehide", saveSidebarScroll);
  });

  const script = document.querySelector('script[src*="/assets/app.js"]');
  const scriptSrc = script?.src ?? "";
  const SKIP_PATH = /^\/(assets|mcp)(\/|$)/;
  // What this document currently shows, so a hash-only history move (drawers) is
  // left to the app instead of fetching the page again.
  let renderedAt = location.pathname + location.search;
  let token = 0;

  const asUrl = (value) => {
    try { return new URL(value, location.href); } catch { return null; }
  };
  const isInternal = (url) => url && url.origin === location.origin && !SKIP_PATH.test(url.pathname);

  // The page being left fades; after a moment a skeleton takes its place so a
  // slow adapter never leaves the old page dimmed and frozen. A fast answer
  // (most DB pages) skips the skeleton entirely.
  const PAGE_TITLES = {
    "/": "概览", "/runs": "运行", "/downloads": "下载", "/relays": "中转", "/files": "文件",
    "/search": "搜索", "/shares": "分享", "/recycle": "回收站", "/subscriptions": "订阅",
    "/accounts": "账号", "/providers": "服务商", "/users": "用户", "/oauth": "OAuth",
    "/security": "安全", "/sessions": "会话", "/tokens": "令牌", "/audit": "审计", "/settings": "设置",
  };
  function pageLabel(link) {
    const path = asUrl(link?.getAttribute("href") ?? "")?.pathname ?? "";
    if (PAGE_TITLES[path]) return PAGE_TITLES[path];
    const word = link?.querySelector(".lbl, b, strong")?.textContent ?? link?.textContent ?? "";
    return word.replace(/\s+/g, " ").trim().slice(0, 40);
  }
  const skeleton = () => `<div class="page nav-skeleton" aria-busy="true" aria-label="加载中">
<div class="skel skel-toolbar"></div>
<div class="skel-card">${'<div class="skel skel-row"></div>'.repeat(6)}</div></div>`;

  async function go(url, { push = true, keepScroll = false, label = "" } = {}) {
    const target = asUrl(url);
    if (!isInternal(target) || !scriptSrc) {
      location.assign(target ? target.href : url);
      return;
    }
    const scroll = window.scrollY;
    const mine = ++token;
    document.documentElement.dataset.loading = "1";
    const content = document.querySelector(".content");
    const leaving = content?.querySelector(".page") ?? null;
    leaving?.classList.add("is-leaving");
    const pageBar = document.querySelector(".main > .bar");
    const heading = pageBar?.querySelector("h1");
    if (pageBar && label) {
      pageBar.classList.add("is-loading");
      if (heading) heading.textContent = label;
    }
    const timer = setTimeout(() => {
      if (mine !== token || !content) return;
      content.innerHTML = skeleton();
    }, 120);
    try {
      const response = await fetch(target.href, {
        credentials: "same-origin",
        headers: { accept: "text/html", "x-partial-nav": "1" },
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const html = await response.text();
      if (mine !== token) return; // a newer navigation already took over
      // A redirect (e.g. an old ?state= spelling) means the URL to keep is the one
      // we ended at, not the one we asked for.
      const landed = response.redirected ? new URL(response.url) : target;
      const next = new DOMParser().parseFromString(html, "text/html");
      const nextBody = next.querySelector("body");
      if (!nextBody) throw new Error("no body");

      revertGsap();
      let swapped = false;
      let usingVT = false;
      const swap = () => {
        if (swapped || mine !== token) return;
        swapped = true;
        try {
          const sidebarScroll = saveSidebarScroll();
          globalThis.__panStopDownloadPoll?.();
          clearInterval(globalThis.__panUploadTimer);
          globalThis.__panUploadTimer = 0;
          document.title = next.title;
          document.body.innerHTML = nextBody.innerHTML;
          shared.skipEntranceOnce = usingVT;
          restoreSidebarScroll(sidebarScroll);
          renderedAt = landed.pathname + landed.search;
          if (push) history.pushState({ partial: true }, "", landed.href);

          // Re-run this file for the new DOM. The script is cached immutable and its
          // document-level listeners are keyed by `once`, so this binds the page and
          // nothing else.
          const again = document.createElement("script");
          again.src = scriptSrc;
          document.body.appendChild(again);

          syncThemeControls(currentTheme());
          window.scrollTo(0, keepScroll ? scroll : 0);
          if (landed.hash) document.querySelector(landed.hash)?.scrollIntoView({ block: "start" });
          // 点名行：换完 body 后 `:target` 不会重算，所以这里主动滚过去 + 闪一下。
          flashHit();
        } catch {
          location.assign(landed.href);
        }
      };
      if (typeof document.startViewTransition === "function" && !reduceMotion()) {
        // Name the scrolling pane only for the length of this navigation so it
        // cross-fades while the sidebar stays still (root snapshot handles the rest).
        const oldContent = document.querySelector(".content");
        oldContent?.style.setProperty("view-transition-name", "content");
        let transition = null;
        try {
          usingVT = true;
          transition = document.startViewTransition(() => {
            // The cross-fade already animates this navigation; skip GSAP so the
            // live content is not hidden while the transition screenshot plays.
            swap();
            if (swapped) document.querySelector(".content")?.style.setProperty("view-transition-name", "content");
          });
        } catch {
          usingVT = false;
          oldContent?.style.removeProperty("view-transition-name");
          swap();
        }
        if (transition) {
          const clearName = () => {
            if (mine !== token) return;
            for (const node of $$(".content")) node.style.removeProperty("view-transition-name");
          };
          transition.finished.then(clearName, clearName);
        }
      } else {
        swap();
      }
    } catch {
      location.assign(target.href);
    } finally {
      clearTimeout(timer);
      if (mine === token) {
        delete document.documentElement.dataset.loading;
      }
    }
  }

  once("partial-nav", () => {
    doc.addEventListener("click", (event) => {
      if (event.defaultPrevented || event.button !== 0) return;
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const link = event.target.closest?.("a[href]");
      if (!link) return;
      if (link.target && link.target !== "_self") return;
      if (link.hasAttribute("download") || link.dataset.full !== undefined) return;
      const href = link.getAttribute("href") ?? "";
      if (!href || href.startsWith("#") || /^(mailto|tel|javascript|data):/i.test(href)) return;
      const url = asUrl(href);
      if (!isInternal(url)) return;
      // Same document with only a hash: let the app's own hash handling run.
      if (url.pathname === location.pathname && url.search === location.search) return;
      event.preventDefault();
      guardDirtyLeave(() => go(url.href, { label: pageLabel(link) }));
    });

    doc.addEventListener("submit", (event) => {
      const form = event.target;
      if (!(form instanceof HTMLFormElement) || event.defaultPrevented) return;
      if ((form.getAttribute("method") || "get").toLowerCase() !== "get") return;
      if (form.hasAttribute("data-full") || form.querySelector('input[type="file"]')) return;
      const url = asUrl(form.getAttribute("action") || location.href);
      if (!isInternal(url)) return;
      const data = new URLSearchParams(new FormData(form));
      for (const [key, value] of [...data]) if (!value) data.delete(key);
      url.search = data.toString();
      event.preventDefault();
      guardDirtyLeave(() => go(url.href));
    });

    addEventListener("popstate", () => {
      // The browser already restored the URL. Only re-render when that URL is a
      // different page: a hash-only move belongs to the drawer/keyboard handling.
      if (location.pathname + location.search === renderedAt) return;
      go(location.href, { push: false, keepScroll: true });
    });
  });
})();
})();
