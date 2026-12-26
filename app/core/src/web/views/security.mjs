import { escapeHtml } from "./escape.mjs";
import { feedbackBanner } from "../feedback.mjs";
import {
  banner, fieldError, icon, page, pageBar, st,
} from "./ui.mjs";

function codesBlock(codes) {
  if (!codes?.length) return "";
  return `<div class="banner amber" role="status">${icon("alert")}<div><b>新的恢复码（只显示这一次）。</b>
<p class="help">每个码只能使用一次；请离线保存。数据库只存哈希，页面刷新后无法再看到明文。</p>
<div class="recovery-codes">${codes.map((code) => `<code data-recovery-code>${escapeHtml(code)}</code>`).join("")}</div>
</div></div>`;
}

function setupBlock({ setup, csrf }) {
  if (!setup) return "";
  return `<section class="panel">
<h2>启用 TOTP：第 2 步</h2>
<p class="help">在验证器应用中输入下面的 secret，或打开 otpauth URI；然后输入当前 6 位验证码。</p>
<div class="kv">
<div class="k">secret</div><div class="mono">${escapeHtml(setup.secret)}</div>
<div class="k">otpauth</div><div class="mono break">${escapeHtml(setup.uri)}</div>
</div>
<form class="stack mt-3" method="post" action="/security/totp/enable">
<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
<input type="hidden" name="secret" value="${escapeHtml(setup.secret)}">
<div class="fld"><label for="totp-enable-password">当前密码</label>
<input class="inp" id="totp-enable-password" name="password" type="password" autocomplete="current-password" required>
<span class="help">启用是敏感操作；需要当前管理员密码。</span></div>
<div class="fld"><label for="totp-confirm">当前验证码</label>
<input class="inp" id="totp-confirm" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" required>
<span class="help">6 位数字；最多接受前后一个 30 秒窗口。</span></div>
<div class="row"><button class="btn primary" type="submit">确认启用</button><a class="btn ghost" href="/security">取消</a></div>
</form>
</section>`;
}

function totpPanel({ enabled, recoveryCount, setup, codes, csrf }) {
  return `<section class="panel">
<h2>管理员 TOTP ${enabled ? st("已启用", "ok") : st("未启用", "off")}</h2>
<p class="help">启用后，管理员登录需要密码 + 6 位验证码（或一次性恢复码）。TOTP secret 用 <span class="mono">APP_SECRET</span> 派生的 AES-GCM 加密后存进 settings；恢复码只存 SHA-256。</p>
${codesBlock(codes)}
${enabled ? `<div class="kv"><div class="k">恢复码</div><div>剩余 ${Number(recoveryCount) || 0} 个</div></div>
<div class="row mt-3">
<form method="post" action="/security/recovery">
<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
<div class="fld"><label for="recovery-password">当前密码</label><input class="inp" id="recovery-password" name="password" type="password" autocomplete="current-password" required></div>
<div class="fld"><label for="recovery-code">当前 TOTP 验证码</label><input class="inp" id="recovery-code" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" required></div>
<button class="btn" type="submit">${icon("refresh")}重新生成恢复码</button>
</form>
</div>
<div class="dsec"><h3>关闭 TOTP</h3>
<form class="stack" method="post" action="/security/totp/disable">
<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
<div class="fld"><label for="disable-password">当前密码</label><input class="inp" id="disable-password" name="password" type="password" autocomplete="current-password" required></div>
<div class="fld"><label for="disable-code">当前 TOTP 验证码</label><input class="inp" id="disable-code" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" required></div>
<div class="row"><button class="btn danger-o" type="submit">关闭 TOTP</button></div>
</form></div>`
    : setup ? setupBlock({ setup, csrf }) : `<form method="post" action="/security/totp/begin">
<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
<div class="row"><button class="btn primary" type="submit">${icon("lock")}开始启用 TOTP</button></div>
</form>`}
</section>`;
}

export function securityPage({
  csrf = "", enabled = false, recoveryCount = 0, setup = null, codes = [],
  errors = {}, notice = "", params = null, broken = false,
}) {
  const body = `<p class="lede">管理管理员的两步验证与密码。这里不是普通用户的页面；每个用户的密码由「用户」页重置。</p>
${feedbackBanner(params)}
${notice ? banner("ok", notice) : ""}
${broken ? banner("danger", "TOTP 已启用，但保存的密钥无法解密。登录会拒绝，请用 CLI 重置 TOTP。") : ""}
${bagOfErrors(errors)}
${totpPanel({ enabled, recoveryCount, setup, codes, csrf })}
<section class="panel">
<h2>修改管理员密码</h2>
<p class="help">修改后会吊销管理员（user_id=0）的全部 OAuth 令牌，并清掉 TOTP 防重放记录。普通用户的账号不受影响。</p>
<form class="stack" method="post" action="/security/password">
<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
<div class="fld"><label for="admin-current">当前密码</label><input class="inp" id="admin-current" name="current" type="password" autocomplete="current-password" required></div>
<div class="fld"><label for="admin-new">新密码</label><input class="inp" id="admin-new" name="new_password" type="password" autocomplete="new-password" minlength="12" required>
${fieldError(errors.new_password)}<span class="help">至少 12 个字符；页面不会回显密码。</span></div>
${enabled ? `<div class="fld"><label for="admin-code">当前 TOTP 验证码</label><input class="inp" id="admin-code" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" required>
<span class="help">TOTP 已启用，改密需要一次有效的验证码（会被记为已使用，防重放）。</span></div>` : ""}
<div class="row"><button class="btn primary" type="submit">更新管理员密码</button></div>
</form>
</section>
<p class="help">丢失 TOTP 时用 CLI 重置，不依赖网页。恢复码与 secret 不写进日志或审计。</p>`;

  return page({
    bar: pageBar({ title: "安全" }),
    body,
  });
}

function bagOfErrors(errors) {
  const messages = Object.values(errors ?? {}).filter(Boolean);
  return messages.length ? `<div class="banner danger" role="alert">${icon("alert")}<div>${messages.map((message) => escapeHtml(message)).join("<br>")}</div></div>` : "";
}
