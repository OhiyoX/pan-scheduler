import * as auditRepo from "../../db/repositories/audit.mjs";
import * as settings from "../../db/repositories/settings.mjs";
import {
  acceptTotpStep, encryptTotpSecret, generateTotpSecret, totpStep,
} from "../../auth/totp.mjs";
import {
  adminPasswordMatches, adminTotpState, checkAdminPasswordChange,
  clearAdminPendingAuthorizations, commitAdminPasswordChange,
} from "../../auth/admin-password.mjs";
import { revokeSubjectSessions } from "../../auth/session.mjs";
import {
  generateRecoveryCodes, listRecoveryHashes, RECOVERY_CODE_COUNT,
} from "../../auth/recovery.mjs";
import { layout } from "../views/layout.mjs";
import { securityPage } from "../views/security.mjs";
import { withDone } from "../feedback.mjs";
import { csrfForm, redirect, sendHtml } from "./common.mjs";

function raw(form, name) {
  return String(form.get(name) ?? "");
}

function totpState(db, config) {
  return { ...adminTotpState(db, config), recoveryCount: listRecoveryHashes(db).length };
}

function render(ctx, status, extra = {}) {
  const state = totpState(ctx.db, ctx.config);
  sendHtml(ctx.res, status, layout({
    title: "安全",
    current: "/security",
    csrf: ctx.csrf,
    db: ctx.db,
    body: securityPage({
      csrf: ctx.csrf,
      enabled: state.enabled,
      recoveryCount: state.recoveryCount,
      broken: state.broken,
      setup: extra.setup ?? null,
      codes: extra.codes ?? [],
      errors: extra.errors ?? {},
      notice: extra.notice ?? "",
      params: ctx.url.searchParams,
    }),
  }));
}

function audit(ctx, action, payload = {}) {
  auditRepo.write(ctx.db, {
    actor: ctx.session?.username ?? "admin",
    action,
    payload,
  });
}

const CODE_USED = "该验证码已被使用，请等待下一个验证码。";
const TOO_MANY = "尝试次数过多，请 5 分钟后再试。";

function codeStep(secret, code) {
  if (typeof secret !== "string" || secret === "") return null;
  return totpStep(secret, code);
}

function attemptKey(ctx, action) {
  return `${action}:${ctx.session?.sid ?? "admin"}`;
}

function limiterHit(ctx, key) {
  const hit = ctx.loginLimiter?.check(key);
  if (!hit?.limited) return false;
  ctx.res.setHeader("retry-after", String(Math.max(1, Math.ceil((hit.retryAfterMs || 1000) / 1000))));
  render(ctx, 429, { errors: { form: TOO_MANY } });
  return true;
}

function failAttempt(ctx, key) {
  ctx.loginLimiter?.fail(key);
}

function issueRecoveryCodes(db) {
  const { plain, hashes } = generateRecoveryCodes(RECOVERY_CODE_COUNT);
  settings.set(db, "admin_recovery_codes", JSON.stringify(hashes));
  return plain;
}

