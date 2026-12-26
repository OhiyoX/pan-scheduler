import { escapeHtml } from "./escape.mjs";
import {
  CAPABILITY_LABELS, fileOpsDialogs, fileOpsToolbar, fileRowMenu, scopeFields,
} from "./file-table.mjs";
import { fileDrawer, fileRow, fileTable, modifiedText } from "./file-table.mjs";
import { feedbackBanner } from "../feedback.mjs";
import {
  banner, drawerHead, drawerKv, drawerTemplate, emptyState, formatBytes, formatShortTime,
  formatTime, icon, menuForm, menuLink, menuTemplate, moreButton, page as pageShell, pageBar,
  table, tag,
} from "./ui.mjs";

// Provider-aware file management. Every control that the chosen provider
// cannot serve stays visible but disabled, with the reason next to it, so an
// operator never has to guess why a button is missing.

const PROVIDER_STATUS = { ok: "在线", down: "离线" };
const ACCOUNT_STATUS = { ok: "正常", disabled: "已停用", auth_error: "认证失效", expired: "已过期" };


function scopeQuery(provider, accountId) {
  return `provider=${encodeURIComponent(provider ?? "")}&account=${encodeURIComponent(String(accountId ?? ""))}`;
}

function filesHref(provider, accountId, path) {
  return `/files?${scopeQuery(provider, accountId)}&path=${encodeURIComponent(path)}`;
}

function providerLabel(row) {
  const status = PROVIDER_STATUS[row.status] ?? row.status ?? "未知";
  return `${row.displayName} · ${status}`;
}

function accountLabel(row, providerName) {
  const status = ACCOUNT_STATUS[row.status] ?? row.status ?? "未知";
  return `${row.name} · ${providerName} · ${status}`;
}

// Progressive enhancement filters accounts to the chosen provider; without JS
// the label still names the provider so a mismatch is obvious.
function scopeSelector({
  scope, action, providers, accounts, provider, accountId, extraHidden = "",
}) {
  const providerOptions = providers.length
    ? providers.map((row) => `<option value="${escapeHtml(row.provider)}"${row.provider === provider ? " selected" : ""}>${escapeHtml(providerLabel(row))}</option>`).join("")
    : `<option value="">（无服务商）</option>`;
  const accountOptions = accounts.length
    ? accounts.map((row) => {
      const display = providers.find((item) => item.provider === row.provider)?.displayName ?? row.provider;
      const selected = Number(row.id) === Number(accountId) ? " selected" : "";
      return `<option value="${escapeHtml(String(row.id))}" data-provider="${escapeHtml(row.provider)}"${selected}>${escapeHtml(accountLabel(row, display))}</option>`;
    }).join("")
    : `<option value="">（无账号）</option>`;

  return `<form class="toolbar" method="get" action="${action}">
<select class="sel sm" id="${scope}-provider" name="provider" data-provider-select="${scope}" aria-label="服务商">${providerOptions}</select>
<select class="sel sm" id="${scope}-account" name="account" data-account-select="${scope}" aria-label="账号">${accountOptions}</select>
${extraHidden}
<button class="btn sm" type="submit">${icon("refresh")}切换</button>
</form>`;
}

function filesNav({ provider, accountId, caps, reasons, current }) {
  const query = scopeQuery(provider, accountId);
  const items = [
    { key: "files", label: "文件", href: `/files?${query}`, glyph: "folder" },
    { key: "shares", label: "分享", href: `/shares?${query}`, allowed: caps.share, reason: reasons.share, glyph: "share" },
    { key: "recycle", label: "回收站", href: `/recycle?${query}`, allowed: caps.recycle, reason: reasons.recycle, glyph: "trash" },
  ];
  const links = items.map((item) => {
    if (item.allowed === false) {
      return `<span class="ni is-disabled" aria-disabled="true" title="${escapeHtml(item.reason ?? "")}">${icon(item.glyph)}<span class="lbl">${escapeHtml(item.label)}不可用</span></span>`;
    }
    const marker = item.key === current ? ' aria-current="page"' : "";
    return `<a class="ni${item.key === current ? " on" : ""}" href="${escapeHtml(item.href)}"${marker}>${icon(item.glyph)}<span class="lbl">${escapeHtml(item.label)}</span></a>`;
  });
  return `<nav class="filenav" aria-label="文件功能">${links.join("")}</nav>`;
}

