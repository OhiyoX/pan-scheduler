import * as accountsRepo from "../../db/repositories/accounts.mjs";
import * as auditRepo from "../../db/repositories/audit.mjs";
import * as tokensRepo from "../../db/repositories/tokens.mjs";
import { hashToken, mintToken } from "../../auth/crypto.mjs";
import { NotFound } from "../../util/errors.mjs";
import { layout } from "../views/layout.mjs";
import { tokensPage } from "../views/tokens.mjs";
import { withDone } from "../feedback.mjs";
import {
  safeParseWindow, parseAccountGrant, parseToolPolicy,
} from "../views/grants.mjs";
import { csrfForm, formValue, pathId, redirect, sendHtml } from "./common.mjs";

const ROLES = new Set(["agent", "admin"]);

function accountsFor(db) {
  try {
    return accountsRepo.list(db).map((row) => ({ id: Number(row.id), provider: row.provider, name: row.name }));
  } catch {
    return [];
  }
}

function render(ctx, status, { values = {}, errors = {}, minted = null } = {}) {
  const body = tokensPage({
    tokens: tokensRepo.list(ctx.db),
    accounts: accountsFor(ctx.db),
    csrf: ctx.csrf,
    values,
    errors,
    minted,
    params: ctx.url.searchParams,
  });
  sendHtml(ctx.res, status, layout({
    title: "令牌", csrf: ctx.csrf, current: "/tokens", body, db: ctx.db,
  }));
}

// A static key defaults to NULL on every layer: "every account / every tool /
// no window" is what tokens issued before migration 011 already mean.
function tokensFormGrants(form) {
  const errors = {};
  const accounts = parseAccountGrant(form, { defaultMode: "all" });
  if (!accounts.ok) errors.allowedAccounts = accounts.error;
  const policy = parseToolPolicy(form);
  if (!policy.ok) errors.toolPolicy = policy.error;
  const window = safeParseWindow(form);
  if (!window.ok) errors.window = window.error;
  return { errors, accounts, policy, window };
}

function patchFor(grants) {
  const patch = {};
  if (grants.accounts.present) patch.allowedAccounts = grants.accounts.value;
  if (grants.policy.present) patch.capabilities = grants.policy.value;
  if (grants.window.present) patch.window = grants.window.value;
  return patch;
}

export function createTokenRoutes() {
  return [
    {
      method: "GET",
      match: (path) => path === "/tokens",
      handler: (ctx) => render(ctx, 200),
    },
    {
      method: "POST",
      match: (path) => path === "/tokens",
      handler: async (ctx) => {
        const form = await csrfForm(ctx);
        if (!form) return;
        const label = formValue(form, "label");
        const role = formValue(form, "role") || "agent";
        const errors = {};
        if (!label) errors.label = "请填写令牌标签。";
        else if (tokensRepo.list(ctx.db).some((row) => row.label === label)) {
          errors.label = "该标签已存在。";
        }
        if (!ROLES.has(role)) errors.role = "请选择有效角色。";
        const grants = tokensFormGrants(form);
        Object.assign(errors, grants.errors);
        if (Object.keys(errors).length) {
          render(ctx, 422, {
            values: {
              label, role,
              allowedAccounts: grants.accounts.present ? grants.accounts.value : null,
              toolPolicy: grants.policy.present ? grants.policy.value : null,
              window: grants.window.present ? grants.window.value : null,
            },
            errors,
          });
          return;
        }

        const token = mintToken();
        const tokenId = tokensRepo.create(ctx.db, {
          label,
          prefix: token.slice(0, 12),
          hash: hashToken(token),
          role,
          allowedAccounts: grants.accounts.present ? grants.accounts.value : null,
        });
        tokensRepo.setGrants(ctx.db, tokenId, patchFor(grants));
        auditRepo.write(ctx.db, {
          actor: "admin",
          action: "token.create",
          payload: { label, role },
        });
        // The raw token is returned exactly once, in this response only.
        render(ctx, 200, { minted: token });
      },
    },
    {
      // 按 token 的授权：能力白名单 + 时间窗（语义对齐 mcp-admin-kit 的 guard）。
      // 两段都是 JSON 文本，留空 = 全部工具 / 不限时；解析失败就不写，避免存进坏策略。
      method: "POST",
      match: (path) => /^\/tokens\/\d+\/grants$/.test(path),
      handler: async (ctx) => {
        const form = await csrfForm(ctx);
        if (!form) return;
        const id = pathId(ctx.url.pathname);
        const row = id ? tokensRepo.list(ctx.db).find((item) => Number(item.id) === id) : null;
        if (!row) throw new NotFound("令牌不存在");

        const grants = tokensFormGrants(form);
        if (Object.keys(grants.errors).length) {
          render(ctx, 422, { errors: grants.errors });
          return;
        }
        // Only keys present in this POST are written. A partial save preserves
        // the other columns, including a corrupt one the editor kept locked.
        const patch = patchFor(grants);
        if (Object.keys(patch).length) tokensRepo.setGrants(ctx.db, id, patch);
        auditRepo.write(ctx.db, {
          actor: "admin",
          action: "token.grants",
          payload: {
            label: row.label,
            capabilities: grants.policy.present && grants.policy.value ? grants.policy.value.length : 0,
            window: grants.window.present && grants.window.value ? Object.keys(grants.window.value).join(",") : null,
            accounts: grants.accounts.present ? grants.accounts.value : "unchanged",
          },
        });
        redirect(ctx.res, withDone("/tokens", "token.grants"));
      },
    },
    {
      method: "POST",
      match: (path) => /^\/tokens\/\d+\/revoke$/.test(path),
      handler: async (ctx) => {
        const form = await csrfForm(ctx);
        if (!form) return;
        const id = pathId(ctx.url.pathname);
        const row = id ? tokensRepo.list(ctx.db).find((item) => Number(item.id) === id) : null;
        if (!row) throw new NotFound("令牌不存在");
        tokensRepo.revoke(ctx.db, id);
        auditRepo.write(ctx.db, {
          actor: "admin",
          action: "token.revoke",
          payload: { label: row.label },
        });
        redirect(ctx.res, withDone("/tokens", "token.revoke"));
      },
    },
  ];
}
