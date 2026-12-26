import { hashPassword, verifyPassword } from "./crypto.mjs";
import { decryptTotpSecret, acceptTotpStep, totpStep } from "./totp.mjs";
import * as oauth from "../db/repositories/oauth.mjs";
import * as preauth from "../db/repositories/preauth.mjs";
import * as settings from "../db/repositories/settings.mjs";

// One owner for the administrator password lifecycle. Both /security/password
// and /account/password call these helpers, so neither route can skip TOTP or
// leave an already-issued code / preauth challenge alive after a credential
// change (design §13).

export const MIN_ADMIN_PASSWORD = 12;

export function adminPasswordMatches(db, supplied) {
  const stored = settings.get(db, "admin_password");
  if (!stored) return false;
  try {
    return verifyPassword(supplied, stored);
  } catch {
    return false;
  }
}

export function adminTotpState(db, config) {
  const enabled = settings.get(db, "admin_totp_enabled") === "1";
  let secret = null;
  let broken = false;
  if (enabled) {
    const blob = settings.get(db, "admin_totp_secret");
    if (typeof blob !== "string" || blob.trim() === "") {
      broken = true;
    } else {
      try {
        secret = decryptTotpSecret(config, blob);
        if (!secret) broken = true;
      } catch {
        broken = true;
      }
    }
  }
  return { enabled, secret, broken };
}

export function adminCodeStep(secret, code) {
  if (typeof secret !== "string" || secret === "") return null;
  return totpStep(secret, code);
}

// A pending code or preauth challenge survives a password change unless it is
// deleted here; both are bearer proof of the old credential state.
export function clearAdminPendingAuthorizations(db) {
  const codes = oauth.codes.deletePendingForUser(db, 0);
  const challenges = preauth.deleteForSubject(db, "admin");
  return { codes, challenges };
}

// Pure checks: no write, no TOTP consumption. The caller renders the errors
// with its own page and lockout policy.
export function checkAdminPasswordChange(db, config, { current, next, code } = {}) {
  const errors = {};
  if (!adminPasswordMatches(db, current)) errors.current = "当前密码不正确。";
  if (String(next ?? "").length < MIN_ADMIN_PASSWORD) {
    errors.new_password = `新密码至少 ${MIN_ADMIN_PASSWORD} 个字符。`;
  }
  const state = adminTotpState(db, config);
  let step = null;
  if (state.enabled) {
    if (state.broken) {
      errors.form = "TOTP 密钥损坏，无法验证；请使用 CLI 重置。";
    } else {
      step = adminCodeStep(state.secret, code);
      if (step === null) errors.code = "验证码不正确。";
    }
  }
  return { errors, state, step };
}

// Returns false when the code was already used in this window; the caller must
// not write the password then. revokeUserFamilies also deletes pending codes.
export function commitAdminPasswordChange(db, { password, state, step }) {
  if (state.enabled && !acceptTotpStep(db, step)) return false;
  settings.set(db, "admin_password", hashPassword(password));
  oauth.tokens.revokeUserFamilies(db, 0);
  clearAdminPendingAuthorizations(db);
  if (!state.enabled) settings.remove(db, "admin_totp_last_step");
  return true;
}
