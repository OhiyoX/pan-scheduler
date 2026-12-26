import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { openDb } from "../../src/db/index.mjs";
import * as users from "../../src/db/repositories/users.mjs";
import * as oauth from "../../src/db/repositories/oauth.mjs";
import { TOOL_DEFS } from "../../src/mcp/defs.mjs";
import { HubError } from "../../src/util/errors.mjs";
import { hashToken } from "../../src/auth/crypto.mjs";
import { challengeFor, isValidChallenge, isValidVerifier, verifyPkce } from "../../src/oauth/pkce.mjs";
import {
  READ_TOOL_NAMES, SCOPES, TOOL_SCOPES, WRITE_TOOL_NAMES,
  capabilitiesForScopes, isScopeSubset, normalizeScopes,
} from "../../src/oauth/scopes.mjs";
import {
  ACCESS_TTL_MS, CODE_TTL_MS, MAX_CLIENTS, REFRESH_TTL_MS,
  exchangeCode, getClient, issueCode, refreshTokens, registerClient,
  revokeToken, validateAuthorize, verifyAccessToken,
} from "../../src/oauth/provider.mjs";

// ---------------------------------------------------------------------------
// PKCE (RFC 7636, S256 only)
// ---------------------------------------------------------------------------
test("PKCE S256 matches the RFC 7636 test vector", () => {
  const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
  assert.equal(challengeFor(verifier), "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  assert.equal(verifyPkce(verifier, challengeFor(verifier)), true);
  assert.equal(verifyPkce("a".repeat(43), challengeFor(verifier)), false);
  assert.equal(verifyPkce(verifier, "not-the-challenge"), false);
});

test("PKCE refuses malformed verifiers and challenges instead of hashing them", () => {
  const verifier = randomBytes(32).toString("base64url");
  assert.equal(isValidVerifier(verifier), true);
  assert.equal(isValidVerifier("short"), false);
  assert.equal(isValidVerifier("a".repeat(129)), false);
  assert.equal(isValidVerifier(`${"a".repeat(42)}!`), false, "only unreserved characters are allowed");
  assert.equal(isValidVerifier(42), false);
  assert.equal(isValidChallenge(challengeFor(verifier)), true, "an S256 challenge is 43 base64url characters");
  assert.equal(isValidChallenge("a".repeat(42)), false);
  assert.equal(isValidChallenge(`${"a".repeat(42)} `), false);
  assert.equal(isValidChallenge(null), false);
  assert.equal(verifyPkce("short", challengeFor(verifier)), false);
  assert.equal(verifyPkce(verifier, null), false);
});

// ---------------------------------------------------------------------------
// Scope classification (design §8.1)
// ---------------------------------------------------------------------------
const READ = [
  "list_providers", "get_provider", "list_accounts", "get_account",
  "list_subscriptions", "get_subscription", "suggest_save_dirs", "suggest_placement",
  "preview_filters", "list_runs", "get_run", "list_downloads", "list_relays", "get_relay",
  "get_health", "check_provider", "list_audit", "list_files", "get_file_meta", "search_drive",
  "list_recycle", "list_revisions", "file_info", "search_files", "list_shares",
  "preview_subscription", "list_items", "get_upload_status",
  "list_wakers", "list_wake_deliveries",
];

test("every TOOL_DEFS tool has exactly one scope classification", () => {
  assert.equal(SCOPES.length, 2);
  assert.deepEqual(SCOPES, ["mcp.read", "mcp.write"]);
  assert.equal(TOOL_SCOPES.size, TOOL_DEFS.length);
  for (const [name] of TOOL_DEFS) {
    assert.ok(TOOL_SCOPES.has(name), `${name} must be classified`);
    assert.ok(["mcp.read", "mcp.write"].includes(TOOL_SCOPES.get(name)), `${name} has a known scope`);
  }
  for (const name of TOOL_SCOPES.keys()) {
    assert.ok(TOOL_DEFS.some(([tool]) => tool === name), `${name} is not a registered tool`);
  }
});

test("the read scope is the explicit read-only list from the design", () => {
  assert.deepEqual([...READ_TOOL_NAMES].sort(), [...READ].sort());
  for (const name of READ) assert.equal(TOOL_SCOPES.get(name), "mcp.read", `${name} is read-only`);
  // Everything else, including tools that take no account argument, is a write.
  for (const name of [
    "check_account", "sweep_search_index", "start_account_login", "get_account_login",
    "mkdir", "remove", "create_share", "cancel_share", "apply_placement",
    "set_subscription_filters", "create_subscription", "update_subscription",
    "delete_subscription", "run_subscription_now", "retry_download", "retry_relay",
    "enqueue_download", "upload_local", "revert_revision", "restore_recycle",
    "purge_recycle", "clear_recycle", "transfer_share_items", "import_native_subscriptions",
  ]) {
    assert.equal(TOOL_SCOPES.get(name), "mcp.write", `${name} is a write tool`);
  }
  assert.equal(READ_TOOL_NAMES.length + WRITE_TOOL_NAMES.length, TOOL_DEFS.length);
  assert.deepEqual(READ_TOOL_NAMES.filter((name) => WRITE_TOOL_NAMES.includes(name)), []);
});

test("capabilitiesForScopes turns scopes into the existing capabilities whitelist", () => {
  const read = capabilitiesForScopes(["mcp.read"]);
  assert.deepEqual(read, [...READ_TOOL_NAMES]);
  assert.ok(read.includes("list_files"));
  assert.ok(!read.includes("mkdir"), "mcp.read must not carry a write tool");
  const write = capabilitiesForScopes(["mcp.write"]);
  assert.deepEqual(write, [...WRITE_TOOL_NAMES]);
  assert.ok(write.includes("mkdir"));
  assert.equal(capabilitiesForScopes(["mcp.read", "mcp.write"]), null,
    "both scopes keep the existing NULL = every tool semantics");
  assert.equal(capabilitiesForScopes("mcp.write mcp.read"), null);
  for (const bad of [[], [""], ["mcp.admin"], "mcp.read mcp.nope", null]) {
    assert.throws(() => capabilitiesForScopes(bad), (error) => {
      assert.ok(error instanceof HubError);
      assert.equal(error.code, "invalid_scope");
      return true;
    }, `${JSON.stringify(bad)} must not fail open`);
  }
});

test("scope helpers normalise, dedupe and compare sets", () => {
  assert.deepEqual(normalizeScopes("mcp.read  mcp.write"), ["mcp.read", "mcp.write"]);
  assert.deepEqual(normalizeScopes(["mcp.write", "mcp.write", "mcp.read"]), ["mcp.write", "mcp.read"]);
  assert.deepEqual(normalizeScopes(""), []);
  assert.deepEqual(normalizeScopes(undefined), []);
  assert.throws(() => normalizeScopes(["mcp.read", "mcp.unknown"]), (error) => error.code === "invalid_scope");
  assert.equal(isScopeSubset(["mcp.read"], ["mcp.read", "mcp.write"]), true);
  assert.equal(isScopeSubset(["mcp.write"], ["mcp.read"]), false);
  assert.equal(isScopeSubset([], ["mcp.read"]), true);
});

// ---------------------------------------------------------------------------
// Provider helpers
// ---------------------------------------------------------------------------
const CANONICAL = "https://pan.example/mcp";
const REDIRECT = "https://claude.ai/cb";

function setup() {
  return openDb({ path: ":memory:" });
}

let userSeq = 0;
function makeUser(db, overrides = {}) {
  userSeq += 1;
  const username = overrides.username ?? `user${userSeq}`;
  const id = users.create(db, {
    username,
    displayName: username,
    passwordHash: "scrypt$test",
    scopes: overrides.scopes ?? ["mcp.read", "mcp.write"],
  });
  return users.get(db, id);
}

function publicClient(db, overrides = {}) {
  return registerClient(db, {
    client_name: "Claude",
    redirect_uris: [REDIRECT],
    token_endpoint_auth_method: "none",
    ...overrides,
  });
}

function confidentialClient(db, overrides = {}) {
  return registerClient(db, {
    client_name: "Cursor",
    redirect_uris: ["https://cursor.sh/cb"],
    token_endpoint_auth_method: "client_secret_post",
    ...overrides,
  });
}

const newVerifier = () => randomBytes(32).toString("base64url");

function issueFor(db, client, user, overrides = {}) {
  const verifier = overrides.verifier ?? newVerifier();
  const scopes = overrides.scopes ?? ["mcp.read"];
  const redirectUri = overrides.redirectUri ?? client.redirect_uris[0];
  const code = issueCode(db, {
    client: getClient(db, client.client_id),
    redirectUri,
    scopes,
    resource: overrides.resource,
    codeChallenge: challengeFor(verifier),
    session: overrides.session ?? { sid: "session-sid-1" },
    userId: user?.id ?? 0,
    username: user?.username ?? "admin",
    revision: user?.revision ?? 0,
  }, { canonicalResource: CANONICAL, now: overrides.now });
  return { code, verifier, redirectUri, scopes };
}

function exchange(db, client, grant, overrides = {}) {
  return exchangeCode(db, {
    code: overrides.code ?? grant.code,
    verifier: overrides.verifier ?? grant.verifier,
    clientId: overrides.clientId ?? client.client_id,
    clientSecret: overrides.clientSecret,
    redirectUri: overrides.redirectUri ?? grant.redirectUri,
    resource: overrides.resource,
  }, { canonicalResource: CANONICAL, now: overrides.now });
}

function refresh(db, client, refreshToken, overrides = {}) {
  return refreshTokens(db, {
    refreshToken,
    clientId: overrides.clientId ?? client.client_id,
    clientSecret: overrides.clientSecret,
    resource: overrides.resource,
    scope: overrides.scope,
  }, { canonicalResource: CANONICAL, now: overrides.now });
}

// Issue a code and exchange it, returning both the client row and the tokens.
function tokensFor(db, overrides = {}) {
  const client = overrides.client ?? publicClient(db);
  const user = overrides.user ?? null;
  const grant = issueFor(db, client, user, {
    scopes: overrides.scopes,
    verifier: overrides.verifier,
    now: overrides.now,
  });
  const tokens = exchange(db, client, grant, {
    clientSecret: overrides.clientSecret,
    now: overrides.now,
  });
  return { client, user, grant, tokens };
}

const isCode = (code) => (error) => {
  assert.ok(error instanceof HubError, `expected HubError, got ${error?.name}`);
  assert.equal(error.code, code);
  return true;
};

// created_at is stamped by the repository with its own Date.now(), so the
// difference can be a millisecond or two short of the nominal TTL.
function assertTtl(ms, ttl) {
  assert.ok(ms >= ttl - 1000 && ms <= ttl, `expected about ${ttl} ms, got ${ms}`);
}

const sqlValues = (db, table) => db.prepare(`SELECT * FROM ${table}`).all()
  .flatMap((row) => Object.values(row).map((value) => String(value)));

// ---------------------------------------------------------------------------
// Client registration (design §6.3)
// ---------------------------------------------------------------------------
test("registerClient creates a public client without a secret", () => {
  const { db, close } = setup();
  try {
    const out = publicClient(db);
    assert.match(out.client_id, /^pc_[A-Za-z0-9_-]{16,}$/);
    assert.equal("client_secret" in out, false);
    assert.equal(out.client_secret_expires_at, 0);
    assert.equal(out.client_name, "Claude");
    assert.deepEqual(out.redirect_uris, [REDIRECT]);
    assert.equal(out.token_endpoint_auth_method, "none");
    assert.deepEqual(out.grant_types, ["authorization_code", "refresh_token"]);
    assert.ok(Number.isInteger(out.client_id_issued_at));

    const row = getClient(db, out.client_id);
    assert.ok(row);
    assert.equal(row.client_secret_hash, null);
    assert.deepEqual(row.redirectUris, [REDIRECT]);
    assert.equal(getClient(db, "pc_missing"), null);
    assert.equal(getClient(db, ""), null);
  } finally {
    close();
  }
});

test("a confidential client gets a secret once and only its hash is stored", () => {
  const { db, close } = setup();
  try {
    const out = confidentialClient(db);
    assert.match(out.client_secret, /^cs_[A-Za-z0-9_-]{32,}$/);
    assert.equal(out.token_endpoint_auth_method, "client_secret_post");
    const row = getClient(db, out.client_id);
    assert.equal(row.client_secret_hash, hashToken(out.client_secret));
    assert.notEqual(row.client_secret_hash, out.client_secret);
    assert.equal(sqlValues(db, "oauth_clients").some((value) => value.includes(out.client_secret)), false,
      "the raw secret must never be written");
  } finally {
    close();
  }
});

test("registerClient rejects bad redirect URIs, wildcards and fragments", () => {
  const { db, close } = setup();
  try {
    const cases = [
      [],
      "https://claude.ai/cb",
      ["https://a.example/cb", "https://b.example/cb", "https://c.example/cb",
        "https://d.example/cb", "https://e.example/cb", "https://f.example/cb"],
      ["http://example.com/cb"],
      ["https://example.com/cb#frag"],
      ["https://example.com/cb#"],
      ["https://example.com/*"],
      ["/cb"],
      ["javascript:alert(1)"],
      ["https://user:pass@example.com/cb"],
      ["https://example.com/cb\n"],
      [""],
      [null],
    ];
    for (const redirect_uris of cases) {
      assert.throws(
        () => publicClient(db, { redirect_uris }),
        isCode("invalid_redirect_uri"),
        JSON.stringify(redirect_uris),
      );
    }
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM oauth_clients").get().n, 0,
      "a rejected registration writes nothing");
  } finally {
    close();
  }
});