export function createSecurityRoutes() {
  return [
    {
      method: "GET",
      match: (path) => path === "/security",
      handler: (ctx) => render(ctx, 200),
    },
    {
      method: "POST",
      match: (path) => path === "/security/totp/begin",
      handler: async (ctx) => {
        const form = await csrfForm(ctx);
        if (!form) return;
        const state = totpState(ctx.db, ctx.config);
        if (state.enabled) {
          render(ctx, 409, { errors: { form: "TOTP 已启用；请先关闭再重新开始。" } });
          return;
        }
        const secret = generateTotpSecret();
        const params = new URLSearchParams({
          secret,
          issuer: "pan-scheduler",
          algorithm: "SHA1",
          digits: "6",
          period: "30",
        });
        const uri = `otpauth://totp/${encodeURIComponent("pan-scheduler:admin")}?${params}`;
        // The secret is held by the form until the operator proves one code.
        // Nothing is written to settings yet.
        render(ctx, 200, { setup: { secret, uri } });
      },
    },
    {
      method: "POST",
      match: (path) => path === "/security/totp/enable",
      handler: async (ctx) => {
        const form = await csrfForm(ctx);
        if (!form) return;
        const state = totpState(ctx.db, ctx.config);
        if (state.enabled) {
          render(ctx, 409, { errors: { form: "TOTP 已经启用。" } });
          return;
        }
        const key = attemptKey(ctx, "totp-enable");
        if (limiterHit(ctx, key)) return;
        const secret = raw(form, "secret").trim();
        const code = raw(form, "code").trim();
        const errors = {};
        const passwordOk = adminPasswordMatches(ctx.db, raw(form, "password"));
        if (!passwordOk) {
          errors.password = "当前密码不正确。";
        }
        if (!secret || codeStep(secret, code) === null) {
          errors.code = "验证码不正确。请确认验证器应用里的时间与服务器一致。";
        }
        if (Object.keys(errors).length) {
          // Only the password is a brute-force target here; a wrong TOTP code
          // does not feed the lockout counter.
          if (!passwordOk) failAttempt(ctx, key);
          render(ctx, 422, {
            errors,
            setup: secret
              ? {
                secret,
                uri: `otpauth://totp/${encodeURIComponent("pan-scheduler:admin")}?${new URLSearchParams({
                  secret, issuer: "pan-scheduler", algorithm: "SHA1", digits: "6", period: "30",
                })}`,
              }
              : null,
          });
          return;
        }
        ctx.loginLimiter?.clear(key);
        settings.set(ctx.db, "admin_totp_secret", encryptTotpSecret(ctx.config, secret));
        settings.set(ctx.db, "admin_totp_enabled", "1");
        settings.remove(ctx.db, "admin_totp_last_step");
        clearAdminPendingAuthorizations(ctx.db);
        const codes = issueRecoveryCodes(ctx.db);
        audit(ctx, "admin.totp_enable");
        render(ctx, 200, { codes, notice: "TOTP 已启用。" });
      },
    },
    {
      method: "POST",
      match: (path) => path === "/security/totp/disable",
      handler: async (ctx) => {
        const form = await csrfForm(ctx);
        if (!form) return;
        const key = attemptKey(ctx, "totp-disable");
        if (limiterHit(ctx, key)) return;
        const errors = {};
        if (!adminPasswordMatches(ctx.db, raw(form, "password"))) errors.password = "当前密码不正确。";
        const state = totpState(ctx.db, ctx.config);
        if (!state.enabled) errors.form = "TOTP 未启用。";
        else if (state.broken) errors.form = "TOTP 密钥损坏，无法验证；请使用 CLI 重置。";
        const step = state.enabled && !state.broken ? codeStep(state.secret, raw(form, "code")) : null;
        if (state.enabled && !state.broken && step === null) errors.code = "验证码不正确。";
        if (Object.keys(errors).length) {
          if (errors.password || errors.code) failAttempt(ctx, key);
          render(ctx, 422, { errors });
          return;
        }
        if (!acceptTotpStep(ctx.db, step)) {
          // A replay is not a wrong code: do not feed the lockout counter.
          render(ctx, 422, { errors: { code: CODE_USED } });
          return;
        }
        ctx.loginLimiter?.clear(key);
        settings.set(ctx.db, "admin_totp_enabled", "0");
        settings.remove(ctx.db, "admin_totp_secret");
        settings.remove(ctx.db, "admin_recovery_codes");
        settings.remove(ctx.db, "admin_totp_last_step");
        clearAdminPendingAuthorizations(ctx.db);
        audit(ctx, "admin.totp_disable");
        render(ctx, 200, { notice: "TOTP 已关闭。" });
      },
    },
    {
      method: "POST",
      match: (path) => path === "/security/recovery" || path === "/security/recovery-codes",
      handler: async (ctx) => {
        const form = await csrfForm(ctx);
        if (!form) return;
        const key = attemptKey(ctx, "totp-recovery");
        if (limiterHit(ctx, key)) return;
        const errors = {};
        if (!adminPasswordMatches(ctx.db, raw(form, "password"))) errors.password = "当前密码不正确。";
        const state = totpState(ctx.db, ctx.config);
        if (!state.enabled) errors.form = "TOTP 未启用。";
        else if (state.broken) errors.form = "TOTP 密钥损坏，无法验证；请使用 CLI 重置。";
        const step = state.enabled && !state.broken ? codeStep(state.secret, raw(form, "code")) : null;
        if (state.enabled && !state.broken && step === null) errors.code = "验证码不正确。";
        if (Object.keys(errors).length) {
          if (errors.password || errors.code) failAttempt(ctx, key);
          render(ctx, 422, { errors });
          return;
        }
        if (!acceptTotpStep(ctx.db, step)) {
          render(ctx, 422, { errors: { code: CODE_USED } });
          return;
        }
        ctx.loginLimiter?.clear(key);
        clearAdminPendingAuthorizations(ctx.db);
        const codes = issueRecoveryCodes(ctx.db);
        audit(ctx, "admin.recovery_codes");
        render(ctx, 200, { codes, notice: "恢复码已重新生成；旧恢复码全部作废。" });
      },
    },
    {
      method: "POST",
      match: (path) => path === "/security/password",
      handler: async (ctx) => {
        const form = await csrfForm(ctx);
        if (!form) return;
        const key = attemptKey(ctx, "admin-password");
        if (limiterHit(ctx, key)) return;
        const current = raw(form, "current");
        const next = raw(form, "new_password");
        const { errors, state, step } = checkAdminPasswordChange(ctx.db, ctx.config, {
          current, next, code: raw(form, "code"),
        });
        if (Object.keys(errors).length) {
          if (errors.current || errors.code) failAttempt(ctx, key);
          render(ctx, 422, { errors });
          return;
        }
        if (!commitAdminPasswordChange(ctx.db, { password: next, state, step })) {
          render(ctx, 422, { errors: { code: CODE_USED } });
          return;
        }
        ctx.loginLimiter?.clear(key);

        // Revoke every other administrator session; the request's own sid stays.
        revokeSubjectSessions(ctx.db, ctx.config, "admin", ctx.session?.sid);
        audit(ctx, "user.password_change", { subject: "admin" });
        redirect(ctx.res, withDone("/security", "admin.password"));
      },
    },
  ];
}
