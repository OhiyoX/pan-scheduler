import { createServer as createHttpServer } from "node:http";
import { readFileSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  clientIp, createLoginLimiter, csrfFor, currentSession, clearSessionCookie,
  isSecureRequest, loginUser, parseCookies, revokeSession, sessionCookie, verifyCsrf,
} from "./auth.mjs";
import { createSession, sessionTtlForSubject } from "../auth/session.mjs";
import {
  clearPreauthCookie, consumePreauth, createPreauth, preauthCookie, preauthCsrf,
  readPreauth, verifyPreauthCsrf,
} from "../auth/preauth.mjs";
import { consumeRecoveryCode } from "../auth/recovery.mjs";
import { acceptTotpStep, decryptTotpSecret, totpStep } from "../auth/totp.mjs";
import * as settings from "../db/repositories/settings.mjs";
import { loginPage } from "./views/login.mjs";
import { otpPage } from "./views/otp.mjs";
import { dashboardData, dashboardPage } from "./views/dashboard.mjs";
import { layout } from "./views/layout.mjs";
import { mcpHandler } from "../mcp/server.mjs";
import { createOAuthLimiters } from "../oauth/limit.mjs";
import { oauthPublicRoute } from "../oauth/routes.mjs";
import { HubError, NotFound } from "../util/errors.mjs";
import { assetVersion, build } from "../build-info.mjs";
import { error as logError } from "../util/log.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const assetsDir = join(here, "assets");

export const MAX_FORM_BYTES = 1024 * 1024;
const LOGIN_LIMITED = "登录失败次数过多，请 5 分钟后再试。";

// 只允许字母数字、下划线、短横线和单个点；拒绝 `..`、路径分隔符和百分号编码。
const ASSET_NAME = /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$/i;
const ASSET_TYPES = {
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
};

function securityHeaders(res) {
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader("referrer-policy", "same-origin");
  res.setHeader("x-frame-options", "DENY");
  res.setHeader(
    "content-security-policy",
    "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  );
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    ...headers,
  });
  res.end(body);
}

function json(res, status, body, headers = {}) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...headers,
  });
  res.end(JSON.stringify(body));
}

function redirect(res, location) {
  res.writeHead(302, { location });
  res.end();
}

// 提前响应时把请求体读空，避免客户端还在写、连接被重置。
function drain(req) {
  if (!req.readableEnded) req.resume();
}

// Login may return to one place only: an authorization request that started in
// this app, or the user's own account page. Anything absolute,
// protocol-relative or with a backslash is dropped (design §6.4), so `next`
// can never become an open redirect.
export function safeNext(value) {
  if (typeof value !== "string" || value === "") return null;
  if (value.startsWith("//") || value.includes("\\")) return null;
  const allowed = value.startsWith("/authorize?")
    || value === "/account"
    || value.startsWith("/account?")
    || value.startsWith("/account/");
  if (!allowed) return null;
  try {
    const url = new URL(value, "http://localhost");
    if (url.origin !== "http://localhost") return null;
  } catch {
    return null;
  }
  return value;
}

function homeFor(session) {
  return session?.subject === "admin" ? "/" : "/account";
}

const TOTP_NOT_CONFIGURED = "TOTP 未配置或密钥损坏，无法验证。请使用 CLI 重置 TOTP。";
const TOTP_CODE_USED = "该验证码已被使用，请等待下一个验证码。";

// The flag alone decides that a second step is required. A missing or corrupt
// secret is a configuration failure that must not let the password through.
function totpRequired(db, subject) {
  return subject === "admin" && settings.get(db, "admin_totp_enabled") === "1";
}

function totpSecretFor(db, config) {
  const blob = settings.get(db, "admin_totp_secret");
  if (typeof blob !== "string" || blob.trim() === "") return { ok: false };
  try {
    const secret = decryptTotpSecret(config, blob);
    return typeof secret === "string" && secret !== "" ? { ok: true, secret } : { ok: false };
  } catch {
    return { ok: false };
  }
}

function otpNext(next) {
  return next ? `/login/otp?next=${encodeURIComponent(next)}` : "/login/otp";
}

export function readForm(req) {
  return new Promise((resolve, reject) => {
    const tooLarge = () => new HubError("PAYLOAD_TOO_LARGE", "请求体超过 1 MiB 限制", 413);
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > MAX_FORM_BYTES) {
      drain(req);
      reject(tooLarge());
      return;
    }

    const chunks = [];
    let size = 0;
    let settled = false;
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };

    req.on("data", (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_FORM_BYTES) {
        // 停止缓冲但仍读完请求体，让 413 响应能送达客户端。
        drain(req);
        settle(reject, tooLarge());
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => settle(resolve, new URLSearchParams(Buffer.concat(chunks).toString("utf8"))));
    req.on("error", (err) => settle(reject, err));
  });
}

