import pkg from "../../../package.json" with { type: "json" };
import { assetUrl, build } from "../../build-info.mjs";
import { icon } from "./ui.mjs";
import { escapeHtml } from "./escape.mjs";

export const PRODUCT_NAME = "网盘调度器";
export const PRODUCT_TAGLINE = "百度网盘 · 夸克网盘";
export const VERSION = pkg.version;

export { escapeHtml } from "./escape.mjs";

function stamp(ms) {
  if (!ms) return "未标注";
  const d = new Date(Number(ms) + 8 * 3600_000);
  return `${d.toISOString().slice(0, 16).replace("T", " ")} +08:00`;
}
export const buildTimeText = stamp(build.buildTime);
export const deployedText = stamp(build.deployedAt);

// Four groups, same order as the prototype: the execution plane first, then the
// drives, then subscriptions/accounts, then system-level tools.
const NAV_GROUPS = [
  {
    title: "工作台",
    items: [
      { href: "/", label: "概览", icon: "home" },
      { href: "/runs", label: "运行", icon: "activity" },
      { href: "/downloads", label: "下载", icon: "download" },
      { href: "/relays", label: "中转", icon: "swap" },
    ],
  },
  {
    title: "网盘",
    items: [
      { href: "/files", label: "文件", icon: "folder" },
      { href: "/search", label: "搜索", icon: "search" },
      { href: "/shares", label: "分享", icon: "share" },
      { href: "/recycle", label: "回收站", icon: "trash" },
    ],
  },
  {
    title: "订阅与账号",
    items: [
      { href: "/subscriptions", label: "订阅", icon: "rss" },
      { href: "/accounts", label: "账号", icon: "user" },
      { href: "/webdav", label: "WebDAV", icon: "globe" },
      { href: "/providers", label: "服务商", icon: "server" },
    ],
  },
  {
    title: "系统",
    items: [
      { href: "/users", label: "用户", icon: "user" },
      { href: "/oauth", label: "OAuth", icon: "globe" },
      { href: "/security", label: "安全", icon: "lock" },
      { href: "/sessions", label: "会话", icon: "activity" },
      { href: "/tokens", label: "令牌", icon: "key" },
      { href: "/wake", label: "批次唤醒", icon: "activity" },
      { href: "/audit", label: "审计", icon: "list" },
      { href: "/settings", label: "设置", icon: "settings" },
    ],
  },
];

// §3.4 fixes the order: 概览 / 下载 / 文件 / 订阅 / 更多.
const MOBILE_ITEMS = [
  { href: "/", label: "概览", icon: "home" },
  { href: "/downloads", label: "下载", icon: "download" },
  { href: "/files", label: "文件", icon: "folder" },
  { href: "/subscriptions", label: "订阅", icon: "rss" },
];

const navMenuSections = NAV_GROUPS.map((group) => `<div class="mi-h">${escapeHtml(group.title)}</div>${group.items
  .map((item) => `<a class="mi" href="${item.href}">${icon(item.icon)}<span class="grow">${escapeHtml(item.label)}</span></a>`)
  .join("")}`).join("");

function isCurrent(href, current) {
  if (!current) return false;
  return href === "/" ? current === "/" : current === href || current.startsWith(`${href}/`);
}

function nav(current, disabled, counts) {
  return NAV_GROUPS.map((group) => {
    const items = group.items.map(({ href, label, icon: glyph }) => {
      const count = counts[href];
      const countHtml = count === undefined || count === null
        ? ""
        : `<span class="cnt">${escapeHtml(String(count))}</span>`;
      // A disabled entry stays visible with its reason instead of silently
      // disappearing when the selected provider lacks the capability.
      if (disabled[href]) {
        return `<span class="ni is-disabled" aria-disabled="true" title="${escapeHtml(disabled[href])}">${icon(glyph)}<span class="lbl">${escapeHtml(label)}</span>${countHtml}</span>`;
      }
      const active = isCurrent(href, current);
      const marker = active ? ' aria-current="page"' : "";
      return `<a class="ni${active ? " on" : ""}" href="${href}"${marker}>${icon(glyph)}<span class="lbl">${escapeHtml(label)}</span>${countHtml}</a>`;
    });
    return `<div class="sec-h">${escapeHtml(group.title)}</div>${items.join("")}`;
  }).join("");
}

