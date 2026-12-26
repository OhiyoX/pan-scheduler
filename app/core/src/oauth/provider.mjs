// OAuth 2.1 authorization server core (design §6, §8, §10).
//
// Everything here is pure with respect to the environment: the canonical
// resource (the public base URL + "/mcp") comes from the caller, so this module
// can be tested and reused by the HTTP routes without reading process.env.
// Tokens, codes and client secrets are opaque random strings; the database only
// ever sees their SHA-256. Every refusal is a HubError carrying the RFC 6749
// error code and nothing about the internals.

import { randomBytes } from "node:crypto";
import { constantEqual, hashToken } from "../auth/crypto.mjs";
import { sidHash } from "../auth/session.mjs";
import * as oauth from "../db/repositories/oauth.mjs";
import * as users from "../db/repositories/users.mjs";
import { HubError } from "../util/errors.mjs";
import { nowMs } from "../util/time.mjs";
import { isValidChallenge, verifyPkce } from "./pkce.mjs";
import { SCOPES, capabilitiesForScopes, isScopeSubset, normalizeScopes } from "./scopes.mjs";

export const CODE_TTL_MS = 5 * 60 * 1000;
export const ACCESS_TTL_MS = 60 * 60 * 1000;
export const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_CLIENTS = 200;
export const MAX_REDIRECT_URIS = 5;
const MAX_REDIRECT_URI_LENGTH = 2048;
const TOKEN_BYTES = 32;
const LAST_USED_UPDATE_MS = 60_000;

const GRANT_TYPES = ["authorization_code", "refresh_token"];
const AUTH_METHODS = ["none", "client_secret_post"];
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

const rfc = (code, message, status = 400) => new HubError(code, message, status);
const invalidRequest = (message = "请求无效") => rfc("invalid_request", message);
const invalidGrant = (message = "授权无效或已过期") => rfc("invalid_grant", message);
// Marked on the error object so the /token route can audit the event without
// the provider knowing about the audit log. It carries ids only, never a token.
function reuseError(row, message) {
  const error = invalidGrant(message);
  error.reuseDetected = true;
  error.clientId = row.client_id;
  error.familyId = row.family_id;
  return error;
}
const invalidClient = (message = "客户端认证失败") => rfc("invalid_client", message, 401);

function metadataError(message, status = 400) {
  return rfc("invalid_client_metadata", message, status);
}

function redirectError(message) {
  return rfc("invalid_redirect_uri", message);
}

function randomOpq(prefix) {
  return `${prefix}${randomBytes(TOKEN_BYTES).toString("base64url")}`;
}

// One reader for both URLSearchParams (HTTP routes) and a plain object (tests
// and callers that already have the form decoded).
function readParam(params, key) {
  if (!params) return null;
  if (typeof params.get === "function") return params.get(key);
  const value = params[key];
  return value === undefined ? null : value;
}

// resource may be omitted (then the canonical value applies) but never differs
// from the canonical one. Without a canonical value from the caller, an explicit
// resource is used as-is; no resource at all fails closed.
function resolveResource(resource, canonicalResource, code) {
  const given = typeof resource === "string" && resource.trim() !== "" ? resource : null;
  const canonical = typeof canonicalResource === "string" && canonicalResource.trim() !== ""
    ? canonicalResource
    : null;
  if (canonical) {
    if (given !== null && given !== canonical) throw rfc(code, "resource 不匹配");
    return canonical;
  }
  if (given !== null) return given;
  throw rfc(code, "缺少 canonical resource");
}

// ---------------------------------------------------------------------------
// Dynamic client registration (RFC 7591, design §6.3)
// ---------------------------------------------------------------------------
function validateRedirectUri(value) {
  if (typeof value !== "string" || value === "" || value.length > MAX_REDIRECT_URI_LENGTH) {
    throw redirectError("redirect_uri 无效");
  }
  if (value.includes("*")) throw redirectError("redirect_uri 不允许通配符");
  if (value.includes("#")) throw redirectError("redirect_uri 不允许 fragment");
  if (/[\u0000-\u001F\u007F]/.test(value)) throw redirectError("redirect_uri 含控制字符");
  let url;
  try {
    url = new URL(value);
  } catch {
    throw redirectError("redirect_uri 不是绝对地址");
  }
  if (url.username || url.password) throw redirectError("redirect_uri 不允许用户信息");
  if (url.protocol === "https:") return value;
  if (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) return value;
  throw redirectError("redirect_uri 只允许 https（本机回环可用 http）");
}

