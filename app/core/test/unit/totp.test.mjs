import test from "node:test";
import assert from "node:assert/strict";
import {
  generateTotpSecret, totpCode, verifyTotp, encryptTotpSecret, decryptTotpSecret,
} from "../../src/auth/totp.mjs";

// RFC 6238 Appendix B, SHA-1: the shared secret is ASCII "12345678901234567890".
const RFC_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const CONFIG = { appSecret: "x".repeat(40) };

test("totpCode matches the RFC 6238 SHA-1 vectors (6-digit tail)", () => {
  const vectors = [
    [59, "287082"],
    [1111111109, "081804"],
    [1111111111, "050471"],
    [1234567890, "005924"],
    [2000000000, "279037"],
    [20000000000, "353130"],
  ];
  for (const [seconds, expected] of vectors) {
    assert.equal(totpCode(RFC_SECRET, seconds * 1000), expected, `T=${seconds}`);
  }
});

test("verifyTotp accepts one 30 s step either side and rejects a stale code", () => {
  const code = totpCode(RFC_SECRET, 59_000); // step 1
  assert.equal(verifyTotp(RFC_SECRET, code, 59_000), true, "current step");
  assert.equal(verifyTotp(RFC_SECRET, code, 89_000), true, "next step (+1)");
  assert.equal(verifyTotp(RFC_SECRET, code, 29_000), true, "previous step (-1)");
  assert.equal(verifyTotp(RFC_SECRET, code, 119_000), false, "two steps later the code is stale");
  assert.equal(verifyTotp(RFC_SECRET, code, 59_000, 0), true, "window 0 accepts only the current step");
  assert.equal(verifyTotp(RFC_SECRET, code, 89_000, 0), false, "window 0 rejects the next step");
});

test("verifyTotp rejects wrong, short and non-numeric codes", () => {
  assert.equal(verifyTotp(RFC_SECRET, "000000", 59_000), false);
  assert.equal(verifyTotp(RFC_SECRET, "28708", 59_000), false);
  assert.equal(verifyTotp(RFC_SECRET, "2870820", 59_000), false);
  assert.equal(verifyTotp(RFC_SECRET, "", 59_000), false);
  assert.equal(verifyTotp(RFC_SECRET, "abcdef", 59_000), false);
  assert.equal(verifyTotp("not base32!", "287082", 59_000), false, "a broken secret fails closed");
});

test("totpCode returns null for a malformed secret instead of throwing", () => {
  assert.equal(totpCode("not base32!", 59_000), null);
  assert.equal(totpCode("", 59_000), null);
});

test("generateTotpSecret returns a 32-character base32 secret (20 bytes)", () => {
  const first = generateTotpSecret();
  const second = generateTotpSecret();
  assert.match(first, /^[A-Z2-7]{32}$/);
  assert.notEqual(first, second);
  assert.match(totpCode(first, 59_000), /^\d{6}$/);
});

test("TOTP secrets are encrypted with APP_SECRET and tamper is rejected", () => {
  const secret = generateTotpSecret();
  const blob = encryptTotpSecret(CONFIG, secret);
  assert.notEqual(blob, secret);
  assert.ok(!blob.includes(secret));
  assert.equal(decryptTotpSecret(CONFIG, blob), secret);
  assert.throws(() => decryptTotpSecret({ appSecret: "y".repeat(40) }, blob));
  const tampered = blob.slice(0, -2) + (blob.endsWith("A") ? "B" : "A");
  assert.throws(() => decryptTotpSecret(CONFIG, tampered));
});
