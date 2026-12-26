import { ACCOUNT_CHECK_INTERVAL_MS } from "../../pan/account-check.mjs";
import { escapeHtml } from "./escape.mjs";
import { feedbackBanner } from "../feedback.mjs";
import {
  drawerHead, drawerKv, drawerTemplate, emptyState, fieldError, formatBytes,
  formatShortTime, formatTime, icon, menuForm, menuLink, menuTemplate, moreButton, page,
  pageBar,
  providerPill, quotaBar, st, table, banner, pageHead,
} from "./ui.mjs";

// 文案里的周期与调度器共用一个常量：改了一处、另一处不会撒谎。
const ACCOUNT_CHECK_EVERY = `${Math.round(ACCOUNT_CHECK_INTERVAL_MS / 3_600_000)} 小时`;

const STATUS = {
  ok: ["正常", "ok"],
  disabled: ["已禁用", "off"],
  auth_error: ["认证失效", "danger"],
  expired: ["已过期", "danger"],
};

const COOKIE_NOTICE = "凭据在写入前会调用 adapter 的 account.check 验证；原文不会回显到页面。";

function statusOf(row) {
  const [label, variant] = STATUS[row.status] ?? [row.status, "off"];
  return st(label, variant);
}

function freeText(row) {
  const total = Number(row.quota_total);
  if (!Number.isFinite(total) || total <= 0) return "—";
  return formatBytes(Math.max(0, total - Number(row.quota_used || 0)));
}

function quotaText(row) {
  if (row.quota_total === null || row.quota_total === undefined) return "—";
  return `${formatBytes(row.quota_used)} / ${formatBytes(row.quota_total)}`;
}

function options(providers, selected, qrProviders = new Set()) {
  const placeholder = `<option value="">选择服务商</option>`;
  const items = providers.map((provider) => {
    const qr = qrProviders.has(provider.provider) ? ' data-qr="1"' : "";
    const chosen = provider.provider === selected ? " selected" : "";
    return `<option value="${escapeHtml(provider.provider)}"${chosen}${qr}>${escapeHtml(provider.displayName)}</option>`;
  });
  return placeholder + items.join("");
}

function providerName(providersById, row) {
  return providersById.get(row.provider)?.displayName ?? row.provider;
}

function accountMenu(row, csrf) {
  const toggleLabel = row.status === "disabled" ? "启用" : "停用";
  return menuTemplate(`menu-acc-${row.id}`, [
    menuLink(`#acc-${row.id}`, "查看详情", "eye"),
    menuLink(`#acc-${row.id}`, "更新 Cookie", "lock"),
    "<hr>",
    menuForm({
      action: `/accounts/${row.id}/disable`,
      csrf,
      label: toggleLabel,
      glyph: row.status === "disabled" ? "play" : "pause",
    }),
  ].join(""));
}

function accountDrawer(row, { providersById, csrf, cookieErrors, qrSupported = false }) {
  const provider = providerName(providersById, row);
  const cookieError = cookieErrors[row.id] ?? "";
  return drawerTemplate(`acc-${row.id}`, `${drawerHead({ title: row.name, statusHtml: statusOf(row) })}<div class="dbody scroll">
<div class="dsec">${drawerKv([
    ["服务商", providerPill(row.provider, provider)],
    ["状态", statusOf(row)],
    ["配额", `<span data-acc-quota-bar>${row.quota_total === null || row.quota_total === undefined ? "—" : quotaBar(row.quota_used, row.quota_total)}</span>`],
    ["最近检查", `<span data-acc-checked>${escapeHtml(formatTime(row.last_checked_at))}</span>`],
    ["容量", `<span data-acc-quota>${escapeHtml(quotaText(row))}</span>`],
    // Used/total answers "how full", not "how much room is left" — the number an
    // operator actually wants before a big transfer, and it is derivable.
    ["剩余", `<span data-acc-free>${escapeHtml(freeText(row))}</span>`],
    ["ID", `<span class="mono">#${row.id}</span>`],
  ])}</div>
