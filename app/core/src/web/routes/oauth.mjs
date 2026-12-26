import * as auditRepo from "../../db/repositories/audit.mjs";
import * as oauthRepo from "../../db/repositories/oauth.mjs";
import { registerClient } from "../../oauth/provider.mjs";
import { NotFound } from "../../util/errors.mjs";
import { layout } from "../views/layout.mjs";
import { oauthAdminPage } from "../views/oauth.mjs";
import {
  safeParseWindow, parseToolPolicy,
} from "../views/grants.mjs";
import { withDone } from "../feedback.mjs";
import { csrfForm, pathId, redirect, sendHtml } from "./common.mjs";

function raw(form, name) {
  return String(form.get(name) ?? "");
}

function render(ctx, status, extra = {}) {
  const clients = oauthRepo.clients.list(ctx.db);
  const names = new Map(clients.map((client) => [client.client_id, client.client_name]));
  const tokens = oauthRepo.tokens.listActive(ctx.db, {})
    .map((token) => ({ ...token, client_name: names.get(token.client_id) ?? token.client_id }));
  sendHtml(ctx.res, status, layout({
    title: "OAuth",
    current: "/oauth",
    csrf: ctx.csrf,
    db: ctx.db,
    body: oauthAdminPage({
      clients,
      tokens,
      csrf: ctx.csrf,
      values: extra.values ?? {},
      errors: extra.errors ?? {},
      created: extra.created ?? null,
      params: ctx.url.searchParams,
    }),
  }));
}

function parseGrants(form) {
  const errors = {};
  const policy = parseToolPolicy(form);
  if (!policy.ok) errors.toolPolicy = policy.error;
  const window = safeParseWindow(form);
  if (!window.ok) errors.window = window.error;
  return { errors, policy, window };
}

function grantPatch(grants) {
  const patch = {};
  if (grants.policy.present) patch.toolPolicy = grants.policy.value;
  if (grants.window.present) patch.window = grants.window.value;
  return patch;
}

function emptyPolicy(value) {
  return value === null || value === undefined
    || (Array.isArray(value) && value.length === 0);
}

function policyNarrows(current, next) {
  if (Array.isArray(next) && next.length === 1 && next[0] === "__none__") return true;
  if (emptyPolicy(current)) return true;
  if (emptyPolicy(next)) return false;
  if (!Array.isArray(current) || !Array.isArray(next)) return true;
  return next.every((entry) => {
    if (typeof entry === "string") return current.includes(entry);
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
    // A plain tool name can be narrowed to a rule with arguments.
    if (current.some((item) => typeof item === "string" && item === entry.tool)) return true;
    return current.some((item) => {
      if (!item || typeof item !== "object" || item.tool !== entry.tool) return false;
      const before = item.args ?? {};
      const after = entry.args ?? {};
      // Every old argument must still be pinned to the same value; extra
      // arguments can only make the rule narrower.
      return Object.keys(before).every((key) =>
        Object.prototype.hasOwnProperty.call(after, key)
        && JSON.stringify(after[key]) === JSON.stringify(before[key]));
    });
  });
}

function windowNarrows(current, next) {
  if (!current || Object.keys(current).length === 0) return true;
  if (!next || Object.keys(next).length === 0) return false;
  // A missing tz means the default Asia/Shanghai; changing it can move the
  // allowed hours in either direction, so it is not a narrowing on its own.
  if (String(current.tz || "Asia/Shanghai") !== String(next.tz || "Asia/Shanghai")) return false;
  for (const key of ["tz", "start", "end", "from", "until"]) {
    if (!Object.prototype.hasOwnProperty.call(current, key)) continue;
    if (!Object.prototype.hasOwnProperty.call(next, key)) return false;
    if (String(next[key]) !== String(current[key])) return false;
  }
  if (Array.isArray(current.days)) {
    if (!Array.isArray(next.days)) return false;
    if (!next.days.every((day) => current.days.map(Number).includes(Number(day)))) return false;
  }
  return true;
}

function audit(ctx, action, payload, result = "ok") {
  auditRepo.write(ctx.db, {
    actor: ctx.session?.username ?? "admin",
    action,
    payload,
    result,
  });
}

