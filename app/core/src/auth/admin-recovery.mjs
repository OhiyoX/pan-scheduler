import { hashPassword } from "./crypto.mjs";
import { clearAdminPendingAuthorizations } from "./admin-password.mjs";
import { inTransaction, write as auditWrite } from "../db/repositories/audit.mjs";
import * as oauth from "../db/repositories/oauth.mjs";
import * as sessions from "../db/repositories/sessions.mjs";
import * as settings from "../db/repositories/settings.mjs";

// Offline administrator recovery (design §9.1 / §13). These helpers are only
// reachable from the CLI inside the container: the web UI cannot call them, and
// they never touch domain tables. The password/secret is not written to the
// audit payload or any output.
export const MIN_ADMIN_PASSWORD = 12;

function checkedPassword(password) {
  const value = typeof password === "string" ? password : "";
  if (value.length < MIN_ADMIN_PASSWORD) {
    throw new Error(`密码至少需要 ${MIN_ADMIN_PASSWORD} 个字符。`);
  }
  return value;
}

export function resetAdminPassword(db, { password } = {}) {
  // Hash before opening the transaction: scrypt is deliberately slow and would
  // otherwise hold the SQLite write lock for its whole run.
  const hash = hashPassword(checkedPassword(password));
  inTransaction(db, () => {
    settings.set(db, "admin_password", hash);
    // Keep the replay watermark while TOTP stays enabled: the next login still
    // needs a fresh code, exactly like the /security/password flow. Only a
    // disabled TOTP leaves a stale step behind that must be cleared.
    if (settings.get(db, "admin_totp_enabled") !== "1") {
      settings.remove(db, "admin_totp_last_step");
    }
    sessions.revokeSubject(db, "admin");
    // A recovered account must not leave old OAuth access behind; this matches
    // the administrator password-change page (user_id 0 = admin). Pending codes
    // and preauth challenges are stale for the same reason.
    oauth.tokens.revokeUserFamilies(db, 0);
    clearAdminPendingAuthorizations(db);
    auditWrite(db, {
      actor: "admin",
      action: "admin.recovery.password",
      payload: { subject: "admin", via: "cli" },
    });
  });
}

export function resetAdminTotp(db) {
  inTransaction(db, () => {
    settings.remove(db, "admin_totp_secret");
    settings.remove(db, "admin_totp_enabled");
    settings.remove(db, "admin_recovery_codes");
    settings.remove(db, "admin_totp_last_step");
    sessions.revokeSubject(db, "admin");
    clearAdminPendingAuthorizations(db);
    auditWrite(db, {
      actor: "admin",
      action: "admin.recovery.totp",
      payload: { subject: "admin", via: "cli" },
    });
  });
}
