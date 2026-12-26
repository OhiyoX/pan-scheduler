// The consent screen (design §6.4 step 4) and the errors that happen before a
// redirect can be trusted. Plain SSR, same shell as login: no navigation, so the
// page has exactly one decision to make.

import { layout, escapeHtml } from "./layout.mjs";

const SCOPE_LABELS = {
  "mcp.read": "只读：查看账号、订阅、下载、运行记录与文件",
  "mcp.write": "写入：创建订阅、转存、上传、删除等",
};

function redirectHost(uri) {
  try {
    return new URL(uri).host;
  } catch {
    return uri;
  }
}

function scopeLabel(scope) {
  return SCOPE_LABELS[scope] ?? scope;
}

function accountList(accounts) {
  // null means "not isolated": every account. An empty array is a real state
  // (a user nobody has assigned a drive to yet) and must not read as "all".
  if (accounts === null) return '<p class="page-note">该账号可见全部网盘账号。</p>';
  if (accounts.length === 0) return '<p class="page-note">该账号还没有分配任何网盘账号。</p>';
  const items = accounts
    .map((account) => `<li>${escapeHtml(account.provider)} · ${escapeHtml(account.name)}</li>`)
    .join("");
  return `<ul class="page-note">${items}</ul>`;
}

export function authorizationErrorPage({ title = "授权失败", message, detail = "" } = {}) {
  const note = detail ? `<p class="page-note">${escapeHtml(detail)}</p>` : "";
  return layout({
    title,
    body: `<div class="page-head">
<h1>${escapeHtml(title)}</h1>
</div>
<div class="panel panel-narrow">
<div class="banner danger" role="alert"><svg class="i" aria-hidden="true"><use href="#i-alert"/></svg><div>${escapeHtml(message)}</div></div>
${note}
<p><a href="/">返回概览</a></p>
</div>`,
  });
}

export function consentPage({
  clientName,
  redirectUri,
  resource,
  username,
  scopes = [],
  grantedScopes = [],
  accounts = null,
  csrf = "",
  requestToken = "",
}) {
  // Server-side state lives in this one signed field. The POST uses only what
  // is inside it; request parameters are never echoed as hidden inputs.
  const hidden = `<input type="hidden" name="request" value="${escapeHtml(requestToken)}">`;

  const boxes = scopes.map((scope) => {
    const checked = grantedScopes.includes(scope) ? " checked" : "";
    return `<label class="chk"><input type="checkbox" name="scope" value="${escapeHtml(scope)}"${checked}><span>${escapeHtml(scopeLabel(scope))}<br><span class="help">${escapeHtml(scope)}</span></span></label>`;
  }).join("\n");

  const noScopes = scopes.length === 0
    ? '<div class="banner danger" role="alert"><div>该账号没有可授予的权限，无法允许。</div></div>'
    : "";

  return layout({
    title: "授权",
    body: `<div class="page-head">
<h1>授权访问</h1>
<p class="page-note">应用 <strong>${escapeHtml(clientName)}</strong> 请求访问你的网盘调度器账号。</p>
</div>
<div class="panel panel-narrow">
<p>授权账号：<strong>${escapeHtml(username)}</strong></p>
<p>回调主机：<code>${escapeHtml(redirectHost(redirectUri))}</code></p>
<p class="page-note">完整回调地址：<code>${escapeHtml(redirectUri)}</code></p>
<p>资源：<code>${escapeHtml(resource)}</code></p>
<form method="post" action="/authorize">
${hidden}
<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
<fieldset>
<legend>允许的权限</legend>
${boxes}
</fieldset>
<div class="fld">
<span class="lbl">该账号可见的网盘账号</span>
${accountList(accounts)}
</div>
${noScopes}
<div class="row">
<button class="btn primary" type="submit" name="decision" value="allow"${scopes.length === 0 ? " disabled" : ""}>允许</button>
<button class="btn" type="submit" name="decision" value="deny">拒绝</button>
</div>
</form>
</div>`,
  });
}
