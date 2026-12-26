import * as accountsRepo from "../../db/repositories/accounts.mjs";
import * as auditRepo from "../../db/repositories/audit.mjs";
import * as oauthRepo from "../../db/repositories/oauth.mjs";
import * as sessionsRepo from "../../db/repositories/sessions.mjs";
import * as users from "../../db/repositories/users.mjs";
import { hashPassword, verifyPassword } from "../../auth/crypto.mjs";
import {
  checkAdminPasswordChange, commitAdminPasswordChange,
} from "../../auth/admin-password.mjs";
import {
  createSession, revokeSession, revokeSubjectSessions, sessionTtlForSubject, sidHash,
} from "../../auth/session.mjs";
import { SCOPES } from "../../oauth/scopes.mjs";
import { layout } from "../views/layout.mjs";
import { accountPage } from "../views/account.mjs";
import { isSecureRequest, sessionCookie } from "../auth.mjs";
import { csrfForm, formValue, redirect, sendHtml } from "./common.mjs";

const USER_SUBJECT = /^user:(\d+)$/;
const MIN_PASSWORD = 12;

function identityFor(db, session) {
  if (session.subject === "admin") {
    return {
      userId: 0,
      subject: "admin",
      username: "admin",
      displayName: "管理员",
      isAdmin: true,
      scopes: [...SCOPES],
      allowedAccounts: null,
    };
  }
  const match = USER_SUBJECT.exec(String(session.subject ?? ""));
  if (!match) return null;
  const user = users.get(db, Number(match[1]));
  if (!user) return null;
  // A hand-edited JSON column must not take the page down or widen access:
  // a non-array scope/account list reads as empty.
  const scopes = Array.isArray(user.scopes) ? user.scopes : [];
  let allowedAccounts = null;
  if (user.allowedAccounts !== null) {
    allowedAccounts = Array.isArray(user.allowedAccounts) ? user.allowedAccounts : [];
  }
  return {
    userId: Number(user.id),
    subject: userRowSubject(user),
    username: user.username,
    displayName: user.display_name,
    isAdmin: false,
    scopes,
    allowedAccounts,
    passwordHash: user.password_hash,
    revision: user.revision,
  };
}

function userRowSubject(user) {
  return `user:${user.id}`;
}

function visibleAccounts(db, identity) {
  let rows;
  try {
    rows = accountsRepo.list(db);
  } catch {
    rows = [];
  }
  if (identity.isAdmin || identity.allowedAccounts === null) {
    return rows.map((row) => ({ provider: row.provider, name: row.name }));
  }
  const allowed = new Set((identity.allowedAccounts ?? []).map(Number));
  return rows
    .filter((row) => allowed.has(Number(row.id)))
    .map((row) => ({ provider: row.provider, name: row.name }));
}

function accountData(db, config, session) {
  const identity = identityFor(db, session);
  if (!identity) return null;
  const currentHash = sidHash(session.sid);
  const sessions = sessionsRepo.listActiveForSubject(db, session.subject).map((row) => ({
    current: row.sid_hash === currentHash,
    userAgent: row.user_agent ?? "",
    lastSeenAt: row.last_seen_at,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
  }));
  const grants = oauthRepo.tokens.listGrantsForUser(db, identity.userId);
  const accounts = visibleAccounts(db, identity);
  return {
    config,
    identity,
    data: {
      user: {
        username: identity.username,
        displayName: identity.displayName,
        isAdmin: identity.isAdmin,
        scopes: identity.scopes,
        allowedAccounts: identity.allowedAccounts,
      },
      sessions,
      grants,
      accounts,
    },
  };
}

function render(ctx, status, extra = {}) {
  const model = accountData(ctx.db, ctx.config, ctx.session);
  if (!model) {
    return sendHtml(ctx.res, 403, layout({
      title: "账号不可用",
      body: `<div class="page-head"><h1>账号不可用</h1></div>
<div class="panel panel-narrow"><p>当前账号已停用或不存在，请重新登录。</p></div>`,
    }));
  }
  const notice = extra.notice ?? (ctx.url.searchParams.get("saved") === "password" ? "密码已更新。" : "");
  sendHtml(ctx.res, status, accountPage({
    ...model.data,
    csrf: ctx.csrf,
    error: extra.error ?? "",
    notice,
  }));
}

// Passwords are taken byte-for-byte: trimming would make a leading or trailing
// space impossible to type even though login keeps it.
function rawFormValue(form, name) {
  return String(form.get(name) ?? "");
}

function passwordChangeError(form) {
  const current = rawFormValue(form, "current");
  const next = rawFormValue(form, "new_password");
  if (!current) return { field: "current", message: "请输入当前密码。" };
  if (next.length < MIN_PASSWORD) {
    return { field: "new_password", message: `新密码至少 ${MIN_PASSWORD} 个字符。` };
  }
  return null;
}