function mobileNav(current, csrf, minimal = false) {
  if (minimal) {
    return `<nav class="mnav" aria-label="主导航">
<a href="/account"${current === "/account" ? ' class="on" aria-current="page"' : ""}>${icon("user")}我的账户</a>
</nav>`;
  }
  const primary = new Set(MOBILE_ITEMS.map((item) => item.href));
  const overflow = current && !primary.has(current);
  const links = MOBILE_ITEMS.map((item) => {
    const active = isCurrent(item.href, current);
    return `<a href="${item.href}"${active ? ' class="on" aria-current="page"' : ""}>${icon(item.icon)}${escapeHtml(item.label)}</a>`;
  }).join("");
  return `<nav class="mnav" aria-label="主导航">
${links}
<button type="button" class="${overflow ? "on" : ""}" data-menu-for="nav" aria-haspopup="menu" aria-expanded="false" aria-label="更多">${icon("menu")}更多</button>
</nav>
<template data-menu="nav">${navMenuSections}<hr><button class="mi" type="button" data-act="theme">${icon("moon")}<span class="grow">切换主题</span></button><form class="signout" method="post" action="/logout"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><button class="mi" type="submit">${icon("out")}<span class="grow">退出登录</span></button></form></template>`;
}

// The sprite is inlined once per page; `<use href="#i-name">` keeps the markup
// free of external requests (the CSP only allows same-origin scripts/styles).
const SPRITE = `<svg width="0" height="0" class="sprite" aria-hidden="true" focusable="false"><defs>
<symbol id="i-home" viewBox="0 0 24 24"><path d="M4 11 12 4l8 7"/><path d="M6 9.5V20h12V9.5"/></symbol>
<symbol id="i-user" viewBox="0 0 24 24"><circle cx="12" cy="8.5" r="3.5"/><path d="M5 20a7 7 0 0 1 14 0"/></symbol>
<symbol id="i-key" viewBox="0 0 24 24"><circle cx="8" cy="15" r="4"/><path d="m11 12 8-8M16 7l2 2M14 9l2 2"/></symbol>
<symbol id="i-rss" viewBox="0 0 24 24"><circle cx="5" cy="18.5" r="1.5"/><path d="M5 12a7 7 0 0 1 7 7"/><path d="M5 6.5A12.5 12.5 0 0 1 17.5 19"/></symbol>
<symbol id="i-search" viewBox="0 0 24 24"><circle cx="11" cy="11" r="6.5"/><path d="m16 16 4 4"/></symbol>
<symbol id="i-sun" viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M4.6 4.6 6 6M18 18l1.4 1.4M2.5 12h2M19.5 12h2M4.6 19.4 6 18M18 6l1.4-1.4"/></symbol>
<symbol id="i-moon" viewBox="0 0 24 24"><path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z"/></symbol>
<symbol id="i-kbd" viewBox="0 0 24 24"><rect x="2.5" y="6" width="19" height="12" rx="2"/><path d="M6 10h.01M9 10h.01M12 10h.01M15 10h.01M18 10h.01M7.5 14h9"/></symbol>
<symbol id="i-chev" viewBox="0 0 24 24"><path d="m9 6 6 6-6 6"/></symbol>
<symbol id="i-more" viewBox="0 0 24 24"><circle cx="5.5" cy="12" r="1.2"/><circle cx="12" cy="12" r="1.2"/><circle cx="18.5" cy="12" r="1.2"/></symbol>
<symbol id="i-x" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></symbol>
<symbol id="i-plus" viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></symbol>
<symbol id="i-copy" viewBox="0 0 24 24"><rect x="8.5" y="8.5" width="11" height="11" rx="2"/><path d="M15.5 8.5V6a1.5 1.5 0 0 0-1.5-1.5H6A1.5 1.5 0 0 0 4.5 6v8A1.5 1.5 0 0 0 6 15.5h2.5"/></symbol>
<symbol id="i-check" viewBox="0 0 24 24"><path d="m5 12.5 4.5 4.5L19 7.5"/></symbol>
<symbol id="i-checkc" viewBox="0 0 24 24"><circle cx="12" cy="12" r="8.5"/><path d="m8.5 12.3 2.4 2.4 4.8-5"/></symbol>
<symbol id="i-alert" viewBox="0 0 24 24"><path d="M12 4 2.8 19.5h18.4z"/><path d="M12 10v4.5M12 17h.01"/></symbol>
<symbol id="i-info" viewBox="0 0 24 24"><circle cx="12" cy="12" r="8.5"/><path d="M12 11v5M12 8h.01"/></symbol>
<symbol id="i-ban" viewBox="0 0 24 24"><circle cx="12" cy="12" r="8.5"/><path d="m6 6 12 12"/></symbol>
<symbol id="i-trash" viewBox="0 0 24 24"><path d="M4.5 7h15M10 7V5h4v2M6.5 7l1 12.5h9l1-12.5"/></symbol>
<symbol id="i-edit" viewBox="0 0 24 24"><path d="M4.5 19.5h4l10-10-4-4-10 10z"/></symbol>
<symbol id="i-lock" viewBox="0 0 24 24"><rect x="5" y="10.5" width="14" height="9.5" rx="2"/><path d="M8 10.5V8a4 4 0 0 1 8 0v2.5"/></symbol>
<symbol id="i-swap" viewBox="0 0 24 24"><path d="M4 8h14l-3.5-3.5M20 16H6l3.5 3.5"/></symbol>
<symbol id="i-link" viewBox="0 0 24 24"><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/></symbol>
<symbol id="i-eye" viewBox="0 0 24 24"><path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="3"/></symbol>
<symbol id="i-out" viewBox="0 0 24 24"><path d="M14 4.5h4.5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1H14M10 16l-4-4 4-4M6 12h9.5"/></symbol>
<symbol id="i-pause" viewBox="0 0 24 24"><path d="M9 6v12M15 6v12"/></symbol>
<symbol id="i-play" viewBox="0 0 24 24"><path d="M7.5 5.5v13l11-6.5z"/></symbol>
<symbol id="i-refresh" viewBox="0 0 24 24"><path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3L19.5 9"/><path d="M19.5 4.5V9H15"/></symbol>
<symbol id="i-file" viewBox="0 0 24 24"><path d="M6.5 3.5h7l4 4v13h-11z"/><path d="M13.5 3.5v4h4"/></symbol>
<symbol id="i-folder" viewBox="0 0 24 24"><path d="M3.5 7.5A2 2 0 0 1 5.5 5.5h4l2 2h7A2 2 0 0 1 20.5 9.5v8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/></symbol>
<symbol id="i-download" viewBox="0 0 24 24"><path d="M12 4v11M7.5 11.5 12 16l4.5-4.5M5 19.5h14"/></symbol>
<symbol id="i-upload" viewBox="0 0 24 24"><path d="M12 16V5M7.5 9.5 12 5l4.5 4.5M5 19.5h14"/></symbol>
<symbol id="i-cloud" viewBox="0 0 24 24"><path d="M7.5 18.5h10a4 4 0 0 0 .4-8 5.5 5.5 0 0 0-10.5-1.5A3.5 3.5 0 0 0 7.5 18.5z"/></symbol>
<symbol id="i-share" viewBox="0 0 24 24"><circle cx="18" cy="5.5" r="2.5"/><circle cx="6" cy="12" r="2.5"/><circle cx="18" cy="18.5" r="2.5"/><path d="m8.2 10.7 7.6-3.4M8.2 13.3l7.6 3.4"/></symbol>
<symbol id="i-server" viewBox="0 0 24 24"><rect x="3.5" y="4" width="17" height="6" rx="1.5"/><rect x="3.5" y="14" width="17" height="6" rx="1.5"/><path d="M7 7h.01M7 17h.01"/></symbol>
<symbol id="i-activity" viewBox="0 0 24 24"><path d="M3.5 12h4l2.5-6 4 12 2.5-6h4"/></symbol>
<symbol id="i-list" viewBox="0 0 24 24"><path d="M8.5 6.5h11M8.5 12h11M8.5 17.5h11"/><circle cx="4.5" cy="6.5" r="1.2" fill="currentColor" stroke="none"/><circle cx="4.5" cy="12" r="1.2" fill="currentColor" stroke="none"/><circle cx="4.5" cy="17.5" r="1.2" fill="currentColor" stroke="none"/></symbol>
<symbol id="i-scan" viewBox="0 0 24 24"><path d="M4 9V6a2 2 0 0 1 2-2h3M15 4h3a2 2 0 0 1 2 2v3M20 15v3a2 2 0 0 1-2 2h-3M9 20H6a2 2 0 0 1-2-2v-3"/><path d="M8 8h3v3H8zM13 8h3v3h-3zM8 13h3v3H8zM13 13h3v3h-3z" fill="currentColor" stroke="none"/></symbol>
<symbol id="i-menu" viewBox="0 0 24 24"><path d="M4 7h16M4 12h16M4 17h16"/></symbol>
<symbol id="i-settings" viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/><path d="M12 3.5v2M12 18.5v2M4.6 4.6l1.4 1.4M18 18l1.4 1.4M2.5 12h2M19.5 12h2M4.6 19.4 6 18M18 6l1.4-1.4"/></symbol>
<symbol id="i-globe" viewBox="0 0 24 24"><circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.5 2.6 3.5 5.4 3.5 8.5s-1 5.9-3.5 8.5c-2.5-2.6-3.5-5.4-3.5-8.5s1-5.9 3.5-8.5z"/></symbol>
<symbol id="logo" viewBox="0 0 24 24"><path d="M4 14a6 6 0 0 1 11.5-2.3A4.5 4.5 0 0 1 18 20H6.5A4.5 4.5 0 0 1 4 14z" fill="#2f6fe4" stroke="none"/><path d="M12 10v7M9 14.5 12 17.5 15 14.5" fill="none" stroke="#fff" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></symbol>
</defs></svg>`;

