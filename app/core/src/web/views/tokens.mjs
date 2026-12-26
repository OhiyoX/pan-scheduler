import { escapeHtml } from "./escape.mjs";
import { feedbackBanner } from "../feedback.mjs";
import {
  accountFields, describeAccounts, describeToolPolicy, describeWindow, toolPolicyFields,
  windowFields,
} from "./grants.mjs";
import {
  banner, drawerHead, drawerKv, drawerTemplate, emptyState, fieldError, formatShortTime,
  formatTime, icon, menuForm, menuLink, menuTemplate, moreButton, page, pageBar, st, table, tag,
} from "./ui.mjs";
import { columnCorrupt } from "../../util/policy-shape.mjs";

const ROLES = [
  ["agent", "代理"],
  ["admin", "管理员"],
];

function roleLabel(role) {
  return ROLES.find(([value]) => value === role)?.[1] ?? role;
}

function statusOf(row) {
  return row.revoked_at ? st("已撤销", "danger") : st("有效", "ok");
}

// The repository hands the raw JSON columns to the view; a hand-edited row must
// render as a warning, never as a page error.
function parseJson(value, fallback) {
  if (value === null || value === undefined || value === "") return fallback;
  if (typeof value === "object") return value;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function capabilitiesOf(row) {
  return parseJson(row.capabilities_json, null);
}

function windowOf(row) {
  return parseJson(row.window_json, null);
}

function allowedOf(row) {
  if (row.allowed_accounts_json === null || row.allowed_accounts_json === undefined) return null;
  return parseJson(row.allowed_accounts_json, []);
}

function policyText(row) {
  return columnCorrupt(row.capabilities_json, "policy")
    ? "JSON 损坏（按全部禁止处理）"
    : describeToolPolicy(capabilitiesOf(row));
}

function windowText(row) {
  return columnCorrupt(row.window_json, "window")
    ? "JSON 损坏（按全部拒绝处理）"
    : describeWindow(windowOf(row));
}

function tokenMenu(row, csrf) {
  const items = [menuLink(`#tok-${row.id}`, "查看详情", "eye")];
  if (!row.revoked_at) {
    items.push("<hr>", menuForm({
      action: `/tokens/${row.id}/revoke`,
      csrf,
      label: "吊销令牌…",
      glyph: "ban",
      danger: true,
      confirm: row.label,
      confirmTitle: `吊销令牌「${row.label}」？`,
      confirmBody: "使用这个令牌的 MCP / API 客户端会立即失去访问权限。",
      confirmHint: "令牌标签",
    }));
  }
  return menuTemplate(`menu-tok-${row.id}`, items.join(""));
}

function grantsForm(row, csrf, accounts) {
  return `<div class="dsec"><form class="stack" method="post" action="/tokens/${row.id}/grants">
<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
${accountFields({
    accounts,
    allowedAccounts: allowedOf(row),
    note: "指定但不勾选 = 没有任何账号。存量令牌为「不限制」。",
  })}
${toolPolicyFields({
    policy: capabilitiesOf(row),
    idPrefix: `tok-${row.id}`,
    corrupt: columnCorrupt(row.capabilities_json, "policy"),
  })}
${windowFields({
    window: windowOf(row),
    idPrefix: `tok-${row.id}-win`,
    corrupt: columnCorrupt(row.window_json, "window"),
  })}
<div class="row"><button class="btn" type="submit">保存授权</button></div>
</form></div>`;
}

function tokenDrawer(row, csrf, accounts) {
  return drawerTemplate(`tok-${row.id}`, `${drawerHead({ title: row.label, statusHtml: statusOf(row) })}<div class="dbody scroll">
<div class="dsec">${drawerKv([
    ["标签", escapeHtml(row.label)],
    ["前缀", `<span class="mono">${escapeHtml(row.prefix)}…</span>`],
    ["角色", escapeHtml(roleLabel(row.role))],
    ["状态", statusOf(row)],
    ["可见账号", escapeHtml(describeAccounts(allowedOf(row), accounts))],
    ["工具权限", escapeHtml(policyText(row))],
    ["时间窗", escapeHtml(windowText(row))],
    ["创建", escapeHtml(formatTime(row.created_at))],
    ["最近使用", escapeHtml(formatTime(row.last_used_at))],
    ["ID", `<span class="mono">#${row.id}</span>`],
  ])}</div>
<div class="dsec"><p class="help">服务端只保存 SHA-256 哈希，明文无法找回。需要新令牌时创建一个，旧的按需吊销。</p></div>
${csrf ? grantsForm(row, csrf, accounts) : ""}
</div>`);
}

export function tokensPage({
  tokens, accounts = [], csrf, values = {}, errors = {}, minted = null, params = null,
}) {
  const feedback = params ? feedbackBanner(params) : "";
  const mintedBlock = minted
    ? `<div class="banner amber" role="status">${icon("alert")}<div><b>新令牌已创建。</b> 请立即复制保存；关闭页面后不会再次显示。