<div class="banner danger" data-reauth${row.status === "auth_error" ? "" : " hidden"}>${icon("alert")}<div data-reauth-text>凭据已失效：检查会一直失败。用下方「扫码重新登录」或粘贴新的 Cookie 即可恢复，账号与订阅关系都保持不变。</div></div>
${qrSupported ? `<div class="dsec"><h3>扫码重新登录</h3>
<div class="qr-inline" data-qr-inline data-qr-csrf="${escapeHtml(csrf)}" data-qr-provider="${escapeHtml(row.provider)}" data-qr-account="${row.id}">
<p class="help">用手机上的网盘 App 扫码并确认：直接刷新这个账号的凭据，不会新增账号，也不会回显凭据。</p>
<button class="btn" type="button" data-qr-begin>${icon("scan")}生成二维码</button>
<div class="qr-frame" data-qr-body hidden><img alt="登录二维码" data-qr-img width="200" height="200"></div>
<p class="qr-status" data-qr-status aria-live="polite"></p>
</div></div>` : ""}
<div class="dsec" id="cookie-${row.id}"><h3>${row.status === "auth_error" ? "重新登录" : "更新 Cookie"}</h3>
<form class="stack" method="post" action="/accounts/${row.id}/cookie">
<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
<textarea class="inp" name="cookie" rows="4" placeholder="粘贴完整 Cookie" aria-label="更新 ${escapeHtml(row.name)} 的 Cookie" autocomplete="off" spellcheck="false" required></textarea>
${fieldError(cookieError)}
<div class="row"><button class="btn${row.status === "auth_error" ? " primary" : ""}" type="submit">${icon("lock")}${row.status === "auth_error" ? "重新登录（更新 Cookie）" : "验证并更新"}</button></div>
</form></div>
<div class="dsec"><h3>检查</h3>
<div class="row"><button class="btn sm" type="button" data-check-account="${row.id}" data-csrf="${escapeHtml(csrf)}">${icon("refresh")}立即检查</button><span class="muted sm" data-acc-result="acc-${row.id}"></span></div>
<p class="help">用已保存的 Cookie 调 adapter 的 account.check，刷新配额与状态；不会回显凭据。</p>
</div>
<div class="dsec"><h3>操作</h3><div class="row">
<form method="post" action="/accounts/${row.id}/disable"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><button class="btn" type="submit">${row.status === "disabled" ? `${icon("play")}启用` : `${icon("pause")}停用`}</button></form>
<a class="btn ghost" href="/accounts">返回列表</a>
</div></div>
</div>`);
}

// QR flows carry their own wording; every other operation is looked up in the
// shared feedback table so no page invents its own phrasing.
const DONE_MESSAGES = {
  login: "已扫码添加账号。",
  relogin: "已扫码重新登录，该账号的凭据已更新。",
};

function doneHtml(params) {
  const code = params?.get?.("done") ?? "";
  if (!code) return "";
  return DONE_MESSAGES[code] ? banner("ok", DONE_MESSAGES[code]) : feedbackBanner(params);
}

export function accountsPage({
  accounts, providers, csrf, values = {}, errors = {}, cookieErrors = {}, params = null,
}) {
  const providersById = new Map(providers.map((row) => [row.provider, row]));

  const rows = accounts.map((row) => `<tr class="click" data-open-drawer="acc-${row.id}" data-filter-row data-ctx-accounts="${row.id}">
<td><div class="nm"><b>${escapeHtml(row.name)}</b><span class="sub2">${providerPill(row.provider, providerName(providersById, row))}<span class="mono">#${row.id}</span></span></div></td>
<td>${statusOf(row)}</td>
<td>${quotaBar(row.quota_used, row.quota_total)}</td>
<td class="cellt num">${escapeHtml(formatShortTime(row.last_checked_at))}</td>
<td class="act">${moreButton(`menu-acc-${row.id}`)}</td>
</tr>`);

  const cards = accounts.map((row) => `<div class="mc click" data-open-drawer="acc-${row.id}" data-filter-row data-ctx-accounts="${row.id}">