test("loopback http redirects stay available for local development", () => {
  const { db, close } = setup();
  try {
    for (const uri of [
      "http://localhost:3000/cb",
      "http://127.0.0.1:8080/cb",
      "http://[::1]:9000/cb",
      "https://example.com/cb",
    ]) {
      const out = publicClient(db, { redirect_uris: [uri] });
      assert.deepEqual(out.redirect_uris, [uri]);
    }
  } finally {
    close();
  }
});

test("registerClient validates metadata and the client cap", () => {
  const { db, close } = setup();
  try {
    for (const client_name of ["", "   ", "x".repeat(81), undefined]) {
      assert.throws(() => publicClient(db, { client_name }), isCode("invalid_client_metadata"));
    }
    assert.throws(
      () => publicClient(db, { token_endpoint_auth_method: "client_secret_basic" }),
      isCode("invalid_client_metadata"),
    );
    for (const grant_types of [[], ["client_credentials"], ["refresh_token"], ["authorization_code", "implicit"]]) {
      assert.throws(() => publicClient(db, { grant_types }), isCode("invalid_client_metadata"));
    }
    const minimal = publicClient(db, {
      client_name: "  Chat GPT  ",
      grant_types: ["authorization_code"],
      token_endpoint_auth_method: undefined,
    });
    assert.equal(minimal.client_name, "Chat GPT", "the name is trimmed");
    assert.equal(minimal.token_endpoint_auth_method, "none", "the auth method defaults to none");
    assert.deepEqual(minimal.grant_types, ["authorization_code"]);

    const remaining = MAX_CLIENTS - db.prepare("SELECT COUNT(*) AS n FROM oauth_clients").get().n;
    for (let index = 0; index < remaining; index += 1) {
      publicClient(db, {
        client_name: `bulk-${index}`,
        redirect_uris: [`https://bulk${index}.example/cb`],
      });
    }
    assert.throws(() => publicClient(db, {
      client_name: "overflow",
      redirect_uris: ["https://overflow.example/cb"],
    }), (error) => {
      assert.equal(error.code, "invalid_client_metadata");
      assert.equal(error.status, 429);
      return true;
    });

    // A deleted (revoked) client no longer occupies a slot.
    oauth.clients.revokeByClientId(db, minimal.client_id);
    const replacement = publicClient(db, {
      client_name: "replacement",
      redirect_uris: ["https://replacement.example/cb"],
    });
    assert.ok(replacement.client_id);
    assert.throws(() => publicClient(db, {
      client_name: "overflow-again",
      redirect_uris: ["https://overflow-again.example/cb"],
    }), isCode("invalid_client_metadata"));
  } finally {
    close();
  }
});

