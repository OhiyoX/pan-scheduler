import { escapeHtml } from "./escape.mjs";
import { feedbackBanner } from "../feedback.mjs";
import {
  banner, emptyState, fieldError, formatTime, icon, page, pageBar, st, table,
} from "./ui.mjs";

function providerName(row, providers) {
  return providers.find((p) => p.provider === row.provider)?.displayName ?? row.provider;
}

function accountLabel(row, providers) {
  if (row.scope === "all") return "全部网盘";
  return `${providerName(row, providers)} · ${row.account_name ?? `#${row.account_id}`}`;
}

function credentialCard(row, { csrf, baseUrl, providers }) {
  const endpoint = `${baseUrl}/dav/${encodeURIComponent(row.username)}/`;
  return `<div class="mc dav-card">
<div class="b"><b>${escapeHtml(row.username)}</b>
<div class="meta"><span>${escapeHtml(accountLabel(row, providers))}</span>${row.read_only ? st("只读", "off") : st("读写", "ok")}</div>
<div class="sub2 path ell">${escapeHtml(endpoint)}</div>
<div class="sub2 mono">根：${escapeHtml(row.root_path)}</div>
</div>
<div class="row">
<button class="btn sm" type="button" data-dav-password="${row.id}">查看密码</button>
<form method="post" action="/webdav/credentials/${row.id}/rotate"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><button class="btn sm" type="submit">轮换密码</button></form>
<form method="post" action="/webdav/credentials/${row.id}/revoke"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><button class="btn sm danger-o" type="submit">吊销</button></form>
</div>
</div>`;
}