function shell({ current, csrf, body, disabled, counts, minimal = false }) {
  const signOut = `<form class="signout" method="post" action="/logout">
<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
<button class="ibtn" type="submit" title="退出登录" aria-label="退出登录">${icon("out")}</button>
</form>`;
  // A normal user owns one page. Showing the administrator navigation would
  // only offer links that the route gate sends straight back here.
  const navBody = minimal
    ? `<div class="sec-h">账户</div><a class="ni on" href="/account" aria-current="page">${icon("user")}<span class="lbl">我的账户</span></a>`
    : nav(current, disabled, counts);
  return `<div class="app">
<aside class="side">
<a class="bar brand" href="${minimal ? "/account" : "/"}"><svg class="logo" aria-hidden="true"><use href="#logo"/></svg><span class="brand-name">${PRODUCT_NAME}</span><span class="brand-tag">pan</span></a>
<nav class="side-body scroll" aria-label="主导航">${navBody}</nav>
<div class="side-foot">
<span class="ver grow" title="版本 v${escapeHtml(build.version)} · 提交 ${escapeHtml(build.commit)} · 构建 ${escapeHtml(buildTimeText)} · 部署 ${escapeHtml(deployedText)}">v${escapeHtml(build.version)}·${escapeHtml(build.shortCommit)}</span>
<button class="ibtn" type="button" data-act="theme" title="切换主题（t）" aria-label="切换主题">${icon("moon")}</button>
<button class="ibtn" type="button" data-act="kbd" title="键盘快捷键（?）" aria-label="键盘快捷键">${icon("kbd")}</button>
${signOut}
</div>
</aside>
<main id="main" class="main">${body}</main>
</div>
${mobileNav(current, csrf, minimal)}`;
}