function validateRedirectUris(input) {
  if (!Array.isArray(input) || input.length === 0) {
    throw redirectError("redirect_uris 不能为空");
  }
  if (input.length > MAX_REDIRECT_URIS) {
    throw redirectError(`redirect_uris 最多 ${MAX_REDIRECT_URIS} 条`);
  }
  const seen = new Set();
  const out = [];
  for (const uri of input) {
    const valid = validateRedirectUri(uri);
    if (seen.has(valid)) continue;
    seen.add(valid);
    out.push(valid);
  }
  return out;
}

function validateGrantTypes(input) {
  if (input === undefined || input === null) return [...GRANT_TYPES];
  if (!Array.isArray(input) || input.length === 0) throw metadataError("grant_types 无效");
  for (const grant of input) {
    if (!GRANT_TYPES.includes(grant)) throw metadataError(`不支持的 grant_type：${grant}`);
  }
  if (!input.includes("authorization_code")) {
    throw metadataError("grant_types 必须包含 authorization_code");
  }
  return GRANT_TYPES.filter((grant) => input.includes(grant));
}

export function registerClient(db, input = {}) {
  const clientName = String(input.client_name ?? "").trim();
  if (clientName.length === 0 || Array.from(clientName).length > 80) {
    throw metadataError("client_name 需为 1–80 个字符");
  }
  const redirectUris = validateRedirectUris(input.redirect_uris);
  const grantTypes = validateGrantTypes(input.grant_types);
  const authMethod = input.token_endpoint_auth_method ?? "none";
  if (!AUTH_METHODS.includes(authMethod)) {
    throw metadataError("不支持的 token_endpoint_auth_method");
  }
  // A revoked client is deleted from the operator's point of view: it must not
  // keep occupying one of the 200 slots forever.
  const count = Number(db.prepare(
    "SELECT COUNT(*) AS n FROM oauth_clients WHERE revoked_at IS NULL",
  ).get().n);
  if (count >= MAX_CLIENTS) throw metadataError("客户端数量已达上限", 429);

  const clientId = `pc_${randomBytes(16).toString("base64url")}`;
  const clientSecret = authMethod === "none" ? null : `cs_${randomBytes(32).toString("base64url")}`;
  const now = nowMs();
  oauth.clients.create(db, {
    clientId,
    clientSecretHash: clientSecret === null ? null : hashToken(clientSecret),
    clientName,
    redirectUris,
    grantTypes,
    tokenEndpointAuthMethod: authMethod,
  });

  const response = {
    client_id: clientId,
    client_id_issued_at: Math.floor(now / 1000),
    client_secret_expires_at: 0,
    client_name: clientName,
    redirect_uris: redirectUris,
    token_endpoint_auth_method: authMethod,
    grant_types: grantTypes,
  };
  if (clientSecret !== null) response.client_secret = clientSecret;
  return response;
}

export function getClient(db, clientId) {
  if (typeof clientId !== "string" || clientId === "") return null;
  return oauth.clients.byClientId(db, clientId);
}

// ---------------------------------------------------------------------------
// /authorize validation (design §6.4)
// ---------------------------------------------------------------------------
export function validateAuthorize(db, params, { canonicalResource } = {}) {
  const clientId = readParam(params, "client_id");
  const client = getClient(db, clientId);
  // An unknown or revoked client has no verified redirect to send an error to.
  if (!client || (client.revoked_at !== null && client.revoked_at !== undefined)) {
    return { error: invalidClient("未知或已停用的客户端"), redirectUri: null };
  }

  const redirectUri = readParam(params, "redirect_uri");
  if (typeof redirectUri !== "string" || !client.redirectUris.includes(redirectUri)) {
    return { error: invalidRequest("redirect_uri 未注册"), redirectUri: null };
  }

  // From here the redirect is trusted, so errors are safe to hand back to it.
  try {
    if (readParam(params, "response_type") !== "code") {
      throw rfc("unsupported_response_type", "只支持 response_type=code");
    }
    if (!client.grantTypes.includes("authorization_code")) {
      throw rfc("unauthorized_client", "客户端不允许 authorization_code");
    }
    if (readParam(params, "code_challenge_method") !== "S256") {
      throw invalidRequest("只支持 code_challenge_method=S256");
    }
    const codeChallenge = readParam(params, "code_challenge");
    if (!isValidChallenge(codeChallenge)) {
      throw invalidRequest("code_challenge 无效");
    }
    const resource = resolveResource(readParam(params, "resource"), canonicalResource, "invalid_request");
    const rawScope = readParam(params, "scope");
    const scopes = typeof rawScope === "string" && rawScope.trim() !== ""
      ? normalizeScopes(rawScope)
      : null;
    return {
      client,
      redirectUri,
      scopes,
      resource,
      codeChallenge,
      state: readParam(params, "state"),
    };
  } catch (error) {
    if (!(error instanceof HubError)) throw error;
    return { error, redirectUri, state: readParam(params, "state") };
  }
}