function serveAsset(res, rawPath, url) {
  const name = rawPath.slice("/assets/".length);
  const type = ASSET_TYPES[extname(name).toLowerCase()];
  if (!ASSET_NAME.test(name) || !type) {
    return json(res, 404, { error: "NOT_FOUND", message: "asset not found" });
  }
  let body;
  try {
    body = readFileSync(join(assetsDir, name));
  } catch {
    return json(res, 404, { error: "NOT_FOUND", message: "asset not found" });
  }
  // The page links assets as /assets/x?<hash of the bytes>: that URL can be
  // cached forever, and a new build is a new URL -- no revalidation, no
  // "did you hard-refresh". A bare /assets/x (hand-typed) stays no-cache.
  const versioned = Boolean(url?.searchParams?.has("v"));
  return send(res, 200, body, {
    "content-type": type,
    "cache-control": versioned ? "public, max-age=31536000, immutable" : "no-cache",
  });
}

function originAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

export function createServer({ config, db, services = {} }) {
  const limiter = createLoginLimiter();
  const oauthLimiters = createOAuthLimiters();

  const handler = async (req, res) => {
    securityHeaders(res);
    try {
      const rawPath = String(req.url ?? "/").split("?")[0];
      let url;
      try {
        url = new URL(req.url ?? "/", "http://localhost");
      } catch {
        throw new HubError("BAD_REQUEST", "无法解析请求地址", 400);
      }

      if (url.pathname === "/healthz" && req.method === "GET") {
        return json(res, 200, { status: "ok" }, { "cache-control": "no-store" });
      }

      if (rawPath.startsWith("/assets/")) return serveAsset(res, rawPath, url);

      // Which build is running: the answer to 「上线了吗」 without a shell.
      // Public like /healthz -- it carries no secret, and a deploy check should
      // not need a login.
      if (url.pathname === "/version" && req.method === "GET") {
        return json(res, 200, {
          version: build.version,
          commit: build.commit,
          buildTime: build.buildTime,
          deployedAt: build.deployedAt,
          assetCss: assetVersion("assets/app.css"),
          assetJs: assetVersion("assets/app.js"),
        }, { "cache-control": "no-store" });
      }

      // MCP authenticates with a Bearer token and must not go through the
      // browser session/CSRF flow, so it is mounted before the session check.
      // The webdav container authenticates with a shared token, not a browser
      // session. It is reachable only on the compose network through the edge.
      if (url.pathname === "/internal/dav") {
        if (!services.internalDav) throw new NotFound();
        return await services.internalDav({
          req, res, url, db, config, services,
        });
      }

      if (url.pathname === "/mcp") {
        return await mcpHandler({ req, res, db, config, services });
      }

      const session = currentSession(config, req, db);

      // Discovery, registration, consent and token endpoints live between /mcp
      // and the browser gate: only /authorize needs a session, and /token must
      // never see the login redirect.
      if (await oauthPublicRoute({
        req, res, url, db, config, session, services, limiters: oauthLimiters,
      })) return;

      if (url.pathname === "/login") {
        const next = safeNext(url.searchParams.get("next"));
        if (req.method === "GET") {
          if (session) return redirect(res, next ?? homeFor(session));
          return send(res, 200, loginPage({ csrf: "", next }));
        }
        if (req.method === "POST") {
          if (!originAllowed(req)) {
            drain(req);
            return json(res, 403, { error: "ORIGIN_MISMATCH", message: "请求来源不匹配" });
          }
          const ip = clientIp(req, { trustProxy: Boolean(config.trustProxy) });
          const limit = limiter.check(ip);
          if (limit.limited) {
            drain(req);
            return send(res, 429, loginPage({ error: LOGIN_LIMITED }), {
              "retry-after": String(Math.max(1, Math.ceil(limit.retryAfterMs / 1000))),
            });
          }
          const form = await readForm(req);
          const next = safeNext(form.get("next"));
          const user = loginUser(db, config, form.get("username"), form.get("password"));
          if (!user) {
            limiter.fail(ip);
            return send(res, 401, loginPage({ error: "用户名或密码错误。", next }));
          }
          if (totpRequired(db, user.subject)) {
            // Password passed; the preauth is the only proof of that and it is
            // single-use. The limiter is deliberately not cleared: OTP failures
            // must accumulate across password retries.
            const challenge = createPreauth(db, config, user.subject);
            res.setHeader("set-cookie", preauthCookie(challenge.cookieValue, {
              secure: isSecureRequest(req, { trustProxy: Boolean(config.trustProxy) }),
            }));
            return redirect(res, otpNext(next));
          }
          limiter.clear(ip);
          const ttlMs = sessionTtlForSubject(config, user.subject);
          const { cookieValue } = createSession(db, config, user.subject, {
            revision: user.revision,
            userAgent: req.headers["user-agent"] ?? "",
            ttlMs,
          });
          res.setHeader("set-cookie", sessionCookie(config, cookieValue, {
            secure: isSecureRequest(req, { trustProxy: Boolean(config.trustProxy) }),
            ttlMs,
          }));
          return redirect(res, next ?? homeFor(user));
        }
      }

      // Second step of an administrator login: no session exists yet, so the
      // signed preauth cookie is the state and its nonce signs the CSRF token.
      if (url.pathname === "/login/otp") {
        const next = safeNext(url.searchParams.get("next"));
        if (session) return redirect(res, next ?? homeFor(session));
        const cookieValue = parseCookies(req.headers.cookie).bp_preauth;
        const preauth = readPreauth(config, cookieValue);

        if (req.method === "GET") {
          if (!preauth) {
            return redirect(res, next ? `/login?next=${encodeURIComponent(next)}` : "/login");
          }
          const secretState = totpSecretFor(db, config);
          return send(res, secretState.ok ? 200 : 503, otpPage({
            csrf: preauthCsrf(config, preauth.nonce),
            error: secretState.ok ? "" : TOTP_NOT_CONFIGURED,
            next,
          }));
        }

        if (req.method === "POST") {
          if (!originAllowed(req)) {
            drain(req);
            return json(res, 403, { error: "ORIGIN_MISMATCH", message: "请求来源不匹配" });
          }
          const ip = clientIp(req, { trustProxy: Boolean(config.trustProxy) });
          const limit = limiter.check(ip);
          if (limit.limited) {
            drain(req);
            return send(res, 429, otpPage({
              csrf: preauth ? preauthCsrf(config, preauth.nonce) : "",
              error: LOGIN_LIMITED,
              next,
            }), {
              "retry-after": String(Math.max(1, Math.ceil(limit.retryAfterMs / 1000))),
            });
          }
          const form = await readForm(req);
          const formNext = safeNext(form.get("next")) ?? next;
          if (!preauth) {
            res.setHeader("set-cookie", clearPreauthCookie());
            return redirect(res, formNext ? `/login?next=${encodeURIComponent(formNext)}` : "/login");
          }
          if (!verifyPreauthCsrf(config, preauth, form.get("csrf") || req.headers["x-csrf-token"])) {
            return send(res, 403, otpPage({
              csrf: preauthCsrf(config, preauth.nonce),
              error: "页面已过期或会话不匹配，请刷新后重试。",
              next: formNext,
            }));
          }
          // A missing or corrupt secret is checked before anything is consumed:
          // the password alone never becomes a session, and the operator gets
          // one explicit message instead of a generic "wrong code".
          const secretState = totpSecretFor(db, config);
          if (!secretState.ok) {
            return send(res, 503, otpPage({
              csrf: preauthCsrf(config, preauth.nonce),
              error: TOTP_NOT_CONFIGURED,
              next: formNext,
            }));
          }

          // consume() is one atomic UPDATE and runs before the code is checked:
          // a captured preauth can never buy a second guess.
          if (!consumePreauth(db, preauth)) {
            res.setHeader("set-cookie", clearPreauthCookie());
            return redirect(res, "/login");
          }

          // Every failure gets a fresh nonce: the presented preauth stays
          // consumed (old cookies are dead), but an honest typo can retry.
          const retryOtp = (message) => {
            const retry = createPreauth(db, config, preauth.sub);
            res.setHeader("set-cookie", preauthCookie(retry.cookieValue, {
              secure: isSecureRequest(req, { trustProxy: Boolean(config.trustProxy) }),
            }));
            return send(res, 401, otpPage({
              csrf: retry.csrf, error: message, next: formNext,
            }));
          };

          const supplied = String(form.get("code") ?? "").trim();
          if (/^\d{6}$/.test(supplied)) {
            const step = totpStep(secretState.secret, supplied);
            if (step === null) {
              limiter.fail(ip);
              return retryOtp("验证码错误或已过期，请重新输入。");
            }
            if (!acceptTotpStep(db, step)) {
              // A replay is not a wrong code: do not feed the lockout counter.
              return retryOtp(TOTP_CODE_USED);
            }
          } else if (!consumeRecoveryCode(db, supplied)) {
            limiter.fail(ip);
            return retryOtp("验证码错误或已过期，请重新输入。");
          }

          limiter.clear(ip);
          const ttlMs = sessionTtlForSubject(config, preauth.sub);
          const { cookieValue: sessionValue } = createSession(db, config, preauth.sub, {
            revision: 0,
            userAgent: req.headers["user-agent"] ?? "",
            ttlMs,
          });
          res.setHeader("set-cookie", [
            sessionCookie(config, sessionValue, {
              secure: isSecureRequest(req, { trustProxy: Boolean(config.trustProxy) }),
              ttlMs,
            }),
            clearPreauthCookie(),
          ]);
          return redirect(res, formNext ?? homeFor({ subject: preauth.sub }));
        }
      }

      if (url.pathname === "/logout") {
        if (req.method !== "POST") {
          drain(req);
          return json(res, 405, { error: "METHOD_NOT_ALLOWED", message: "仅支持 POST" }, { allow: "POST" });
        }
        const form = await readForm(req);
        const token = form.get("csrf") || req.headers["x-csrf-token"];
        if (!session || !verifyCsrf(config, session, token)) {
          return json(res, 403, { error: "CSRF_INVALID", message: "会话校验失败，请重新登录" });
        }
        revokeSession(db, config, session.sid);
        res.setHeader("set-cookie", clearSessionCookie());
        return redirect(res, "/login");
      }

      if (!session) {
        drain(req);
        // Clear a stale/revoked cookie so the browser stops sending it.
        res.setHeader("set-cookie", clearSessionCookie());
        return redirect(res, "/login");
      }

      // Route gate (design §9.2): a normal user owns /account only. Everything
      // else -- including pages added later -- redirects there by default.
      if (session.subject !== "admin") {
        const path = url.pathname;
        if (path !== "/account" && !path.startsWith("/account/")) {
          drain(req);
          return redirect(res, "/account");
        }
      }

      if (url.pathname === "/" && req.method === "GET") {
        const computed = dashboardData(db);
        const supplied = typeof services.dashboard === "function"
          ? await services.dashboard(db)
          : services.dashboard ?? null;
        const data = supplied
          ? { ...computed, ...supplied, counts: { ...computed.counts, ...(supplied.counts ?? {}) } }
          : computed;
        return send(res, 200, dashboardPage({ data, csrf: csrfFor(config, session), db }));
      }

      const route = (services.routes ?? []).find(
        (candidate) => candidate.method === req.method && candidate.match(url.pathname),
      );
      if (route) {
        let parsed = null;
        const form = () => (parsed ??= readForm(req));
        return await route.handler({
          req, res, url, form, session,
          csrf: csrfFor(config, session),
          db, config, services, loginLimiter: limiter,
        });
      }

      throw new NotFound();
    } catch (error) {
      drain(req);
      if (res.writableEnded || res.destroyed) return;
      if (res.headersSent) {
        res.destroy();
        return;
      }
      // HubError 只放行 4xx：其余（含 5xx）一律按 500 回应，避免状态码被异常放大。
      if (error instanceof HubError && error.status >= 400 && error.status < 500) {
        // Browser routes get a readable page; `/api` clients keep JSON.
        const path = String(req.url ?? "/").split("?")[0];
        if (error instanceof NotFound && !path.startsWith("/api/")) {
          const session = currentSession(config, req, db);
          return send(res, 404, layout({
            title: "页面不存在",
            csrf: session ? csrfFor(config, session) : "",
            signedIn: Boolean(session),
            db,
            body: `<div class="page-head">
<h1>页面不存在</h1>
<p class="page-note">地址可能已经更改，或记录已被删除。</p>
</div>
<div class="panel panel-narrow">
<p><a href="/">返回概览</a></p>
</div>`,
          }));
        }
        return json(res, error.status, { error: error.code, message: error.message });
      }
      // 结构化、脱敏后的异常详情只写日志，绝不进入响应体。
      logError("http.unhandled", { error });
      if (error instanceof HubError) {
        return json(res, 500, { error: error.code, message: error.message });
      }
      return json(res, 500, { error: "INTERNAL", message: "服务器内部错误" });
    }
  };

  return {
    listen(port = config?.port ?? 0) {
      return new Promise((resolve, reject) => {
        const server = createHttpServer(handler);
        server.once("error", reject);
        server.listen(port, "0.0.0.0", () => {
          server.off("error", reject);
          resolve(server);
        });
      });
    },
  };
}
