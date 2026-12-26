import { randomBytes } from "node:crypto";
import { constantEqual, deriveKeys, hashToken, signHmac } from "./crypto.mjs";
import * as sessions from "../db/repositories/sessions.mjs";
import * as users from "../db/repositories/users.mjs";

// Administrator sessions are short-lived because that account can change every
// other account; normal users get a working day.
export const ADMIN_TTL_MS = 4 * 60 * 60 * 1000;
export const USER_TTL_MS = 12 * 60 * 60 * 1000;

// One place decides how long a subject stays signed in; login and
// createSession both call this.
export function sessionTtlFor(subject) {
  return subject === "admin" ? ADMIN_TTL_MS : USER_TTL_MS;
}

// Config may override either lifetime (tests and deployments do). An invalid
// or missing value falls back to the default above.
export function sessionTtlForSubject(config, subject) {
  const configured = subject === "admin"
    ? config?.adminSessionTtlMs
    : config?.userSessionTtlMs;
  const value = Number(configured);
  return Number.isFinite(value) && value > 0 ? value : sessionTtlFor(subject);
}

const SID_BYTES = 32;
const LAST_SEEN_UPDATE_MS = 60_000;
const USER_SUBJECT = /^user:(\d+)$/;

// The sessions table only ever sees SHA-256(sid); Task 4 reuses this for the
// hash it stores on authorization codes.
export function sidHash(sid) {
  return hashToken(String(sid));
}

export function createSession(db, config, subject, {
  revision = 0, userAgent = "", ttlMs,
} = {}) {
  const sid = randomBytes(SID_BYTES).toString("base64url");
  const ttl = ttlMs === undefined || ttlMs === null
    ? sessionTtlFor(subject)
    : Number(ttlMs);
  const now = Date.now();
  const expiresAt = now + ttl;
  sessions.create(db, {
    sidHash: sidHash(sid),
    subject,
    revision: revision ?? 0,
    userAgent,
    expiresAt,
  });
  const { sessionKey } = deriveKeys(config.appSecret);
  const body = Buffer.from(JSON.stringify({
    sub: subject, rev: revision ?? 0, sid, iat: now, exp: expiresAt,
  })).toString("base64url");
  return { sid, cookieValue: `${body}.${signHmac(sessionKey, body)}` };
}

// Verify the signature first so an unsigned cookie never reaches the database,
// then trust only the row: revocation and expiry live there.
export function readSession(db, config, cookieValue) {
  if (!cookieValue) return null;
  const parts = String(cookieValue).split(".");
  if (parts.length !== 2) return null;
  const [body, signature] = parts;
  if (!body || !signature) return null;
  const { sessionKey } = deriveKeys(config.appSecret);
  if (!constantEqual(signature, signHmac(sessionKey, body))) return null;

  let payload;
  try {
    payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (typeof payload?.sid !== "string") return null;

  const now = Date.now();
  let subject = typeof payload.sub === "string" ? payload.sub : null;
  let legacyExpiresAt = null;
  if (!subject) {
    // Cookie minted before server-side sessions: {u:"admin", sid, iat, exp}.
    // Only an admin cookie is migrated, and only into a real row, so it can be
    // revoked and expires on the old deadline.
    if (payload.u !== "admin") return null;
    legacyExpiresAt = Number(payload.exp);
    if (!Number.isFinite(legacyExpiresAt) || legacyExpiresAt <= now) return null;
    subject = "admin";
  }

  const hash = sidHash(payload.sid);
  let row = sessions.find(db, hash);
  if (!row && legacyExpiresAt !== null) {
    sessions.create(db, {
      sidHash: hash, subject, revision: 0, userAgent: null, expiresAt: legacyExpiresAt,
    });
    row = sessions.find(db, hash);
  }
  if (!row) return null;
  if (row.revoked_at !== null && row.revoked_at !== undefined) return null;
  if (row.expires_at <= now) return null;
  if (row.subject !== subject) return null;

  let username = "admin";
  if (row.subject !== "admin") {
    const match = USER_SUBJECT.exec(row.subject);
    if (!match) return null;
    const user = users.get(db, Number(match[1]));
    // Every request rechecks the user: deleted, disabled or edited (revision)
    // accounts lose their sessions immediately.
    if (!user || !user.enabled) return null;
    if (user.revision !== row.revision) return null;
    username = user.username;
  }

  if (now - row.last_seen_at >= LAST_SEEN_UPDATE_MS) {
    sessions.touch(db, hash, now);
  }

  return {
    subject: row.subject,
    revision: row.revision,
    sid: payload.sid,
    expiresAt: row.expires_at,
    username,
  };
}

export function revokeSession(db, config, sid) {
  void config;
  if (!sid) return;
  sessions.revoke(db, sidHash(sid));
}

export function revokeSubjectSessions(db, config, subject, exceptSid = null) {
  void config;
  if (!subject) return;
  sessions.revokeSubject(db, subject, exceptSid ? sidHash(exceptSid) : null);
}

export function serializeCookie(value, maxAgeSeconds, { secure = false } = {}) {
  // A session over plain HTTP must not be marked Secure (the browser would drop
  // it and every login would bounce), so the flag follows the request scheme.
  const flags = `Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure ? "; Secure" : ""}`;
  return `bp_session=${value}; ${flags}`;
}

export function csrfFor(config, session) {
  const { csrfKey } = deriveKeys(config.appSecret);
  return signHmac(csrfKey, session.sid);
}

export function verifyCsrf(config, session, token) {
  return Boolean(session) && constantEqual(csrfFor(config, session), token);
}

export function resolveToken(db, authorization) {
  if (!authorization?.startsWith("Bearer ")) return null;
  const raw = authorization.slice(7).trim();
  const hash = hashToken(raw);
  const row = db.prepare("SELECT * FROM tokens WHERE hash=? AND revoked_at IS NULL").get(hash);
  if (!row) return null;
  db.prepare("UPDATE tokens SET last_used_at=? WHERE id=?").run(Date.now(), row.id);
  // 授权判定需要策略列，所以把整行带出去（调用方只读，不回显给客户端）。
  return { label: row.label, role: row.role, row };
}