// ---------------------------------------------------------------------------
// Authorization code: issue (design §6.4 step 5–6)
// ---------------------------------------------------------------------------
export function issueCode(db, input = {}, { canonicalResource, now = nowMs() } = {}) {
  const client = typeof input.client === "string" ? getClient(db, input.client) : input.client;
  if (!client || (client.revoked_at !== null && client.revoked_at !== undefined)) {
    throw invalidClient("未知或已停用的客户端");
  }
  // Defense in depth: the consent page and validateAuthorize both checked this.
  if (!client.grantTypes.includes("authorization_code")) {
    throw rfc("unauthorized_client", "客户端不允许 authorization_code");
  }
  if (typeof input.redirectUri !== "string" || !client.redirectUris.includes(input.redirectUri)) {
    throw invalidRequest("redirect_uri 未注册");
  }
  if (!isValidChallenge(input.codeChallenge)) throw invalidRequest("code_challenge 无效");
  const scopes = normalizeScopes(input.scopes);
  if (scopes.length === 0) throw rfc("invalid_scope", "至少需要授予一个 scope");
  const resource = resolveResource(input.resource, canonicalResource, "invalid_request");

  const sessionSidHash = input.sessionSidHash
    ?? input.session?.sidHash
    ?? (typeof input.session?.sid === "string" && input.session.sid !== "" ? sidHash(input.session.sid) : null);
  if (!sessionSidHash) throw invalidRequest("缺少网页会话");

  // Identity is explicit and authoritative. There is no fallback to admin:
  // a missing user id would otherwise mint an admin grant from a user session.
  if (!Number.isInteger(input.userId) || input.userId < 0) {
    throw invalidRequest("缺少用户身份");
  }
  let username;
  let revision;
  if (input.userId === 0) {
    if (input.username !== "admin") throw invalidRequest("管理员身份无效");
    username = "admin";
    revision = 0;
  } else {
    const user = users.get(db, input.userId);
    if (!user || !user.enabled) throw invalidRequest("用户不存在或已停用");
    if (!isScopeSubset(scopes, user.scopes)) throw rfc("invalid_scope", "授予的 scope 超出用户上限");
    // The row is the source of truth; a caller-supplied name or revision is
    // stale at best (or a privilege-escalation attempt).
    username = user.username;
    revision = user.revision;
  }

  const code = randomOpq("oc_");
  oauth.codes.put(db, {
    codeHash: hashToken(code),
    clientId: client.client_id,
    redirectUri: input.redirectUri,
    codeChallenge: input.codeChallenge,
    scopes,
    resource,
    sessionSidHash,
    userId: input.userId,
    username,
    userRevision: revision,
    expiresAt: now + CODE_TTL_MS,
  });
  return code;
}

// ---------------------------------------------------------------------------
// Token endpoint helpers (design §6.5)
// ---------------------------------------------------------------------------
function authenticateClient(db, { clientId, clientSecret }) {
  if (typeof clientId !== "string" || clientId === "") throw invalidClient();
  const client = oauth.clients.byClientId(db, clientId);
  if (!client || (client.revoked_at !== null && client.revoked_at !== undefined)) throw invalidClient();
  if (client.token_endpoint_auth_method === "client_secret_post") {
    if (typeof clientSecret !== "string" || clientSecret === ""
      || !client.client_secret_hash
      || !constantEqual(hashToken(clientSecret), client.client_secret_hash)) {
      throw invalidClient();
    }
  }
  return client;
}

