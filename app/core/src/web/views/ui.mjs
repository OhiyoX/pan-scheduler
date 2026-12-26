import { describeCron as describeCronSentence } from "../assets/cron-text.js";
import { escapeHtml } from "./escape.mjs";
import { formatShanghai } from "../../util/time.mjs";

// Shared primitives for the UI. Everything that lands in HTML goes through
// escapeHtml unless the parameter name says `Html` -- a helper that took raw
// strings for both text and markup would be one careless call away from an
// injection.
export { escapeHtml };

// Dates are YYYY-MM-DD everywhere: it reads the same in every locale and sorts
// lexicographically, which is also what the table sorter relies on.
export function formatDate(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value <= 0) return "—";
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date(value));
  const pick = (type) => parts.find((part) => part.type === type)?.value ?? "";
  return `${pick("year")}-${pick("month")}-${pick("day")}`;
}

// A timestamp keeps the same prefix and only appends the time.
export function formatDateTime(ms) {
  const date = formatDate(ms);
  if (date === "—") return date;
  const full = formatShanghai(Number(ms));
  return `${date} ${full.slice(11, 16)}`;
}

export function formatTime(ms) {
  return formatDateTime(ms);
}

// Tables show the same YYYY-MM-DD HH:mm the rest of the app uses: a run log
// whose 时间 column read "2026-11-01" twice per row could not answer "when", and
// a date without the year is a different format to explain rather than a saving.
export function formatShortTime(ms) {
  return formatDateTime(ms);
}

// A timestamp worth showing. 0 or absent means "never", and small integers are
// placeholders (hand-edited rows, test fixtures) rather than dates: printing
// them as 1970 is exactly the "no 1970" rule this app keeps elsewhere.
const TIMESTAMP_FLOOR = 946684800000; // 2000-01-01

export function isTimestamp(ms) {
  const value = Number(ms);
  return Number.isFinite(value) && value >= TIMESTAMP_FLOOR;
}

// HH:mm on its own, for the second line of a start/end pair.
export function formatClock(ms) {
  const full = formatDateTime(ms);
  return full === "—" ? full : full.slice(11, 16);
}

const UNITS = ["B", "KiB", "MiB", "GiB", "TiB"];

export function formatBytes(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return "—";
  if (n < 1024) return `${Math.round(n)} B`;
  let size = n;
  let index = 0;
  while (size >= 1024 && index < UNITS.length - 1) {
    size /= 1024;
    index += 1;
  }
  const digits = size >= 100 ? 0 : size >= 10 ? 1 : 2;
  return `${size.toFixed(digits)} ${UNITS[index]}`;
}

// Table cells cannot afford "33% · 1.10 GiB / 3.25 GiB"; the drawer keeps the
// full pair and the list shows percent + total size.
// 进度短文案（列表与手机卡片共用）。比例由进度条本身给（`aria-valuenow` 也带着），
// 文字只写「已下/总」：以前「33% · 3.25 GiB」既重复又容易被读成已下 3.25 GiB。
export function compactProgress(done, total) {
  const finished = Number(done) || 0;
  const whole = Number(total) || 0;
  if (whole > 0) return `${formatBytes(finished)}/${formatBytes(whole)}`;
  return finished > 0 ? formatBytes(finished) : "—";
}

// Cron stays stored as an expression; the list shows what it means. Only the
// shapes an operator actually writes are translated -- anything else keeps the
// raw expression rather than inventing a wrong description.
// The sentence lives in one file shared with the browser; this keeps the old
// "show the expression when it cannot be described" behaviour for server views.
export function describeCron(expr) {
  return describeCronSentence(expr) ?? String(expr ?? "").trim();
}

export function progressText(done, total) {
  const finished = Number(done) || 0;
  const whole = Number(total) || 0;
  if (whole > 0) {
    const percent = Math.min(100, Math.floor((finished / whole) * 100));
    return `${percent}% · ${formatBytes(finished)} / ${formatBytes(whole)}`;
  }
  return finished > 0 ? formatBytes(finished) : "—";
}

// ---------------------------------------------------------------- icons
const ICON_NAMES = new Set([
  "home", "user", "key", "app", "ticket", "globe", "list", "cal", "db",
  "search", "sun", "moon", "kbd", "chev", "more", "x", "plus", "copy",
  "check", "checkc", "alert", "info", "ban", "trash", "edit", "lock", "swap",
  "link", "ext", "eye", "out", "pause", "play", "refresh", "shield", "filter",
  "file", "folder", "download", "upload", "cloud", "share", "rss", "server",
  "activity", "menu", "settings", "harddrive", "scan",
]);