function breadcrumb({ path, provider, accountId }) {
  const parts = String(path).split("/").filter(Boolean);
  const items = [{ label: "根目录", path: "/" }];
  let current = "";
  for (const part of parts) {
    current += `/${part}`;
    items.push({ label: part, path: current });
  }
  const crumbs = items.map((item, index) => {
    const label = escapeHtml(item.label);
    if (index === items.length - 1) return `<span class="nowrap" aria-current="page">${label}</span>`;
    return `<a class="nowrap" href="${escapeHtml(filesHref(provider, accountId, item.path))}">${label}</a>`;
  });
  return `<nav class="crumbs" aria-label="目录路径">${crumbs.join('<span class="sep" aria-hidden="true">/</span>')}</nav>`;
}

function entryDrawer(entry, { provider, accountId, csrf, caps, reasons }) {
  return fileDrawer(entry, {
    provider, accountId, csrf, caps, reasons,
    hrefFor: (path) => filesHref(provider, accountId, path),
  });
}

function filesPageHref(provider, accountId, path, page) {
  return `${filesHref(provider, accountId, path)}&page=${page}`;
}

function entriesTable({ entries, total, provider, accountId, path, page, pageSize, csrf, caps, reasons, highlight = "" }) {
  if (entries === null) {
    return `<div class="tw">${emptyState({ message: "目录内容未加载", hint: "修正上方提示后返回该目录即可重试。", icon: "folder" })}</div>`;
  }
  if (entries.length === 0) {
    return `<div class="tw">${emptyState({
      message: "这个目录是空的",
      hint: "可以用「新建文件夹」创建子目录，或上传一个文件。",
      icon: "folder",
    })}</div>`;
  }
  // 点名高亮只给一行：同名的最近一条，避免 ids 重复。
  const hit = hitEntry(entries, highlight);
  const rows = entries.map((entry) => fileRow(entry, {
    hrefFor: (path) => filesHref(provider, accountId, path),
    attrs: `data-filter-row data-open-drawer="file-${escapeHtml(entry.path ?? "")}"`,
    menuId: `menu-file-${entry.path ?? ""}`,
    highlight: hit === entry,
  })).join("");
  // 列序：0 勾选 / 1 名称 / 2 目录 / 3 大小 / 4 修改 / 5 菜单。默认按修改时间倒序，
  // 和用户「先看新东西」的直觉一致；文件夹没有大小，排序时空值一律沉底（app.js）。
  return fileTable({
    attrs: "data-file-table",
    sortDefault: "4:desc",
    leadLabel: "全选当前目录",
    columns: [
      { label: "名称", sort: 1 },
      { label: "目录", sort: 2 },
      { label: "大小", sort: 3, cls: "c100" },
      { label: "修改", sort: 4, cls: "c160" },
      { label: "", cls: "act" },
    ],
    rows,
  }).replace('class="tw"', 'class="tw hide-m"');
}

// The named row the URL points at (the most recent same-name entry, so only one
// row is ever the target). Both the desktop tr and the phone card carry
// data-hit="1"; app.js picks whichever is visible.
function hitEntry(entries, highlight) {
  return highlight ? [...entries].reverse().find((entry) => String(entry.name ?? "") === highlight) : null;
}

function entriesCards(entries, { provider, accountId, highlight = "" }) {
  if (!entries?.length) return "";
  const hit = hitEntry(entries, highlight);
  const cards = entries.map((entry) => {
    const path = String(entry.path ?? "");
    const isDir = Boolean(entry.is_dir ?? entry.isDir);
    const name = String(entry.name ?? path.split("/").pop() ?? "");
    const label = isDir && path
      ? `<a href="${escapeHtml(filesHref(provider, accountId, path))}">${escapeHtml(name)}</a>`
      : escapeHtml(name);
    const hitAttr = hit === entry ? ' data-hit="1"' : "";
    return `<div class="mc file-row click"${hitAttr} data-filter-row data-open-drawer="file-${escapeHtml(path)}" data-path="${escapeHtml(path)}" data-name="${escapeHtml(name)}" data-isdir="${isDir ? "1" : "0"}">
<label class="select-cell checkbox-hit"><input type="checkbox" class="row-select" aria-label="选择 ${escapeHtml(name)}"></label>
<div class="b"><b>${label}</b><div class="meta"><span>${isDir ? "文件夹" : escapeHtml(formatBytes(entry.size))}</span><span>${escapeHtml(modifiedText(entry))}</span></div></div>
${moreButton(`menu-file-${path}`, "文件操作")}</div>`;
  });
  // data-file-table: the same selection engine as the desktop table, so a
  // checkbox on a phone counts and a tap on the card opens the file drawer.
  return `<div class="mcards" data-file-table>${cards.join("")}</div>`;
}

