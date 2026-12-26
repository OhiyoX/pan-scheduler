// OAuth public endpoints (design §6). Mounted after /mcp and before the browser
// session gate: /token, /register, /revoke and the discovery documents are
// server-to-server, and only a consent GET/POST needs a session.
//
// Everything that leaves here is either a small JSON document or the consent
// page. JSON never leaks an internal message: refusals are the RFC 6749 /
// RFC 7591 error codes with the curated Chinese description from the provider.

import * as accountsRepo from "../db/repositories/accounts.mjs";
import * as auditRepo from "../db/repositories/audit.mjs";
import * as users from "../db/repositories/users.mjs";
import { constantEqual, deriveKeys, signHmac } from "../auth/crypto.mjs";
import { sidHash } from "../auth/session.mjs";
import { HubError } from "../util/errors.mjs";
import { csrfFor, clientIp, verifyCsrf } from "../web/auth.mjs";
import { authorizationErrorPage, consentPage } from "../web/views/consent.mjs";
import { canonicalResource, publicBaseUrl } from "./base-url.mjs";
import { createOAuthLimiters } from "./limit.mjs";
import {
  exchangeCode, issueCode, refreshTokens, registerClient, revokeToken, validateAuthorize,
} from "./provider.mjs";
import { SCOPES, normalizeScopes } from "./scopes.mjs";

const DEFAULT_FORM_BYTES = 16 * 1024;
// A consent page is good for ten minutes: long enough to read, short enough
// that a leaked form cannot be replayed a day later.
const REQUEST_TTL_MS = 10 * 60 * 1000;
const WELL_KNOWN_RESOURCE = "/.well-known/oauth-protected-resource";
const WELL_KNOWN_RESOURCE_MCP = "/.well-known/oauth-protected-resource/mcp";
const WELL_KNOWN_SERVER = "/.well-known/oauth-authorization-server";
const PUBLIC_PATHS = new Set([
  WELL_KNOWN_RESOURCE, WELL_KNOWN_RESOURCE_MCP, WELL_KNOWN_SERVER,
  "/register", "/authorize", "/token", "/revoke",
]);

const fallbackLimiters = createOAuthLimiters();

function json(res, status, body, headers = {}) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    pragma: "no-cache",
    ...headers,
  });
  res.end(JSON.stringify(body));
}

function html(res, status, body) {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    pragma: "no-cache",
  });
  res.end(body);
}

function redirect(res, location) {
  res.writeHead(302, { location, "cache-control": "no-store", pragma: "no-cache" });
  res.end();
}

function drain(req) {
  if (typeof req.resume === "function" && !req.readableEnded) req.resume();
}

function methodNotAllowed(req, res, allow) {
  drain(req);
  json(res, 405, { error: "METHOD_NOT_ALLOWED", error_description: "方法不允许" }, { allow });
}

function formLimit(config) {
  const value = Number(config?.oauthFormBytes);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_FORM_BYTES;
}

function requestIp(req, config) {
  return clientIp(req, { trustProxy: Boolean(config?.trustProxy) });
}

function rateLimited(req, res, hit, { page = false } = {}) {
  drain(req);
  const retryAfterMs = Math.max(1, Number(hit?.retryAfterMs) || 1000);
  const headers = { "retry-after": String(Math.max(1, Math.ceil(retryAfterMs / 1000))) };
  if (page) {
    res.setHeader("retry-after", headers["retry-after"]);
    return html(res, 429, authorizationErrorPage({
      title: "请求过多",
      message: "授权请求过于频繁，请稍后再试。",
    }));
  }
  return json(res, 429, { error: "rate_limited", error_description: "请求过于频繁" }, headers);
}

// Content-Length is a pre-check only: a chunked body still has to be counted,
// and the read stops at the cap instead of buffering an unbounded stream.
function readBody(req, limitBytes) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > limitBytes) {
      drain(req);
      reject(new HubError("invalid_request", `请求体超过 ${limitBytes} 字节限制`, 413));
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
      if (size > limitBytes) {
        drain(req);
        settle(reject, new HubError("invalid_request", `请求体超过 ${limitBytes} 字节限制`, 413));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => settle(resolve, Buffer.concat(chunks)));
    req.on("error", (error) => settle(reject, error));
  });
}

async function readFormBody(req, config) {
  const bytes = await readBody(req, formLimit(config));
  return new URLSearchParams(bytes.toString("utf8"));
}

