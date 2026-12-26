import { escapeHtml } from "./escape.mjs";
import { feedbackBanner } from "../feedback.mjs";
import {
  banner, drawerHead, drawerKv, drawerTemplate, emptyState, fieldError, formatTime, icon,
  menuForm, menuLink, menuTemplate, moreButton, page, pageBar, st, table, tag,
} from "./ui.mjs";
import {
  describeToolPolicy, describeWindow, toolPolicyFields, windowFields,
} from "./grants.mjs";
import { columnCorrupt } from "../../util/policy-shape.mjs";

function policyText(client) {
  return client.toolPolicyCorrupt === true || columnCorrupt(client.tool_policy_json, "policy")
    ? "JSON 损坏（按全部禁止处理）"
    : describeToolPolicy(client.toolPolicy);
}

function windowText(client) {
  return client.windowCorrupt === true || columnCorrupt(client.window_json, "window")
    ? "JSON 损坏（按全部拒绝处理）"
    : describeWindow(client.window);
}

function tokenPolicyText(token) {
  return token.capabilitiesCorrupt
    ? "JSON 损坏（按全部禁止处理）"
    : describeToolPolicy(token.capabilities);
}

function tokenWindowText(token) {
  return token.windowCorrupt
    ? "JSON 损坏（按全部拒绝处理）"
    : describeWindow(token.window);
}

function clientStatus(client) {
  return client.revoked_at ? st("已删除", "off") : st("有效", "ok");
}

function clientType(client) {
  return client.token_endpoint_auth_method === "client_secret_post"
    ? tag("机密")
    : tag("公开");
}

function shortId(id) {
  return String(id ?? "").length > 16 ? `${String(id).slice(0, 16)}…` : String(id ?? "");
}

function clientMenu(client, csrf) {
  const items = [menuLink(`#oauth-client-${client.id}`, "查看与编辑", "eye")];
  if (!client.revoked_at) {
    items.push("<hr>", menuForm({
      action: `/oauth/${client.id}/revoke-tokens`,
      csrf,
      label: "撤销全部令牌…",
      glyph: "ban",
      danger: true,
      confirm: client.client_name,
      confirmTitle: `撤销「${client.client_name}」的全部令牌？`,
      confirmBody: "使用这些令牌的 MCP 客户端会立即失去访问权；应用本身保留。",
      confirmHint: "应用名称",
    }));
    items.push(menuForm({
      action: `/oauth/${client.id}/delete`,
      csrf,
      fields: `<input type="hidden" name="confirm_name" value="${escapeHtml(client.client_name)}">`,
      label: "删除应用…",
      glyph: "trash",
      danger: true,
      confirm: client.client_name,
      confirmTitle: `删除「${client.client_name}」？`,
      confirmBody: "应用会停用，它的全部令牌立即失效；审计记录保留。",
      confirmHint: "应用名称",
    }));
  }
  return menuTemplate(`menu-oauth-${client.id}`, items.join(""));
}

function clientDrawer(client, { tokens, csrf }) {
  const own = tokens.filter((token) => token.client_id === client.client_id);
  const tokenRows = own.map((token) => `<tr>
<td><a class="mono" href="#oauth-token-${token.id}" data-drawer-open="oauth-token-${token.id}">${escapeHtml(token.prefix)}…</a></td>
<td>${escapeHtml(token.kind === "refresh" ? "刷新" : "访问")}</td>
<td>${escapeHtml(token.username)}</td>
<td class="cellt num">${escapeHtml(formatTime(token.expires_at))}</td>
</tr>`).join("");
  return drawerTemplate(`oauth-client-${client.id}`, `${drawerHead({ title: client.client_name, statusHtml: clientStatus(client) })}<div class="dbody scroll">
<div class="dsec">${drawerKv([
    ["名称", escapeHtml(client.client_name)],
    ["client_id", `<span class="mono">${escapeHtml(client.client_id)}</span>`],
    ["类型", clientType(client)],
    ["redirect URI", (client.redirectUris ?? []).map((uri) => `<div class="mono">${escapeHtml(uri)}</div>`).join("") || "—"],
    ["创建", escapeHtml(formatTime(client.created_at))],
    ["最近使用", escapeHtml(formatTime(client.last_used_at))],
    ["有效令牌", `${own.length}`],
    ["工具上限", escapeHtml(policyText(client))],
    ["时间窗上限", escapeHtml(windowText(client))],
    ["ID", `<span class="mono">#${client.id}</span>`],
  ])}</div>
