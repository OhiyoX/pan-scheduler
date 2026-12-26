import { randomBytes } from "node:crypto";
import * as accountsRepo from "../../db/repositories/accounts.mjs";
import * as auditRepo from "../../db/repositories/audit.mjs";
import * as credentialsRepo from "../../db/repositories/webdav-credentials.mjs";
import { decryptText, deriveKeys, encryptText, hashPassword } from "../../auth/crypto.mjs";
import { safeRemotePath } from "../../util/paths.mjs";
import { HubError, NotFound } from "../../util/errors.mjs";
import { publicBaseUrl } from "../../oauth/base-url.mjs";
import { syncUsersFile } from "../webdav-users.mjs";
import { layout } from "../views/layout.mjs";
import { webdavPage } from "../views/webdav.mjs";
import { providerRows } from "./providers.mjs";
import { csrfForm, formValue, pathId, redirect, sendHtml, sendJson } from "./common.mjs";

const USERNAME = /^[a-z0-9][a-z0-9._-]{2,31}$/;

// 32 random bytes (43 base64url characters) per credential: the password is the
// only secret in front of a whole drive. It stays viewable, so the row keeps an
// encrypted copy next to the scrypt hash.
function newPassword() {
  return randomBytes(32).toString("base64url");
}

function passwordKey(config) {
  if (!config?.appSecret) throw new HubError("CONFIG_ERROR", "missing APP_SECRET", 500);
  return deriveKeys(config.appSecret).webdavKey;
}

function sealPassword(config, password) {
  return encryptText(passwordKey(config), password);
}

function openPassword(config, blob) {
  try {
    return decryptText(passwordKey(config), blob);
  } catch {
    // A changed APP_SECRET (or a corrupt row) must not become a 500: the hash
    // still authenticates, and rotating replaces both copies.
    throw new HubError(
      "WEBDAV_PASSWORD_UNAVAILABLE",
      "无法解密这份密码（APP_SECRET 可能已更换）；轮换密码后可重新查看。",
      409,
    );
  }
}

// The endpoint the operator copies must be the address clients really reach:
// PUBLIC_BASE_URL wins, otherwise the request's own scheme and host (the
// gateway refuses plain HTTP, so a hardcoded `http://` was a wrong endpoint).
function baseUrl(ctx) {
  return publicBaseUrl(ctx.config ?? {}, ctx.req);
}

function accountsFor(db) {
  return accountsRepo.list(db).map((row) => ({
    id: Number(row.id), provider: row.provider, name: row.name, status: row.status,
  }));
}

function writeAudit(ctx, action, payload, result = "ok") {
  auditRepo.write(ctx.db, {
    actor: ctx.session?.username ?? "admin", action, payload, result,
  });
}

// The row, its audit record and the derived users.json are one unit of work.
// The audit write comes before the export, so a refused audit leaves no file
// behind, and any failure rolls the row back instead of leaving the table and
// the container's file describing different states. A throw here is a 500: the
// operator must never see "created" for a credential the log does not know.
function applyChange(ctx, config, change) {
  return auditRepo.inTransaction(ctx.db, () => {
    const result = change();
    syncUsersFile(ctx.db, config ?? ctx.config);
    return result;
  });
}

function render(ctx, status, opts = {}) {
  const body = webdavPage({
    rows: credentialsRepo.list(ctx.db),
    accounts: accountsFor(ctx.db),
    providers: providerRows(ctx.db),
    csrf: ctx.csrf,
    baseUrl: baseUrl(ctx),
    created: opts.created ?? null,
    errors: opts.errors ?? {},
    values: opts.values ?? {},
    done: opts.done ?? "",
  });
  sendHtml(ctx.res, status, layout({
    title: "WebDAV", csrf: ctx.csrf, current: "/webdav", db: ctx.db, body,
  }));
}

function readFormValues(form) {
  return {
    // No silent lowercasing: the operator types this username into the client
    // too, so the stored name must be exactly the accepted form.
    username: formValue(form, "username"),
    accountId: formValue(form, "account"),
    root: formValue(form, "root") || "/",
    readOnly: formValue(form, "read_only") === "1",
  };
}