function pagerHtml({ entries, total, provider, accountId, path, page, pageSize }) {
  const numericTotal = Number(total);
  const knownTotal = total !== null && total !== undefined && Number.isFinite(numericTotal);
  const truncated = knownTotal && numericTotal > entries.length;
  // A provider that reports the page length as `total` (Baidu) makes a full
  // page the only evidence that another page exists. Offer 下一页 for either
  // signal; the note stays truthful about what each signal proves.
  const fullPage = entries.length === pageSize;
  const moreByTotal = knownTotal && numericTotal > page * pageSize;
  const morePossible = fullPage && (!knownTotal || numericTotal === entries.length);
  const count = knownTotal
    ? `共 ${escapeHtml(String(total))} 项${truncated ? `，每页最多 ${pageSize} 项` : ""}${morePossible ? "，可能还有更多" : ""}`
    : (fullPage ? `每页最多 ${pageSize} 项，可能还有更多` : "");
  const links = [];
  if (page > 1) {
    links.push(`<a class="btn sm" href="${escapeHtml(filesPageHref(provider, accountId, path, page - 1))}">上一页</a>`);
  }
  if (moreByTotal || morePossible) {
    links.push(`<a class="btn sm" href="${escapeHtml(filesPageHref(provider, accountId, path, page + 1))}">下一页</a>`);
  }
  return `<div class="pager"><span>${count}</span><span class="pg">${links.join("")}</span></div>`;
}

// Marker between the shell and the data it waits for. The route sends everything
// up to and including it at once, then streams the rest when the adapter answers.
export const ASYNC_MARKER = "<!--async-->";

export function asyncSkeleton() {
  // A toolbar strip, then rows inside the same bordered card as the real table.
  // The rows keep a table row's metrics, so the swap to data does not move anything.
  return `<div class="async-skeleton" aria-hidden="true">
<div class="skel skel-toolbar"></div>
<div class="skel-card">
<div class="skel skel-row"></div><div class="skel skel-row"></div>
<div class="skel skel-row"></div><div class="skel skel-row"></div>
<div class="skel skel-row"></div><div class="skel skel-row"></div>
</div>
</div>`;
}

export function filesPage({
  providers = [], accounts = [], provider = "", accountId = "",
  path = "/", entries = null, total = null, page = 1, pageSize = 200, csrf = "",
  banner: notice = null, bannerAction = null, done = "", caps = {}, reasons = {}, values = {},
  highlight = "", async = false, asyncBanner = "",
}) {
  const emptyAccounts = accounts.length === 0;

  const selector = scopeSelector({
    scope: "files",
    action: "/files",
    providers,
    accounts,
    provider,
    accountId,
    extraHidden: `<input type="hidden" name="path" value="${escapeHtml(path)}">`,
  });

  const banners = [];
  if (done) banners.push(feedbackBanner(new URLSearchParams({ done })));
  if (notice?.message) {
    banners.push(banner(notice.kind === "danger" ? "danger" : "info", notice.message, bannerAction));
  }

  let content;
  if (emptyAccounts) {
    content = emptyState({
      message: "还没有账号",
      hint: "先到账号页添加一个网盘账号，再回来浏览文件。",
      icon: "user",
      action: `<a class="btn primary sm" href="/accounts">添加账号</a>`,
    });
  } else {
    const ops = fileOpsDialogs({
      csrf, provider, accountId, dir: path, caps, reasons, values,
    });

    const data = entries === null
      ? (async ? "" : `${entriesTable({ entries, total, provider, accountId, path, page, pageSize, csrf, caps, reasons, highlight })}${entriesCards(entries, { provider, accountId, highlight })}`)
      : `${entriesTable({ entries, total, provider, accountId, path, page, pageSize, csrf, caps, reasons, highlight })}${entriesCards(entries, { provider, accountId, highlight })}${pagerHtml({ entries, total, provider, accountId, path, page, pageSize })}${(entries ?? []).map((entry) => entryDrawer(entry, { provider, accountId, csrf, caps })).join("")}${(entries ?? []).map((entry) => fileRowMenu(entry, {
        provider, accountId, dir: path, csrf, caps, reasons,
        hrefFor: (target) => filesHref(provider, accountId, target),
      })).join("")}`;
    content = `${breadcrumb({ path, provider, accountId })}
<div data-filter-scope>
${fileOpsToolbar({ caps, reasons })}
${async ? `<div class="async-region" data-async-region>${entries === null ? asyncSkeleton() : ""}${ASYNC_MARKER}<div class="async-data">${asyncBanner}${data}</div></div>` : data}
<p class="help" data-filter-empty hidden>没有匹配的条目。</p>
</div>
${ops}`;
  }

  return pageShell({
    bar: pageBar({
      title: "文件",
      actions: `<a class="btn sm" href="/files?${scopeQuery(provider, accountId)}&path=${encodeURIComponent(path)}">${icon("refresh")}刷新</a>`,
    }),
    body: `${selector}
${filesNav({ provider, accountId, caps, reasons, current: "files" })}
${banners.join("")}
${content}`,
  });
}