function splitList(value) {
  return String(value ?? "").split(/[\s,]+/).filter(Boolean);
}

// RFC 7591 clients usually send JSON, but a hand-written curl often sends a
// form. Both end in the same object; a broken JSON body is a client metadata
// error, not a 500.
function parseRegistrationBody(contentType, bytes) {
  const text = bytes.toString("utf8");
  if (/application\/json/i.test(String(contentType ?? ""))) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new HubError("invalid_client_metadata", "请求体不是合法 JSON", 400);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new HubError("invalid_client_metadata", "请求体必须是 JSON 对象", 400);
    }
    return parsed;
  }
  const form = new URLSearchParams(text);
  const out = {};
  for (const key of ["client_name", "token_endpoint_auth_method"]) {
    const value = form.get(key);
    if (value !== null) out[key] = value;
  }
  const redirectUris = form.getAll("redirect_uris").flatMap(splitList);
  if (redirectUris.length) out.redirect_uris = redirectUris;
  const grantTypes = form.getAll("grant_types").flatMap(splitList);
  if (grantTypes.length) out.grant_types = grantTypes;
  return out;
}

function redirectWith(res, redirectUri, params) {
  const target = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) {
    if (value !== null && value !== undefined) target.searchParams.set(key, String(value));
  }
  redirect(res, target.toString());
}

function authorizeErrorRedirect(res, result, code, state = result.state) {
  redirectWith(res, result.redirectUri, { error: code, state });
}

// The refusal before a redirect is trusted: no redirect at all, and a readable
// page (design §6.4 step 1).
function authorizeFailure(res, result) {
  if (result.redirectUri === null) {
    return html(res, 400, authorizationErrorPage({
      title: "授权请求无效",
      message: result.error?.message ?? "授权请求无效",
      detail: "请回到应用重新发起授权。",
    }));
  }
  return authorizeErrorRedirect(res, result, result.error?.code ?? "invalid_request");
}

// ---------------------------------------------------------------------------
// Identity: the session row is the only source (design §9.3).
// ---------------------------------------------------------------------------
function identityFromSession(db, session) {
  if (!session) return null;
  if (session.subject === "admin") {
    return {
      userId: 0, username: "admin", revision: 0, scopes: [...SCOPES], allowedAccounts: null,
    };
  }
  const match = /^user:(\d+)$/.exec(String(session.subject ?? ""));
  if (!match) return null;
  const user = users.get(db, Number(match[1]));
  if (!user || !user.enabled) return null;
  return {
    userId: Number(user.id),
    username: user.username,
    revision: Number(user.revision),
    scopes: user.scopes,
    allowedAccounts: user.allowedAccounts,
  };
}

function ceilingFor(identity) {
  if (identity.userId === 0) return [...SCOPES];
  try {
    return normalizeScopes(identity.scopes);
  } catch {
    // A hand-edited scope column fails closed: no checkbox, no grant.
    return [];
  }
}

function within(scopes, ceiling) {
  return scopes.every((scope) => ceiling.includes(scope));
}

function visibleAccounts(db, identity) {
  const all = (() => {
    try {
      return accountsRepo.list(db).map((row) => ({ id: Number(row.id), provider: row.provider, name: row.name }));
    } catch {
      return [];
    }
  })();
  if (identity.userId === 0) return null;
  if (identity.allowedAccounts === null) return null;
  const allowed = new Set((identity.allowedAccounts ?? []).map(Number));
  return all.filter((account) => allowed.has(account.id));
}

function loginNext(url) {
  return `/login?next=${encodeURIComponent(`${url.pathname}${url.search}`)}`;
}

// The validated authorization request is server-side state the browser cannot
// forge: one HMAC-protected field, bound to the session and to ten minutes.
function signRequest(config, payload) {
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const { oauthRequestKey } = deriveKeys(config.appSecret);
  return `${body}.${signHmac(oauthRequestKey, body)}`;
}