// The sidebar badges are the same numbers the pages act on. They are read here
// so a route cannot forget to pass them; a route that already computed exact
// counts still wins (dashboard, subscriptions).
const NAV_COUNT_SQL = {
  "/subscriptions": "SELECT COUNT(*) AS n FROM subscriptions WHERE enabled=1",
  "/accounts": "SELECT COUNT(*) AS n FROM accounts",
  "/providers": "SELECT COUNT(*) AS n FROM providers",
  "/downloads": "SELECT COUNT(*) AS n FROM downloads WHERE state IN ('queued','running','downloading')",
  "/relays": "SELECT COUNT(*) AS n FROM relay_jobs WHERE state IN ('queued','downloading','downloaded','uploading')",
  "/runs": "SELECT COUNT(*) AS n FROM runs",
  "/tokens": "SELECT COUNT(*) AS n FROM tokens WHERE revoked_at IS NULL",
  "/webdav": "SELECT COUNT(*) AS n FROM webdav_credentials",
  "/users": "SELECT COUNT(*) AS n FROM users",
  "/oauth": "SELECT COUNT(*) AS n FROM oauth_clients WHERE revoked_at IS NULL",
};

const CONTEXT_SLOT = '<span data-ctx-slot></span>';

// §3.3: a flat account list plus 全部 -- never a provider→account two-level menu.
export function contextAccounts(db) {
  if (!db) return [];
  try {
    return db.prepare("SELECT id, provider, name FROM accounts ORDER BY provider, name").all()
      .map((row) => ({ id: Number(row.id), provider: row.provider, name: row.name }));
  } catch {
    return [];
  }
}