// The extract code is a credential for the link: masked until asked for, and
// revealed in place (no page reload, no drawer jump).
function secretCell(value, { label = "提取码" } = {}) {
  if (!value) return `<span class="muted">无</span>`;
  // The masked value *is* the control: a bordered button here reads as an
  // input field and breaks the table rhythm.
  return `<button class="reveal-code" type="button" data-reveal data-secret-value="${escapeHtml(value)}"
 aria-label="${escapeHtml(label)}：点击显示" title="点击显示${escapeHtml(label)}">••••</button>`;
}

function shareCopyText(share) {
  const url = String(share.share_url ?? share.url ?? share.link ?? "");
  const password = String(share.password ?? share.pwd ?? share.extract_code ?? "");
  return `链接 ${url}${password ? ` 提取码 ${password}` : ""}`;
}

// Every destructive form here is a POST with the csrf field, a hidden `confirm`
// the dialog fills with exactly what the operator typed, and the server's own
// check on the other side. `cls` lets the same form render as a drawer button or
// as a row-menu item.
function confirmedPostForm({
  action, csrf, fields, label, cls, confirm, title, body, hint, ok, plain = false,
}) {
  return `<form method="post" action="${escapeHtml(action)}" data-confirm="${escapeHtml(confirm)}"${plain ? ' data-confirm-mode="plain"' : ""}
 data-confirm-title="${escapeHtml(title)}" data-confirm-ok="${escapeHtml(ok ?? label)}"
 data-confirm-body="${escapeHtml(body ?? "")}">
<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
${fields}
<input type="hidden" name="confirm" value="">
<button class="${cls}" type="submit">${escapeHtml(label)}</button>
</form>`;
}

function shareFields(share, index) {
  const id = String(share.share_id ?? share.shareId ?? share.id ?? "");
  const created = share.created_at ?? share.createdAt ?? null;
  const period = share.period_days ?? share.periodDays ?? null;
  const permanent = period === null || period === undefined || period === "" || Number(period) === 0;
  const days = Number(period);
  // Baidu's share record reports a lifetime in seconds, not an absolute stamp,
  // so the day count is the interface fact and the date is arithmetic on top of
  // it. It stays a secondary line and says 「预计」 for that reason. An absurd
  // day count (> 10 years) is not a lifetime — it means the field holds
  // something else, and then no date is invented at all.
  const createdMs = Number(created) || 0;
  const plausible = !permanent && Number.isFinite(days) && days > 0 && days <= 3650 && createdMs > 0;
  const expiresAt = plausible ? createdMs + days * 86_400_000 : null;
  const expiry = permanent
    ? "永久"
    : `${period} 天`;
  // The share record carries the shared path (typicalPath); its basename is
  // what the operator recognises as「文件/目录名」. Expired shares report a
  // sentence instead of a path, so only a real path becomes a name.
  const remotePath = String(share.path ?? share.typicalPath ?? "");
  const fallbackTitle = String(share.title ?? "");
  const name = fallbackTitle || (remotePath.startsWith("/") ? remotePath.replace(/\/+$/, "").split("/").pop() : "");
  return {
    id,
    key: id || `i${index}`,
    name,
    path: remotePath.startsWith("/") ? remotePath : "",
    url: String(share.share_url ?? share.url ?? share.link ?? ""),
    password: String(share.password ?? share.pwd ?? share.extract_code ?? ""),
    created: created ? formatShortTime(created) : "—",
    expiry,
    permanent,
    expiresAt: expiresAt ? formatTime(expiresAt) : "",
  };
}

function shareCancelForm({ entry, provider, accountId, csrf, cls, label = "取消分享" }) {
  return confirmedPostForm({
    action: "/shares/cancel",
    csrf,
    cls,
    label,
    plain: true,
    confirm: entry.id,
    title: `取消分享 ${entry.id}？`,
    body: "公开链接会立即失效；已转存的文件不受影响。此操作不能撤销。",
    hint: "分享 ID",
    fields: `${scopeFields({ csrf, provider, accountId })}
<input type="hidden" name="share_id" value="${escapeHtml(entry.id)}">`,
  });
}