export function createOAuthAdminRoutes() {
  return [
    {
      method: "GET",
      match: (path) => path === "/oauth",
      handler: (ctx) => render(ctx, 200),
    },
    {
      method: "POST",
      match: (path) => path === "/oauth",
      handler: async (ctx) => {
        const form = await csrfForm(ctx);
        if (!form) return;
        const clientName = raw(form, "client_name").trim() || raw(form, "name").trim();
        const redirects = [
          ...form.getAll("redirect_uris"),
          ...form.getAll("redirect_uri"),
        ].flatMap((value) => String(value).split(/[\s,]+/).filter(Boolean));
        const authMethod = raw(form, "auth_method")
          || raw(form, "token_endpoint_auth_method")
          || "none";
        const grants = parseGrants(form);
        const errors = { ...grants.errors };
        if (!clientName) errors.clientName = "请填写应用名称。";
        if (!redirects.length) errors.redirectUris = "至少填写一个 redirect URI。";
        if (Object.keys(errors).length) {
          render(ctx, 422, {
            values: {
              clientName, redirectUris: redirects.join("\n"), authMethod,
              toolPolicy: grants.policy.present ? grants.policy.value : null,
              window: grants.window.present ? grants.window.value : null,
            },
            errors,
          });
          return;
        }

        let created;
        try {
          created = registerClient(ctx.db, {
            client_name: clientName,
            redirect_uris: redirects,
            token_endpoint_auth_method: authMethod,
          });
        } catch (error) {
          // registerClient carries the RFC 7591 wording for redirect URIs and
          // the client-count ceiling. It is safe to show; nothing internal.
          render(ctx, error.status === 429 ? 429 : 422, {
            values: {
              clientName, redirectUris: redirects.join("\n"), authMethod,
              toolPolicy: grants.policy.present ? grants.policy.value : null,
              window: grants.window.present ? grants.window.value : null,
            },
            errors: { form: error.message || "无法创建应用。" },
          });
          return;
        }
        const row = oauthRepo.clients.byClientId(ctx.db, created.client_id);
        const patch = grantPatch(grants);
        if (Object.keys(patch).length) oauthRepo.clients.setGrants(ctx.db, row.id, patch);
        audit(ctx, "oauth.client.register", {
          client_id: created.client_id,
          client_name: clientName,
          auth_method: authMethod,
        });
        // The secret lives in this response only; the database has its hash.
        render(ctx, 200, {
          created: {
            clientId: created.client_id,
            clientSecret: created.client_secret ?? null,
          },
        });
      },
    },
    {
      method: "POST",
      match: (path) => /^\/oauth\/\d+\/grants$/.test(path),
      handler: async (ctx) => {
        const form = await csrfForm(ctx);
        if (!form) return;
        const id = pathId(ctx.url.pathname);
        const client = id ? oauthRepo.clients.get(ctx.db, id) : null;
        if (!client) throw new NotFound("应用不存在");
        const grants = parseGrants(form);
        if (Object.keys(grants.errors).length) {
          render(ctx, 422, { errors: grants.errors });
          return;
        }
        const patch = grantPatch(grants);
        if (Object.keys(patch).length) oauthRepo.clients.setGrants(ctx.db, id, patch);
        audit(ctx, "oauth.client.update", {
          client_id: client.client_id,
          client_name: client.client_name,
        });
        redirect(ctx.res, withDone("/oauth", "oauth.client.update"));
      },
    },
    {
      method: "POST",
      match: (path) => /^\/oauth\/\d+\/(revoke-tokens|revoke)$/.test(path),
      handler: async (ctx) => {
        const form = await csrfForm(ctx);
        if (!form) return;
        const id = pathId(ctx.url.pathname);
        const client = id ? oauthRepo.clients.get(ctx.db, id) : null;
        if (!client) throw new NotFound("应用不存在");
        const count = oauthRepo.tokens.revokeForClient(ctx.db, client.client_id);
        audit(ctx, "oauth.token.revoke", {
          client_id: client.client_id, client_name: client.client_name, count, scope: "all",
        });
        redirect(ctx.res, withDone("/oauth", "oauth.tokens.revoke"));
      },
    },
    {
      method: "POST",
      match: (path) => /^\/oauth\/\d+\/delete$/.test(path),
      handler: async (ctx) => {
        const form = await csrfForm(ctx);
        if (!form) return;
        const id = pathId(ctx.url.pathname);
        const client = id ? oauthRepo.clients.get(ctx.db, id) : null;
        if (!client) throw new NotFound("应用不存在");
        if (raw(form, "confirm_name").trim() !== client.client_name) {
          render(ctx, 422, { errors: { form: "请输入完整应用名称以确认删除。" } });
          return;
        }
        oauthRepo.clients.revoke(ctx.db, id);
        oauthRepo.tokens.revokeForClient(ctx.db, client.client_id);
        audit(ctx, "oauth.client.delete", {
          client_id: client.client_id, client_name: client.client_name,
        });
        redirect(ctx.res, withDone("/oauth", "oauth.client.delete"));
      },
    },
    {
      method: "POST",
      match: (path) => /^\/oauth\/tokens?\/\d+\/grants$/.test(path),
      handler: async (ctx) => {
        const form = await csrfForm(ctx);
        if (!form) return;
        const id = Number(ctx.url.pathname.split("/")[3]);
        const token = Number.isInteger(id) && id > 0 ? oauthRepo.tokens.getById(ctx.db, id) : null;
        if (!token) throw new NotFound("令牌不存在");
        const grants = parseGrants(form);
        if (Object.keys(grants.errors).length) {
          render(ctx, 422, { errors: grants.errors });
          return;
        }
        // A corrupt column keeps its value unless this POST explicitly picks a
        // replacement (the editor defaults to "keep"). Replacing it is allowed;
        // an ordinary save must never write NULL over it. Check every live row
        // in the family, because the edit is written to all of them.
        const family = oauthRepo.tokens.listFamily(ctx.db, token.family_id)
          .filter((row) => row.revoked_at === null || row.revoked_at === undefined);
        if (grants.policy.present) {
          for (const row of family) {
            if (row.capabilitiesCorrupt) continue;
            if (!policyNarrows(row.capabilities, grants.policy.value)) {
              render(ctx, 422, { errors: { toolPolicy: "令牌级工具权限只能收窄，不能放宽。" } });
              return;
            }
          }
        }
        if (grants.window.present) {
          for (const row of family) {
            if (row.windowCorrupt) continue;
            if (!windowNarrows(row.window, grants.window.value)) {
              render(ctx, 422, { errors: { window: "令牌级时间窗只能收窄，不能放宽。" } });
              return;
            }
          }
        }
        const patch = {};
        if (grants.policy.present) patch.capabilities = grants.policy.value;
        if (grants.window.present) patch.window = grants.window.value;
        if (Object.keys(patch).length) oauthRepo.tokens.setFamilyGrants(ctx.db, token.family_id, patch);
        audit(ctx, "oauth.token.grants", {
          token_id: id,
          client_id: token.client_id,
          prefix: token.prefix,
          tools: grants.policy.present && grants.policy.value ? grants.policy.value.length : 0,
        });
        redirect(ctx.res, withDone("/oauth", "oauth.token.grants"));
      },
    },
  ];
}