function verifyRequest(config, session, value) {
  if (typeof value !== "string" || value === "") return null;
  const parts = value.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const [body, signature] = parts;
  const { oauthRequestKey } = deriveKeys(config.appSecret);
  if (!constantEqual(signHmac(oauthRequestKey, body), signature)) return null;

  let payload;
  try {
    payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  if (!Number.isFinite(payload.exp) || payload.exp <= Date.now()) return null;
  // Bound to this session: a form from another login cannot be replayed.
  if (typeof payload.sid !== "string" || !constantEqual(payload.sid, sidHash(session.sid))) return null;
  if (typeof payload.client_id !== "string" || payload.client_id === "") return null;
  if (typeof payload.redirect_uri !== "string" || payload.redirect_uri === "") return null;
  if (typeof payload.code_challenge !== "string" || payload.code_challenge === "") return null;
  if (payload.code_challenge_method !== "S256") return null;
  if (typeof payload.resource !== "string" || payload.resource === "") return null;
  if (payload.state !== null && typeof payload.state !== "string") return null;
  if (!Array.isArray(payload.requested_scopes) || payload.requested_scopes.length === 0) return null;
  return payload;
}

function requestTokenFor(config, session, result, requested) {
  return signRequest(config, {
    client_id: result.client.client_id,
    redirect_uri: result.redirectUri,
    code_challenge: result.codeChallenge,
    code_challenge_method: "S256",
    resource: result.resource,
    state: result.state,
    requested_scopes: requested,
    sid: sidHash(session.sid),
    exp: Date.now() + REQUEST_TTL_MS,
  });
}

// ---------------------------------------------------------------------------
// /authorize
// ---------------------------------------------------------------------------
function renderConsent({ req, res, db, config, session, result }) {
  const identity = identityFromSession(db, session);
  if (!identity) {
    return html(res, 403, authorizationErrorPage({
      title: "账号不可用",
      message: "当前登录账号已停用或不存在，请重新登录。",
    }));
  }
  const canonical = canonicalResource(config, req);
  const ceiling = ceilingFor(identity);
  const requested = result.scopes === null ? [...ceiling] : result.scopes;
  if (!within(requested, ceiling)) {
    return authorizeErrorRedirect(res, result, "invalid_scope");
  }
  if (requested.length === 0) {
    return authorizeErrorRedirect(res, result, "invalid_scope");
  }

  const page = consentPage({
    clientName: result.client.client_name,
    redirectUri: result.redirectUri,
    resource: result.resource ?? canonical,
    username: identity.username,
    // Only what the client asked for and the user may grant: never the whole
    // ceiling, so a consent page cannot suggest more access than requested.
    scopes: requested,
    grantedScopes: requested,
    accounts: visibleAccounts(db, identity),
    csrf: csrfFor(config, session),
    requestToken: requestTokenFor(config, session, result, requested),
  });
  return html(res, 200, page);
}

async function handleAuthorize(req, res, url, { db, config, session, limiters }) {
  const limit = limiters.authorize.take(requestIp(req, config));
  if (limit.limited) return rateLimited(req, res, limit, { page: req.method === "GET" });

  const canonical = canonicalResource(config, req);

  if (req.method === "GET") {
    const result = validateAuthorize(db, url.searchParams, { canonicalResource: canonical });
    if (result.error) return authorizeFailure(res, result);
    if (!session) return redirect(res, loginNext(url));
    return renderConsent({ req, res, db, config, session, result });
  }

  // POST: the browser carries one signed request. Nothing else from the form
  // is trusted -- not client_id, redirect_uri, PKCE challenge, resource or the
  // scope list. CSRF still guards the session itself.
  const form = await readFormBody(req, config);
  if (!session) {
    return html(res, 403, authorizationErrorPage({
      title: "登录已过期",
      message: "请重新登录后再发起授权。",
    }));
  }
  if (!verifyCsrf(config, session, form.get("csrf") || req.headers["x-csrf-token"])) {
    return json(res, 403, { error: "CSRF_INVALID", error_description: "会话校验失败，请重新登录" });
  }
  const signed = verifyRequest(config, session, form.get("request"));
  if (!signed) {
    return html(res, 400, authorizationErrorPage({
      title: "授权请求无效",
      message: "授权请求已失效或已被修改。",
      detail: "请回到应用重新发起授权。",
    }));
  }
  const identity = identityFromSession(db, session);
  if (!identity) {
    return json(res, 403, { error: "SESSION_INVALID", error_description: "账号不可用，请重新登录" });
  }

  // Re-validate against the database: a client may have been deleted, its
  // redirect unregistered or its grant removed since the page was rendered.
  const validation = new URLSearchParams({
    response_type: "code",
    client_id: signed.client_id,
    redirect_uri: signed.redirect_uri,
    code_challenge: signed.code_challenge,
    code_challenge_method: signed.code_challenge_method,
    resource: signed.resource,
    scope: signed.requested_scopes.join(" "),
  });
  if (typeof signed.state === "string") validation.set("state", signed.state);
  const result = validateAuthorize(db, validation, { canonicalResource: canonical });
  if (result.error) return authorizeFailure(res, result);

  let requested;
  try {
    requested = normalizeScopes(signed.requested_scopes);
  } catch {
    return html(res, 400, authorizationErrorPage({
      title: "授权请求无效",
      message: "授权请求中的 scope 无效。",
    }));
  }
  const ceiling = ceilingFor(identity);
  if (requested.length === 0 || !within(requested, ceiling)) {
    return authorizeErrorRedirect(res, result, "invalid_scope");
  }

  if (form.get("decision") !== "allow") {
    auditRepo.write(db, {
      actor: identity.username,
      action: "oauth.consent.deny",
      payload: { client_id: result.client.client_id, scope: requested },
      result: "denied",
    });
    return authorizeErrorRedirect(res, result, "access_denied");
  }

  // The checkbox set must be a subset of what the client asked for (signed)
  // and of the user's current ceiling.
  const granted = [...new Set(form.getAll("scope").flatMap(splitList))];
  if (granted.length === 0 || !within(granted, requested) || !within(granted, ceiling)) {
    return authorizeErrorRedirect(res, result, "invalid_scope");
  }

  let code;
  try {
    code = issueCode(db, {
      client: result.client,
      redirectUri: result.redirectUri,
      scopes: granted,
      resource: result.resource,
      codeChallenge: result.codeChallenge,
      sessionSidHash: sidHash(session.sid),
      userId: identity.userId,
      username: identity.username,
      revision: identity.revision,
    }, { canonicalResource: canonical });
  } catch (error) {
    // The user may have been disabled between the session read and this write;
    // the client gets a normal OAuth error rather than a stack.
    if (error instanceof HubError && result.redirectUri) {
      return authorizeErrorRedirect(res, result, error.code);
    }
    throw error;
  }
  auditRepo.write(db, {
    actor: identity.username,
    action: "oauth.consent.allow",
    payload: { client_id: result.client.client_id, scope: granted },
  });
  return redirectWith(res, result.redirectUri, { code, state: result.state });
}

// ---------------------------------------------------------------------------
// /register, /token, /revoke
// ---------------------------------------------------------------------------
async function handleRegister(req, res, { db, config, limiters }) {
  const hit = limiters.register.take(requestIp(req, config));
  if (hit.limited) return rateLimited(req, res, hit);
  const bytes = await readBody(req, formLimit(config));
  const response = registerClient(db, parseRegistrationBody(req.headers["content-type"], bytes));
  // No secret, no code: only what explains the row later.
  auditRepo.write(db, {
    actor: "oauth",
    action: "oauth.client.register",
    payload: {
      client_id: response.client_id,
      client_name: response.client_name,
      token_endpoint_auth_method: response.token_endpoint_auth_method,
    },
  });
  return json(res, 201, response);
}

async function handleToken(req, res, url, { db, config, limiters }) {
  const hit = limiters.token.take(requestIp(req, config));
  if (hit.limited) return rateLimited(req, res, hit);
  const form = await readFormBody(req, config);
  const canonical = canonicalResource(config, req);

  const clientId = form.get("client_id") ?? undefined;
  const clientSecret = form.get("client_secret") ?? undefined;
  let response;
  switch (form.get("grant_type")) {
    case "authorization_code":
      response = exchangeCode(db, {
        clientId,
        clientSecret,
        code: form.get("code") ?? undefined,
        verifier: form.get("code_verifier") ?? undefined,
        redirectUri: form.get("redirect_uri") ?? undefined,
        resource: form.get("resource") ?? undefined,
      }, { canonicalResource: canonical });
      break;
    case "refresh_token":
      try {
        response = refreshTokens(db, {
          clientId,
          clientSecret,
          refreshToken: form.get("refresh_token") ?? undefined,
          resource: form.get("resource") ?? undefined,
          scope: form.get("scope") ?? undefined,
        }, { canonicalResource: canonical });
      } catch (error) {
        // A retired refresh token is an attack signal, not a routine refusal.
        // Ids only: never the presented token or any token value.
        if (error?.reuseDetected) {
          auditRepo.write(db, {
            actor: "oauth",
            action: "oauth.token.reuse_detected",
            payload: {
              client_id: error.clientId ?? clientId ?? null,
              family_id: error.familyId ?? null,
            },
            result: "denied",
          });
        }
        throw error;
      }
      break;
    default:
      throw new HubError("unsupported_grant_type", "不支持的 grant_type", 400);
  }
  auditRepo.write(db, {
    actor: "oauth",
    action: form.get("grant_type") === "refresh_token" ? "oauth.token.refresh" : "oauth.token.issue",
    payload: { client_id: clientId ?? null, scope: response.scope },
  });
  return json(res, 200, response);
}

async function handleRevoke(req, res, { db, config, limiters }) {
  // Revocation shares the token bucket: both are credential endpoints and a
  // caller that floods one should slow down on the other too.
  const hit = limiters.token.take(requestIp(req, config));
  if (hit.limited) return rateLimited(req, res, hit);
  const form = await readFormBody(req, config);
  const clientId = form.get("client_id") ?? null;
  revokeToken(db, {
    token: form.get("token") ?? undefined,
    tokenTypeHint: form.get("token_type_hint") ?? undefined,
    clientId: form.get("client_id") ?? undefined,
    clientSecret: form.get("client_secret") ?? undefined,
  });
  auditRepo.write(db, {
    actor: "oauth",
    action: "oauth.token.revoke",
    payload: { client_id: clientId, token_type_hint: form.get("token_type_hint") ?? null },
  });
  // RFC 7009: whether the token existed or not, the answer is 200.
  res.writeHead(200, { "cache-control": "no-store", pragma: "no-cache" });
  res.end();
}

// ---------------------------------------------------------------------------
// Discovery documents (RFC 9728 / RFC 8414)
// ---------------------------------------------------------------------------
function protectedResource(req, res, config) {
  const base = publicBaseUrl(config, req);
  return json(res, 200, {
    resource: `${base}/mcp`,
    authorization_servers: [base],
    scopes_supported: [...SCOPES],
    resource_name: "pan-scheduler MCP",
  });
}

function authorizationServer(req, res, config) {
  const base = publicBaseUrl(config, req);
  return json(res, 200, {
    issuer: base,
    authorization_endpoint: `${base}/authorize`,
    token_endpoint: `${base}/token`,
    registration_endpoint: `${base}/register`,
    revocation_endpoint: `${base}/revoke`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
    scopes_supported: [...SCOPES],
  });
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------
export async function oauthPublicRoute({
  req, res, url, db, config, session = null, services = {}, limiters = fallbackLimiters,
}) {
  void services;
  const path = url?.pathname ?? "";
  if (!PUBLIC_PATHS.has(path)) return false;

  try {
    if (path === WELL_KNOWN_RESOURCE || path === WELL_KNOWN_RESOURCE_MCP) {
      if (req.method !== "GET") {
        methodNotAllowed(req, res, "GET");
        return true;
      }
      protectedResource(req, res, config);
      return true;
    }
    if (path === WELL_KNOWN_SERVER) {
      if (req.method !== "GET") {
        methodNotAllowed(req, res, "GET");
        return true;
      }
      authorizationServer(req, res, config);
      return true;
    }
    if (path === "/authorize") {
      if (req.method !== "GET" && req.method !== "POST") {
        methodNotAllowed(req, res, "GET, POST");
        return true;
      }
      await handleAuthorize(req, res, url, { db, config, session, limiters });
      return true;
    }
    if (path === "/register") {
      if (req.method !== "POST") {
        methodNotAllowed(req, res, "POST");
        return true;
      }
      await handleRegister(req, res, { db, config, limiters });
      return true;
    }
    if (path === "/token") {
      if (req.method !== "POST") {
        methodNotAllowed(req, res, "POST");
        return true;
      }
      await handleToken(req, res, url, { db, config, limiters });
      return true;
    }
    if (path === "/revoke") {
      if (req.method !== "POST") {
        methodNotAllowed(req, res, "POST");
        return true;
      }
      await handleRevoke(req, res, { db, config, limiters });
      return true;
    }
    return false;
  } catch (error) {
    if (res.headersSent || res.writableEnded || res.destroyed) return true;
    if (!(error instanceof HubError)) throw error;
    // Configuration problems stay 5xx (the global handler logs and answers);
    // the rest is an OAuth protocol error with a safe description.
    if (error.status >= 500) throw error;
    drain(req);
    const status = error.status >= 400 ? error.status : 400;
    // Only client_secret_post is supported, so there is no Basic challenge to
    // advertise here.
    json(res, status, { error: error.code, error_description: error.message });
    return true;
  }
}