// The current ceiling for a code or token: null means the subject is gone,
// disabled or has been edited (revision) since the grant was made.
function currentCeiling(db, { userId, revision }) {
  if (userId === 0) return { scopes: [...SCOPES], revision, username: "admin" };
  const user = users.get(db, userId);
  if (!user || !user.enabled) return null;
  if (user.revision !== revision) return null;
  return { scopes: normalizeScopes(user.scopes), revision: user.revision, username: user.username };
}

// A corrupt hand-edited scope list must refuse a token, not throw past the
// resource server or, worse, look like an unrestricted grant.
function scopesWithin(scopes, ceiling) {
  if (!Array.isArray(scopes) || scopes.length === 0) return false;
  try {
    return isScopeSubset(scopes, ceiling);
  } catch {
    return false;
  }
}

function issueTokenPair(db, {
  clientId, familyId, scopes, capabilities, window = null,
  userId, username, revision, resource, now,
}) {
  const accessToken = randomOpq("oa_");
  const refreshToken = randomOpq("or_");
  // An omitted policy is derived from the granted scopes; a refresh passes the
  // old refresh token's explicit policy through unchanged.
  const policy = capabilities === undefined ? capabilitiesForScopes(scopes) : capabilities;
  oauth.tokens.put(db, {
    tokenHash: hashToken(accessToken),
    prefix: accessToken.slice(0, 12),
    kind: "access",
    clientId,
    familyId,
    scopes,
    capabilities: policy,
    window,
    userId,
    username,
    userRevision: revision,
    resource,
    expiresAt: now + ACCESS_TTL_MS,
  });
  oauth.tokens.put(db, {
    tokenHash: hashToken(refreshToken),
    prefix: refreshToken.slice(0, 12),
    kind: "refresh",
    clientId,
    familyId,
    scopes,
    capabilities: policy,
    window,
    userId,
    username,
    userRevision: revision,
    resource,
    expiresAt: now + REFRESH_TTL_MS,
  });
  return {
    accessToken,
    refreshToken,
    response: {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: ACCESS_TTL_MS / 1000,
      refresh_token: refreshToken,
      scope: scopes.join(" "),
    },
  };
}

export function exchangeCode(db, input = {}, { canonicalResource, now = nowMs() } = {}) {
  const { clientId, clientSecret } = input;
  const client = authenticateClient(db, { clientId, clientSecret });
  if (!client.grantTypes.includes("authorization_code")) {
    throw rfc("unauthorized_client", "客户端不允许 authorization_code");
  }
  if (typeof input.code !== "string" || input.code === ""
    || typeof input.verifier !== "string" || input.verifier === ""
    || typeof input.redirectUri !== "string" || input.redirectUri === "") {
    throw invalidRequest();
  }

  // Consume first: the single UPDATE is what makes a code one-time under a race.
  const row = oauth.codes.consume(db, hashToken(input.code));
  if (!row) throw invalidGrant("授权码无效或已使用");

  if (row.client_id !== clientId) throw invalidGrant();
  if (row.redirect_uri !== input.redirectUri) throw invalidGrant();
  const resource = resolveResource(input.resource ?? row.resource, canonicalResource, "invalid_grant");
  if (resource !== row.resource) throw invalidGrant();
  if (!verifyPkce(input.verifier, row.code_challenge)) throw invalidGrant("code_verifier 不匹配");

  const ceiling = currentCeiling(db, { userId: row.user_id, revision: row.user_revision });
  if (!ceiling || !scopesWithin(row.scopes, ceiling.scopes)) throw invalidGrant();

  const familyId = randomBytes(16).toString("base64url");
  const { response } = issueTokenPair(db, {
    clientId,
    familyId,
    scopes: row.scopes,
    userId: row.user_id,
    username: ceiling.username,
    revision: ceiling.revision,
    resource: row.resource,
    now,
  });
  return response;
}

