import { escapeHtml } from "./escape.mjs";
import { layout } from "./layout.mjs";
import { formatTime, icon, pageBar, st, tag } from "./ui.mjs";

const SCOPE_LABELS = {
  "mcp.read": "只读",
  "mcp.write": "写入",
};

function scopeText(scopes) {
  if (!Array.isArray(scopes) || scopes.length === 0) return "无";
  return scopes.map((scope) => `${scope}（${SCOPE_LABELS[scope] ?? scope}）`).join("、");
}

function accountText(user, accounts) {
  if (user.isAdmin) return "全部网盘账号（管理员）";
  if (user.allowedAccounts === null) return "全部网盘账号";
  if (!accounts.length) return "还没有分配网盘账号";
  return accounts
    .map((account) => `${account.provider} · ${account.name}`)
    .join("、");
}

function alertBlock(error, notice) {
  if (error) {
    return `<div class="banner danger" role="alert">${icon("alert")}<div>${escapeHtml(error)}</div></div>`;
  }
  if (notice) {
    return `<div class="banner acc" role="status">${icon("checkc")}<div>${escapeHtml(notice)}</div></div>`;
  }
  return "";
}

function grantRows(grants, csrf) {
  if (!grants.length) {
    return `<div class="empty"><div class="ic">${icon("globe")}</div><b>还没有授权应用</b><span>MCP 客户端在同意页获得访问权后会出现在这里。</span></div>`;
  }
  return `<div class="tw"><table class="tbl">
<thead><tr><th>应用</th><th>权限</th><th>最近使用</th><th class="act"></th></tr></thead>
<tbody>${grants.map((grant) => {
    const scopes = Array.isArray(grant.scopes) ? grant.scopes : [];
    return `<tr>
<td><b>${escapeHtml(grant.clientName)}</b><div class="help"><span class="mono">${escapeHtml(grant.clientId)}</span></div></td>
<td>${scopes.map((scope) => tag(scope)).join(" ")}</td>
<td>${escapeHtml(formatTime(grant.lastUsedAt ?? grant.createdAt))}</td>
<td class="act"><form method="post" action="/account/grants/revoke">
<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
<input type="hidden" name="family" value="${escapeHtml(grant.familyId)}">
<button class="btn danger-o sm" type="submit">撤销</button>
</form></td>
</tr>`;
  }).join("")}</tbody>
</table></div>`;
}

function sessionRows(sessions) {
  if (!sessions.length) {
    return `<div class="empty"><div class="ic">${icon("lock")}</div><b>没有有效会话</b></div>`;
  }
  return `<div class="tw"><table class="tbl">
<thead><tr><th>设备</th><th>最近活动</th><th>过期</th><th>状态</th></tr></thead>
<tbody>${sessions.map((row) => `<tr>
<td>${escapeHtml(row.userAgent || "未知设备")}${row.current ? ` ${tag("当前")}` : ""}</td>
<td>${escapeHtml(formatTime(row.lastSeenAt))}</td>
<td>${escapeHtml(formatTime(row.expiresAt))}</td>
<td>${row.current ? st("使用中", "ok") : st("有效", "ok")}</td>
</tr>`).join("")}</tbody>
</table></div>`;
}

export function accountPage({
  user, sessions = [], grants = [], accounts = [], csrf = "", error = "", notice = "",
}) {
  const body = `${pageBar({ title: "我的账户" })}
<div class="content scroll"><div class="page narrow">
<p class="lede">管理自己的密码、授权应用与登录会话。</p>
${alertBlock(error, notice)}
<section class="panel">
<h2>账号</h2>
<div class="kv">
<div class="k">用户名</div><div>${escapeHtml(user.username)}</div>
<div class="k">显示名</div><div>${escapeHtml(user.displayName)}</div>
<div class="k">角色</div><div>${user.isAdmin ? "管理员" : "普通用户"}</div>
<div class="k">scope 上限</div><div>${escapeHtml(scopeText(user.scopes))}</div>
<div class="k">可见账号</div><div>${escapeHtml(accountText(user, accounts))}</div>
</div>
</section>
<section class="panel">
<h2>OAuth 授权</h2>
<p class="help">这些应用可以代表你访问 MCP。撤销后，它们现有的令牌立即失效。</p>
${grantRows(grants, csrf)}
</section>
<section class="panel">
<h2>登录会话</h2>
<p class="help">只显示你自己的会话。吊销其他会话不会影响当前这一台设备。</p>
${sessionRows(sessions)}
${sessions.length > 1 ? `<form class="row" method="post" action="/account/sessions/revoke">
<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
<button class="btn danger-o" type="submit">吊销其他会话</button>
</form>` : ""}
</section>
<section class="panel">
<h2>修改密码</h2>
<form class="stack" method="post" action="/account/password">
<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
<div class="fld">
<label for="pw-current">当前密码</label>
<input class="inp" id="pw-current" name="current" type="password" autocomplete="current-password" required>
</div>
<div class="fld">
<label for="pw-new">新密码</label>
<input class="inp" id="pw-new" name="new_password" type="password" autocomplete="new-password" minlength="12" required>
<span class="help">至少 12 个字符。修改后其他设备的会话会被吊销。</span>
</div>
${user.isAdmin ? `<div class="fld">
<label for="pw-code">TOTP 验证码</label>
<input class="inp" id="pw-code" name="code" type="text" inputmode="numeric" autocomplete="one-time-code">
<span class="help">管理员启用 TOTP 后必须填写；未启用可留空。</span>
</div>` : ""}
<div class="row"><button class="btn primary" type="submit">更新密码</button></div>
</form>
</section>
<section class="panel">
<h2>退出</h2>
<form method="post" action="/logout">
<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
<button class="btn" type="submit">${icon("out")}退出登录</button>
</form>
</section>
</div></div>`;

  return layout({
    title: "我的账户",
    csrf,
    current: "/account",
    minimalNav: !user.isAdmin,
    body,
  });
}