function shareMenu({ entry, provider, accountId, csrf }) {
  const items = [];
  if (entry.url) {
    items.push(`<button class="mi" type="button" data-copy-text="${escapeHtml(shareCopyText({ share_url: entry.url, password: entry.password }))}">${icon("copy")}<span class="grow">复制链接与提取码</span></button>`);
  }
  if (entry.id) {
    items.push("<hr>");
    items.push(shareCancelForm({ entry, provider, accountId, csrf, cls: "mi dz2", label: "取消分享…" }));
  }
  return menuTemplate(`menu-share-${entry.key}`, items.join(""));
}

function shareDrawer({ entry, provider, accountId, csrf }) {
  const link = /^https?:\/\//i.test(entry.url)
    ? `<a href="${escapeHtml(entry.url)}" rel="noreferrer noopener">${escapeHtml(entry.url)}</a>`
    : escapeHtml(entry.url || "—");
  return drawerTemplate(`share-${entry.key}`, `${drawerHead({ title: entry.id || "分享" })}<div class="dbody scroll">
<div class="dsec">${drawerKv([
    ["名称", entry.name ? escapeHtml(entry.name) : `<span class="muted">—</span>`],
    ...(entry.path ? [["路径", `<span class="path">${escapeHtml(entry.path)}</span>`]] : []),
    ["链接", `<span class="path">${link}</span>`],
    ["提取码", secretCell(entry.password)],
    ["标识", `<span class="mono">${escapeHtml(entry.id || "—")}</span>`],
    ["创建", escapeHtml(entry.created)],
    ["有效期", `${escapeHtml(entry.expiry)}${entry.expiresAt ? `<div class="muted">预计 ${escapeHtml(entry.expiresAt)} 到期</div>` : ""}`],
  ])}</div>
<div class="dsec"><h3>操作</h3><div class="row">
${entry.url ? `<button class="btn" type="button" data-copy-text="${escapeHtml(shareCopyText({ share_url: entry.url, password: entry.password }))}">${icon("copy")}复制链接与提取码</button>` : ""}
<a class="btn ghost" href="/shares">返回列表</a>
</div></div>
${entry.id ? `<div class="dsec"><h3>危险操作</h3><div class="danger-zone"><div class="dz"><div class="t"><strong>取消分享</strong>公开链接会立即失效</div>
${shareCancelForm({ entry, provider, accountId, csrf, cls: "btn danger-o", label: "取消分享…" })}
</div></div></div>` : ""}
</div>`);
}

function shareCards(entries, { provider, accountId, csrf }) {
  return `<div class="mcards">${entries.map((entry) => {
    const title = entry.name || entry.url || entry.id || "分享";
    return `<div class="mc click" data-open-drawer="share-${escapeHtml(entry.key)}">
<div class="b"><strong>${escapeHtml(title)}</strong><div class="meta"><span class="mono">${escapeHtml(entry.id || "—")}</span><span>${escapeHtml(entry.created)}</span><span>${escapeHtml(entry.expiry)}</span>${secretCell(entry.password)}</div><div class="sub2 path ell">${escapeHtml(entry.url || "—")}</div></div>
${moreButton(`menu-share-${entry.key}`, "分享操作")}</div>`;
  }).join("")}</div>`;
}

function shareRow(entry) {
  const link = /^https?:\/\//i.test(entry.url)
    ? `<a href="${escapeHtml(entry.url)}" rel="noreferrer noopener">${escapeHtml(entry.url)}</a>`
    : escapeHtml(entry.url || "—");
  const name = entry.name
    ? `<div class="nm"><strong class="ell">${escapeHtml(entry.name)}</strong>${entry.path ? `<span class="sub2 mono">${escapeHtml(entry.path)}</span>` : ""}</div>`
    : `<span class="muted">—</span>`;
  return `<tr class="click" data-open-drawer="share-${escapeHtml(entry.key)}">
<td data-label="名称">${name}</td>
<td data-label="链接"><div class="nm"><strong class="ell">${link}</strong></div></td>
<td data-label="标识"><code>${escapeHtml(entry.id || "—")}</code></td>
<td data-label="提取码">${secretCell(entry.password)}</td>
<td data-label="创建时间" class="cellt num">${escapeHtml(entry.created)}</td>
<td data-label="有效期" class="cellt num">${escapeHtml(entry.expiry)}</td>
<td class="act">${moreButton(`menu-share-${entry.key}`, "分享操作")}</td>
</tr>`;
}