// ---------------------------------------------------------------------------
// /authorize validation (design §6.4)
// ---------------------------------------------------------------------------
function authorizeParams(client, overrides = {}) {
  return new URLSearchParams({
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: client.redirect_uris[0],
    code_challenge: challengeFor(overrides.verifier ?? newVerifier()),
    code_challenge_method: "S256",
    state: "state-123",
    ...overrides,
  });
}

test("validateAuthorize accepts a minimal S256 request and defaults the resource", () => {
  const { db, close } = setup();
  try {
    const client = publicClient(db);
    const params = authorizeParams(client);
    const out = validateAuthorize(db, params, { canonicalResource: CANONICAL });
    assert.equal(out.error, undefined);
    assert.equal(out.client.client_id, client.client_id);
    assert.equal(out.redirectUri, REDIRECT);
    assert.equal(out.resource, CANONICAL);
    assert.equal(out.scopes, null, "no scope means the user ceiling decides later");
    assert.equal(out.codeChallenge, params.get("code_challenge"));
    assert.equal(out.state, "state-123", "state is passed through untouched");

    const withScopes = validateAuthorize(db, authorizeParams(client, {
      scope: "mcp.read  mcp.write mcp.read",
    }), { canonicalResource: CANONICAL });
    assert.deepEqual(withScopes.scopes, ["mcp.read", "mcp.write"]);
  } finally {
    close();
  }
});

test("validateAuthorize refuses an unknown or revoked client without a redirect", () => {
  const { db, close } = setup();
  try {
    const missing = validateAuthorize(db, new URLSearchParams({
      response_type: "code",
      client_id: "pc_missing",
      redirect_uri: REDIRECT,
      code_challenge: challengeFor(newVerifier()),
      code_challenge_method: "S256",
    }), { canonicalResource: CANONICAL });
    assert.equal(missing.error.code, "invalid_client");
    assert.equal(missing.redirectUri, null);

    const client = publicClient(db);
    oauth.clients.revokeByClientId(db, client.client_id);
    const revoked = validateAuthorize(db, authorizeParams(client), { canonicalResource: CANONICAL });
    assert.equal(revoked.error.code, "invalid_client");
    assert.equal(revoked.redirectUri, null);
  } finally {
    close();
  }
});

test("validateAuthorize refuses an unregistered redirect URI", () => {
  const { db, close } = setup();
  try {
    const client = publicClient(db);
    const out = validateAuthorize(db, authorizeParams(client, {
      redirect_uri: "https://attacker.example/cb",
    }), { canonicalResource: CANONICAL });
    assert.equal(out.error.code, "invalid_request");
    assert.equal(out.redirectUri, null, "an invalid redirect must not be redirected to");
  } finally {
    close();
  }
});

test("validateAuthorize reports request errors against the verified redirect", () => {
  const { db, close } = setup();
  try {
    const client = publicClient(db);
    const cases = [
      [{ response_type: "token" }, "unsupported_response_type"],
      [{ code_challenge_method: "plain" }, "invalid_request"],
      [{ code_challenge_method: undefined }, "invalid_request"],
      [{ code_challenge: "short" }, "invalid_request"],
      [{ code_challenge: undefined }, "invalid_request"],
      [{ resource: "https://elsewhere.example/mcp" }, "invalid_request"],
      [{ scope: "mcp.admin" }, "invalid_scope"],
      [{ scope: "mcp.read mcp.admin" }, "invalid_scope"],
    ];
    for (const [overrides, code] of cases) {
      const out = validateAuthorize(db, authorizeParams(client, overrides), { canonicalResource: CANONICAL });
      assert.equal(out.error.code, code, JSON.stringify(overrides));
      assert.equal(out.redirectUri, REDIRECT, "these errors may be redirected back to the client");
    }

    const rightResource = validateAuthorize(db, authorizeParams(client, {
      resource: CANONICAL,
    }), { canonicalResource: CANONICAL });
    assert.equal(rightResource.error, undefined);
    assert.equal(rightResource.resource, CANONICAL);

    db.prepare("UPDATE oauth_clients SET grant_types_json='[]' WHERE client_id=?").run(client.client_id);
    const noGrant = validateAuthorize(db, authorizeParams(client), { canonicalResource: CANONICAL });
    assert.equal(noGrant.error.code, "unauthorized_client");
    assert.equal(noGrant.redirectUri, REDIRECT);
  } finally {
    close();
  }
});