const PROVIDER_SHORT = { baidu: "百度", quark: "夸克" };

function contextSwitcher(accounts) {
  if (!accounts.length) return "";
  const items = accounts.map((account) => `<button class="mi" type="button" data-ctx="${account.id}">${icon("cloud")}<span class="grow">${escapeHtml(PROVIDER_SHORT[account.provider] ?? account.provider)} · ${escapeHtml(account.name)}</span></button>`).join("");
  return `<button class="ctx-switch" type="button" data-menu-for="ctx" aria-haspopup="menu" aria-expanded="false" title="切换账号上下文">${icon("cloud", "xs")}<span class="ell" data-ctx-label>全部账号</span>${icon("chev", "xs")}</button>
<template data-menu="ctx"><button class="mi" type="button" data-ctx="all">${icon("cloud")}<span class="grow">全部账号</span></button><hr>${items}</template>`;
}

export function navCounts(db) {
  const counts = {};
  if (!db) return counts;
  for (const [href, sql] of Object.entries(NAV_COUNT_SQL)) {
    try {
      counts[href] = Number(db.prepare(sql).get().n) || 0;
    } catch {
      // A page rendered against a partial schema (tests, first boot) simply
      // shows no badge instead of failing the whole response.
    }
  }
  try {
    counts["/sessions"] = Number(db.prepare(
      "SELECT COUNT(*) AS n FROM sessions WHERE revoked_at IS NULL AND expires_at>?",
    ).get(Date.now()).n) || 0;
  } catch {
    // Partial schema: no badge.
  }
  return counts;
}

// signedIn defaults to "there is a csrf token", which is only true for a
// session-backed page.
export function layout({
  title, body, csrf = "", current = "", signedIn = Boolean(csrf),
  navDisabled: disabled = {}, counts = null, db = null, minimalNav = false,
}) {
  const themeColor = "#101318";
  if (!signedIn) {
    return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="${themeColor}">
<title>${escapeHtml(title)} · ${PRODUCT_NAME}</title>
<link rel="stylesheet" href="${assetUrl("/assets/app.css")}">
</head>
<body>
<a class="skip-link" href="#main">跳到主要内容</a>
${SPRITE}
${body}
<script src="${assetUrl("/assets/app.js")}" defer></script>
</body>
</html>`;
  }
  const badges = counts ?? navCounts(db);
  const accounts = contextAccounts(db);
  // The page bar carries a slot so the switch exists on every page; without
  // accounts there is nothing to switch between and the slot disappears.
  const shellBody = body.includes(CONTEXT_SLOT)
    ? body.replace(CONTEXT_SLOT, contextSwitcher(accounts))
    : body;
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="${themeColor}">
<title>${escapeHtml(title)} · ${PRODUCT_NAME}</title>
<link rel="stylesheet" href="${assetUrl("/assets/app.css")}">
</head>
<body>
<a class="skip-link" href="#main">跳到主要内容</a>
${SPRITE}
${shell({ current, csrf, body: shellBody, disabled, counts: badges, minimal: minimalNav })}
<div class="scrim" id="dscrim"></div>
<aside class="drawer" id="drawer" role="dialog" aria-modal="true" aria-label="详情"></aside>
<dialog class="modal" id="modal" aria-labelledby="modal-title"></dialog>
<div class="menu" id="menu" role="menu"></div>
<div class="toast" id="toast" role="status" aria-live="polite"></div>
<script src="${assetUrl("/assets/gsap.min.js")}" defer></script>
<script src="${assetUrl("/assets/app.js")}" defer></script>
</body>
</html>`;
}
