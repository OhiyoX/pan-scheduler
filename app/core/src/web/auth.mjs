import {
  readSession, revokeSession, serializeCookie, csrfFor, verifyCsrf,
} from "../auth/session.mjs";
import { hashPassword, verifyPassword } from "../auth/crypto.mjs";
import * as settings from "../db/repositories/settings.mjs";
import * as users from "../db/repositories/users.mjs";

export const LOGIN_WINDOW_MS = 5 * 60_000;
export const LOGIN_MAX_FAILURES = 5;

export function parseCookies(header = "") {
  const out = {};
  for (const part of String(header).split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    const key = part.slice(0, index).trim();
    if (key) out[key] = part.slice(index + 1).trim();
  }
  return out;
}

export function currentSession(config, req, db) {
  return readSession(db, config, parseCookies(req.headers.cookie).bp_session);
}

function passwordMatches(password, stored) {
  if (!stored) return false;
  try {
    return verifyPassword(password ?? "", stored);
  } catch {
    return false;
  }
}

// An unknown or disabled account still pays one scrypt, so response time does
// not reveal which usernames exist. The caller shows one message for all of
// these failures.
let dummyHash = null;
function spendPasswordTime(password) {
  dummyHash ??= hashPassword("timing-equaliser");
  try {
    verifyPassword(password ?? "", dummyHash);
  } catch {
    // The result is intentionally ignored; only the work matters.
  }
}

export function loginUser(db, config, username, password) {
  void config;
  const name = String(username ?? "").trim();
  if (!name) {
    spendPasswordTime(password);
    return null;
  }
  if (name.toLowerCase() === "admin") {
    const stored = settings.get(db, "admin_password");
    return passwordMatches(password, stored) ? { subject: "admin", revision: 0 } : null;
  }
  const user = users.byUsername(db, name);
  if (!user) {
    spendPasswordTime(password);
    return null;
  }
  if (!user.enabled) {
    passwordMatches(password, user.password_hash);
    return null;
  }
  return passwordMatches(password, user.password_hash)
    ? { subject: `user:${user.id}`, revision: user.revision }
    : null;
}

export function sessionCookie(config, value, { secure = false, ttlMs } = {}) {
  const lifetime = ttlMs ?? config.sessionTtlMs;
  return serializeCookie(value, Math.max(1, Math.floor(lifetime / 1000)), { secure });
}

// A TLS-terminating proxy in front of the hub (nginx on the edge) sets this.
// Believed only behind an explicitly declared trusted proxy *and* from a
// non-public peer: a direct client must not be able to claim its own
// connection is encrypted. The edge arrives through FRP, so the peer is the
// docker gateway (private) rather than loopback.
export function isSecureRequest(req, { trustProxy = false } = {}) {
  if (req.socket?.encrypted) return true;
  if (!trustProxy || !isPrivatePeer(req.socket?.remoteAddress)) return false;
  return String(req.headers["x-forwarded-proto"] ?? "") === "https";
}

function isPrivatePeer(address) {
  const raw = String(address ?? "").replace(/^::ffff:/, "");
  if (raw === "::1" || raw === "127.0.0.1") return true;
  if (/^127\./.test(raw)) return true;
  if (/^10\./.test(raw)) return true;
  if (/^192\.168\./.test(raw)) return true;
  const m = raw.match(/^172\.(\d+)\./);
  if (m && Number(m[1]) >= 16 && Number(m[1]) <= 31) return true;
  if (/^f[cd]/.test(raw)) return true;
  if (/^fe80:/.test(raw)) return true;
  return false;
}

export function clearSessionCookie() {
  return "bp_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0";
}

// 只信任 socket 的对端地址：反向代理部署时所有请求会共享代理 IP，所以只有显式
// 开启 trustProxy（TRUST_PROXY=1）且对端不是公网地址时，才采信 x-forwarded-for 的第一跳。
// 否则攻击者只要自带一个 XFF 头就能绕过登录限流。
export function clientIp(req, { trustProxy = false } = {}) {
  const raw = req.socket?.remoteAddress ?? "unknown";
  const peer = raw.replace(/^::ffff:/, "");
  if (!trustProxy || !isPrivatePeer(raw)) return peer;
  const forwarded = String(req.headers["x-forwarded-for"] ?? "").split(",")[0].trim();
  return forwarded || peer;
}

// 内存登录限流：同一 IP 在窗口内最多 max 次失败，成功登录清除计数。
export function createLoginLimiter({ max = LOGIN_MAX_FAILURES, windowMs = LOGIN_WINDOW_MS } = {}) {
  const failures = new Map();

  const prune = (now) => {
    for (const [ip, entry] of failures) {
      if (entry.resetAt <= now) failures.delete(ip);
    }
  };

  return {
    check(ip) {
      const now = Date.now();
      // 每次检查顺带清掉过期条目，避免长期不再失败的 IP 一直占着内存。
      prune(now);
      const entry = failures.get(ip);
      if (!entry) return { limited: false, retryAfterMs: 0 };
      if (entry.count < max) return { limited: false, retryAfterMs: 0 };
      return { limited: true, retryAfterMs: entry.resetAt - now };
    },
    fail(ip) {
      const now = Date.now();
      const entry = failures.get(ip);
      if (!entry || entry.resetAt <= now) {
        failures.set(ip, { count: 1, resetAt: now + windowMs });
        prune(now);
        return 1;
      }
      entry.count += 1;
      return entry.count;
    },
    clear(ip) {
      failures.delete(ip);
    },
  };
}

export { csrfFor, verifyCsrf, revokeSession };