// ---------------------------------------------------------------------------
// Authorization code: issue and exchange (design §6.4 / §6.5)
// ---------------------------------------------------------------------------
test("an authorization code is opaque, hashed, bound to its session and expires in five minutes", () => {
  const { db, close } = setup();
  try {
    const user = makeUser(db);
    const client = publicClient(db);
    const grant = issueFor(db, client, user, { scopes: ["mcp.read", "mcp.write"] });
    assert.match(grant.code, /^oc_[A-Za-z0-9_-]{32,}$/);
    const row = db.prepare("SELECT * FROM oauth_codes").get();
    assert.equal(row.code_hash, hashToken(grant.code));
    assert.notEqual(row.code_hash, grant.code);
    assert.equal(row.client_id, client.client_id);
    assert.equal(row.redirect_uri, REDIRECT);
    assert.equal(row.code_challenge, challengeFor(grant.verifier));
    assert.deepEqual(JSON.parse(row.scopes_json), ["mcp.read", "mcp.write"]);
    assert.equal(row.resource, CANONICAL);
    assert.equal(row.session_sid_hash, hashToken("session-sid-1"));
    assert.equal(row.user_id, user.id);
    assert.equal(row.username, user.username);
    assert.equal(row.user_revision, user.revision);
    assertTtl(row.expires_at - row.created_at, CODE_TTL_MS);
    assert.equal(sqlValues(db, "oauth_codes").some((value) => value.includes(grant.code)), false);
  } finally {
    close();
  }
});

test("issueCode refuses an empty scope, a missing session and a foreign resource", () => {
  const { db, close } = setup();
  try {
    const user = makeUser(db);
    const client = publicClient(db);
    assert.throws(() => issueFor(db, client, user, { scopes: [] }), isCode("invalid_scope"));
    assert.throws(() => issueCode(db, {
      client: getClient(db, client.client_id),
      redirectUri: REDIRECT,
      scopes: ["mcp.read"],
      codeChallenge: challengeFor(newVerifier()),
      session: null,
      userId: user.id,
      username: user.username,
      revision: user.revision,
    }, { canonicalResource: CANONICAL }), isCode("invalid_request"));
    assert.throws(() => issueFor(db, client, user, {
      resource: "https://elsewhere.example/mcp",
    }), isCode("invalid_request"));
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM oauth_codes").get().n, 0);
  } finally {
    close();
  }
});

test("issueCode requires an explicit, authoritative identity", () => {
  const { db, close } = setup();
  try {
    const user = makeUser(db);
    const client = publicClient(db);
    const base = {
      client: getClient(db, client.client_id),
      redirectUri: REDIRECT,
      scopes: ["mcp.read"],
      codeChallenge: challengeFor(newVerifier()),
      session: { sid: "session-sid-1" },
    };

    assert.throws(() => issueCode(db, base, { canonicalResource: CANONICAL }),
      isCode("invalid_request"), "userId has no admin fallback");
    assert.throws(() => issueCode(db, { ...base, userId: 0 }, { canonicalResource: CANONICAL }),
      isCode("invalid_request"), "admin requires an explicit username");
    assert.throws(() => issueCode(db, { ...base, userId: 0, username: "Alice" }, {
      canonicalResource: CANONICAL,
    }), isCode("invalid_request"), "userId 0 only works for the real admin");
    assert.throws(() => issueCode(db, { ...base, userId: user.id + 999 }, {
      canonicalResource: CANONICAL,
    }), isCode("invalid_request"));
    const disabled = makeUser(db);
    users.update(db, disabled.id, { enabled: false });
    assert.throws(() => issueCode(db, { ...base, userId: disabled.id }, {
      canonicalResource: CANONICAL,
    }), isCode("invalid_request"), "a disabled user gets no code");

    const readOnly = makeUser(db, { scopes: ["mcp.read"] });
    assert.throws(() => issueCode(db, { ...base, userId: readOnly.id, scopes: ["mcp.read", "mcp.write"] }, {
      canonicalResource: CANONICAL,
    }), isCode("invalid_scope"), "the grant cannot exceed the user ceiling");

    // Caller-supplied identity is ignored; the user row wins.
    const code = issueCode(db, {
      ...base, userId: user.id, username: "mallory", revision: 999,
    }, { canonicalResource: CANONICAL });
    const row = db.prepare("SELECT * FROM oauth_codes WHERE code_hash=?").get(hashToken(code));
    assert.equal(row.user_id, user.id);
    assert.equal(row.username, user.username);
    assert.equal(row.user_revision, user.revision);

    const adminCode = issueCode(db, {
      ...base, userId: 0, username: "admin", revision: 42,
    }, { canonicalResource: CANONICAL });
    const adminRow = db.prepare("SELECT * FROM oauth_codes WHERE code_hash=?").get(hashToken(adminCode));
    assert.equal(adminRow.username, "admin");
    assert.equal(adminRow.user_revision, 0, "the admin revision is fixed, not caller-supplied");

    db.prepare("UPDATE oauth_clients SET grant_types_json='[]' WHERE client_id=?").run(client.client_id);
    assert.throws(() => issueCode(db, {
      ...base, client: getClient(db, client.client_id), userId: user.id,
    }, { canonicalResource: CANONICAL }), isCode("unauthorized_client"));
  } finally {
    close();
  }
});

test("exchanging a code issues an access and a refresh token and stores hashes only", () => {
  const { db, close } = setup();
  try {
    const user = makeUser(db);
    const { client, tokens } = tokensFor(db, { user, scopes: ["mcp.read"] });
    assert.match(tokens.access_token, /^oa_/);
    assert.match(tokens.refresh_token, /^or_/);
    assert.equal(tokens.token_type, "Bearer");
    assert.equal(tokens.expires_in, ACCESS_TTL_MS / 1000);
    assert.equal(tokens.scope, "mcp.read");
    assert.notEqual(tokens.access_token, tokens.refresh_token);

    const rows = db.prepare("SELECT * FROM oauth_tokens ORDER BY id").all();
    assert.equal(rows.length, 2);
    const [access, refreshing] = rows;
    assert.equal(access.kind, "access");
    assert.equal(access.token_hash, hashToken(tokens.access_token));
    assertTtl(access.expires_at - access.created_at, ACCESS_TTL_MS);
    assert.deepEqual(JSON.parse(access.capabilities_json), [...READ_TOOL_NAMES]);
    assert.equal(refreshing.kind, "refresh");
    assert.equal(refreshing.token_hash, hashToken(tokens.refresh_token));
    assertTtl(refreshing.expires_at - refreshing.created_at, REFRESH_TTL_MS);
    assert.equal(access.family_id, refreshing.family_id);
    assert.equal(access.user_id, user.id);
    assert.equal(access.username, user.username);
    assert.equal(access.resource, CANONICAL);
    assert.equal(access.client_id, client.client_id);

    const values = [...sqlValues(db, "oauth_tokens"), ...sqlValues(db, "oauth_codes")];
    for (const secret of [tokens.access_token, tokens.refresh_token]) {
      assert.equal(values.some((value) => value.includes(secret)), false, "no plaintext token in the database");
    }
    const consumed = db.prepare("SELECT consumed_at FROM oauth_codes").get();
    assert.ok(consumed.consumed_at > 0);
  } finally {
    close();
  }
});

test("both scopes keep capabilities NULL; one scope narrows it", () => {
  const { db, close } = setup();
  try {
    const user = makeUser(db);
    const both = tokensFor(db, { user, scopes: ["mcp.read", "mcp.write"] });
    assert.equal(oauth.tokens.findAccess(db, hashToken(both.tokens.access_token)).capabilities, null);
    const write = tokensFor(db, { user, scopes: ["mcp.write"] });
    assert.deepEqual(
      oauth.tokens.findAccess(db, hashToken(write.tokens.access_token)).capabilities,
      [...WRITE_TOOL_NAMES],
    );
  } finally {
    close();
  }
});