export function icon(name, cls = "") {
  if (!ICON_NAMES.has(name)) throw new Error(`unknown icon: ${name}`);
  return `<svg class="i${cls ? ` ${cls}` : ""}" aria-hidden="true"><use href="#i-${name}"/></svg>`;
}

// ---------------------------------------------------------------- status
const STATUS_DOTS = new Set(["ok", "amber", "danger", "off", "acc"]);

// A status is a dot plus a label; colour only reinforces the word, never
// replaces it.
export function st(label, variant = "") {
  const modifier = STATUS_DOTS.has(variant) ? ` ${variant}` : " off";
  return `<span class="st${modifier}"><span class="dot"></span>${escapeHtml(label)}</span>`;
}

export function tag(text, variant = "") {
  const modifier = variant ? ` ${variant}` : "";
  return `<span class="tag${modifier}">${escapeHtml(text)}</span>`;
}

const PROVIDER_CLASS = { baidu: "baidu", quark: "quark" };
const PROVIDER_SHORT = { baidu: "百度", quark: "夸克" };

export function providerPill(provider, label) {
  const cls = PROVIDER_CLASS[provider] ?? "";
  const text = label ?? PROVIDER_SHORT[provider] ?? provider ?? "未知";
  return `<span class="provider-pill${cls ? ` ${cls}` : ""}">${escapeHtml(text)}</span>`;
}

export function modeTag(label) {
  return `<span class="tag">${escapeHtml(label)}</span>`;
}

// ---------------------------------------------------------------- meters
// Percentages become classes: the CSP forbids inline `style` attributes.
export function widthClass(percent) {
  const value = Math.max(0, Math.min(100, Number(percent) || 0));
  return `w-${Math.round(value / 5) * 5}`;
}

export function progressBar(done, total, variant = "") {
  const finished = Number(done) || 0;
  const whole = Number(total) || 0;
  const percent = whole > 0 ? Math.max(0, Math.min(100, Math.round((finished / whole) * 100))) : 0;
  const tone = variant ? ` ${variant}` : "";
  return `<div class="prog${tone}" role="progressbar" aria-valuenow="${percent}" aria-valuemin="0" aria-valuemax="100"><i class="${widthClass(percent)}"></i></div>`;
}

export function quotaBar(used, total) {
  const finished = Number(used) || 0;
  const whole = Number(total) || 0;
  if (!(whole > 0)) return `<span class="muted">—</span>`;
  const percent = Math.min(100, (finished / whole) * 100);
  const tone = percent > 90 ? " danger" : percent > 75 ? " amber" : "";
  return `<div class="quota"><div class="bar"><i class="${widthClass(percent)}${tone}"></i></div><span class="muted num">${escapeHtml(formatBytes(finished))} / ${escapeHtml(formatBytes(whole))}</span></div>`;
}

// ---------------------------------------------------------------- notices
const BANNER_ICONS = {
  ok: "checkc", danger: "alert", amber: "alert", info: "info",
};

export function banner(kind, message, action = null) {
  const tone = kind === "ok" ? "" : ` ${kind}`;
  const glyph = BANNER_ICONS[kind] ?? "info";
  // `action` is an authored {href, label} (e.g. Baidu's one-shot verify link):
  // escaped, http(s) only, so a provider string cannot become javascript:.
  const link = action && /^https?:\/\//i.test(String(action.href ?? ""))
    ? ` <a href="${escapeHtml(action.href)}" target="_blank" rel="noreferrer noopener">${escapeHtml(action.label ?? "打开")}</a>`
    : "";
  return `<div class="banner${tone}" role="status">${icon(glyph)}<div>${escapeHtml(message)}${link}</div></div>`;
}

export function fieldError(message) {
  return message ? `<p class="field-error" role="alert">${escapeHtml(message)}</p>` : "";
}

export function formError(message) {
  return message ? `<p class="form-error" role="alert">${icon("alert")}<span>${escapeHtml(message)}</span></p>` : "";
}

export function emptyState({ message, hint = "", action = "", icon: glyph = "info" }) {
  return `<div class="empty"><div class="ic">${icon(glyph)}</div><b>${escapeHtml(message)}</b>${hint ? `<span>${escapeHtml(hint)}</span>` : ""}${action ? `<span>${action}</span>` : ""}</div>`;
}