export function refreshTokens(db, input = {}, { canonicalResource, now = nowMs() } = {}) {
  const { clientId, clientSecret } = input;
  const client = authenticateClient(db, { clientId, clientSecret });
  if (!client.grantTypes.includes("refresh_token")) {
    throw rfc("unauthorized_client", "客户端不允许 refresh_token");
  }
  if (typeof input.refreshToken !== "string" || input.refreshToken === "") throw invalidRequest();

  const row = oauth.tokens.findRefresh(db, hashToken(input.refreshToken));
  if (!row) throw invalidGrant();
  if (row.client_id !== clientId) throw invalidGrant();

  // A known but revoked refresh token means it was already rotated: this is
  // reuse, and the whole family (including current access tokens) goes.
  if (row.revoked_at !== null && row.revoked_at !== undefined) {
    oauth.tokens.revokeFamily(db, row.family_id);
    throw reuseError(row, "刷新令牌已使用，授权已吊销");
  }
  // A hand-edited policy or window on the old refresh token cannot be carried
  // forward safely. Fail the grant and kill the family instead of widening.
  if (row.capabilitiesCorrupt || row.windowCorrupt) {
    oauth.tokens.revokeFamily(db, row.family_id);
    throw invalidGrant("刷新令牌的授权数据损坏");
  }
  if (row.expires_at <= now) throw invalidGrant();

  const resource = resolveResource(input.resource ?? row.resource, canonicalResource, "invalid_grant");
  if (resource !== row.resource) throw invalidGrant();

  let scopes = row.scopes;
  const rawScope = input.scope;
  if (typeof rawScope === "string" && rawScope.trim() !== "") {
    const requested = normalizeScopes(rawScope);
    if (requested.length === 0 || !isScopeSubset(requested, row.scopes)) {
      throw rfc("invalid_scope", "刷新只能收窄 scope");
    }
    scopes = requested;
  }

  const ceiling = currentCeiling(db, { userId: row.user_id, revision: row.user_revision });
  if (!ceiling || !scopesWithin(row.scopes, ceiling.scopes) || !scopesWithin(scopes, ceiling.scopes)) {
    oauth.tokens.revokeFamily(db, row.family_id);
    throw invalidGrant();
  }

  const accessToken = randomOpq("oa_");
  const refreshToken = randomOpq("or_");
  // Explicit token-level policy and window travel with the family. NULL means
  // no token-level restriction; a narrowed scope still limits the call.
  const capabilities = row.capabilities === null ? capabilitiesForScopes(scopes) : row.capabilities;
  const window = row.window;
  // The conditional UPDATE is the rotation lock: only one caller can retire
  // this refresh token. A second concurrent caller is treated as reuse.
  const rotated = db.prepare(
    "UPDATE oauth_tokens SET revoked_at=?, replaced_by_hash=? WHERE id=? AND revoked_at IS NULL",
  ).run(now, hashToken(refreshToken), row.id);
  if (Number(rotated.changes) !== 1) {
    oauth.tokens.revokeFamily(db, row.family_id);
    throw reuseError(row);
  }

  oauth.tokens.put(db, {
    tokenHash: hashToken(accessToken),
    prefix: accessToken.slice(0, 12),
    kind: "access",
    clientId,
    familyId: row.family_id,
    scopes,
    capabilities,
    window,
    userId: row.user_id,
    username: ceiling.username,
    userRevision: ceiling.revision,
    resource: row.resource,
    expiresAt: now + ACCESS_TTL_MS,
  });
  oauth.tokens.put(db, {
    tokenHash: hashToken(refreshToken),
    prefix: refreshToken.slice(0, 12),
    kind: "refresh",
    clientId,
    familyId: row.family_id,
    scopes,
    capabilities,
    window,
    userId: row.user_id,
    username: ceiling.username,
    userRevision: ceiling.revision,
    resource: row.resource,
    expiresAt: now + REFRESH_TTL_MS,
  });

  return {
    access_token: accessToken,
    token_type: "Bearer",
    expires_in: ACCESS_TTL_MS / 1000,
    refresh_token: refreshToken,
    scope: scopes.join(" "),
  };
}

// ---------------------------------------------------------------------------
// Resource server verification (design §8.2 / §10)
// ---------------------------------------------------------------------------
// The principal shape is frozen by the Task 5 contract, so the corruption
// markers are non-enumerable: Object.keys/deepEqual stay unchanged while the
// policy layer can still fail closed on a hand-edited column.
function publicUser(user) {
  const info = {
    toolPolicy: user.toolPolicy,
    window: user.window,
    allowedAccounts: user.allowedAccounts,
    scopes: user.scopes,
  };
  if (user.toolPolicyCorrupt === true) {
    Object.defineProperty(info, "toolPolicyCorrupt", { value: true, enumerable: false });
  }
  if (user.windowCorrupt === true) {
    Object.defineProperty(info, "windowCorrupt", { value: true, enumerable: false });
  }
  return info;
}