export function sharesPage({
  providers = [], accounts = [], provider = "", accountId = "",
  csrf = "", shares = null, allowed = true, reason = "", banner: notice = null, done = "",
  caps = {}, reasons = {}, async = false, asyncBanner = "", asyncCount = null,
}) {
  const emptyAccounts = accounts.length === 0;
  const selector = scopeSelector({
    scope: "shares", action: "/shares", providers, accounts, provider, accountId,
  });
  const banners = [];
  if (done) banners.push(feedbackBanner(new URLSearchParams({ done })));
  if (notice?.message) banners.push(banner(notice.kind === "danger" ? "danger" : "info", notice.message));
  const entries = (shares ?? []).map((share, index) => shareFields(share, index));

  let content;
  if (emptyAccounts) {
    content = emptyState({
      message: "还没有账号",
      hint: "先到账号页添加一个网盘账号，再回来看分享。",
      icon: "user",
      action: `<a class="btn primary sm" href="/accounts">添加账号</a>`,
    });
  } else if (!allowed) {
    content = `${banner("amber", reason)}<div class="tw">${emptyState({
      message: "分享不可用",
      hint: "分享入口只在服务商声明 own.share 能力时可用。",
      icon: "ban",
      action: `<span class="btn sm is-disabled" aria-disabled="true">创建分享</span>`,
    })}</div>`;
  } else {
    const data = entries.length === 0
      ? emptyState({
        message: "这个账号还没有分享",
        hint: "回到文件页，选择文件后创建分享。",
        icon: "share",
        action: `<a class="btn sm" href="${escapeHtml(filesHref(provider, accountId, "/"))}">回到文件页</a>`,
      })
      : `${table({
        cols: [{ label: "名称" }, { label: "链接" }, { label: "标识", width: 100 }, { label: "提取码", width: 110 }, { label: "创建", width: 110 }, { label: "有效期", width: 90 }, { label: "", width: 48, cls: "act" }],
        rows: entries.map((entry) => shareRow(entry)),
        empty: "",
        hideOnMobile: true,
      })}
${shareCards(entries, { provider, accountId, csrf })}
${entries.map((entry) => shareDrawer({ entry, provider, accountId, csrf })).join("")}
${entries.map((entry) => shareMenu({ entry, provider, accountId, csrf })).join("")}`;
    content = shares === null
      ? (async
        ? `<div class="async-region" data-async-region>${asyncSkeleton()}${ASYNC_MARKER}</div>`
        : `<div class="tw">${emptyState({ message: "分享列表未加载", hint: "修正上方提示后重试。", icon: "share" })}</div>`)
      : (async ? `<div class="async-region" data-async-region>${ASYNC_MARKER}<div class="async-data">${asyncBanner}${asyncCount === null ? "" : `<span data-async-count="${Number(asyncCount)}" hidden></span>`}${data}</div></div>` : data);
  }

  return pageShell({
    bar: pageBar({ title: "分享", count: async ? 0 : (entries.length || null) }),
    body: `${selector}
${filesNav({ provider, accountId, caps, reasons, current: "shares" })}
${banners.join("")}
${content}`,
  });
}

function recycleKey(entry) {
  return String(entry.remote_key ?? entry.remoteKey ?? entry.id ?? entry.fs_id ?? "");
}

function recycleActionForm({
  action, label, danger, key, provider, accountId, csrf, cls,
}) {
  return confirmedPostForm({
    action: `/recycle/${action}`,
    csrf,
    cls: cls ?? (danger ? "btn danger-o" : "btn"),
    label,
    confirm: key,
    title: `${label} ${key}？`,
    body: action === "purge" ? "彻底删除后无法恢复。" : "文件会回到原目录；同名文件会被覆盖。",
    hint: "条目标识",
    fields: `${scopeFields({ csrf, provider, accountId })}
<input type="hidden" name="remote_key" value="${escapeHtml(key)}">`,
  });
}

function recycleMenu({ key, provider, accountId, csrf }) {
  if (!key) return "";
  const restore = recycleActionForm({ action: "restore", label: "恢复", key, provider, accountId, csrf, cls: "mi" });
  const purge = recycleActionForm({ action: "purge", label: "彻底删除…", danger: true, key, provider, accountId, csrf, cls: "mi dz2" });
  return menuTemplate(`menu-rec-${key}`, `${restore}<hr>${purge}`);
}

