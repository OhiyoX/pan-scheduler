import { escapeHtml } from "./escape.mjs";
import { feedbackBanner } from "../feedback.mjs";
import {
  banner, drawerHead, drawerKv, drawerTemplate, emptyState, fieldError, formError,
  formatShortTime, formatTime, icon, menuForm, menuLink, menuTemplate, moreButton, page,
  pageBar, st, table, tag,
} from "./ui.mjs";
import {
  describeAccounts, describeToolPolicy, describeWindow, grantsFields,
} from "./grants.mjs";
import { columnCorrupt } from "../../util/policy-shape.mjs";

function statusOf(user) {
  return Number(user.enabled) ? st("启用", "ok") : st("已停用", "off");
}

function policyText(user) {
  return user.toolPolicyCorrupt === true || columnCorrupt(user.tool_policy_json, "policy")
    ? "JSON 损坏（按全部禁止处理）"
    : describeToolPolicy(user.toolPolicy);
}

function windowText(user) {
  return user.windowCorrupt === true || columnCorrupt(user.window_json, "window")
    ? "JSON 损坏（按全部拒绝处理）"
    : describeWindow(user.window);
}

function scopeTags(scopes) {
  const list = Array.isArray(scopes) ? scopes : [];
  if (!list.length) return st("无 scope", "danger");
  return list.map((scope) => tag(scope)).join(" ");
}

function userMenu(user, csrf) {
  return menuTemplate(`menu-user-${user.id}`, [
    menuLink(`#user-${user.id}`, "查看与编辑", "edit"),
    "<hr>",
    menuForm({
      action: `/users/${user.id}/toggle`,
      csrf,
      label: Number(user.enabled) ? "停用账号…" : "启用账号",
      glyph: Number(user.enabled) ? "pause" : "play",
      danger: Number(user.enabled),
      confirm: Number(user.enabled) ? user.username : "",
      confirmTitle: `停用「${user.username}」？`,
      confirmBody: "现有网页会话与 OAuth 令牌会立即失效；账号本身与数据保持不变。",
      confirmHint: "用户名",
    }),
    menuForm({
      action: `/users/${user.id}/delete`,
      csrf,
      fields: `<input type="hidden" name="confirm_name" value="${escapeHtml(user.username)}">`,
      label: "删除账号…",
      glyph: "trash",
      danger: true,
      confirm: user.username,
      confirmTitle: `删除「${user.username}」？`,
      confirmBody: "会删除登录账号，并吊销它的全部会话与 OAuth 令牌。网盘账号本身不会被删除。",
      confirmHint: "用户名",
    }),
  ].join(""));
}

function userForm({
  user = null, accounts, csrf, values = {}, errors = {}, prefix,
}) {
  const action = user ? `/users/${user.id}` : "/users";
  const allowed = user ? user.allowedAccounts : (values.allowedAccounts ?? []);
  const policy = user ? user.toolPolicy : (values.toolPolicy ?? null);
  const window = user ? user.window : (values.window ?? null);
  const scopes = user ? user.scopes : (values.scopes ?? ["mcp.read"]);
  const policyCorrupt = user ? user.toolPolicyCorrupt === true : false;
  const windowCorrupt = user ? user.windowCorrupt === true : false;
  return `<form class="stack" method="post" action="${action}">
<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
${user ? "" : `<div class="fld"><label for="${prefix}-username">用户名</label>
<input class="inp" id="${prefix}-username" name="username" value="${escapeHtml(values.username ?? "")}" autocomplete="off" spellcheck="false" placeholder="lowercase 3–32: a-z 0-9 . _ -" required>
${fieldError(errors.username)}<span class="help">3–32 个字符，只允许小写字母、数字、点、下划线与短横线；admin 保留。</span></div>`}
<div class="fld"><label for="${prefix}-display">显示名</label>
<input class="inp" id="${prefix}-display" name="display_name" value="${escapeHtml(values.displayName ?? user?.display_name ?? "")}" autocomplete="off" placeholder="例如：Alice" required>
${fieldError(errors.displayName)}</div>
${user ? "" : `<div class="fld"><label for="${prefix}-password">初始密码</label>
<input class="inp" id="${prefix}-password" name="password" type="password" autocomplete="new-password" minlength="12" required>
${fieldError(errors.password)}<span class="help">至少 12 个字符；页面不会回显密码。</span></div>`}
${grantsFields({
    accounts,
    allowedAccounts: allowed,
    policy,
    window,
    scopes,
    idPrefix: prefix,
    note: "指定但不勾选 = 没有任何网盘账号。",
    policyCorrupt,
    windowCorrupt,
  })}
${formError(errors.form)}
<div class="row"><button class="btn primary" type="submit">${user ? "保存" : "创建用户"}</button>${user ? "" : `<button class="btn ghost" type="button" data-act="dclose">取消</button>`}</div>
</form>`;
}

function userDrawer(user, { accounts, csrf }) {
  const active = Number(user.enabled) ? "启用" : "已停用";
  return drawerTemplate(`user-${user.id}`, `${drawerHead({ title: user.username, statusHtml: statusOf(user) })}<div class="dbody scroll">
<div class="dsec">${drawerKv([
    ["用户名", `<span class="mono">${escapeHtml(user.username)}</span>`],
    ["显示名", escapeHtml(user.display_name)],
    ["状态", statusOf(user)],
    ["scope 上限", scopeTags(user.scopes)],
    ["可见账号", escapeHtml(describeAccounts(user.allowedAccounts, accounts))],
    ["工具权限", escapeHtml(policyText(user))],
    ["时间窗", escapeHtml(windowText(user))],
    ["版本", `<span class="mono">rev ${Number(user.revision)}</span>`],
    ["创建", escapeHtml(formatTime(user.created_at))],
    ["ID", `<span class="mono">#${user.id}</span>`],
  ])}</div>
