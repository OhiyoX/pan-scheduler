import * as accountsRepo from "../../db/repositories/accounts.mjs";
import * as auditRepo from "../../db/repositories/audit.mjs";
import * as oauthRepo from "../../db/repositories/oauth.mjs";
import * as usersRepo from "../../db/repositories/users.mjs";
import { hashPassword } from "../../auth/crypto.mjs";
import { revokeSubjectSessions } from "../../auth/session.mjs";
import { normalizeScopes } from "../../oauth/scopes.mjs";
import { NotFound } from "../../util/errors.mjs";
import { layout } from "../views/layout.mjs";
import { usersPage } from "../views/users.mjs";
import {
  safeParseWindow, parseAccountGrant, parseToolPolicy,
} from "../views/grants.mjs";
import { withDone } from "../feedback.mjs";
import { csrfForm, pathId, redirect, sendHtml } from "./common.mjs";

const USERNAME = /^[a-z0-9._-]{3,32}$/;
const MIN_PASSWORD = 12;
const RESERVED = new Set(["admin"]);

function raw(form, name) {
  return String(form.get(name) ?? "");
}

function accountsFor(db) {
  try {
    return accountsRepo.list(db).map((row) => ({ id: Number(row.id), provider: row.provider, name: row.name }));
  } catch {
    return [];
  }
}

function tokenCounts(db) {
  try {
    return oauthRepo.tokens.activeCountsByUser(db);
  } catch {
    return new Map();
  }
}

function render(ctx, status, extra = {}) {
  const users = usersRepo.list(ctx.db);
  const body = usersPage({
    users,
    accounts: accountsFor(ctx.db),
    counts: tokenCounts(ctx.db),
    csrf: ctx.csrf,
    values: extra.values ?? {
      scopes: ["mcp.read"], allowedAccounts: [], toolPolicy: null, window: null,
    },
    errors: extra.errors ?? {},
    params: ctx.url.searchParams,
  });
  sendHtml(ctx.res, status, layout({
    title: "用户", csrf: ctx.csrf, current: "/users", body, db: ctx.db,
  }));
}

function parseGrantForms(form) {
  const errors = {};
  const accounts = parseAccountGrant(form, { defaultMode: "list" });
  if (!accounts.ok) errors.allowedAccounts = accounts.error;
  const policy = parseToolPolicy(form);
  if (!policy.ok) errors.toolPolicy = policy.error;
  const window = safeParseWindow(form);
  if (!window.ok) errors.window = window.error;
  return { errors, accounts, policy, window };
}

function parseScopes(form) {
  if (!form.has("scope") && !form.has("scopes")) {
    return { ok: true, present: false, value: undefined };
  }
  const input = form.has("scope")
    ? form.getAll("scope")
    : String(form.get("scopes") ?? "");
  try {
    return { ok: true, present: true, value: normalizeScopes(input) };
  } catch (error) {
    return { ok: false, error: error.message || "scope 无效。" };
  }
}

// The account ids a browser submitted must still exist; a stale id would
// silently widen nothing but makes the page lie on the next render.
function accountsExist(db, ids) {
  if (ids === null) return true;
  return ids.every((id) => Boolean(accountsRepo.get(db, id)));
}

function writeAudit(ctx, action, payload, result = "ok") {
  auditRepo.write(ctx.db, {
    actor: ctx.session?.username ?? "admin",
    action,
    payload,
    result,
  });
}

function validationErrors(form, scopes) {
  const errors = {};
  const name = raw(form, "username").trim();
  if (!USERNAME.test(name)) errors.username = "用户名需为 3–32 个字符，只允许小写字母、数字、点、下划线与短横线。";
  else if (RESERVED.has(name.toLowerCase())) errors.username = "「admin」是保留用户名。";
  const display = raw(form, "display_name").trim();
  if (!display) errors.displayName = "请填写显示名。";
  else if (Array.from(display).length > 80) errors.displayName = "显示名最多 80 个字符。";
  if (!scopes.ok) errors.form = scopes.error;
  else if (!scopes.present || scopes.value.length === 0) errors.form = "至少选择一个 scope。";
  if (raw(form, "password").length < MIN_PASSWORD) errors.password = `初始密码至少 ${MIN_PASSWORD} 个字符。`;
  return errors;
}

function displayNameError(form) {
  if (!form.has("display_name")) return null;
  const display = raw(form, "display_name").trim();
  if (!display) return "请填写显示名。";
  if (Array.from(display).length > 80) return "显示名最多 80 个字符。";
  return null;
}

async function resetPassword(ctx) {
  const form = await csrfForm(ctx);
  if (!form) return;
  const id = pathId(ctx.url.pathname);
  const user = id ? usersRepo.get(ctx.db, id) : null;
  if (!user) throw new NotFound("用户不存在");
  if (raw(form, "password").length < MIN_PASSWORD) {
    render(ctx, 422, { errors: { password: `新密码至少 ${MIN_PASSWORD} 个字符。` } });
    return;
  }
  usersRepo.update(ctx.db, id, { passwordHash: hashPassword(raw(form, "password")) });
  revokeSubjectSessions(ctx.db, ctx.config, `user:${id}`);
  oauthRepo.tokens.revokeUserFamilies(ctx.db, id);
  writeAudit(ctx, "user.password_reset", { userId: id, username: user.username });
  redirect(ctx.res, withDone("/users", "user.password_reset"));
}