<div class="dsec"><h3>有效令牌</h3>${own.length ? `<div class="tw"><table class="tbl"><thead><tr><th>前缀</th><th>类型</th><th>用户</th><th>过期</th></tr></thead><tbody>${tokenRows}</tbody></table></div>` : `<p class="help">没有有效令牌。</p>`}
<p class="help">这里只显示前缀与过期时间；令牌明文只在客户端拿到时存在一次。</p></div>
<div class="dsec"><h3>工具与时间窗上限</h3>
${client.revoked_at ? `<p class="help">应用已删除，不能再修改。</p>` : `<form class="stack" method="post" action="/oauth/${client.id}/grants">
<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
${toolPolicyFields({ policy: client.toolPolicy, idPrefix: `client-${client.id}`, corrupt: client.toolPolicyCorrupt })}
${windowFields({ window: client.window, idPrefix: `client-${client.id}-win`, corrupt: client.windowCorrupt })}
<div class="row"><button class="btn primary" type="submit">保存上限</button></div>
</form>`}</div>
<div class="dsec"><h3>吊销与删除</h3><p class="help">撤销令牌只影响现有令牌；删除应用会同时停用应用并吊销全部令牌。用户与账号数据不受影响。</p>
<div class="row">
${client.revoked_at ? "" : `${menuForm({
    action: `/oauth/${client.id}/revoke-tokens`,
    csrf,
    label: "撤销全部令牌",
    glyph: "ban",
    danger: true,
    confirm: client.client_name,
    confirmTitle: `撤销「${client.client_name}」的全部令牌？`,
    confirmBody: "使用这些令牌的 MCP 客户端会立即失去访问权。",
    confirmHint: "应用名称",
  })}
${menuForm({
    action: `/oauth/${client.id}/delete`,
    csrf,
    fields: `<input type="hidden" name="confirm_name" value="${escapeHtml(client.client_name)}">`,
    label: "删除应用…",
    glyph: "trash",
    danger: true,
    confirm: client.client_name,
    confirmTitle: `删除「${client.client_name}」？`,
    confirmBody: "应用会停用，它的全部令牌立即失效。",
    confirmHint: "应用名称",
  })}`}
</div></div>
</div>`);
}

function tokenDrawer(token, csrf) {
  return drawerTemplate(`oauth-token-${token.id}`, `${drawerHead({
    title: `${token.prefix}…`, statusHtml: token.revoked_at ? st("已撤销", "danger") : st("有效", "ok"),
  })}<div class="dbody scroll">
<div class="dsec">${drawerKv([
    ["前缀", `<span class="mono">${escapeHtml(token.prefix)}…</span>`],
    ["类型", escapeHtml(token.kind === "refresh" ? "刷新令牌" : "访问令牌")],
    ["客户端", escapeHtml(token.client_name ?? token.client_id)],
    ["用户", escapeHtml(token.username)],
    ["scope", (token.scopes ?? []).map((scope) => tag(scope)).join(" ") || "—"],
    ["工具权限", escapeHtml(tokenPolicyText(token))],
    ["时间窗", escapeHtml(tokenWindowText(token))],
    ["过期", escapeHtml(formatTime(token.expires_at))],
    ["最近使用", escapeHtml(formatTime(token.last_used_at))],
    ["ID", `<span class="mono">#${token.id}</span>`],
  ])}</div>