test("an expired, used, unknown or mismatched code is invalid_grant", () => {
  const { db, close } = setup();
  try {
    const user = makeUser(db);
    const client = publicClient(db);

    const expired = issueFor(db, client, user, { now: Date.now() - CODE_TTL_MS - 1000 });
    assert.throws(() => exchange(db, client, expired), isCode("invalid_grant"));

    const used = issueFor(db, client, user);
    exchange(db, client, used);
    assert.throws(() => exchange(db, client, used), isCode("invalid_grant"));

    const grant = issueFor(db, client, user);
    assert.throws(() => exchange(db, client, grant, { code: "oc_unknown" }), isCode("invalid_grant"));
    assert.throws(() => exchange(db, client, grant, { verifier: newVerifier() }), isCode("invalid_grant"));

    const other = publicClient(db, { client_name: "Other", redirect_uris: ["https://other.example/cb"] });
    assert.throws(() => exchange(db, other, issueFor(db, client, user)), isCode("invalid_grant"));

    const redirectMismatch = issueFor(db, client, user);
    assert.throws(() => exchange(db, client, redirectMismatch, {
      redirectUri: "https://elsewhere.example/cb",
    }), isCode("invalid_grant"));

    const resourceMismatch = issueFor(db, client, user);
    assert.throws(() => exchange(db, client, resourceMismatch, {
      resource: "https://elsewhere.example/mcp",
    }), isCode("invalid_grant"));

    assert.throws(() => exchangeCode(db, {
      code: undefined, verifier: newVerifier(), clientId: client.client_id, redirectUri: REDIRECT,
    }, { canonicalResource: CANONICAL }), isCode("invalid_request"));
    assert.throws(() => exchangeCode(db, {
      code: "oc_x", verifier: undefined, clientId: client.client_id, redirectUri: REDIRECT,
    }, { canonicalResource: CANONICAL }), isCode("invalid_request"));
    assert.throws(() => exchangeCode(db, {
      code: "oc_x", verifier: newVerifier(), clientId: client.client_id, redirectUri: undefined,
    }, { canonicalResource: CANONICAL }), isCode("invalid_request"));
  } finally {
    close();
  }
});

test("a failed code exchange issues no tokens", () => {
  const { db, close } = setup();
  try {
    const user = makeUser(db);
    const client = publicClient(db);
    const other = publicClient(db, { client_name: "Other", redirect_uris: ["https://other.example/cb"] });
    const countTokens = () => Number(db.prepare("SELECT COUNT(*) AS n FROM oauth_tokens").get().n);

    assert.throws(() => exchange(db, client, issueFor(db, client, user), {
      verifier: newVerifier(),
    }), isCode("invalid_grant"));
    assert.equal(countTokens(), 0, "a failed PKCE check mints nothing");

    assert.throws(() => exchange(db, client, issueFor(db, client, user), {
      resource: "https://elsewhere.example/mcp",
    }), isCode("invalid_grant"));
    assert.equal(countTokens(), 0, "a resource mismatch mints nothing");

    assert.throws(() => exchange(db, other, issueFor(db, client, user)), isCode("invalid_grant"));
    assert.equal(countTokens(), 0, "a client mismatch mints nothing");

    const secret = confidentialClient(db);
    assert.throws(() => exchange(db, secret, issueFor(db, secret, user)), isCode("invalid_client"));
    assert.equal(countTokens(), 0, "a client authentication failure mints nothing");
  } finally {
    close();
  }
});

test("a code is bound to the user's current existence, status and revision", () => {
  const { db, close } = setup();
  try {
    const client = publicClient(db);

    const disabled = makeUser(db);
    const disabledGrant = issueFor(db, client, disabled);
    users.update(db, disabled.id, { enabled: false });
    assert.throws(() => exchange(db, client, disabledGrant), isCode("invalid_grant"));

    const bumped = makeUser(db);
    const bumpedGrant = issueFor(db, client, bumped);
    users.update(db, bumped.id, { passwordHash: "scrypt$changed" });
    assert.throws(() => exchange(db, client, bumpedGrant), isCode("invalid_grant"));

    const deleted = makeUser(db);
    const deletedGrant = issueFor(db, client, deleted);
    users.remove(db, deleted.id);
    assert.throws(() => exchange(db, client, deletedGrant), isCode("invalid_grant"));

    const adminGrant = issueFor(db, client, null);
    const adminTokens = exchange(db, client, adminGrant);
    const principal = verifyAccessToken(db, adminTokens.access_token, { canonicalResource: CANONICAL });
    assert.equal(principal.userId, 0);
    assert.equal(principal.username, "admin");
    assert.equal(principal.revision, 0);
  } finally {
    close();
  }
});

test("a confidential client must authenticate at the token endpoint", () => {
  const { db, close } = setup();
  try {
    const user = makeUser(db);
    const client = confidentialClient(db);
    const grant = issueFor(db, client, user);

    assert.throws(() => exchange(db, client, grant), isCode("invalid_client"));
    assert.throws(() => exchange(db, client, grant, { clientSecret: "cs_wrong" }), isCode("invalid_client"));
    const wrongStatus = (() => {
      try {
        exchange(db, client, grant);
      } catch (error) {
        return error.status;
      }
      return null;
    })();
    assert.equal(wrongStatus, 401);
    assert.ok(db.prepare("SELECT consumed_at FROM oauth_codes").get().consumed_at === null,
      "failed client authentication happens before the code is consumed");

    const tokens = exchange(db, client, grant, { clientSecret: client.client_secret });
    assert.match(tokens.access_token, /^oa_/);

    const revoked = confidentialClient(db);
    const revokedGrant = issueFor(db, revoked, user);
    oauth.clients.revokeByClientId(db, revoked.client_id);
    assert.throws(() => exchange(db, revoked, revokedGrant, {
      clientSecret: revoked.client_secret,
    }), isCode("invalid_client"));
  } finally {
    close();
  }
});

// ---------------------------------------------------------------------------
// Refresh rotation (design §6.5)
// ---------------------------------------------------------------------------
test("refreshing rotates both tokens and keeps the family", () => {
  const { db, close } = setup();
  try {
    const user = makeUser(db);
    const { client, tokens } = tokensFor(db, { user, scopes: ["mcp.read"] });
    const next = refresh(db, client, tokens.refresh_token);
    assert.match(next.access_token, /^oa_/);
    assert.match(next.refresh_token, /^or_/);
    assert.notEqual(next.access_token, tokens.access_token);
    assert.notEqual(next.refresh_token, tokens.refresh_token);
    assert.equal(next.scope, "mcp.read");

    const oldRefresh = oauth.tokens.findRefresh(db, hashToken(tokens.refresh_token));
    assert.ok(oldRefresh.revoked_at > 0, "the old refresh token is revoked immediately");
    assert.equal(oldRefresh.replaced_by_hash, hashToken(next.refresh_token));

    const newAccess = oauth.tokens.findAccess(db, hashToken(next.access_token));
    const newRefresh = oauth.tokens.findRefresh(db, hashToken(next.refresh_token));
    assert.equal(newAccess.family_id, oldRefresh.family_id);
    assert.equal(newRefresh.family_id, oldRefresh.family_id);
    assertTtl(newAccess.expires_at - newAccess.created_at, ACCESS_TTL_MS);
    assertTtl(newRefresh.expires_at - newRefresh.created_at, REFRESH_TTL_MS);
    assert.equal(newAccess.revoked_at, null);

    const principal = verifyAccessToken(db, next.access_token, { canonicalResource: CANONICAL });
    assert.equal(principal.userId, user.id);
  } finally {
    close();
  }
});