<div class="b"><b>${escapeHtml(row.name)}</b><div class="meta">${providerPill(row.provider, providerName(providersById, row))}${statusOf(row)}<span>${escapeHtml(quotaText(row))}</span></div><div class="meta"><span>最近检查 ${escapeHtml(formatShortTime(row.last_checked_at))}</span></div></div>
${moreButton(`menu-acc-${row.id}`)}</div>`);

  const tableHtml = table({
    cols: [{ label: "账号" }, { label: "状态", width: 100 }, { label: "配额", width: 160 }, { label: "最近检查", width: 160 }, { label: "", width: 48, cls: "act" }],
    rows,
    empty: emptyState({
      message: "还没有账号",
      hint: "先在服务商页确认 adapter 已上线，再添加凭据。",
      icon: "user",
      action: `<a class="btn sm" href="/providers">查看服务商</a>`,
    }),
  });

  // Which providers offer scan login: the option carries it so the drawer can
  // decide the method after the operator picks a provider.
  const qrProviders = new Set(
    providers
      .filter((row) => Array.isArray(row.capabilities) && row.capabilities.includes("account.qr"))
      .map((row) => row.provider),
  );
  const providerOptions = options(providers, values.provider ?? "", qrProviders);
  // Only a provider that declares account.qr can log in by QR (Baidu today).
  const qrProvider = providers.find((row) => (row.capabilities ?? row.caps ?? []).includes?.("account.qr"))?.provider ?? "";
  const qrSupportedProviders = new Set(
    providers.filter((row) => (row.capabilities ?? row.caps ?? []).includes?.("account.qr")).map((row) => row.provider),
  );
  const qrSupported = Boolean(qrProvider);

  // The create form lives in a drawer, like the prototype. Every mutation on
  // this page already needs JavaScript (row menus, drawers), so this does not
  // remove a no-JS path that existed elsewhere.
  // Two ways in: paste the cookie, or scan with the phone. The QR mode is only
  // offered for a provider that declares account.qr (Baidu today).
  // Method tabs: offered once a provider is chosen, and only the methods that
  // provider supports (Baidu can do both, quark only cookies).
  const addTabs = `<div class="seg addmode" role="tablist" aria-label="登录方式" data-add-tabs hidden>
<button type="button" class="on" role="tab" aria-selected="true" data-add-mode="cookie">粘贴 Cookie</button>
<button type="button" role="tab" aria-selected="false" data-add-mode="qr" data-add-qr-tab hidden>扫码登录</button>
</div>
<p class="help" data-add-hint>先选择服务商，再决定用 Cookie 还是扫码。</p>`;
  const qrPanel = `<div class="dbody scroll" data-add-pane="qr" hidden>
<div class="qr-inline" data-qr-inline data-qr-csrf="${escapeHtml(csrf)}">
<p class="help">用手机上的网盘 App 扫码并在手机上确认，账号会自动添加；本页不会接触你的密码。</p>
<button class="btn primary" type="button" data-qr-begin>${icon("scan")}生成二维码</button>
<div class="qr-frame" data-qr-body hidden><img alt="登录二维码" data-qr-img width="200" height="200"></div>
<p class="qr-status" data-qr-status aria-live="polite"></p>
</div>
</div>`;

  const createDrawer = drawerTemplate("new-account", `${drawerHead({ title: "添加账号" })}<form class="dbody scroll" method="post" action="/accounts" data-add-form>
<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
<div class="stack">
<div class="fld">
<label for="account-provider">服务商</label>
<select class="sel" id="account-provider" name="provider" required data-add-provider>${providerOptions}</select>
${fieldError(errors.provider)}
</div>
${addTabs}
<div data-add-pane="cookie">
<div class="fld">
<label for="account-name">名称</label>
<input class="inp" id="account-name" name="name" value="${escapeHtml(values.name ?? "")}" autocomplete="off" spellcheck="false" placeholder="例如：主号 · 家庭" required>
${fieldError(errors.name)}
</div>
<div class="fld">
<label for="account-cookie">Cookie</label>
<textarea class="inp" id="account-cookie" name="cookie" rows="5" autocomplete="off" spellcheck="false" required></textarea>
<span class="help">从浏览器登录网盘后复制完整 Cookie；提交后只保存加密结果，原文不会回显。</span>
${fieldError(errors.cookie)}
</div>
<div class="row"><button class="btn primary" type="submit">添加账号</button><button class="btn ghost" type="button" data-act="dclose">取消</button></div>
</div>
${qrPanel}
</div>
</form>`);

  return page({
    bar: pageBar({
      title: "账号",
      count: accounts.length,
      ctx: true,
      actions: `<a class="btn primary sm" href="#new-account" data-drawer-open="new-account">${icon("plus")}添加账号</a>`,
    }),
    body: `${doneHtml(params)}<p class="lede">${escapeHtml(COOKIE_NOTICE)}</p>
<p class="help">每 ${ACCOUNT_CHECK_EVERY}自动检查一次配额与登录状态（也可在行菜单里立刻检查）；「最近检查」显示的就是这一步。</p>
<div data-filter-scope>
<div class="toolbar"><label class="search">${icon("search")}<input data-filter placeholder="搜索账号或服务商" aria-label="搜索账号"><kbd>/</kbd></label></div>
${tableHtml}
${cards.length ? `<div class="mcards">${cards.join("")}</div>` : ""}
</div>
${createDrawer}
${accounts.map((row) => accountDrawer(row, {
    providersById, csrf, cookieErrors, qrSupported: qrSupportedProviders.has(row.provider),
  })).join("")}
${accounts.map((row) => accountMenu(row, csrf)).join("")}`,
  });
}