<div class="dsec"><h3>编辑</h3>${userForm({ user, accounts, csrf, prefix: `user-${user.id}` })}</div>
<div class="dsec"><h3>重置密码</h3>
<form class="stack" method="post" action="/users/${user.id}/password">
<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
<div class="fld"><label for="user-${user.id}-reset">新密码</label>
<input class="inp" id="user-${user.id}-reset" name="password" type="password" autocomplete="new-password" minlength="12" required>
<span class="help">至少 12 个字符。重置后该用户的会话与 OAuth 令牌立即失效。</span></div>
<div class="row"><button class="btn" type="submit">${icon("key")}重置密码</button></div>
</form></div>
<div class="dsec"><h3>状态与删除</h3><p class="help">停用会立刻吊销会话与令牌；删除只删登录账号，不删网盘账号。</p>
<div class="row">
${menuForm({
    action: `/users/${user.id}/toggle`,
    csrf,
    label: Number(user.enabled) ? "停用账号" : "启用账号",
    glyph: Number(user.enabled) ? "pause" : "play",
    danger: Number(user.enabled),
    confirm: Number(user.enabled) ? user.username : "",
    confirmTitle: `停用「${user.username}」？`,
    confirmBody: "现有网页会话与 OAuth 令牌会立即失效。",
    confirmHint: "用户名",
  })}
${menuForm({
    action: `/users/${user.id}/delete`,
    csrf,
    fields: `<input type="hidden" name="confirm_name" value="${escapeHtml(user.username)}">`,
    label: "删除账号…",
    glyph: "trash",
    danger: true,
    confirm: user.username,
    confirmTitle: `删除「${user.username}」？`,
    confirmBody: "会删除登录账号并吊销全部会话与 OAuth 令牌。网盘账号本身不会被删除。",
    confirmHint: "用户名",
  })}
</div></div>
<p class="help">pan-scheduler 没有按用户划分的数据分区：可见性只由网盘账号决定。</p>
</div>`);
}

export function usersPage({
  users = [], accounts = [], csrf = "", values = {}, errors = {}, counts = new Map(), params = null,
}) {
  const rows = users.map((user) => `<tr class="click${Number(user.enabled) ? "" : " dim"}" data-open-drawer="user-${user.id}" data-filter-row>
<td><div class="nm"><b>${escapeHtml(user.username)}</b><span class="sub2">${escapeHtml(user.display_name)}<span class="mono">#${user.id}</span></span></div></td>
<td>${scopeTags(user.scopes)}</td>
<td>${statusOf(user)}</td>
<td class="num">${escapeHtml(String(counts.get(Number(user.id)) ?? 0))}</td>
<td class="cellt num">${escapeHtml(formatShortTime(user.created_at))}</td>
<td class="act">${moreButton(`menu-user-${user.id}`)}</td>
</tr>`);

  const cards = users.map((user) => `<div class="mc click${Number(user.enabled) ? "" : " dim"}" data-open-drawer="user-${user.id}" data-filter-row>
<div class="b"><b>${escapeHtml(user.username)}</b><div class="meta">${statusOf(user)}<span>${escapeHtml(user.display_name)}</span><span>令牌 ${escapeHtml(String(counts.get(Number(user.id)) ?? 0))}</span></div><div class="meta">${scopeTags(user.scopes)}</div><div class="meta"><span>${escapeHtml(describeAccounts(user.allowedAccounts, accounts))}</span><span>${escapeHtml(windowText(user))}</span></div></div>
${moreButton(`menu-user-${user.id}`)}</div>`);

  const tableHtml = table({
    cols: [
      { label: "用户" }, { label: "scope 上限", width: 190 }, { label: "状态", width: 90 },
      { label: "有效令牌", width: 100 }, { label: "创建", width: 140 },
      { label: "", width: 48, cls: "act" },
    ],
    rows,
    empty: emptyState({
      message: "还没有普通用户",
      hint: "MCP 客户端以用户身份登录；管理员仍使用自己的密码。",
      icon: "user",
    }),
  });

  const createDrawer = drawerTemplate("new-user", `${drawerHead({ title: "新建用户" })}<div class="dbody scroll">
<p class="help">用户登录后只能进入「我的账户」；MCP 授权、scope、可见账号与工具权限都在这里设定。</p>
${userForm({ accounts, csrf, values, errors, prefix: "new-user" })}
</div>`);

  return page({
    bar: pageBar({
      title: "用户",
      count: users.length,
      actions: `<a class="btn primary sm" href="#new-user" data-drawer-open="new-user">${icon("plus")}新建用户</a>`,
    }),
    body: `<p class="lede">管理可以登录本服务的普通用户。MCP 客户端通过「登录 + 同意」代表这些用户访问。</p>
${feedbackBanner(params)}${Object.values(errors).filter(Boolean).length ? banner("danger", Object.values(errors).filter(Boolean).join("；")) : ""}
<div data-filter-scope>
<div class="toolbar"><label class="search">${icon("search")}<input data-filter placeholder="搜索用户名或显示名" aria-label="搜索用户"><kbd>/</kbd></label></div>
${tableHtml}
${cards.length ? `<div class="mcards">${cards.join("")}</div>` : ""}
</div>
${createDrawer}
${users.map((user) => userDrawer(user, { accounts, csrf })).join("")}
${users.map((user) => userMenu(user, csrf)).join("")}`,
  });
}