test("reusing a rotated refresh token revokes the whole family", () => {
  const { db, close } = setup();
  try {
    const user = makeUser(db);
    const { client, tokens } = tokensFor(db, { user, scopes: ["mcp.read"] });
    const next = refresh(db, client, tokens.refresh_token);
    assert.ok(verifyAccessToken(db, next.access_token, { canonicalResource: CANONICAL }));

    assert.throws(() => refresh(db, client, tokens.refresh_token), isCode("invalid_grant"));

    assert.equal(verifyAccessToken(db, next.access_token, { canonicalResource: CANONICAL }), null,
      "the current access token dies with the family");
    assert.throws(() => refresh(db, client, next.refresh_token), isCode("invalid_grant"));
    assert.equal(oauth.tokens.listActive(db, { clientId: client.client_id }).length, 0);
  } finally {
    close();
  }
});

test("refresh can narrow the scope but never widen it", () => {
  const { db, close } = setup();
  try {
    const user = makeUser(db);
    const { client, tokens } = tokensFor(db, { user, scopes: ["mcp.read", "mcp.write"] });
    const narrowed = refresh(db, client, tokens.refresh_token, { scope: "mcp.read" });
    assert.equal(narrowed.scope, "mcp.read");
    const row = oauth.tokens.findAccess(db, hashToken(narrowed.access_token));
    assert.deepEqual(row.scopes, ["mcp.read"]);
    assert.deepEqual(row.capabilities, [...READ_TOOL_NAMES]);

    assert.throws(() => refresh(db, client, narrowed.refresh_token, {
      scope: "mcp.write",
    }), isCode("invalid_scope"));
    assert.equal(oauth.tokens.findRefresh(db, hashToken(narrowed.refresh_token)).revoked_at, null,
      "a refused widening does not burn the current refresh token");

    const readOnly = tokensFor(db, { user, scopes: ["mcp.read"] });
    assert.throws(() => refresh(db, readOnly.client, readOnly.tokens.refresh_token, {
      scope: "mcp.read mcp.write",
    }), isCode("invalid_scope"));
  } finally {
    close();
  }
});

test("refresh inherits the token-level policy and window and never widens them", () => {
  const { db, close } = setup();
  try {
    const user = makeUser(db);
    const { client, tokens } = tokensFor(db, { user, scopes: ["mcp.read", "mcp.write"] });
    const policy = [{ tool: "list_files", args: { accountId: 2 } }];
    const window = { tz: "Asia/Shanghai", days: [1, 2], start: "09:00", end: "22:00" };
    db.prepare("UPDATE oauth_tokens SET capabilities_json=?, window_json=? WHERE token_hash=?")
      .run(JSON.stringify(policy), JSON.stringify(window), hashToken(tokens.refresh_token));

    const next = refresh(db, client, tokens.refresh_token);
    for (const hash of [hashToken(next.access_token), hashToken(next.refresh_token)]) {
      const row = db.prepare("SELECT * FROM oauth_tokens WHERE token_hash=?").get(hash);
      assert.deepEqual(JSON.parse(row.capabilities_json), policy);
      assert.deepEqual(JSON.parse(row.window_json), window);
    }
  } finally {
    close();
  }
});

test("a corrupt refresh-token policy or window is invalid_grant and revokes the family", () => {
  const { db, close } = setup();
  try {
    const user = makeUser(db);
    const { client, tokens } = tokensFor(db, { user, scopes: ["mcp.read"] });
    for (const [column, stored] of [
      ["capabilities_json", "{bad"],
      ["capabilities_json", "{}"],
      ["capabilities_json", '"string"'],
      ["window_json", "[bad"],
      ["window_json", "[]"],
      ["window_json", "42"],
    ]) {
      const fresh = tokensFor(db, { user, scopes: ["mcp.read"] });
      db.prepare(`UPDATE oauth_tokens SET ${column}=? WHERE token_hash=?`)
        .run(stored, hashToken(fresh.tokens.refresh_token));
      assert.throws(() => refresh(db, fresh.client, fresh.tokens.refresh_token), isCode("invalid_grant"));
      assert.equal(oauth.tokens.listActive(db, { clientId: fresh.client.client_id }).length, 0,
        `${column}=${stored} must revoke the family`);
    }
  } finally {
    close();
  }
});

test("refresh re-reads the user and kills the family on any change", () => {
  const { db, close } = setup();
  try {
    const client = publicClient(db);

    const bumped = makeUser(db);
    const bumpedTokens = tokensFor(db, { user: bumped, client, scopes: ["mcp.read"] });
    users.update(db, bumped.id, { passwordHash: "scrypt$changed" });
    assert.throws(() => refresh(db, client, bumpedTokens.tokens.refresh_token), isCode("invalid_grant"));
    assert.equal(oauth.tokens.listActive(db, { clientId: client.client_id, kind: "refresh" }).length, 0);

    const disabled = makeUser(db);
    const disabledTokens = tokensFor(db, { user: disabled });
    users.update(db, disabled.id, { enabled: false });
    assert.throws(() => refresh(db, client, disabledTokens.tokens.refresh_token), isCode("invalid_grant"));

    const shrunk = makeUser(db);
    const shrunkTokens = tokensFor(db, { user: shrunk, scopes: ["mcp.read", "mcp.write"] });
    users.update(db, shrunk.id, { scopes: ["mcp.read"] });
    assert.throws(() => refresh(db, client, shrunkTokens.tokens.refresh_token), isCode("invalid_grant"));

    const removed = makeUser(db);
    const removedTokens = tokensFor(db, { user: removed });
    users.remove(db, removed.id);
    assert.throws(() => refresh(db, client, removedTokens.tokens.refresh_token), isCode("invalid_grant"));
  } finally {
    close();
  }
});