function recycleDrawer({
  key, drawerKey = key, name, path, isDir, provider, accountId, csrf,
}) {
  return drawerTemplate(`rec-${drawerKey}`, `${drawerHead({ title: name || key || "回收站条目", statusHtml: isDir ? tag("文件夹") : tag("文件") })}<div class="dbody scroll">
<div class="dsec">${drawerKv([
    ["名称", escapeHtml(name || "—")],
    ["路径", `<span class="path">${escapeHtml(path || "—")}</span>`],
    ["标识", `<span class="mono">${escapeHtml(key || "—")}</span>`],
    ["类型", isDir ? "文件夹" : "文件"],
  ])}</div>
${key ? `<div class="dsec"><h3>操作</h3><div class="row">
${recycleActionForm({ action: "restore", label: "恢复", key, provider, accountId, csrf })}
</div></div>
<div class="dsec"><h3>危险操作</h3><div class="danger-zone"><div class="dz"><div class="t"><strong>彻底删除</strong>无法恢复</div>
${recycleActionForm({ action: "purge", label: "彻底删除…", danger: true, key, provider, accountId, csrf })}
</div></div></div>` : ""}
</div>`);
}

function recycleCards(rows, { provider, accountId, csrf }) {
  return `<div class="mcards">${rows.map((row) => `<div class="mc click" data-open-drawer="rec-${escapeHtml(row.drawerKey)}">
<div class="b"><b>${escapeHtml(row.name || row.key || "回收站条目")}</b><div class="meta"><span>${row.isDir ? "文件夹" : "文件"}</span><span>${escapeHtml(row.created)}</span></div><div class="sub2 path ell">${escapeHtml(row.path || "—")}</div></div>
${moreButton(`menu-rec-${row.drawerKey}`, "条目操作")}</div>`).join("")}</div>`;
}

function recycleRow({ key, drawerKey, name, path, isDir, created }) {
  return `<tr class="click" data-open-drawer="rec-${escapeHtml(drawerKey)}">
<td data-label="名称"><div class="nm"><strong>${escapeHtml(name || "—")}</strong><span class="sub2">${isDir ? "文件夹" : "文件"}</span></div></td>
<td data-label="路径"><span class="path">${escapeHtml(path || "—")}</span></td>
<td data-label="标识"><code>${escapeHtml(key || "—")}</code></td>
<td data-label="删除于" class="cellt num">${escapeHtml(created)}</td>
<td class="act">${key ? moreButton(`menu-rec-${key}`, "条目操作") : ""}</td>
</tr>`;
}

export function recyclePage({
  providers = [], accounts = [], provider = "", accountId = "",
  csrf = "", entries = null, banner: notice = null, done = "", caps = {}, reasons = {},
  async = false, asyncBanner = "", asyncCount = null,
}) {
  const emptyAccounts = accounts.length === 0;
  const selector = scopeSelector({
    scope: "recycle", action: "/recycle", providers, accounts, provider, accountId,
  });
  const banners = [];
  if (done) banners.push(feedbackBanner(new URLSearchParams({ done })));
  if (notice?.message) banners.push(banner(notice.kind === "danger" ? "danger" : "info", notice.message));

  const rows = (entries ?? []).map((entry, index) => {
    const key = recycleKey(entry);
    const path = String(entry.path ?? "");
    return {
      key,
      path,
      name: String(entry.name ?? path.split("/").pop() ?? ""),
      isDir: Boolean(entry.is_dir ?? entry.isDir),
      created: formatShortTime(entry.deleted_at ?? entry.deletedAt ?? null),
      drawerKey: key || `i${index}`,
    };
  });

  let content;
  if (emptyAccounts) {
    content = emptyState({
      message: "还没有账号",
      hint: "先到账号页添加一个网盘账号，再回来看回收站。",
      icon: "user",
      action: `<a class="btn primary sm" href="/accounts">添加账号</a>`,
    });
  } else {
    const data = rows.length === 0
      ? emptyState({
        message: "回收站是空的",
        hint: "删除的文件会先进入这里，恢复或彻底删除都需要输入标识确认。",
        icon: "trash",
      })
      : `${table({
        cols: [{ label: "名称" }, { label: "路径" }, { label: "标识", width: 100 }, { label: "删除于", width: 110 }, { label: "", width: 48, cls: "act" }],
        rows: rows.map((row) => recycleRow(row)),
        empty: "",
        hideOnMobile: true,
      })}
${recycleCards(rows, { provider, accountId, csrf })}
${rows.map((row) => recycleDrawer({ ...row, provider, accountId, csrf })).join("")}
${rows.map((row) => recycleMenu({ key: row.drawerKey, provider, accountId, csrf })).join("")}`;
    content = entries === null
      ? (async
        ? `<div class="async-region" data-async-region>${asyncSkeleton()}${ASYNC_MARKER}</div>`
        : `<div class="tw">${emptyState({ message: "回收站未加载", hint: "修正上方提示后重试。", icon: "trash" })}</div>`)
      : (async ? `<div class="async-region" data-async-region>${ASYNC_MARKER}<div class="async-data">${asyncBanner}${asyncCount === null ? "" : `<span data-async-count="${Number(asyncCount)}" hidden></span>`}${data}</div></div>` : data);
  }

  return pageShell({
    bar: pageBar({ title: "回收站", count: async ? 0 : (rows.length || null) }),
    body: `<p class="lede">恢复或彻底删除都需要输入标识确认；操作会记入审计日志。</p>
${selector}
${filesNav({ provider, accountId, caps, reasons, current: "recycle" })}
${banners.join("")}
${content}`,
  });
}

