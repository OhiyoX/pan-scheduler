import { layout, escapeHtml, VERSION, buildTimeText, deployedText } from "./layout.mjs";
import { build } from "../../build-info.mjs";

// 登录页没有会话，csrf 字段因此为空；登录 POST 依靠 Origin 校验，不校验 csrf。
export function loginPage({ error = "", csrf = "", next = null } = {}) {
  const alert = error
    ? `<div class="banner danger" role="alert"><svg class="i" aria-hidden="true"><use href="#i-alert"/></svg><div>${escapeHtml(error)}</div></div>`
    : "";

  return layout({
    title: "登录",
    signedIn: false,
    body: `<div class="login"><form class="box" method="post" action="/login">
<h1><svg class="logo" aria-hidden="true"><use href="#logo"/></svg>网盘调度器</h1>
<p class="lede">使用用户名和密码登录。管理员登录后进入控制台，普通用户进入自己的账户页。</p>
${alert}
<div class="fld">
<label for="username">用户名</label>
<input class="inp" id="username" name="username" value="admin" autocomplete="username" autocapitalize="off" spellcheck="false" required>
</div>
<div class="fld">
<label for="password">密码</label>
<div class="pw">
<input class="inp" id="password" name="password" type="password" autocomplete="current-password" required autofocus>
<button class="ibtn" type="button" data-act="pwtoggle" aria-label="显示密码"><svg class="i" aria-hidden="true"><use href="#i-eye"/></svg></button>
</div>
</div>
<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
${next ? `<input type="hidden" name="next" value="${escapeHtml(next)}">` : ""}
<button class="btn primary" type="submit">登录</button>
<div class="foot"><span title="版本 v${escapeHtml(VERSION)} · 提交 ${escapeHtml(build.commit)} · 构建 ${escapeHtml(buildTimeText)} · 部署 ${escapeHtml(deployedText)}">v${escapeHtml(VERSION)}·${escapeHtml(build.shortCommit)}</span><button class="btn ghost sm" type="button" data-act="theme">主题</button></div>
</form></div>`,
  });
}