<code class="pre-token mt-3">${escapeHtml(minted)}</code></div></div>`
    : "";

  const rows = tokens.map((row) => `<tr class="click${row.revoked_at ? " dim" : ""}" data-open-drawer="tok-${row.id}" data-filter-row>
<td><div class="nm"><b>${escapeHtml(row.label)}</b><span class="sub2"><span class="mono">${escapeHtml(row.prefix)}…</span><span class="mono">#${row.id}</span></span></div></td>
<td><div class="tags">${tag(roleLabel(row.role))}</div></td>
<td>${statusOf(row)}</td>
<td>${escapeHtml(describeAccounts(allowedOf(row), accounts))}</td>
<td>${escapeHtml(policyText(row))}</td>
<td>${escapeHtml(windowText(row))}</td>
<td class="cellt num">${escapeHtml(formatShortTime(row.last_used_at))}</td>
<td class="act">${moreButton(`menu-tok-${row.id}`)}</td>
</tr>`);

  // 卡片要能替代表格：手机上没有列头，所以表格的每一列都得出现。
  const cards = tokens.map((row) => `<div class="mc click${row.revoked_at ? " dim" : ""}" data-open-drawer="tok-${row.id}" data-filter-row>
<div class="b"><b>${escapeHtml(row.label)}</b><div class="meta">${statusOf(row)}<span>${escapeHtml(roleLabel(row.role))}</span><span class="mono">${escapeHtml(row.prefix)}…</span><span class="mono">#${row.id}</span></div><div class="meta"><span>${escapeHtml(describeAccounts(allowedOf(row), accounts))}</span></div><div class="meta"><span>${escapeHtml(policyText(row))}</span></div><div class="meta"><span>${escapeHtml(windowText(row))}</span></div><div class="meta"><span>最近使用 ${escapeHtml(formatShortTime(row.last_used_at))}</span></div></div>
${moreButton(`menu-tok-${row.id}`)}</div>`);

  const tableHtml = table({
    cols: [
      { label: "令牌" }, { label: "角色", width: 80 }, { label: "状态", width: 90 },
      { label: "可见账号" }, { label: "策略", width: 170 }, { label: "时间窗" },
      { label: "最近使用", width: 130 },
      { label: "", width: 48, cls: "act" },
    ],
    rows,
    empty: emptyState({ message: "还没有 API 令牌", hint: "为代理或自动化任务创建令牌；明文只在创建成功时显示一次。", icon: "key" }),
  });

  const roleOptions = ROLES.map(([value, label]) =>
    `<option value="${value}"${(values.role ?? "agent") === value ? ' selected' : ""}>${label}</option>`).join("");

  const createDrawer = drawerTemplate("new-token", `${drawerHead({ title: "新建令牌" })}<form class="dbody scroll" method="post" action="/tokens">
<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
<div class="stack">
<div class="fld">
<label for="token-label">标签</label>
<input class="inp" id="token-label" name="label" value="${escapeHtml(values.label ?? "")}" autocomplete="off" spellcheck="false" placeholder="例如：MCP · Cursor" required>
${fieldError(errors.label)}
</div>
<div class="fld">
<label for="token-role">角色</label>
<select class="sel" id="token-role" name="role">${roleOptions}</select>
${fieldError(errors.role)}
</div>
${accountFields({
    accounts,
    allowedAccounts: values.allowedAccounts ?? null,
    note: "指定但不勾选 = 没有任何账号；留空为「不限制」，与存量令牌一致。",
  })}
${toolPolicyFields({ policy: values.toolPolicy ?? null, idPrefix: "new-token" })}
${windowFields({ window: values.window ?? null, idPrefix: "new-token-win" })}
${fieldError(errors.allowedAccounts)}${fieldError(errors.toolPolicy)}${fieldError(errors.window)}
<p class="help">明文只在创建成功后显示一次；服务端只保存 SHA-256 哈希。</p>
<div class="row"><button class="btn primary" type="submit">创建令牌</button><button class="btn ghost" type="button" data-act="dclose">取消</button></div>
</div>
</form>`);

  return page({
    bar: pageBar({
      title: "令牌",
      count: tokens.length,
      actions: `<a class="btn primary sm" href="#new-token" data-drawer-open="new-token">${icon("plus")}新建令牌</a>`,
    }),
    body: `<p class="lede">用于 MCP 与自动化调用的静态 Bearer。服务端只保存 SHA-256 哈希，无法找回明文。</p>
${feedback}${Object.values(errors).filter(Boolean).length ? banner("danger", Object.values(errors).filter(Boolean).join("；")) : ""}${mintedBlock}
<div data-filter-scope>
<div class="toolbar"><label class="search">${icon("search")}<input data-filter placeholder="搜索标签或前缀" aria-label="搜索令牌"><kbd>/</kbd></label></div>
${tableHtml}
${cards.length ? `<div class="mcards">${cards.join("")}</div>` : ""}
</div>
${createDrawer}
${tokens.map((row) => tokenDrawer(row, csrf, accounts)).join("")}
${tokens.map((row) => tokenMenu(row, csrf)).join("")}`,
  });
}
