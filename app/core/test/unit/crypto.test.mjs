import test from "node:test";
import assert from "node:assert/strict";
import { deriveKeys, encryptText, decryptText, hashPassword, verifyPassword, mintToken, hashToken } from "../../src/auth/crypto.mjs";

test("AES-GCM round trip and tamper detection", () => {
  const { cookieKey } = deriveKeys("x".repeat(40));
  const blob = encryptText(cookieKey, "BDUSS=abc; STOKEN=def");
  assert.equal(decryptText(cookieKey, blob), "BDUSS=abc; STOKEN=def");
  const tampered = blob.slice(0, -2) + (blob.endsWith("A") ? "B" : "A");
  assert.throws(() => decryptText(cookieKey, tampered));
});

test("scrypt password verify", () => {
  const stored = hashPassword("correct horse");
  assert.equal(verifyPassword("correct horse", stored), true);
  assert.equal(verifyPassword("wrong", stored), false);
});

test("token mint/hash is stable and prefixed", () => {
  const token = mintToken();
  assert.match(token, /^bp_[A-Za-z0-9_-]{32,}$/);
  assert.equal(hashToken(token), hashToken(token));
  assert.notEqual(hashToken(token), token);
});
