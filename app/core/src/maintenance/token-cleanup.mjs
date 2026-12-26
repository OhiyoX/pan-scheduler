import { nowMs } from "../util/time.mjs";
import * as oauth from "../db/repositories/oauth.mjs";

// Expired credentials can never authenticate again. A month of grace keeps
// recent rows available to the pages that explain a just-failed request
// (refresh-token reuse still needs the old *revoked* row to be recognisable).
export const TOKEN_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

// One call for the hourly maintenance timer. Each delete is independent and
// synchronous; the return value is the number of rows removed per table, so the
// caller can decide whether anything is worth logging.
export function cleanup(db, { now = nowMs() } = {}) {
  const cutoff = now - TOKEN_RETENTION_MS;

  // Authorization codes keep their own replay window (unused at expiry, used
  // for 24h), owned by the OAuth repository.
  const codes = Number(oauth.codes.deleteExpired(db, now));
  const access = Number(db.prepare(`DELETE FROM oauth_tokens
    WHERE kind='access' AND (expires_at<=? OR (revoked_at IS NOT NULL AND revoked_at<=?))`)
    .run(cutoff, cutoff).changes);
  const refresh = Number(db.prepare(`DELETE FROM oauth_tokens
    WHERE kind='refresh' AND (expires_at<=? OR (revoked_at IS NOT NULL AND revoked_at<=?))`)
    .run(cutoff, cutoff).changes);
  const sessions = Number(db.prepare(`DELETE FROM sessions
    WHERE expires_at<=? OR (revoked_at IS NOT NULL AND revoked_at<=?)`)
    .run(cutoff, cutoff).changes);
  const preauth = Number(db.prepare("DELETE FROM admin_preauth WHERE expires_at<=?")
    .run(now).changes);

  return { codes, access, refresh, sessions, preauth };
}
