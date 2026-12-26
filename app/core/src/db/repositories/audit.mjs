import { createHash } from "node:crypto";
import { nowMs } from "../../util/time.mjs";
import { warn } from "../../util/log.mjs";
import * as settings from "./settings.mjs";

// The vocabulary the 审计 page renders. A new word here is a deliberate decision
// (202 "accepted" earned one); anything else is a caller bug and shows up in the
// log instead of silently becoming a mystery chip on the page.
export const AUDIT_RESULTS = new Set(["ok", "denied", "error", "accepted"]);

export const CHAIN_HEAD_KEY = "audit_chain_head";
export const CHAIN_ANCHOR_KEY = "audit_chain_anchor";

function encodePayload(payload) {
  if (typeof payload === "string") return payload;
  return JSON.stringify(payload ?? {});
}

// A hash is a pure function of one row and the hash before it. The field order
// is fixed here, not inherited from an object, so a future column cannot
// silently change every historical hash.
export function chainPayload(row) {
  return Buffer.from([
    row.prev_hash ?? "",
    row.actor,
    row.action,
    row.payload_json,
    row.result ?? "",
    String(row.created_at),
  ].join("\n"), "utf8");
}

export function hashRow(row) {
  return createHash("sha256").update(chainPayload(row)).digest("hex");
}

// Node's SQLite connection is synchronous and single-threaded. Callers such as
// prune() already hold a transaction; BEGIN inside it would throw, so the
// helper only opens one when the connection is idle. Test doubles that model
// only prepare().run() have no exec(); they run without a transaction.
export function inTransaction(db, fn) {
  if (typeof db.exec !== "function") return fn();
  if (db.isTransaction) return fn();
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // A failed rollback must not hide the original error.
    }
    throw error;
  }
}

function readAnchor(db) {
  const raw = settings.get(db, CHAIN_ANCHOR_KEY);
  if (raw === null || raw === "") return { present: false, anchor: null };
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || !Number.isInteger(Number(parsed.id))
      || typeof parsed.hash !== "string" || parsed.hash === "") {
      return { present: true, anchor: null };
    }
    return { present: true, anchor: { id: Number(parsed.id), hash: parsed.hash } };
  } catch {
    return { present: true, anchor: null };
  }
}

// v10 databases have audit rows but no prev_hash/hash and no chain head. Seal
// only the unhashed prefix, in id order. A row that already has a hash is
// evidence of a chain; if the head is missing then, the safe answer is to fail
// closed instead of re-sealing history and hiding tampering.
export function ensureChain(db) {
  return inTransaction(db, () => {
    if (settings.get(db, CHAIN_HEAD_KEY) !== null) return 0;

    const { present: anchorPresent, anchor } = readAnchor(db);
    const hashed = Number(db.prepare(
      "SELECT COUNT(*) n FROM audit_log WHERE hash IS NOT NULL",
    ).get().n);
    if (hashed > 0) {
      warn("audit.chain.head_missing", { hashed, anchor: anchorPresent });
      return 0;
    }

    // With an anchor, the boundary hash is the predecessor of the first row
    // after it; without one, sealing starts at genesis.
    const rows = anchor
      ? db.prepare("SELECT * FROM audit_log WHERE id>? ORDER BY id").all(anchor.id)
      : db.prepare("SELECT * FROM audit_log ORDER BY id").all();
    if (rows.length === 0) {
      // The anchor hash is the last surviving tip when every row was removed.
      if (anchor) settings.set(db, CHAIN_HEAD_KEY, anchor.hash);
      return 0;
    }

    const update = db.prepare(
      "UPDATE audit_log SET prev_hash=?, hash=? WHERE id=? AND hash IS NULL",
    );
    let prevHash = anchor ? anchor.hash : "";
    let sealed = 0;
    for (const row of rows) {
      const hash = hashRow({ ...row, prev_hash: prevHash });
      sealed += Number(update.run(prevHash, hash, row.id).changes);
      prevHash = hash;
    }
    settings.set(db, CHAIN_HEAD_KEY, prevHash);
    return sealed;
  });
}

