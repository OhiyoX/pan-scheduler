import { constantEqual, hashToken } from "./crypto.mjs";
import { randomBytes } from "node:crypto";
import * as settings from "../db/repositories/settings.mjs";

// Recovery codes are shown once by the admin security page (Task 7) and kept
// here as SHA-256 only. Human formatting -- spaces, dashes, lower case -- is
// ignored, so "abcd-efgh" and "ABCD EFGH" are the same code.
export const RECOVERY_CODE_COUNT = 10;
const RECOVERY_SETTING = "admin_recovery_codes";
const SHAPE = /^[A-Z0-9]{8,64}$/;

export function normalizeRecoveryCode(code) {
  return String(code ?? "").toUpperCase().replace(/[\s-]/g, "");
}

export function hashRecoveryCode(code) {
  return hashToken(normalizeRecoveryCode(code));
}

export function listRecoveryHashes(db) {
  let parsed;
  try {
    parsed = JSON.parse(settings.get(db, RECOVERY_SETTING) ?? "[]");
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((value) => typeof value === "string" && value !== "");
}

// One row removed per success, in one read-modify-write. The process is the
// only writer and the code is single-use, so a lost race would still leave
// fewer hashes than before.
export function consumeRecoveryCode(db, code) {
  const normalized = normalizeRecoveryCode(code);
  if (!SHAPE.test(normalized)) return false;
  const hashes = listRecoveryHashes(db);
  const hash = hashToken(normalized);
  const index = hashes.findIndex((stored) => constantEqual(stored, hash));
  if (index === -1) return false;
  hashes.splice(index, 1);
  settings.set(db, RECOVERY_SETTING, JSON.stringify(hashes));
  return true;
}

// Human-readable but high entropy: 8 random bytes as 16 hex characters, grouped
// in fours. Only the SHA-256 reaches the database; the plain codes are returned
// once, to the page that generated them.
export function generateRecoveryCodes(count = RECOVERY_CODE_COUNT) {
  const plain = [];
  for (let index = 0; index < count; index += 1) {
    const raw = randomBytes(8).toString("hex").toUpperCase();
    plain.push(`${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}`);
  }
  return {
    plain,
    hashes: plain.map((code) => hashRecoveryCode(code)),
  };
}
