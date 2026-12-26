import { escapeHtml, layout } from "./layout.mjs";

// The second step of an administrator login. There is no session yet, so this
// page uses the login shell and a CSRF token bound to the signed preauth.
export function otpPage({ csrf = "", error = "", next = null } = {}) {
  const alert = error
    ? `<div class="banner danger" role="alert"><svg class="i" aria-hidden="true"><use href="#i-alert"/></svg><div>${escapeHtml(error)}</div></div>`
    : "";

  return layout({
    title: "两步验证",
    signedIn: false,
    body: `<div class="login"><form class="box" method="post" action="/login/otp">
<h1><svg class="logo" aria-hidden="true"><use href="#logo"/></svg>两步验证</h1>
<p class="lede">输入身份验证器上的 6 位验证码，或一个一次性恢复码。</p>
${alert}
<div class="fld">
<label for="otp-code">验证码</label>
<input class="inp" id="otp-code" name="code" inputmode="text" autocomplete="one-time-code" autocapitalize="off" spellcheck="false" required autofocus placeholder="123456 或 恢复码">
</div>
<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
${next ? `<input type="hidden" name="next" value="${escapeHtml(next)}">` : ""}
<button class="btn primary" type="submit">验证并登录</button>
<div class="foot"><a href="/login">返回登录</a></div>
</form></div>`,
  });
}