test("refresh checks the client, the resource and expiry", () => {
  const { db, close } = setup();
  try {
    const user = makeUser(db);
    const client = publicClient(db);
    const { tokens } = tokensFor(db, { user, client, scopes: ["mcp.read"] });

    const other = publicClient(db, { client_name: "Other", redirect_uris: ["https://other.example/cb"] });
    assert.throws(() => refresh(db, client, tokens.refresh_token, {
      clientId: other.client_id,
    }), isCode("invalid_grant"));
    assert.equal(oauth.tokens.findRefresh(db, hashToken(tokens.refresh_token)).revoked_at, null,
      "a client mismatch is not treated as reuse");

    assert.throws(() => refresh(db, client, tokens.refresh_token, {
      resource: "https://elsewhere.example/mcp",
    }), isCode("invalid_grant"));

    assert.throws(() => refresh(db, client, "or_unknown"), isCode("invalid_grant"));

    const old = tokensFor(db, { user, client, scopes: ["mcp.read"] });
    db.prepare("UPDATE oauth_tokens SET expires_at=? WHERE token_hash=?")
      .run(Date.now() - 1000, hashToken(old.tokens.refresh_token));
    assert.throws(() => refresh(db, client, old.tokens.refresh_token), isCode("invalid_grant"));
  } finally {
    close();
  }
});

// ---------------------------------------------------------------------------
// Access token verification (design §8.2 / §10)
// ---------------------------------------------------------------------------
test("verifyAccessToken returns exactly the principal fields Task 5 consumes", () => {
  const { db, close } = setup();
  try {
    const user = makeUser(db);
    const { client, tokens } = tokensFor(db, { user, scopes: ["mcp.read"] });
    const principal = verifyAccessToken(db, tokens.access_token, { canonicalResource: CANONICAL });
    assert.deepEqual(Object.keys(principal).sort(), [
      "clientId", "resource", "revision", "scopes", "toolPolicy", "user", "userId",
      "username", "window",
    ]);
    assert.equal(principal.userId, user.id);
    assert.equal(principal.username, user.username);
    assert.equal(principal.revision, user.revision);
    assert.deepEqual(principal.scopes, ["mcp.read"]);
    assert.equal(principal.resource, CANONICAL);
    assert.equal(principal.clientId, client.client_id);
    assert.deepEqual(principal.toolPolicy, [...READ_TOOL_NAMES]);
    // Task 5 consumes the token window and the live user row from this shape.
    assert.equal(principal.window, null);
    assert.deepEqual(principal.user, {
      toolPolicy: null,
      window: null,
      allowedAccounts: [],
      scopes: ["mcp.read", "mcp.write"],
    });
  } finally {
    close();
  }
});

test("verifyAccessToken refuses unknown, expired, revoked and foreign tokens", () => {
  const { db, close } = setup();
  try {
    const user = makeUser(db);
    const { client, tokens } = tokensFor(db, { user });
    assert.equal(verifyAccessToken(db, "oa_unknown", { canonicalResource: CANONICAL }), null);
    assert.equal(verifyAccessToken(db, "bp_static", { canonicalResource: CANONICAL }), null);
    assert.equal(verifyAccessToken(db, undefined, { canonicalResource: CANONICAL }), null);
    assert.equal(verifyAccessToken(db, 12345, { canonicalResource: CANONICAL }), null,
      "a numeric raw value is not a token");
    assert.equal(verifyAccessToken(db, {}, { canonicalResource: CANONICAL }), null);
    assert.equal(verifyAccessToken(db, tokens.access_token), null,
      "the canonical resource is required, not optional");
    assert.equal(verifyAccessToken(db, tokens.access_token, { canonicalResource: "  " }), null);
    assert.equal(verifyAccessToken(db, tokens.refresh_token, { canonicalResource: CANONICAL }), null,
      "a refresh token is not an access token");
    assert.equal(verifyAccessToken(db, tokens.access_token, {
      canonicalResource: "https://other.example/mcp",
    }), null, "a token is bound to its resource");

    const expired = tokensFor(db, { user, client });
    db.prepare("UPDATE oauth_tokens SET expires_at=? WHERE token_hash=?")
      .run(Date.now() - 1000, hashToken(expired.tokens.access_token));
    assert.equal(verifyAccessToken(db, expired.tokens.access_token, { canonicalResource: CANONICAL }), null);
    assert.ok(oauth.tokens.findAccess(db, hashToken(expired.tokens.access_token)).revoked_at === null,
      "expiry alone does not revoke the row");

    const revoked = tokensFor(db, { user, client });
    revokeToken(db, { token: revoked.tokens.access_token, clientId: client.client_id });
    assert.equal(verifyAccessToken(db, revoked.tokens.access_token, { canonicalResource: CANONICAL }), null);
  } finally {
    close();
  }
});

test("verifyAccessToken re-reads the user and the client every time", () => {
  const { db, close } = setup();
  try {
    const client = publicClient(db);

    const disabled = makeUser(db);
    const disabledTokens = tokensFor(db, { user: disabled, client });
    users.update(db, disabled.id, { enabled: false });
    assert.equal(verifyAccessToken(db, disabledTokens.tokens.access_token, {
      canonicalResource: CANONICAL,
    }), null);
    assert.ok(oauth.tokens.findAccess(db, hashToken(disabledTokens.tokens.access_token)).revoked_at > 0,
      "a refused token takes its family down");

    const bumped = makeUser(db);
    const bumpedTokens = tokensFor(db, { user: bumped, client });
    users.update(db, bumped.id, { passwordHash: "scrypt$changed" });
    assert.equal(verifyAccessToken(db, bumpedTokens.tokens.access_token, {
      canonicalResource: CANONICAL,
    }), null);

    // Simulate a hand-edited ceiling: no revision bump, but the scope check
    // alone must still refuse the token.
    const shrunk = makeUser(db);
    const shrunkTokens = tokensFor(db, { user: shrunk, client, scopes: ["mcp.read", "mcp.write"] });
    db.prepare("UPDATE users SET scopes_json=? WHERE id=?").run(JSON.stringify(["mcp.read"]), shrunk.id);
    assert.equal(verifyAccessToken(db, shrunkTokens.tokens.access_token, {
      canonicalResource: CANONICAL,
    }), null);
    assert.ok(oauth.tokens.findAccess(db, hashToken(shrunkTokens.tokens.access_token)).revoked_at > 0);

    const removed = makeUser(db);
    const removedTokens = tokensFor(db, { user: removed, client });
    users.remove(db, removed.id);
    assert.equal(verifyAccessToken(db, removedTokens.tokens.access_token, {
      canonicalResource: CANONICAL,
    }), null);

    const revokedClient = publicClient(db, {
      client_name: "Gone",
      redirect_uris: ["https://gone.example/cb"],
    });
    const goneTokens = tokensFor(db, { user: makeUser(db), client: revokedClient });
    oauth.clients.revokeByClientId(db, revokedClient.client_id);
    assert.equal(verifyAccessToken(db, goneTokens.tokens.access_token, {
      canonicalResource: CANONICAL,
    }), null);
    assert.ok(oauth.tokens.findAccess(db, hashToken(goneTokens.tokens.access_token)).revoked_at > 0);
  } finally {
    close();
  }
});

test("verifyAccessToken fails closed on an empty or corrupt scope list", () => {
  const { db, close } = setup();
  try {
    const user = makeUser(db);
    const { tokens } = tokensFor(db, { user, scopes: ["mcp.read"] });
    const hash = hashToken(tokens.access_token);
    for (const stored of ["[]", '[\"mcp.root\"]', "not-json"]) {
      db.prepare("UPDATE oauth_tokens SET scopes_json=? WHERE token_hash=?").run(stored, hash);
      db.prepare("UPDATE oauth_tokens SET revoked_at=NULL WHERE token_hash=?").run(hash);
      assert.equal(verifyAccessToken(db, tokens.access_token, { canonicalResource: CANONICAL }), null,
        `scopes_json=${stored} must not verify`);
      assert.ok(oauth.tokens.findAccess(db, hash).revoked_at > 0, "the family is revoked");
    }
  } finally {
    close();
  }
});