export function createAccountRoutes() {
  return [
    {
      method: "GET",
      match: (path) => path === "/account",
      handler: (ctx) => render(ctx, 200),
    },
    {
      method: "POST",
      match: (path) => path === "/account/password",
      handler: async (ctx) => {
        const form = await csrfForm(ctx);
        if (!form) return;

        const invalid = passwordChangeError(form);
        if (invalid) {
          render(ctx, 422, { error: invalid.message });
          return;
        }

        // Same 5-per-5-minutes counter as login, keyed by this session: a
        // current-password prompt must not become an unlimited oracle.
        const attemptKey = `pw:${ctx.session.sid}`;
        const limit = ctx.loginLimiter?.check(attemptKey);
        if (limit?.limited) {
          ctx.res.setHeader("retry-after", String(Math.max(1, Math.ceil(limit.retryAfterMs / 1000))));
          render(ctx, 429, { error: "密码尝试次数过多，请 5 分钟后再试。" });
          return;
        }

        const model = accountData(ctx.db, ctx.config, ctx.session);
        if (!model) {
          render(ctx, 403, { error: "当前账号已不可用，请重新登录。" });
          return;
        }
        const { identity } = model;
        const current = rawFormValue(form, "current");
        const next = rawFormValue(form, "new_password");
        let revision = 0;

        if (identity.isAdmin) {
          // The same checks as /security/password: TOTP is required while
          // enabled, and the shared commit revokes admin tokens and pending
          // codes/preauth challenges.
          const check = checkAdminPasswordChange(ctx.db, ctx.config, {
            current, next, code: rawFormValue(form, "code"),
          });
          const first = check.errors.current ?? check.errors.new_password
            ?? check.errors.code ?? check.errors.form;
          if (first) {
            if (check.errors.current || check.errors.code) ctx.loginLimiter?.fail(attemptKey);
            render(ctx, 422, { error: first });
            return;
          }
          if (!commitAdminPasswordChange(ctx.db, { password: next, state: check.state, step: check.step })) {
            render(ctx, 422, { error: "该验证码已被使用，请等待下一个验证码。" });
            return;
          }
          ctx.loginLimiter?.clear(attemptKey);
        } else {
          const stored = identity.passwordHash;
          let matches = false;
          try {
            matches = Boolean(stored) && verifyPassword(current, stored);
          } catch {
            matches = false;
          }
          if (!matches) {
            ctx.loginLimiter?.fail(attemptKey);
            render(ctx, 422, { error: "当前密码不正确。" });
            return;
          }
          ctx.loginLimiter?.clear(attemptKey);

          users.update(ctx.db, identity.userId, { passwordHash: hashPassword(next) });
          revision = users.get(ctx.db, identity.userId)?.revision ?? identity.revision;
        }

        // The current cookie is replaced as well: a fresh sid and (for a user)
        // the new revision are the only way the new session can pass.
        revokeSubjectSessions(ctx.db, ctx.config, ctx.session.subject);
        revokeSession(ctx.db, ctx.config, ctx.session.sid);
        const ttlMs = sessionTtlForSubject(ctx.config, ctx.session.subject);
        const { cookieValue } = createSession(ctx.db, ctx.config, ctx.session.subject, {
          revision,
          userAgent: ctx.req.headers["user-agent"] ?? "",
          ttlMs,
        });
        ctx.res.setHeader("set-cookie", sessionCookie(ctx.config, cookieValue, {
          secure: isSecureRequest(ctx.req, { trustProxy: Boolean(ctx.config.trustProxy) }),
          ttlMs,
        }));

        auditRepo.write(ctx.db, {
          actor: identity.username,
          action: "user.password_change",
          payload: {},
        });
        redirect(ctx.res, "/account?saved=password");
      },
    },
    {
      method: "POST",
      match: (path) => path === "/account/sessions/revoke",
      handler: async (ctx) => {
        const form = await csrfForm(ctx);
        if (!form) return;
        revokeSubjectSessions(ctx.db, ctx.config, ctx.session.subject, ctx.session.sid);
        redirect(ctx.res, "/account");
      },
    },
    {
      method: "POST",
      match: (path) => path === "/account/grants/revoke",
      handler: async (ctx) => {
        const form = await csrfForm(ctx);
        if (!form) return;
        const family = formValue(form, "family");
        const model = accountData(ctx.db, ctx.config, ctx.session);
        if (!model) {
          render(ctx, 403, { error: "当前账号已不可用，请重新登录。" });
          return;
        }
        if (!family || !oauthRepo.tokens.familyOwnedBy(ctx.db, family, model.identity.userId)) {
          // Never reveal whether another user's family exists.
          render(ctx, 404, { error: "授权不存在或不属于当前账号。" });
          return;
        }
        oauthRepo.tokens.revokeFamily(ctx.db, family);
        auditRepo.write(ctx.db, {
          actor: model.identity.username,
          action: "oauth.token.revoke",
          payload: { family_id: family, source: "account" },
        });
        redirect(ctx.res, "/account");
      },
    },
  ];
}
