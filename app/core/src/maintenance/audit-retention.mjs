import { nowMs } from "../util/time.mjs";
import * as settings from "../db/repositories/settings.mjs";
import {
  CHAIN_ANCHOR_KEY, CHAIN_HEAD_KEY, ensureChain, inTransaction, write,
} from "../db/repositories/audit.mjs";

const DAY_MS = 24 * 60 * 60 * 1000;

export const DEFAULT_RETENTION_DAYS = 90;

// Retention never breaks the chain. The `audit.prune` row is appended like any
// other record, so it links to the old head. The rows before the cutoff are then
// deleted, and `audit_chain_anchor` records the id/hash of the last removed row:
// that pair is the trust boundary verification resumes from. Rows newer than the
// cutoff stay in the table and stay verifiable; the prune row itself is checked
// with them.
//
// The deleted set is a contiguous id prefix, not a pure timestamp filter. If
// the clock jumped backwards, a row created "recently" can sit before an older
// row by id; deleting the prefix may remove that newer-by-time row anyway. This
// is deliberate: it is the only way to leave no gap in the middle of the chain.
// The trade-off is that retention follows (id, created_at) order, not time
// alone.
export function prune(db, { days = DEFAULT_RETENTION_DAYS, keepAnchor = true, now = nowMs() } = {}) {
  const retention = Math.max(0, Number(days) || 0);
  const cutoff = now - retention * DAY_MS;

  return inTransaction(db, () => {
    ensureChain(db);

    // Delete a contiguous prefix by id. Choosing the highest old id and
    // deleting everything up to it keeps one unbroken chain even if a clock
    // jump made created_at non-monotonic.
    const lastOld = db.prepare(
      "SELECT id, hash FROM audit_log WHERE created_at<? ORDER BY id DESC LIMIT 1",
    ).get(cutoff);
    if (!lastOld) return { removed: 0, anchor: null };

    const first = db.prepare("SELECT id FROM audit_log ORDER BY id LIMIT 1").get();
    const count = Number(db.prepare("SELECT COUNT(*) n FROM audit_log WHERE id<=?")
      .get(lastOld.id).n);

    const anchorId = write(db, {
      actor: "system",
      action: "audit.prune",
      payload: {
        from: first.id,
        to: lastOld.id,
        lastHash: lastOld.hash ?? "",
        count,
      },
      result: "ok",
    });

    db.prepare("DELETE FROM audit_log WHERE id<=?").run(lastOld.id);

    // keepAnchor=false drops the audit.prune row too; the head then has to move
    // back to the newest surviving row (or to the boundary when none survives).
    let removed = count;
    if (!keepAnchor) {
      db.prepare("DELETE FROM audit_log WHERE id=?").run(anchorId);
      const last = db.prepare("SELECT hash FROM audit_log ORDER BY id DESC LIMIT 1").get();
      settings.set(db, CHAIN_HEAD_KEY, last ? last.hash : (lastOld.hash ?? ""));
      removed += 1;
    }

    const anchor = { id: Number(lastOld.id), hash: lastOld.hash ?? "" };
    settings.set(db, CHAIN_ANCHOR_KEY, JSON.stringify(anchor));
    return { removed, anchor };
  });
}
