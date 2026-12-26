import * as accountsRepo from "../../db/repositories/accounts.mjs";
import * as auditRepo from "../../db/repositories/audit.mjs";
import * as providersRepo from "../../db/repositories/providers.mjs";
import { decryptText, deriveKeys, encryptText } from "../../auth/crypto.mjs";
import { HubError, NotFound } from "../../util/errors.mjs";
import { layout } from "../views/layout.mjs";
import { accountsPage } from "../views/accounts.mjs";
import { withDone } from "../feedback.mjs";
import { csrfForm, formValue, pathId, redirect, sendHtml, sendJson } from "./common.mjs";
import { verifyCsrf } from "../auth.mjs";
import { providerRows } from "./providers.mjs";

function checkErrorCopy(error) {
  const code = error?.code;
  if (code === "AUTH_EXPIRED") return "凭据无效或已过期";
  if (code === "RATE_LIMITED") return "网盘接口限流，请稍后重试";
  return "无法验证凭据";
}

// Mutations are audited at the route boundary, the same convention the MCP
// tools use. Payloads carry ids/provider/name only: the cookie is never
// written to audit_log.
function auditWrite(ctx, action, payload) {
  auditRepo.write(ctx.db, {
    actor: ctx.session?.username ?? "unknown",
    action,
    payload,
  });
}

function quotaOf(result) {
  const total = result?.quota_total ?? result?.quota?.total;
  const used = result?.quota_used ?? result?.quota?.used;
  return [
    Number.isFinite(Number(total)) ? Number(total) : null,
    Number.isFinite(Number(used)) ? Number(used) : null,
  ];
}

async function checkCredential(registry, provider, cookie) {
  const client = registry?.get?.(provider);
  if (!client) {
    throw Object.assign(new Error("adapter unavailable"), { code: "ADAPTER_UNAVAILABLE" });
  }
  return client.call("POST", "/v1/account/check", { credential: cookie });
}

function render(ctx, status, { values = {}, errors = {}, cookieErrors = {} } = {}) {
  const body = accountsPage({
    accounts: accountsRepo.list(ctx.db),
    providers: providerRows(ctx.db),
    csrf: ctx.csrf,
    values,
    errors,
    cookieErrors,
    params: ctx.url?.searchParams ?? null,
  });
  sendHtml(ctx.res, status, layout({
    title: "账号", csrf: ctx.csrf, current: "/accounts", body, db: ctx.db,
  }));
}



// A JSON body for the drawer's fetch calls: bounded, and an empty body is fine
// because the CSRF token may arrive in the header instead.
async function readJsonBody(req, limit = 8192) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HubError("FIELD_TOO_LARGE", "请求体过大", 413);
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HubError("VALIDATION_ERROR", "请求体不是合法 JSON", 400);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HubError("VALIDATION_ERROR", "请求体必须是 JSON 对象", 400);
  }
  return parsed;
}

// QR login talks to the adapter without an account: the phone logs in, and the
// resulting cookie is what creates the account. The capability is still gated.
async function requireQr(registry, provider) {
  const client = registry?.get?.(provider);
  if (!client) {
    throw Object.assign(new Error("adapter unavailable"), { code: "ADAPTER_UNAVAILABLE" });
  }
  if (typeof registry.can === "function" && !registry.can(provider, "account.qr")) {
    throw Object.assign(new Error("provider cannot log in by QR"), { code: "CAPABILITY_UNSUPPORTED" });
  }
  return client;
}

function qrErrorCopy(error) {
  if (error?.code === "CAPABILITY_UNSUPPORTED") return "该服务商不支持扫码登录。";
  if (error?.code === "ADAPTER_UNAVAILABLE") return "网盘适配器暂不可用，请稍后重试。";
  return error?.message || "无法生成登录二维码，请稍后重试。";
}