// Baidu answers delete with errno 132 plus an interactive security check, so
// "no such interface" would be the wrong explanation there.
const VERIFY_DELETE_NOTICE = {
  baidu: {
    headline: "百度网盘的回收站暂不可用",
    message: "回收站的恢复与彻底删除需要百度人工安全校验（errno 132），暂未接入；若百度侧提示「暂无验证方式」，需先在该账号的安全设置里绑定手机号。",
    hint: "普通删除仍然可用：若百度要求短信校验，文件页的提示里会给出去验证的链接。回收站里的恢复/彻底删除请到百度网盘客户端操作。",
  },
};

export function recycleForbiddenPage({
  csrf, provider = "", accountId = "", providerName = "",
}) {
  const notice = VERIFY_DELETE_NOTICE[provider];
  const message = notice?.message ?? `${providerName}没有回收站接口，删除不可恢复。`;
  const hint = notice?.hint ?? "删除操作会直接移除文件；需要保留时请先复制到其他目录再删除。";
  const headline = notice?.headline ?? "无法打开回收站";
  return pageShell({
    bar: pageBar({ title: "回收站" }),
    body: `${banner("amber", message)}
<h2 class="mt-3">${escapeHtml(headline)}</h2>
<p class="help">${escapeHtml(hint)}</p>
<p><a class="btn sm" href="${escapeHtml(filesHref(provider, accountId, "/"))}">返回文件</a></p>`,
  });
}

export function uploadPage({
  provider, accountId, providerName, handle, fileName, targetDir, csrf = "",
}) {
  // The account is part of the poll key: the handle is bound to it server-side.
  const pollUrl = `/api/v1/uploads?provider=${encodeURIComponent(provider)}&account=${encodeURIComponent(String(accountId ?? ""))}&handle=${encodeURIComponent(handle)}`;
  const redirectUrl = `${filesHref(provider, accountId, targetDir)}&done=upload`;
  return pageShell({
    bar: pageBar({ title: "正在上传" }),
    body: `<p class="lede">文件已交给网盘处理，完成后页面会自动返回目标目录。</p>
<div class="kv">
<div class="k">服务商</div><div>${escapeHtml(providerName)}</div>
<div class="k">文件</div><div class="path">${escapeHtml(fileName)}</div>
<div class="k">目标目录</div><div class="path">${escapeHtml(targetDir)}</div>
<div class="k">任务标识</div><div class="mono">${escapeHtml(handle)}</div>
<div class="k">进度</div><div data-field="upload-progress">—</div>
<div class="k">状态</div><div data-field="upload-state">等待网盘处理</div>
</div>
<p class="form-error" role="alert" data-field="upload-error" hidden></p>
<div class="row mt-4">
<a class="btn" href="${escapeHtml(pollUrl)}">${icon("refresh")}刷新状态</a>
<a class="btn ghost" href="${escapeHtml(redirectUrl)}">返回目录</a>
</div>
<p class="small" data-field="upload-retry" hidden><a href="${escapeHtml(filesHref(provider, accountId, targetDir))}">重新选择文件上传</a></p>
<div data-upload-poll data-poll-url="${escapeHtml(pollUrl)}" data-redirect="${escapeHtml(redirectUrl)}" data-retry="${escapeHtml(filesHref(provider, accountId, targetDir))}" hidden></div>
<p class="help mt-3">没有 JavaScript 时，可以直接打开“刷新状态”查看接口返回，上传完成后返回目标目录即可。</p>`,
  });
}
