import { nowMs } from "../../util/time.mjs";

const USER_AGENT_LIMIT = 120;

// sid_hash is SHA-256(sid); the raw sid only lives in the signed cookie. Rows
// are kept after revocation so the /sessions page can explain what happened.
export function create(db, { sidHash, subject, revision, userAgent = null, expiresAt }) {
  const now = nowMs();
  db.prepare(`INSERT INTO sessions(
    sid_hash,subject,revision,user_agent,created_at,last_seen_at,expires_at
  ) VALUES(?,?,?,?,?,?,?)`).run(
    sidHash,
    subject,
    revision,
    userAgent === null || userAgent === undefined ? null : String(userAgent).slice(0, USER_AGENT_LIMIT),
    now,
    now,
    expiresAt,
  );
}

export function find(db, sidHash) {
  return db.prepare("SELECT * FROM sessions WHERE sid_hash=?").get(sidHash) ?? null;
}

export function list(db) {
  return db.prepare("SELECT * FROM sessions ORDER BY created_at DESC, sid_hash").all();
}

export function revoke(db, sidHash) {
  db.prepare("UPDATE sessions SET revoked_at=? WHERE sid_hash=? AND revoked_at IS NULL")
    .run(nowMs(), sidHash);
}

// Throttled by the caller: last_seen_at backs the "recent activity" column
// without a write on every request.
export function touch(db, sidHash, at = nowMs()) {
  db.prepare("UPDATE sessions SET last_seen_at=? WHERE sid_hash=?").run(at, sidHash);
}

// "Log out everywhere else": keep the caller's own session when asked.
export function revokeSubject(db, subject, exceptSidHash = null) {
  if (exceptSidHash) {
    db.prepare("UPDATE sessions SET revoked_at=? WHERE subject=? AND sid_hash<>? AND revoked_at IS NULL")
      .run(nowMs(), subject, exceptSidHash);
    return;
  }
  db.prepare("UPDATE sessions SET revoked_at=? WHERE subject=? AND revoked_at IS NULL")
    .run(nowMs(), subject);
}

// The account page lists the caller's own live sessions only. Revoked and
// expired rows stay in the table for the admin /sessions page (Task 7).
export function listActiveForSubject(db, subject) {
  return db.prepare(`SELECT * FROM sessions
    WHERE subject=? AND revoked_at IS NULL AND expires_at>?
    ORDER BY created_at DESC`).all(subject, nowMs());
}

// 「吊销除当前外全部」across every subject; the caller's own sid_hash stays.
export function revokeAllExcept(db, exceptSidHash = null) {
  if (exceptSidHash) {
    db.prepare("UPDATE sessions SET revoked_at=? WHERE sid_hash<>? AND revoked_at IS NULL")
      .run(nowMs(), exceptSidHash);
    return;
  }
  db.prepare("UPDATE sessions SET revoked_at=? WHERE revoked_at IS NULL").run(nowMs());
}

export function statusOf(row, now = nowMs()) {
  if (row.revoked_at !== null && row.revoked_at !== undefined) return "revoked";
  if (row.expires_at <= now) return "expired";
  return "active";
}