async function setEnabled(ctx, forced = null) {
  const form = await csrfForm(ctx);
  if (!form) return;
  const id = pathId(ctx.url.pathname);
  const user = id ? usersRepo.get(ctx.db, id) : null;
  if (!user) throw new NotFound("用户不存在");
  const enabled = forced === null ? !Number(user.enabled) : Boolean(forced);
  usersRepo.update(ctx.db, id, { enabled });
  if (!enabled) {
    revokeSubjectSessions(ctx.db, ctx.config, `user:${id}`);
    oauthRepo.tokens.revokeUserFamilies(ctx.db, id);
  }
  writeAudit(ctx, enabled ? "user.enable" : "user.disable", {
    userId: id, username: user.username,
  });
  redirect(ctx.res, withDone("/users", enabled ? "user.enable" : "user.disable"));
}

export function createUserRoutes() {
  return [
    {
      method: "GET",
      match: (path) => path === "/users",
      handler: (ctx) => render(ctx, 200),
    },
    {
      method: "POST",
      match: (path) => path === "/users",
      handler: async (ctx) => {
        const form = await csrfForm(ctx);
        if (!form) return;
        const scopes = parseScopes(form);
        const errors = validationErrors(form, scopes);
        const grants = parseGrantForms(form);
        Object.assign(errors, grants.errors);
        const username = raw(form, "username").trim();
        const displayName = raw(form, "display_name").trim();
        if (usersRepo.byUsername(ctx.db, username)) errors.username = "该用户名已存在。";
        if (!errors.allowedAccounts && grants.accounts.present
          && !accountsExist(ctx.db, grants.accounts.value)) {
          errors.allowedAccounts = "选中的网盘账号不存在。";
        }
        if (Object.keys(errors).length) {
          render(ctx, 422, {
            values: {
              username,
              displayName,
              scopes: scopes.value ?? [],
              allowedAccounts: grants.accounts.present ? grants.accounts.value : [],
              toolPolicy: grants.policy.present ? grants.policy.value : null,
              window: grants.window.present ? grants.window.value : null,
            },
            errors,
          });
          return;
        }
        const id = usersRepo.create(ctx.db, {
          username,
          displayName,
          passwordHash: hashPassword(raw(form, "password")),
          scopes: scopes.value,
          toolPolicy: grants.policy.present ? grants.policy.value : null,
          allowedAccounts: grants.accounts.present ? grants.accounts.value : [],
          window: grants.window.present ? grants.window.value : null,
        });
        writeAudit(ctx, "user.create", {
          userId: id,
          username,
          scopes: scopes.value,
          accounts: grants.accounts.present ? grants.accounts.value : [],
        });
        redirect(ctx.res, withDone("/users", "user.create"));
      },
    },
    {
      method: "POST",
      match: (path) => /^\/users\/\d+$/.test(path),
      handler: async (ctx) => {
        const form = await csrfForm(ctx);
        if (!form) return;
        const id = pathId(ctx.url.pathname);
        const user = id ? usersRepo.get(ctx.db, id) : null;
        if (!user) throw new NotFound("用户不存在");

        const scopes = parseScopes(form);
        const grants = parseGrantForms(form);
        const errors = { ...grants.errors };
        if (!scopes.ok) errors.form = scopes.error;
        else if (scopes.present && scopes.value.length === 0) errors.form = "至少选择一个 scope。";
        const displayError = displayNameError(form);
        if (displayError) errors.displayName = displayError;
        if (!errors.allowedAccounts && grants.accounts.present
          && !accountsExist(ctx.db, grants.accounts.value)) {
          errors.allowedAccounts = "选中的网盘账号不存在。";
        }
        if (Object.keys(errors).length) {
          render(ctx, 422, { errors });
          return;
        }

        // Only keys present in this POST are written. A later partial save (for
        // example a token-policy edit that omits accounts) preserves the rest.
        const patch = {};
        if (form.has("display_name")) patch.displayName = raw(form, "display_name").trim();
        if (scopes.present) patch.scopes = scopes.value;
        if (grants.accounts.present) patch.allowedAccounts = grants.accounts.value;
        if (grants.policy.present) patch.toolPolicy = grants.policy.value;
        if (grants.window.present) patch.window = grants.window.value;
        usersRepo.update(ctx.db, id, patch);
        writeAudit(ctx, "user.update", {
          userId: id,
          username: user.username,
          scopes: scopes.present ? scopes.value : "unchanged",
          accounts: grants.accounts.present ? grants.accounts.value : "unchanged",
        });
        redirect(ctx.res, withDone("/users", "user.update"));
      },
    },
    {
      method: "POST",
      match: (path) => /^\/users\/\d+\/(password|reset-password)$/.test(path),
      handler: (ctx) => resetPassword(ctx),
    },
    {
      method: "POST",
      match: (path) => /^\/users\/\d+\/(toggle|enable|disable)$/.test(path),
      handler: (ctx) => {
        const action = ctx.url.pathname.split("/")[3];
        return setEnabled(ctx, action === "enable" ? true : action === "disable" ? false : null);
      },
    },
    {
      method: "POST",
      match: (path) => /^\/users\/\d+\/delete$/.test(path),
      handler: async (ctx) => {
        const form = await csrfForm(ctx);
        if (!form) return;
        const id = pathId(ctx.url.pathname);
        const user = id ? usersRepo.get(ctx.db, id) : null;
        if (!user) throw new NotFound("用户不存在");
        const confirm = raw(form, "confirm_name").trim();
        if (confirm !== user.username) {
          render(ctx, 422, { errors: { form: "请输入完整用户名以确认删除。" } });
          return;
        }
        oauthRepo.tokens.revokeUserFamilies(ctx.db, id);
        revokeSubjectSessions(ctx.db, ctx.config, `user:${id}`);
        usersRepo.remove(ctx.db, id);
        writeAudit(ctx, "user.delete", { userId: id, username: user.username });
        redirect(ctx.res, withDone("/users", "user.delete"));
      },
    },
  ];
}