function validate(ctx, values, { existingId = null } = {}) {
  const errors = {};
  if (!USERNAME.test(values.username)) {
    errors.username = "用户名需小写字母/数字开头，3–32 位，可含 . _ -。";
  } else if (credentialsRepo.byUsername(ctx.db, values.username)
    && Number(credentialsRepo.byUsername(ctx.db, values.username).id) !== Number(existingId)) {
    errors.username = "该用户名已存在。";
  }
  // `all` is a mode, not an account id: the virtual root has no account to
  // bind and no path to choose.
  if (values.accountId === "all") {
    values.root = "/";
    return { errors, account: null, scope: "all" };
  }
  const account = accountsRepo.get(ctx.db, Number(values.accountId));
  if (!account) {
    errors.account = "请选择一个有效的网盘账号。";
  } else if (account.status !== "ok") {
    errors.account = "该账号当前不可用，请先在账号页恢复。";
  }
  try {
    values.root = safeRemotePath(values.root, { label: "根路径" });
  } catch (error) {
    errors.root = error.message;
  }
  return { errors, account, scope: "account" };
}

export function createWebdavRoutes({ config } = {}) {
  return [
    {
      method: "GET",
      match: (path) => path === "/webdav",
      handler: (ctx) => {
        render(ctx, 200, { done: ctx.url.searchParams.get("done") ?? "" });
      },
    },
    {
      method: "POST",
      match: (path) => path === "/webdav/credentials",
      handler: async (ctx) => {
        const form = await csrfForm(ctx);
        if (!form) return;
        const values = readFormValues(form);
        const { errors, account, scope } = validate(ctx, values);
        const isAll = scope === "all";
        if (Object.keys(errors).length || (!isAll && !account)) {
          render(ctx, 422, { values, errors });
          return;
        }
        const password = newPassword();
        const created = applyChange(ctx, config, () => {
          const id = credentialsRepo.create(ctx.db, {
            username: values.username,
            passwordHash: hashPassword(password),
            passwordEnc: sealPassword(ctx.config, password),
            scope,
            provider: isAll ? null : account.provider,
            accountId: isAll ? null : account.id,
            rootPath: isAll ? "/" : values.root,
            readOnly: values.readOnly,
          });
          writeAudit(ctx, "webdav.credential.create", {
            id, username: values.username, scope,
            provider: isAll ? null : account.provider,
            accountId: isAll ? null : account.id,
            root: isAll ? "/" : values.root, readOnly: values.readOnly,
          });
          return { username: values.username, password };
        });
        render(ctx, 201, { created });
      },
    },
    {
      method: "GET",
      match: (path) => /^\/webdav\/credentials\/\d+\/password$/.test(path),
      handler: (ctx) => {
        const id = pathId(ctx.url.pathname, 3);
        const row = id ? credentialsRepo.get(ctx.db, id) : null;
        if (!row) throw new NotFound("WebDAV 凭据不存在");
        if (!row.password_enc) {
          throw new HubError(
            "WEBDAV_PASSWORD_UNAVAILABLE",
            "这份凭据创建于旧版本，没有保存可查看的密码；轮换密码后即可查看。",
            409,
          );
        }
        const password = openPassword(ctx.config, row.password_enc);
        // The password itself is never in the audit payload.
        writeAudit(ctx, "webdav.credential.reveal", { id, username: row.username });
        sendJson(ctx.res, 200, { username: row.username, password });
      },
    },
    {
      method: "POST",
      match: (path) => /^\/webdav\/credentials\/\d+\/rotate$/.test(path),
      handler: async (ctx) => {
        const form = await csrfForm(ctx);
        if (!form) return;
        const id = pathId(ctx.url.pathname, 3);
        const row = id ? credentialsRepo.get(ctx.db, id) : null;
        if (!row) throw new NotFound("WebDAV 凭据不存在");
        const password = newPassword();
        const created = applyChange(ctx, config, () => {
          // rotate() replaces the hash and the encrypted copy together; a row
          // that vanished must not look like success.
          if (!credentialsRepo.rotate(ctx.db, id, hashPassword(password), sealPassword(ctx.config, password))) {
            throw new NotFound("WebDAV 凭据不存在");
          }
          writeAudit(ctx, "webdav.credential.rotate", { id, username: row.username });
          return { username: row.username, password };
        });
        render(ctx, 200, { created });
      },
    },
    {
      method: "POST",
      match: (path) => /^\/webdav\/credentials\/\d+\/revoke$/.test(path),
      handler: async (ctx) => {
        const form = await csrfForm(ctx);
        if (!form) return;
        const id = pathId(ctx.url.pathname, 3);
        const row = id ? credentialsRepo.get(ctx.db, id) : null;
        if (!row) throw new NotFound("WebDAV 凭据不存在");
        applyChange(ctx, config, () => {
          credentialsRepo.remove(ctx.db, id);
          writeAudit(ctx, "webdav.credential.revoke", { id, username: row.username });
        });
        redirect(ctx.res, "/webdav?done=webdav.revoked");
      },
    },
  ];
}
