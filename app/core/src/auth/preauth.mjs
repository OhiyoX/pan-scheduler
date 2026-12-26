import { randomBytes } from "node:crypto";
import { constantEqual, deriveKeys, hashToken, signHmac } from "./crypto.mjs";
import * as preauthRepo from "../db/repositories/preauth.mjs";

// Password passed, TOTP still pending. The nonce is 32 random bytes; the table
// stores SHA-256(nonce) and consume() is a single UPDATE, so replaying the
// Cookie cannot pass twice.
export const PREAUTH_COOKIE = "bp_preauth";
export const PREAUTH_TTL_MS = 5 * 60_000;

export function createPreauth(db, config, subject, { ttlMs = PREAUTH_TTL_MS } = {}) {
  const nonce = randomBytes(32).toString("base64url");
  const expiresAt = Date.now() + ttlMs;
  preauthRepo.put(db, { nonceHash: hashToken(nonce), subject, expiresAt });

  const { preauthKey } = deriveKeys(config.appSecret);
  const body = Buffer.from(JSON.stringify({
    sub: subject, nonce, exp: expiresAt,
  })).toString("base64url");
  return {
    cookieValue: `${body}.${signHmac(preauthKey, body)}`,
    expiresAt,
    nonce,
    csrf: preauthCsrf(config, nonce),
  };
}

export function readPreauth(config, cookieValue) {
  if (!cookieValue) return null;
  const parts = String(cookieValue).split(".");
  if (parts.length !== 2) return null;
  const [body, signature] = parts;
  if (!body || !signature) return null;
  const { preauthKey } = deriveKeys(config.appSecret);
  if (!constantEqual(signature, signHmac(preauthKey, body))) return null;

  let payload;
  try {
    payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (typeof payload?.nonce !== "string" || payload.nonce === "") return null;
  if (typeof payload?.sub !== "string" || payload.sub === "") return null;
  if (!Number.isFinite(payload?.exp) || payload.exp <= Date.now()) return null;
  return payload;
}

// The OTP form has no session, so its CSRF token is bound to the signed
// preauth nonce instead. A token from another login cannot be replayed.
export function preauthCsrf(config, nonce) {
  const { csrfKey } = deriveKeys(config.appSecret);
  return signHmac(csrfKey, `preauth:${nonce}`);
}

export function verifyPreauthCsrf(config, payload, token) {
  if (!payload) return false;
  return constantEqual(preauthCsrf(config, payload.nonce), String(token ?? ""));
}

export function consumePreauth(db, payload) {
  if (!payload) return null;
  const row = preauthRepo.consume(db, hashToken(payload.nonce));
  if (!row) return null;
  if (row.subject !== payload.sub) return null;
  return row;
}

export function preauthCookie(value, { secure = false, ttlMs = PREAUTH_TTL_MS } = {}) {
  const flags = `Path=/login; HttpOnly; SameSite=Lax; Max-Age=${Math.max(1, Math.floor(ttlMs / 1000))}${secure ? "; Secure" : ""}`;
  return `${PREAUTH_COOKIE}=${value}; ${flags}`;
}

export function clearPreauthCookie() {
  return `${PREAUTH_COOKIE}=; Path=/login; HttpOnly; SameSite=Lax; Max-Age=0`;
}