// ---------------------------------------------------------------- page chrome
export function pageBar({ title, crumb = null, count = null, actions = "", ctx = false }) {
  const titleHtml = `<span class="ttl ell">${escapeHtml(title)}</span>`;
  const heading = crumb
    ? `<a class="crumbp" href="${escapeHtml(crumb.href)}">${escapeHtml(crumb.label)}</a><span class="crumbp">/</span>${titleHtml}`
    : titleHtml;
  const countHtml = count === null || count === undefined ? "" : `<span class="cnt">${escapeHtml(String(count))}</span>`;
  // §3.3: the account context switch filters only the lists that carry
  // [data-ctx-accounts]. A page that does not filter by context leaves the slot
  // out, so the bar holds nothing that cannot act.
  const slot = ctx ? '<span data-ctx-slot></span>' : "";
  const actionsHtml = actions ? `<div class="bar-actions">${actions}</div>` : "";
  return `<header class="bar"><h1>${heading}${countHtml}</h1>${slot}<span class="grow"></span>${actionsHtml}</header>`;
}

export function pageHead(options) {
  return pageBar(options);
}

// `narrow` keeps a single-column form at a readable measure instead of letting
// it stretch across the whole pane.
export function page({ bar, body, narrow = false }) {
  return `${bar}<div class="content scroll"><div class="page${narrow ? " narrow" : ""}">${body}</div></div>`;
}

// ---------------------------------------------------------------- tables
// cols: [{ label, width?, cls? }]. `html` stays raw; nothing else does.
// Every table sorts by clicking a header. The sorter reads the rendered cell
// (numbers with units and YYYY-MM-DD dates are both handled), so a page does not
// have to ship sort keys -- a cell that needs one sets `data-sort`.
export function table({
  cols, rows, empty = "", hideOnMobile = true, tbodyAttrs = "", sortable = true,
  sortDefault = null, resizable = true,
}) {
  // An empty list has no table to swap for cards, so its empty state stays
  // visible on a phone; hide-m here only ever hid the message itself.
  if (!rows.length) return `<div class="tw">${empty}</div>`;
  // The width classes below are the defaults; a drag re-sets them per pixel via
  // CSSOM and remembers the result for this table (see app.js). The last column
  // is the row menu, which has no width worth dragging.
  const head = cols.map((col, index) => {
    // Callers mark the row-menu column with cls:"act"; a header with no label has
    // nothing to sort by either.
    const isAct = Boolean(col.act) || String(col.cls ?? "").split(/\s+/).includes("act");
    const sortableCol = sortable && !isAct && Boolean(col.label);
    const cls = [col.cls, col.width ? `c${col.width}` : "", sortableCol ? "sortable" : ""]
      .filter(Boolean).join(" ");
    const attrs = sortableCol ? ` data-sort="${index}" aria-sort="none"` : "";
    const grip = resizable && !isAct && index < cols.length - 1
      ? `<span class="colrs" role="separator" aria-orientation="vertical" tabindex="0" data-col-resize="${index}" aria-label="调整「${escapeHtml(col.label)}」列宽" title="拖动调整列宽，双击复位"></span>`
      : "";
    const labelHtml = sortableCol
      ? `<button class="sorth" type="button">${escapeHtml(col.label)}</button>`
      : escapeHtml(col.label);
    return `<th${cls ? ` class="${cls}"` : ""}${attrs}>${labelHtml}${grip}</th>`;
  }).join("");
  const defaultSort = sortDefault && sortable
    ? ` data-sort-default="${Number(sortDefault.col)}:${sortDefault.dir === "asc" ? "asc" : "desc"}"`
    : "";
  // The key is the column signature: the client adds the path so two tables with
  // the same labels on different pages do not share widths.
  const colsKey = escapeHtml(cols.map((col) => col.label || "-").join("|"));
  return `<div class="tw${hideOnMobile ? " hide-m" : ""}"><table class="tbl"${defaultSort} data-cols-key="${colsKey}"><thead><tr>${head}</tr></thead><tbody${tbodyAttrs ? ` ${tbodyAttrs}` : ""}>${rows.join("")}</tbody></table></div>`;
}