// result is one of ok / denied / error; an omitted one means the call succeeded.
// The insert reads the head, writes the new hash and advances the head in one
// transaction, so no row can be appended against a stale predecessor.
export function write(db, { actor, action, payload = {}, result = "ok" }) {
  if (!AUDIT_RESULTS.has(result)) {
    warn("audit.result_unknown", { action, result: String(result).slice(0, 40) });
  }
  const payloadJson = encodePayload(payload);
  // Unit tests pass a minimal fake that only implements prepare().run(); it has
  // no settings table and no transactions. Keep the pre-chain insert for it so
  // callers that only assert "a row was attempted" do not need a real database.
  if (typeof db.exec !== "function") {
    const row = db.prepare(`INSERT INTO audit_log(actor,action,payload_json,result,created_at)
      VALUES(?,?,?,?,?)`).run(actor, action, payloadJson, result, nowMs());
    return Number(row.lastInsertRowid);
  }
  return inTransaction(db, () => {
    // Lazy upgrade: a database written by the previous version has rows but no
    // head. Seal them before appending, rather than starting a second chain.
    if (settings.get(db, CHAIN_HEAD_KEY) === null) ensureChain(db);
    const head = settings.get(db, CHAIN_HEAD_KEY);
    if (head === null) {
      // A missing head on a non-empty log (or beside an anchor) is a failed
      // integrity check, not a licence to start a second genesis row.
      const existing = Number(db.prepare("SELECT COUNT(*) n FROM audit_log").get().n);
      const { present: anchorPresent } = readAnchor(db);
      if (existing > 0 || anchorPresent) {
        throw new Error("audit chain head is missing; refusing to append");
      }
    }
    const prevHash = head ?? "";
    const createdAt = nowMs();
    const row = {
      actor,
      action,
      payload_json: payloadJson,
      result,
      created_at: createdAt,
      prev_hash: prevHash,
    };
    const hash = hashRow(row);
    const inserted = db.prepare(`INSERT INTO audit_log(
      actor,action,payload_json,result,created_at,prev_hash,hash
    ) VALUES(?,?,?,?,?,?,?)`).run(
      actor, action, payloadJson, result, createdAt, prevHash, hash,
    );
    settings.set(db, CHAIN_HEAD_KEY, hash);
    return Number(inserted.lastInsertRowid);
  });
}

// Walk the rows still in the table and recompute every hash. A retention anchor
// moves the trusted starting point to the first row after the last removed id;
// that row's prev_hash must equal the saved boundary hash, so changing or
// deleting any surviving row is still detected.
//
// A head setting is required for every non-empty log (and whenever an anchor
// exists). Without it, deleting the newest row would be invisible, so the
// result is fail-closed rather than a false "ok".
//
// fromHash lets a caller verify a suffix against a hash it already trusts
// (used by tests and by recovery tooling); without it the anchor, then the
// stored head, are the trust roots.
export function verifyChain(db, { fromHash = null } = {}) {
  const head = settings.get(db, CHAIN_HEAD_KEY);
  const { present: anchorPresent, anchor } = readAnchor(db);
  const total = Number(db.prepare("SELECT COUNT(*) n FROM audit_log").get().n);

  if (fromHash === null) {
    // A fresh, empty log is the only case that may verify without a head.
    if (head === null) {
      if (total === 0 && !anchorPresent) return { ok: true, checked: 0 };
      return { ok: false, reason: "head_missing", checked: 0 };
    }
    if (anchorPresent && !anchor) {
      return { ok: false, reason: "anchor", checked: 0 };
    }
  }

  let startId = -1;
  let expectedPrev = fromHash;
  if (fromHash === null) {
    if (anchor) {
      // The stored anchor is the *boundary*: the id and hash of the last row
      // that retention removed. Everything after it is still checked, including
      // rows the prune kept because they were too recent.
      startId = anchor.id + 1;
      expectedPrev = anchor.hash;
    } else {
      expectedPrev = "";
      // A non-empty log whose first row points at a predecessor means the
      // boundary setting is gone; do not pretend the suffix is a full chain.
      if (total > 0) {
        const first = db.prepare("SELECT id, prev_hash FROM audit_log ORDER BY id LIMIT 1").get();
        if ((first.prev_hash ?? "") !== "") {
          return { ok: false, badId: first.id, checked: 0, reason: "anchor" };
        }
      }
    }
  }

  const rows = startId === -1
    ? db.prepare("SELECT * FROM audit_log ORDER BY id").all()
    : db.prepare("SELECT * FROM audit_log WHERE id>=? ORDER BY id").all(startId);

  let checked = 0;
  let expected = expectedPrev;
  for (const row of rows) {
    if ((row.prev_hash ?? "") !== expected) {
      return { ok: false, badId: row.id, checked, reason: "prev" };
    }
    if (hashRow(row) !== row.hash) {
      return { ok: false, badId: row.id, checked, reason: "hash" };
    }
    expected = row.hash;
    checked += 1;
  }

  // Deleting the newest row leaves every remaining hash valid; the head still
  // remembers what the tip used to be.
  if (fromHash === null && expected !== head) {
    return { ok: false, checked, reason: "head" };
  }
  return { ok: true, checked };
}