export function webdavPage({
  rows = [], accounts = [], providers = [], csrf = "", baseUrl = "", created = null,
  errors = {}, values = {}, done = "",
}) {
  const chosenAccount = String(values.accountId ?? "");
  // The first option is "all", but a fresh form must still start on a real
  // account, as it did before this option existed. Otherwise the browser picks
  // the first option and one untouched submit creates an all-accounts door.
  const allSelected = chosenAccount === "all";
  const selectedIsReal = accounts.some((row) => String(row.id) === chosenAccount);
  const defaultAccount = selectedIsReal ? chosenAccount : String(accounts[0]?.id ?? "");
  const accountOptions = `<option value="" disabled${!chosenAccount && accounts.length === 0 ? " selected" : ""}>请选择网盘账号</option>`
    + `<option value="all" data-scope="all"${allSelected ? " selected" : ""}>所有网盘（全部账号）</option>`
    + accounts.map((row) =>
      `<option value="${row.id}" data-provider="${escapeHtml(row.provider)}"${String(row.id) === defaultAccount ? " selected" : ""}>${escapeHtml(providerName(row, providers))} · ${escapeHtml(row.name)}</option>`).join("");
  const endpoint = created ? `${baseUrl}/dav/${encodeURIComponent(created.username)}/` : "";
  const tableRows = rows.map((row) => `<tr>
<td><div class="nm"><b>${escapeHtml(row.username)}</b><span class="sub2 path">${escapeHtml(`${baseUrl}/dav/${encodeURIComponent(row.username)}/`)}</span></div></td>
<td>${escapeHtml(accountLabel(row, providers))}</td>
<td><span class="path">${escapeHtml(row.root_path)}</span></td>
<td>${row.read_only ? st("只读", "off") : st("读写", "ok")}</td>
<td class="cellt num">${escapeHtml(formatTime(row.created_at))}</td>
<td class="act"><div class="row">
<button class="btn sm" type="button" data-dav-password="${row.id}" title="查看密码" aria-label="查看密码">密码</button>
<form method="post" action="/webdav/credentials/${row.id}/rotate"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><button class="btn sm" type="submit">轮换</button></form>
<form method="post" action="/webdav/credentials/${row.id}/revoke"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><button class="btn sm danger-o" type="submit">吊销</button></form>
</div></td>
</tr>`);

  const cards = rows.map((row) => credentialCard(row, { csrf, baseUrl, providers })).join("");
  const tableHtml = rows.length
    ? table({
      cols: [{ label: "用户名" }, { label: "账号" }, { label: "根路径" }, { label: "权限", width: 80 }, { label: "创建", width: 140 }, { label: "", width: 180, cls: "act" }],
      rows: tableRows,
      empty: "",
    })
    : emptyState({
      message: "还没有 WebDAV 凭据",
      hint: "选一个网盘账号，生成一个 Basic Auth 用户名和密码；其它应用用 /dav/<用户名>/ 连接。",
      icon: "globe",
    });

  const createdHtml = created
    ? `<div class="panel"><div class="sect-h"><h2>密码已保存</h2></div>
${banner("ok", `WebDAV 凭据「${created.username}」已就绪。之后可在凭据列表点「查看密码」再次查看；密码默认遮罩，点眼睛图标才显示。`)}
<div class="kv">
<div class="k">端点</div><div><span class="mono copyable">${escapeHtml(endpoint)}</span></div>
<div class="k">用户名</div><div><span class="mono">${escapeHtml(created.username)}</span></div>
<div class="k">密码</div><div class="row" data-secret><span class="mono" data-secret-text data-secret-value="${escapeHtml(created.password)}" data-shown="0">••••••••••••</span><button class="ibtn" type="button" data-secret-toggle aria-pressed="false" aria-label="显示密码" title="显示密码">${icon("eye")}</button><button class="ibtn" type="button" data-copy-text="${escapeHtml(created.password)}" data-copy-secret="1" aria-label="复制密码" title="复制密码">${icon("copy")}</button></div>
<div class="k">示例</div><div><span class="mono">curl -u ${escapeHtml(created.username)}:密码 ${escapeHtml(endpoint)} -X PROPFIND -H 'Depth: 1'</span></div>
</div></div>`
    : "";

  const form = `<div class="panel"><div class="sect-h"><h2>新建凭据</h2></div>
<form method="post" action="/webdav/credentials" data-dav-account-toggle>
<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
<div class="grid2">
<div class="fld"><label for="dav-username">用户名</label><input class="inp mono" id="dav-username" name="username" value="${escapeHtml(values.username ?? "")}" placeholder="例如 infuse" required></div>
<div class="fld"><label for="dav-account">网盘账号</label><select class="sel" id="dav-account" name="account" required>${accountOptions}</select><span class="help">选「所有网盘」时，一个用户名即可看到全部账号文件夹。</span></div>
<div class="fld" data-dav-root-field><label for="dav-root">根路径</label><input class="inp mono" id="dav-root" name="root" value="${escapeHtml(values.root ?? "/")}" placeholder="/" autocomplete="off" spellcheck="false" required><button class="btn ghost sm" type="button" data-dir-browse="webdav" data-dir-field="dav-root" data-dir-account="dav-account">${icon("folder")}浏览网盘目录</button><span class="help">点开后在选定账号的网盘里逐层选目录；也可以直接输入绝对路径。</span></div>
<label class="chk"><input type="checkbox" name="read_only" value="1"${values.readOnly ? " checked" : ""}><span>只读（拒绝上传/删除/移动）</span></label>
</div>
${fieldError(errors.username)}${fieldError(errors.account)}${fieldError(errors.root)}
<div class="row mt-4"><button class="btn primary" type="submit">${icon("plus")}创建凭据</button></div>
</form></div>`;

  const body = `<p class="lede">把网盘挂成 WebDAV。其它应用使用 <span class="mono">/dav/&lt;用户名&gt;/</span> 和 Basic Auth 连接；凭据可以绑定一个账号与根路径，也可以选择「所有网盘」在一个虚拟根下访问全部账号。</p>
${done ? feedbackBanner(new URLSearchParams({ done })) : ""}
${createdHtml}
<div class="sect"><div class="sect-h"><h2>凭据</h2><span class="muted">${rows.length} 个</span></div>${tableHtml}${cards ? `<div class="mcards">${cards}</div>` : ""}</div>
${form}`;

  return page({ bar: pageBar({ title: "WebDAV", count: rows.length }), body });
}