// A facet strip over rows that are already on the page (订阅). Values carry a
// prefix (`sub-14`) so one row can answer several facets at once: the state tabs
// and this strip combine with AND instead of replacing each other.
// The unbounded axis of a list (a subscription, an account) is a picker, not a
// chip per value: a strip labelled with subscription names grows a tab per task
// and those names are content titles. A GET form means it still works with
// JavaScript off; the client only saves the extra click.
export function subPicker({
  subs = [], active = "", action = "/runs", keep = {}, allLabel = "全部订阅",
  label = "按订阅筛选",
}) {
  if (subs.length < 2) return "";
  const options = [`<option value="">${escapeHtml(allLabel)}</option>`].concat(subs.map((row) => {
    const selected = Number(row.id) === Number(active) ? " selected" : "";
    return `<option value="${Number(row.id)}"${selected}>${escapeHtml(row.name ?? `#${row.id}`)}</option>`;
  }));
  const hidden = Object.entries(keep)
    .filter(([, value]) => value !== "" && value != null)
    .map(([name, value]) => `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(String(value))}">`)
    .join("");
  return `<form class="subpick" method="get" action="${escapeHtml(action)}" data-subpick>${hidden}<select class="sel sm" name="sub" aria-label="${escapeHtml(label)}">${options.join("")}</select><noscript><button class="btn sm" type="submit">筛选</button></noscript></form>`;
}

export function mcards(cards) {
  return cards.length ? `<div class="mcards">${cards.join("")}</div>` : "";
}

export function moreButton(id, label = "更多操作") {
  return `<button class="ibtn" type="button" data-menu-for="${escapeHtml(String(id))}" aria-label="${escapeHtml(label)}" title="${escapeHtml(label)}" aria-haspopup="menu" aria-expanded="false">${icon("more")}</button>`;
}

// ---------------------------------------------------------------- drawer / menu
// Panels are rendered server-side with real data and parked in a <template>.
// The client only moves them into place, so a row click never has to fetch or
// rebuild markup -- and without JavaScript the row's own link still works.
export function drawerTemplate(id, inner) {
  return `<template data-drawer="${escapeHtml(String(id))}"><button class="sheet-handle" type="button" data-sheet-handle aria-label="收起详情"><span aria-hidden="true"></span></button>${inner}</template>`;
}

export function drawerHead({ title, statusHtml = "", closeId = "" }) {
  return `<header class="bar"><h1 class="ell">${escapeHtml(title)}</h1>${statusHtml}<span class="grow"></span><button class="ibtn" type="button" data-act="dclose" aria-label="关闭（Esc）">${icon("x")}</button></header>`;
}

export function drawerKv(pairs) {
  const cells = pairs.map(([key, valueHtml]) =>
    `<div class="k">${escapeHtml(key)}</div><div>${valueHtml}</div>`).join("");
  return `<div class="kv">${cells}</div>`;
}

export function menuTemplate(id, itemsHtml) {
  return `<template data-menu="${escapeHtml(String(id))}">${itemsHtml}</template>`;
}

export function menuLink(href, label, glyph, { danger = false } = {}) {
  const cls = danger ? "mi dz2" : "mi";
  return `<a class="${cls}" href="${escapeHtml(href)}">${icon(glyph)}<span class="grow">${escapeHtml(label)}</span></a>`;
}

// A menu action posts the same form the page used before (CSRF included).
// `confirm` names the value the operator has to type before the client lets
// the submit through; the server keeps its own confirmation field.
export function menuForm({
  action, csrf, fields = "", label, glyph = "play", danger = false,
  confirm = "", confirmTitle = "", confirmBody = "", confirmHint = "", plain = false,
  confirmOk = "", disabled = false, title = "",
}) {
  const cls = danger ? "mi dz2" : "mi";
  // `plain` = a confirmation modal with two buttons and no typing. §7.4 asks for
  // it on anything whose consequence is reversible (cancel a share, cancel a
  // download, pause a plan); typing stays for deleting a row or a key.
  // app.js falls back to 「确认删除」 when data-confirm-ok is missing, so the
  // button names this action instead (label minus its trailing ellipsis).
  const okLabel = confirmOk || String(label ?? "").replace(/…+$/, "");
  const data = confirm
    ? ` data-confirm="${escapeHtml(confirm)}"${plain ? ' data-confirm-mode="plain"' : ""} data-confirm-title="${escapeHtml(confirmTitle)}" data-confirm-body="${escapeHtml(confirmBody)}" data-confirm-ok="${escapeHtml(okLabel)}"`
    : "";
  const state = `${disabled ? " disabled" : ""}${title ? ` title="${escapeHtml(title)}"` : ""}`;
  return `<form method="post" action="${escapeHtml(action)}"${data}><input type="hidden" name="csrf" value="${escapeHtml(csrf)}">${fields}<button class="${cls}" type="submit"${state}>${icon(glyph)}<span class="grow">${escapeHtml(label)}</span></button></form>`;
}

export function topMenuTemplate(id, itemsHtml) {
  return menuTemplate(id, itemsHtml);
}