export function verifyAccessToken(db, raw, { canonicalResource, now = nowMs() } = {}) {
  // Without the resource the caller does not know which server this token was
  // issued for; there is no safe "skip the check" mode.
  if (typeof canonicalResource !== "string" || canonicalResource.trim() === "") return null;
  if (typeof raw !== "string" || !raw.startsWith("oa_") || raw.length <= 3) return null;
  const row = oauth.tokens.findAccess(db, hashToken(raw));
  if (!row) return null;
  if (row.revoked_at !== null && row.revoked_at !== undefined) return null;
  if (row.expires_at <= now) return null;
  if (row.resource !== canonicalResource) return null;

  // A deleted application invalidates its tokens (design §12).
  const client = oauth.clients.byClientId(db, row.client_id);
  if (!client || (client.revoked_at !== null && client.revoked_at !== undefined)) {
    oauth.tokens.revokeFamily(db, row.family_id);
    return null;
  }

  // A token-level policy or window that is broken or the wrong JSON shape is
  // not "unrestricted": it kills the family on the next verification.
  if (row.capabilitiesCorrupt || row.windowCorrupt) {
    oauth.tokens.revokeFamily(db, row.family_id);
    return null;
  }

  // capabilities_json is the token-level tool policy. NULL or [] means "derive
  // from the scopes" (unrestricted at this layer); a non-empty array is the
  // explicit whitelist.
  let toolPolicy;
  try {
    if (!Array.isArray(row.scopes) || row.scopes.length === 0) {
      throw rfc("invalid_scope", "令牌 scope 损坏");
    }
    toolPolicy = row.capabilities === null
      ? capabilitiesForScopes(row.scopes)
      : row.capabilities;
  } catch {
    oauth.tokens.revokeFamily(db, row.family_id);
    return null;
  }

  let user = null;
  if (row.user_id === 0) {
    if (row.username !== "admin") return null;
    if (!scopesWithin(row.scopes, SCOPES)) {
      oauth.tokens.revokeFamily(db, row.family_id);
      return null;
    }
  } else {
    user = users.get(db, row.user_id);
    // Deleted, disabled or edited user: the family dies on the next call.
    if (!user || !user.enabled || user.revision !== row.user_revision) {
      oauth.tokens.revokeFamily(db, row.family_id);
      return null;
    }
    if (!scopesWithin(row.scopes, user.scopes)) {
      oauth.tokens.revokeFamily(db, row.family_id);
      return null;
    }
  }

  if (row.last_used_at === null || row.last_used_at === undefined
    || now - row.last_used_at >= LAST_USED_UPDATE_MS) {
    db.prepare("UPDATE oauth_tokens SET last_used_at=? WHERE id=?").run(now, row.id);
  }
  // The admin /oauth page shows one "recently used" per application. Updating it
  // on the same minute-throttle keeps an active MCP client from turning every
  // tool call into an extra write.
  if (client.last_used_at === null || client.last_used_at === undefined
    || now - client.last_used_at >= LAST_USED_UPDATE_MS) {
    db.prepare("UPDATE oauth_clients SET last_used_at=? WHERE client_id=?").run(now, row.client_id);
  }

  return {
    userId: row.user_id,
    username: row.username,
    revision: row.user_revision,
    scopes: row.scopes,
    resource: row.resource,
    toolPolicy,
    // The token-level window (design §8.3). User and client windows are read by
    // the MCP layer; the user row is returned here because this function has
    // already loaded it (live account isolation, §8.4).
    window: row.window,
    user: user ? publicUser(user) : null,
    clientId: row.client_id,
  };
}

// ---------------------------------------------------------------------------
// Revocation (RFC 7009, design §6.6)
// ---------------------------------------------------------------------------
export function revokeToken(db, { token, clientId, clientSecret } = {}, { now = nowMs() } = {}) {
  const client = typeof clientId === "string" && clientId !== ""
    ? authenticateClient(db, { clientId, clientSecret })
    : null;
  if (typeof token !== "string" || token === "") return;
  const hash = hashToken(token);

  const access = oauth.tokens.findAccess(db, hash);
  if (access) {
    if (client && access.client_id !== client.client_id) return;
    db.prepare("UPDATE oauth_tokens SET revoked_at=? WHERE token_hash=? AND revoked_at IS NULL")
      .run(now, hash);
    return;
  }

  const refresh = oauth.tokens.findRefresh(db, hash);
  if (!refresh) return;
  if (client && refresh.client_id !== client.client_id) return;
  oauth.tokens.revokeFamily(db, refresh.family_id);
}