test("verifyAccessToken fails closed on corrupt or wrongly shaped token policies", () => {
  const { db, close } = setup();
  try {
    const user = makeUser(db);
    for (const stored of ["{bad", "[bad", "{}", '"string"', "42"]) {
      const { tokens } = tokensFor(db, { user, scopes: ["mcp.read"] });
      db.prepare("UPDATE oauth_tokens SET capabilities_json=? WHERE token_hash=?")
        .run(stored, hashToken(tokens.access_token));
      assert.equal(verifyAccessToken(db, tokens.access_token, { canonicalResource: CANONICAL }), null,
        `capabilities_json=${stored} must not verify`);
      assert.ok(oauth.tokens.findAccess(db, hashToken(tokens.access_token)).revoked_at > 0,
        `capabilities_json=${stored} revokes the family`);
    }

    // [] is the legacy "unrestricted" value; it must still verify.
    const legacy = tokensFor(db, { user, scopes: ["mcp.read"] });
    db.prepare("UPDATE oauth_tokens SET capabilities_json='[]' WHERE token_hash=?")
      .run(hashToken(legacy.tokens.access_token));
    assert.deepEqual(verifyAccessToken(db, legacy.tokens.access_token, { canonicalResource: CANONICAL }).toolPolicy, []);

    // A literal JSON null is the valid "derive from scopes" value.
    const { tokens } = tokensFor(db, { user, scopes: ["mcp.read"] });
    db.prepare("UPDATE oauth_tokens SET capabilities_json='null' WHERE token_hash=?")
      .run(hashToken(tokens.access_token));
    const principal = verifyAccessToken(db, tokens.access_token, { canonicalResource: CANONICAL });
    assert.deepEqual(principal.toolPolicy, [...READ_TOOL_NAMES]);

    for (const stored of ["{bad", "[bad", "[]", '"string"', "42"]) {
      const fresh = tokensFor(db, { user, scopes: ["mcp.read"] });
      db.prepare("UPDATE oauth_tokens SET window_json=? WHERE token_hash=?")
        .run(stored, hashToken(fresh.tokens.access_token));
      assert.equal(verifyAccessToken(db, fresh.tokens.access_token, { canonicalResource: CANONICAL }), null,
        `window_json=${stored} must not verify`);
      assert.ok(oauth.tokens.findAccess(db, hashToken(fresh.tokens.access_token)).revoked_at > 0);
    }

    const admin = tokensFor(db, { user: null, scopes: ["mcp.read"] });
    db.prepare("UPDATE oauth_tokens SET scopes_json=? WHERE token_hash=?")
      .run(JSON.stringify(["mcp.root"]), hashToken(admin.tokens.access_token));
    db.prepare("UPDATE oauth_tokens SET revoked_at=NULL WHERE token_hash=?")
      .run(hashToken(admin.tokens.access_token));
    assert.equal(verifyAccessToken(db, admin.tokens.access_token, { canonicalResource: CANONICAL }), null,
      "the admin branch checks the scope list too");
    assert.ok(oauth.tokens.findAccess(db, hashToken(admin.tokens.access_token)).revoked_at > 0);
  } finally {
    close();
  }
});

test("last_used_at is written at most once per minute", () => {
  const { db, close } = setup();
  try {
    const user = makeUser(db);
    const { tokens } = tokensFor(db, { user });
    const hash = hashToken(tokens.access_token);
    assert.equal(oauth.tokens.findAccess(db, hash).last_used_at, null);
    assert.ok(verifyAccessToken(db, tokens.access_token, { canonicalResource: CANONICAL }));
    const first = oauth.tokens.findAccess(db, hash).last_used_at;
    assert.ok(first > 0);
    assert.ok(verifyAccessToken(db, tokens.access_token, { canonicalResource: CANONICAL }));
    assert.equal(oauth.tokens.findAccess(db, hash).last_used_at, first,
      "a second call inside the same minute does not write again");
  } finally {
    close();
  }
});

// ---------------------------------------------------------------------------
// Revocation (design §6.6)
// ---------------------------------------------------------------------------
test("revoking an access token leaves the refresh token usable", () => {
  const { db, close } = setup();
  try {
    const user = makeUser(db);
    const { client, tokens } = tokensFor(db, { user });
    revokeToken(db, { token: tokens.access_token, clientId: client.client_id });
    assert.equal(verifyAccessToken(db, tokens.access_token, { canonicalResource: CANONICAL }), null);
    const next = refresh(db, client, tokens.refresh_token);
    assert.ok(verifyAccessToken(db, next.access_token, { canonicalResource: CANONICAL }));
  } finally {
    close();
  }
});

test("revoking a refresh token revokes the whole family", () => {
  const { db, close } = setup();
  try {
    const user = makeUser(db);
    const { client, tokens } = tokensFor(db, { user });
    revokeToken(db, { token: tokens.refresh_token, clientId: client.client_id });
    assert.equal(verifyAccessToken(db, tokens.access_token, { canonicalResource: CANONICAL }), null);
    assert.throws(() => refresh(db, client, tokens.refresh_token), isCode("invalid_grant"));
  } finally {
    close();
  }
});

test("revokeToken is quiet for unknown tokens and strict about client credentials", () => {
  const { db, close } = setup();
  try {
    const user = makeUser(db);
    const client = publicClient(db);
    const { tokens } = tokensFor(db, { user, client });

    assert.doesNotThrow(() => revokeToken(db, { token: "oa_nothing", clientId: client.client_id }));
    assert.doesNotThrow(() => revokeToken(db, { token: "oa_nothing" }));
    assert.doesNotThrow(() => revokeToken(db, {}));

    const other = publicClient(db, { client_name: "Other", redirect_uris: ["https://other.example/cb"] });
    revokeToken(db, { token: tokens.access_token, clientId: other.client_id });
    assert.ok(verifyAccessToken(db, tokens.access_token, { canonicalResource: CANONICAL }),
      "one client cannot revoke another client's token");

    const secret = confidentialClient(db);
    const secretTokens = tokensFor(db, {
      user,
      client: secret,
      clientSecret: secret.client_secret,
    });
    assert.throws(() => revokeToken(db, {
      token: secretTokens.tokens.access_token,
      clientId: secret.client_id,
      clientSecret: "cs_wrong",
    }), isCode("invalid_client"));
    assert.ok(verifyAccessToken(db, secretTokens.tokens.access_token, { canonicalResource: CANONICAL }));
    revokeToken(db, {
      token: secretTokens.tokens.access_token,
      clientId: secret.client_id,
      clientSecret: secret.client_secret,
    });
    assert.equal(verifyAccessToken(db, secretTokens.tokens.access_token, { canonicalResource: CANONICAL }), null);
  } finally {
    close();
  }
});
