import { createHash } from "node:crypto";
import { constantEqual } from "../auth/crypto.mjs";

// PKCE, S256 only (design §2 / RFC 7636). The plain method is never offered, so
// there is no code path that compares a verifier as the challenge itself.
const VERIFIER = /^[A-Za-z0-9\-._~]{43,128}$/;
const S256_CHALLENGE = /^[A-Za-z0-9_-]{43}$/;

export function challengeFor(verifier) {
  return createHash("sha256").update(String(verifier), "utf8").digest("base64url");
}

export function isValidVerifier(verifier) {
  return typeof verifier === "string" && VERIFIER.test(verifier);
}

export function isValidChallenge(challenge) {
  return typeof challenge === "string" && S256_CHALLENGE.test(challenge);
}

// A malformed verifier is a failed exchange, not an exception: the caller turns
// false into invalid_grant and says nothing about which half was wrong.
export function verifyPkce(verifier, challenge) {
  if (!isValidVerifier(verifier) || !isValidChallenge(challenge)) return false;
  return constantEqual(challengeFor(verifier), challenge);
}
