import {
  createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync,
  randomBytes, scryptSync, timingSafeEqual,
} from "node:crypto";

export function deriveKeys(secret) {
  const raw = Buffer.from(secret, "utf8");
  const key = (info) => Buffer.from(hkdfSync("sha256", raw, Buffer.alloc(0), Buffer.from(info), 32));
  return {
    cookieKey: key("cookie-aes"),
    sessionKey: key("session-hmac"),
    csrfKey: key("csrf-hmac"),
    // HMAC for the signed authorization request carried by the consent form.
    oauthRequestKey: key("oauth-request-hmac"),
    // HMAC for the short-lived password-passed / TOTP-pending cookie.
    preauthKey: key("preauth-hmac"),
    // AES-GCM key for the admin TOTP secret kept in settings.
    totpKey: key("totp-aes"),
    // AES-GCM key for the recoverable WebDAV password copy. Separate from the
    // provider-cookie key so one leaked key does not unlock the other.
    webdavKey: key("webdav-aes"),
    // AES-GCM key for a batch-wake target token. Another info string, so the
    // same secret never yields the same key for two purposes.
    wakerKey: key("waker-aes"),
  };
}

export function encryptText(key, text) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, ciphertext, tag]).toString("base64url");
}

export function decryptText(key, blob) {
  const buf = Buffer.from(blob, "base64url");
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(buf.length - 16);
  const ciphertext = buf.subarray(12, buf.length - 16);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

export function hashPassword(password) {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$16384$8$1$${salt.toString("base64url")}$${hash.toString("base64url")}`;
}

export function verifyPassword(password, stored) {
  const [kind, N, r, p, salt, hash] = String(stored).split("$");
  if (kind !== "scrypt") return false;
  const actual = scryptSync(password, Buffer.from(salt, "base64url"), 64, {
    N: Number(N), r: Number(r), p: Number(p),
  });
  return timingSafeEqual(actual, Buffer.from(hash, "base64url"));
}

export function mintToken() {
  return `bp_${randomBytes(32).toString("base64url")}`;
}

export function hashToken(token) {
  return createHash("sha256").update(token).digest("hex");
}

export function constantEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && timingSafeEqual(left, right);
}

export function signHmac(key, text) {
  return createHmac("sha256", key).update(text).digest("base64url");
}
