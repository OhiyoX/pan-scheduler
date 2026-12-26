import { createHmac, randomBytes } from "node:crypto";
import { constantEqual, decryptText, deriveKeys, encryptText } from "./crypto.mjs";

// RFC 4648 base32 without padding is what every authenticator app expects to
// read from a provisioning URI.
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const STEP_SECONDS = 30;
const DIGITS = 6;
const SECRET_BYTES = 20;

function encodeBase32(buffer) {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    // Keep only the bits that still wait for the next character.
    value &= (1 << bits) - 1;
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

function decodeBase32(text) {
  const clean = String(text ?? "").toUpperCase().replace(/[\s=]/g, "");
  if (!clean) throw new Error("empty base32 secret");
  let bits = 0;
  let value = 0;
  const out = [];
  for (const char of clean) {
    const index = ALPHABET.indexOf(char);
    if (index === -1) throw new Error("invalid base32 secret");
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
    value &= (1 << bits) - 1;
  }
  return Buffer.from(out);
}

function stepFor(nowMs) {
  // Unix time has no step -1; clamping keeps a window probe at the epoch safe.
  return Math.max(0, Math.floor(nowMs / 1000 / STEP_SECONDS));
}

function codeFromStep(key, step) {
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(step));
  const mac = createHmac("sha1", key).update(message).digest();
  // RFC 4226 dynamic truncation: the low nibble of the last byte picks the
  // four bytes whose low 31 bits become the code.
  const offset = mac[mac.length - 1] & 0x0f;
  const binary = ((mac[offset] & 0x7f) << 24)
    | (mac[offset + 1] << 16)
    | (mac[offset + 2] << 8)
    | mac[offset + 3];
  return String(binary % 10 ** DIGITS).padStart(DIGITS, "0");
}

function codeFromKey(key, nowMs) {
  return codeFromStep(key, stepFor(nowMs));
}

export function generateTotpSecret() {
  return encodeBase32(randomBytes(SECRET_BYTES));
}

// Returns null for a malformed secret instead of throwing: callers treat a
// broken stored secret the same as a wrong code.
export function totpCode(secret, nowMs = Date.now()) {
  let key;
  try {
    key = decodeBase32(secret);
  } catch {
    return null;
  }
  return codeFromKey(key, nowMs);
}

// The accepted counter (not just a boolean) is what lets login remember the
// last step it honoured: a code from that step or an earlier one can never
// start a second session.
export function totpStep(secret, code, nowMs = Date.now(), window = 1) {
  const supplied = String(code ?? "").trim();
  if (!/^\d{6}$/.test(supplied)) return null;
  let key;
  try {
    key = decodeBase32(secret);
  } catch {
    return null;
  }
  if (key.length === 0) return null;
  const steps = Math.max(0, Math.floor(Number(window) || 0));
  const current = stepFor(nowMs);
  let matched = null;
  for (let offset = -steps; offset <= steps; offset += 1) {
    const step = Math.max(0, current + offset);
    const candidate = codeFromStep(key, step);
    // No early exit: comparing every candidate keeps the timing flat.
    if (constantEqual(candidate, supplied)) {
      matched = matched === null ? step : Math.max(matched, step);
    }
  }
  return matched;
}

export function verifyTotp(secret, code, nowMs = Date.now(), window = 1) {
  return totpStep(secret, code, nowMs, window) !== null;
}

export function encryptTotpSecret(config, secret) {
  return encryptText(deriveKeys(config.appSecret).totpKey, String(secret));
}

export function decryptTotpSecret(config, blob) {
  return decryptText(deriveKeys(config.appSecret).totpKey, String(blob));
}

// One statement, so two simultaneous submissions cannot both pass. The settings
// row is monotonic: only a strictly newer 30-second step is accepted. Login and
// the administrator security page share this guard (Task 7 review).
export function acceptTotpStep(db, step) {
  const result = db.prepare(`INSERT INTO settings(key,value) VALUES('admin_totp_last_step',?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value
    WHERE CAST(settings.value AS INTEGER) < CAST(excluded.value AS INTEGER)`).run(String(step));
  return Number(result.changes) > 0;
}
