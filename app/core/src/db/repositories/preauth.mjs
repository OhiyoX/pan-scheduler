import { nowMs } from "../../util/time.mjs";

// A preauth nonce is the one-time proof that the password step succeeded while
// TOTP is still pending. Only its SHA-256 is stored; consume() marks and reads
// the row in one UPDATE so a replayed Cookie cannot pass twice.
export function put(db, { nonceHash, subject, expiresAt }) {
  const now = nowMs();
  // Expired challenges can never pass; dropping them here keeps the table
  // from growing without a timer.
  db.prepare("DELETE FROM admin_preauth WHERE expires_at<=?").run(now);
  db.prepare("INSERT INTO admin_preauth(nonce_hash,subject,expires_at) VALUES(?,?,?)")
    .run(nonceHash, subject, expiresAt);
}

// A credential change makes every outstanding password-passed challenge stale.
export function deleteForSubject(db, subject) {
  const result = db.prepare("DELETE FROM admin_preauth WHERE subject=?").run(String(subject));
  return Number(result.changes);
}

export function consume(db, nonceHash) {
  const now = nowMs();
  return db.prepare(`UPDATE admin_preauth SET used_at=?
    WHERE nonce_hash=? AND used_at IS NULL AND expires_at>?
    RETURNING *`).get(now, nonceHash, now) ?? null;
}