export function createAccountRoutes() {
  return [
    {
      method: "GET",
      match: (path) => path === "/accounts",
      handler: (ctx) => render(ctx, 200),
    },
    {
      // Check one account with its stored cookie and refresh quota/status. The
      // cookie never leaves the hub: the response carries numbers only.
      method: "POST",
      match: (path) => /^\/api\/v1\/accounts\/\d+\/check$/.test(path),
      handler: async (ctx) => {
        const token = String(ctx.req.headers["x-csrf-token"] ?? "");
        if (!verifyCsrf(ctx.config, ctx.session, token)) {
          return sendJson(ctx.res, 403, { error: "CSRF", message: "会话校验失败，请刷新页面重试。" });
        }
        const id = Number(ctx.url.pathname.split("/")[4]);
        const account = accountsRepo.get(ctx.db, id);
        if (!account) return sendJson(ctx.res, 404, { error: "NOT_FOUND", message: "账号不存在" });
        if (account.status === "disabled") {
          return sendJson(ctx.res, 200, { accountId: id, status: "disabled", skipped: true });
        }
        const decrypt = ctx.services.decryptCredential
          ?? ((blob) => decryptText(deriveKeys(ctx.config.appSecret).cookieKey, blob));
        let credential;
        try {
          credential = decrypt(account.credential_enc);
        } catch {
          accountsRepo.markChecked(ctx.db, id, "auth_error");
          return sendJson(ctx.res, 422, { accountId: id, status: "auth_error", error: "凭据无法解密，请重新保存 Cookie" });
        }
        const client = ctx.services.registry?.get?.(account.provider);
        if (!client) {
          return sendJson(ctx.res, 404, { accountId: id, status: "error", error: "adapter 未注册" });
        }
        const started = Date.now();
        try {
          const result = await client.call("POST", "/v1/account/check", { credential });
          const [quotaTotal, quotaUsed] = quotaOf(result);
          accountsRepo.setQuota(ctx.db, id, quotaTotal, quotaUsed);
          accountsRepo.setStatus(ctx.db, id, "ok");
          auditWrite(ctx, "account.check", { accountId: id, provider: account.provider, method: "api" });
          return sendJson(ctx.res, 200, {
            accountId: id,
            status: "ok",
            quotaTotal,
            quotaUsed,
            latencyMs: Date.now() - started,
            checkedAt: Date.now(),
          });
        } catch (error) {
          // A dead cookie is an auth state, not a transient error: the row must
          // stop claiming to be usable.
          const authFailed = error?.code === "AUTH_EXPIRED" || error?.code === "CREDENTIAL_INVALID";
          accountsRepo.markChecked(ctx.db, id, authFailed ? "auth_error" : "error");
          auditWrite(ctx, "account.check", { accountId: id, provider: account.provider, method: "api" }, "error");
          return sendJson(ctx.res, 502, {
            accountId: id,
            status: authFailed ? "auth_error" : "error",
            latencyMs: Date.now() - started,
            error: authFailed ? "凭据失效，请重新登录或更新 Cookie" : (error?.message ?? "检查失败"),
            checkedAt: Date.now(),
          });
        }
      },
    },
    {
      // JSON variant of the QR start, used by the add-account drawer so the
      // ticket can be rendered inline instead of on its own page.
      method: "POST",
      match: (path) => path === "/api/v1/accounts/qr",
      handler: async (ctx) => {
        const body = await readJsonBody(ctx.req);
        const token = String(ctx.req.headers["x-csrf-token"] ?? body.csrf ?? "");
        if (!verifyCsrf(ctx.config, ctx.session, token)) {
          return sendJson(ctx.res, 403, { status: "forbidden", message: "会话校验失败，请刷新页面重试。" });
        }
        const provider = String(body.provider || "baidu");
        try {
          const client = await requireQr(ctx.services.registry, provider);
          const started = await client.call("POST", "/v1/account/qr/start", {});
          return sendJson(ctx.res, 200, {
            status: "started",
            token: started.token,
            image: started.image,
            expires_in: started.expires_in,
            provider,
          });
        } catch (error) {
          return sendJson(ctx.res, 502, { status: "error", message: qrErrorCopy(error) });
        }
      },
    },
    {
      // Poll one ticket. On confirmation the adapter hands back the cookie set;
      // it is encrypted into a new account and never echoed to the browser.
      method: "GET",
      match: (path) => path.startsWith("/api/v1/accounts/qr/"),
      handler: async (ctx) => {
        let token;
        try {
          token = decodeURIComponent(ctx.url.pathname.slice("/api/v1/accounts/qr/".length));
        } catch {
          return sendJson(ctx.res, 400, { status: "invalid", message: "无效的登录标识" });
        }
        const provider = ctx.url.searchParams.get("provider") || "baidu";
        // ?account=N re-logs an account that already exists: same scan, but the
        // credential replaces that row instead of adding a second one. Without
        // it, scanning always creates (the add-account flow).
        const reauthId = Number(ctx.url.searchParams.get("account")) || 0;
        if (!/^[a-f0-9]{32}$/i.test(token)) {
          return sendJson(ctx.res, 400, { status: "invalid", message: "无效的登录标识" });
        }
        let polled;
        try {
          const client = await requireQr(ctx.services.registry, provider);
          polled = await client.call("POST", "/v1/account/qr/poll", { token });
        } catch (error) {
          return sendJson(ctx.res, 502, { status: "error", message: qrErrorCopy(error) });
        }
        if (polled?.status !== "confirmed" || !polled.credential) {
          return sendJson(ctx.res, 200, {
            status: polled?.status ?? "waiting",
            message: polled?.message ?? null,
          });
        }

        const { db } = ctx;
        if (reauthId) {
          const existing = accountsRepo.get(db, reauthId);
          if (!existing) return sendJson(ctx.res, 404, { status: "invalid", message: "账号不存在" });
          if (existing.provider !== provider) {
            return sendJson(ctx.res, 422, { status: "invalid", message: "扫码的服务商与该账号不一致" });
          }
          // updateCookie also clears a previous auth_error: the new credential is
          // known good only when the adapter says so, so it is checked right after.
          accountsRepo.updateCookie(db, reauthId, encryptText(deriveKeys(ctx.config.appSecret).cookieKey, polled.credential));
          auditWrite(ctx, "account_login_qr", { provider, accountId: reauthId, method: "qr", mode: "reauth" });
          return sendJson(ctx.res, 200, { status: "confirmed", accountId: reauthId, updated: true });
        }
        const base = String(polled.display_name || `${provider}-扫码`).trim() || `${provider}-扫码`;
        let name = base;
        for (let attempt = 2; accountsRepo.list(db).some((row) => row.provider === provider && row.name === name); attempt += 1) {
          name = `${base} (${attempt})`;
        }
        const accountId = accountsRepo.create(db, {
          provider,
          name,
          credentialEnc: encryptText(deriveKeys(ctx.config.appSecret).cookieKey, polled.credential),
        });
        auditWrite(ctx, "account_login_qr", { provider, accountId, method: "qr" });
        return sendJson(ctx.res, 200, { status: "confirmed", accountId });
      },
    },
    {
      method: "POST",
      match: (path) => path === "/accounts",
      handler: async (ctx) => {
        const form = await csrfForm(ctx);
        if (!form) return;
        const { db, services } = ctx;
        const provider = formValue(form, "provider");
        const name = formValue(form, "name");
        // Never trimmed into the page or logs: the cookie is only encrypted.
        const cookie = String(form.get("cookie") ?? "").trim();

        const errors = {};
        if (!provider) errors.provider = "请选择服务商。";
        else if (!providersRepo.get(db, provider)) errors.provider = "该服务商尚未上线，请先在服务商页确认。";
        if (!name) errors.name = "请填写账号名称。";
        if (!cookie) errors.cookie = "请粘贴 Cookie。";
        if (Object.keys(errors).length) {
          render(ctx, 422, { values: { provider, name }, errors });
          return;
        }
        if (accountsRepo.list(db).some((row) => row.provider === provider && row.name === name)) {
          render(ctx, 422, { values: { provider, name }, errors: { name: "同名账号已存在。" } });
          return;
        }

        let result;
        try {
          result = await checkCredential(services.registry, provider, cookie);
        } catch (error) {
          render(ctx, 422, {
            values: { provider, name },
            errors: { cookie: checkErrorCopy(error) },
          });
          return;
        }
        // A client that returns the adapter envelope instead of throwing is
        // still a failed check.
        if (result && result.ok === false) {
          render(ctx, 422, {
            values: { provider, name },
            errors: { cookie: checkErrorCopy({ code: result.code }) },
          });
          return;
        }

        const [quotaTotal, quotaUsed] = quotaOf(result);
        const credentialEnc = encryptText(deriveKeys(ctx.config.appSecret).cookieKey, cookie);
        const id = accountsRepo.create(db, {
          provider, name, credentialEnc, lastCheckedAt: Date.now(),
        });
        accountsRepo.setQuota(db, id, quotaTotal, quotaUsed);
        auditWrite(ctx, "create_account", { id, provider, name });
        redirect(ctx.res, withDone("/accounts", "account.create"));
      },
    },
    {
      method: "POST",
      match: (path) => /^\/accounts\/\d+\/cookie$/.test(path),
      handler: async (ctx) => {
        const form = await csrfForm(ctx);
        if (!form) return;
        const id = pathId(ctx.url.pathname);
        const account = id ? accountsRepo.get(ctx.db, id) : null;
        if (!account) throw new NotFound("账号不存在");
        const cookie = String(form.get("cookie") ?? "").trim();
        if (!cookie) {
          render(ctx, 422, { cookieErrors: { [id]: "请粘贴 Cookie。" } });
          return;
        }

        let result;
        try {
          result = await checkCredential(ctx.services.registry, account.provider, cookie);
        } catch (error) {
          render(ctx, 422, { cookieErrors: { [id]: checkErrorCopy(error) } });
          return;
        }
        if (result && result.ok === false) {
          render(ctx, 422, { cookieErrors: { [id]: checkErrorCopy({ code: result.code }) } });
          return;
        }

        const [quotaTotal, quotaUsed] = quotaOf(result);
        accountsRepo.updateCookie(ctx.db, id, encryptText(
          deriveKeys(ctx.config.appSecret).cookieKey, cookie,
        ));
        accountsRepo.setQuota(ctx.db, id, quotaTotal, quotaUsed);
        accountsRepo.setStatus(ctx.db, id, "ok");
        auditWrite(ctx, "update_account_cookie", {
          id, provider: account.provider, name: account.name,
        });
        redirect(ctx.res, withDone("/accounts", "account.update"));
      },
    },
    {
      method: "POST",
      match: (path) => /^\/accounts\/\d+\/disable$/.test(path),
      handler: async (ctx) => {
        const form = await csrfForm(ctx);
        if (!form) return;
        const id = pathId(ctx.url.pathname);
        const account = id ? accountsRepo.get(ctx.db, id) : null;
        if (!account) throw new NotFound("账号不存在");
        const status = account.status === "disabled" ? "ok" : "disabled";
        accountsRepo.setStatus(ctx.db, id, status);
        auditWrite(ctx, "toggle_account_status", {
          id, provider: account.provider, name: account.name, status,
        });
        redirect(ctx.res, withDone("/accounts", "account.update"));
      },
    },
  ];
}