${token.revoked_at ? `<div class="dsec"><p class="help">令牌已撤销，不能再修改或使用。</p></div>` : `<div class="dsec"><h3>收窄该令牌</h3>
<p class="help">只能让权限更小。用户、客户端与 scope 仍各自有一层上限，四层取交集。</p>
<form class="stack" method="post" action="/oauth/tokens/${token.id}/grants">
<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
${toolPolicyFields({ policy: token.capabilities, idPrefix: `token-${token.id}`, corrupt: token.capabilitiesCorrupt })}
${windowFields({ window: token.window, idPrefix: `token-${token.id}-win`, corrupt: token.windowCorrupt })}
<div class="row"><button class="btn" type="submit">保存令牌权限</button></div>
</form></div>`}
</div>`);
}

function createdBlock(created) {
  if (!created) return "";
  return `<div class="banner amber" role="status">${icon("alert")}<div><b>应用已创建。</b> client_id 与 client_secret 只在这里显示一次，请立即复制保存；关闭页面后无法找回。
<div class="kv mt-3">
<div class="k">client_id</div><div class="mono">${escapeHtml(created.clientId)}</div>
${created.clientSecret ? `<div class="k">client_secret</div><div class="mono">${escapeHtml(created.clientSecret)}</div>` : ""}
</div></div></div>`;
}

export function oauthAdminPage({
  clients = [], tokens = [], csrf = "", values = {}, errors = {}, created = null, params = null,
}) {
  const clientRows = clients.map((client) => `<tr class="click${client.revoked_at ? " dim" : ""}" data-open-drawer="oauth-client-${client.id}" data-filter-row>
<td><div class="nm"><b>${escapeHtml(client.client_name)}</b><span class="sub2"><span class="mono">${escapeHtml(shortId(client.client_id))}</span><span class="mono">#${client.id}</span></span></div></td>
<td>${clientType(client)}</td>
<td>${clientStatus(client)}</td>
<td class="num">${(client.redirectUris ?? []).length}</td>
<td class="cellt num">${escapeHtml(formatTime(client.last_used_at))}</td>
<td class="act">${moreButton(`menu-oauth-${client.id}`)}</td>
</tr>`);

  const clientCards = clients.map((client) => `<div class="mc click${client.revoked_at ? " dim" : ""}" data-open-drawer="oauth-client-${client.id}" data-filter-row>
<div class="b"><b>${escapeHtml(client.client_name)}</b><div class="meta">${clientType(client)}${clientStatus(client)}<span class="mono">${escapeHtml(shortId(client.client_id))}</span></div><div class="meta"><span>最近使用 ${escapeHtml(formatTime(client.last_used_at))}</span><span>${(client.redirectUris ?? []).length} 个回调</span></div></div>
${moreButton(`menu-oauth-${client.id}`)}</div>`);

  const clientTable = table({
    cols: [
      { label: "应用" }, { label: "类型", width: 90 }, { label: "状态", width: 90 },
      { label: "回调", width: 70 }, { label: "最近使用", width: 150 },
      { label: "", width: 48, cls: "act" },
    ],
    rows: clientRows,
    empty: emptyState({
      message: "还没有 OAuth 应用",
      hint: "MCP 客户端可以自动注册，也可以在右上角手工新建。",
      icon: "globe",
    }),
  });

  const tokenRows = tokens.map((token) => `<tr class="click" data-open-drawer="oauth-token-${token.id}" data-filter-row>
<td><span class="mono">${escapeHtml(token.prefix)}…</span></td>
<td>${token.kind === "refresh" ? "刷新" : "访问"}</td>
<td>${escapeHtml(token.client_name ?? token.client_id)}</td>
<td>${escapeHtml(token.username)}</td>
<td>${escapeHtml(formatTime(token.expires_at))}</td>
<td class="act">${moreButton(`menu-tok-${token.id}`, "查看令牌")}</td>
</tr>`);

  const tokenCards = tokens.map((token) => `<div class="mc click" data-open-drawer="oauth-token-${token.id}" data-filter-row>
<div class="b"><b class="mono">${escapeHtml(token.prefix)}…</b><div class="meta">${token.kind === "refresh" ? "刷新" : "访问"}<span>${escapeHtml(token.client_name ?? token.client_id)}</span><span>${escapeHtml(token.username)}</span></div><div class="meta"><span>过期 ${escapeHtml(formatTime(token.expires_at))}</span></div></div>
${moreButton(`menu-tok-${token.id}`, "查看令牌")}</div>`);

  const tokenTable = table({
    cols: [
      { label: "令牌" }, { label: "类型", width: 80 }, { label: "应用", width: 180 },
      { label: "用户", width: 130 }, { label: "过期", width: 150 },
      { label: "", width: 48, cls: "act" },
    ],
    rows: tokenRows,
    empty: emptyState({ message: "没有有效令牌", hint: "客户端完成登录与同意后，令牌会出现在这里。", icon: "key" }),
  });

  const createDrawer = drawerTemplate("new-client", `${drawerHead({ title: "手工新建 OAuth 应用" })}<form class="dbody scroll" method="post" action="/oauth">
<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
<div class="stack">
<div class="fld"><label for="client-name">应用名称</label>
<input class="inp" id="client-name" name="client_name" value="${escapeHtml(values.clientName ?? "")}" autocomplete="off" required maxlength="80">
${fieldError(errors.clientName)}</div>
<div class="fld"><label for="client-redirects">redirect URI（每行一个，最多 5 个）</label>
<textarea class="inp mono" id="client-redirects" name="redirect_uris" rows="3" spellcheck="false" placeholder="https://chatgpt.com/connector/oauth/abc" required>${escapeHtml(values.redirectUris ?? "")}</textarea>
${fieldError(errors.redirectUris)}<span class="help">精确匹配；只接受 https，localhost/127.0.0.1 可用 http。</span></div>
<div class="fld"><label for="client-auth">类型</label>
<select class="sel" id="client-auth" name="auth_method">
<option value="none"${(values.authMethod ?? "none") === "none" ? " selected" : ""}>公开客户端（无 secret，PKCE）</option>
<option value="client_secret_post"${values.authMethod === "client_secret_post" ? " selected" : ""}>机密客户端（client_secret_post）</option>
</select>
${fieldError(errors.authMethod)}</div>
${toolPolicyFields({ policy: values.toolPolicy ?? null, idPrefix: "new-client" })}
${windowFields({ window: values.window ?? null, idPrefix: "new-client-win" })}
${errors.form ? `<p class="field-error" role="alert">${escapeHtml(errors.form)}</p>` : ""}
<div class="row"><button class="btn primary" type="submit">创建应用</button><button class="btn ghost" type="button" data-act="dclose">取消</button></div>
</div>
</form>`);

  return page({
    bar: pageBar({
      title: "OAuth",
      count: clients.length,
      actions: `<a class="btn primary sm" href="#new-client" data-drawer-open="new-client">${icon("plus")}新建应用</a>`,
    }),
    body: `<p class="lede">MCP 客户端在这里注册，或由客户端自动注册；之后用「登录 + 同意」获取访问权。静态 Bearer 仍在「令牌」页。</p>
<p class="help">令牌明文、授权码与 client_secret 都只存 SHA-256；页面上的前缀只用于识别。</p>
${feedbackBanner(params)}${Object.values(errors).filter(Boolean).length ? banner("danger", Object.values(errors).filter(Boolean).join("；")) : ""}${createdBlock(created)}
<section class="panel"><h2>应用</h2>${clientTable}${clientCards.length ? `<div class="mcards">${clientCards.join("")}</div>` : ""}</section>
<section class="panel"><h2>有效令牌</h2>${tokenTable}${tokenCards.length ? `<div class="mcards">${tokenCards.join("")}</div>` : ""}</section>
${createDrawer}
${clients.map((client) => clientDrawer(client, { tokens, csrf })).join("")}
${clients.map((client) => clientMenu(client, csrf)).join("")}
${tokens.map((token) => tokenDrawer(token, csrf)).join("")}
${tokens.map((token) => menuTemplate(`menu-tok-${token.id}`, menuLink(`#oauth-token-${token.id}`, "查看令牌", "eye"))).join("")}`,
  });
}
