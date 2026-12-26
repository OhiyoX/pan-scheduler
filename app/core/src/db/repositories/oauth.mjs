import { nowMs } from "../../util/time.mjs";
import { decodeColumn } from "../../util/policy-shape.mjs";

const DEFAULT_GRANT_TYPES = ["authorization_code", "refresh_token"];
const USED_CODE_TTL_MS = 24 * 60 * 60 * 1000;

function encodeJson(value) {
  return value === null || value === undefined ? null : JSON.stringify(value);
}

function parseJson(value, fallback) {
  if (value === null || value === undefined || value === "") return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

const parseJsonArray = (value) => {
  const parsed = parseJson(value, []);
  return Array.isArray(parsed) ? parsed : [];
};

function withClient(row) {
  if (!row) return null;
  const policy = decodeColumn(row.tool_policy_json, "policy");
  const window = decodeColumn(row.window_json, "window");
  return {
    ...row,
    redirectUris: parseJsonArray(row.redirect_uris_json),
    grantTypes: parseJsonArray(row.grant_types_json),
    toolPolicy: policy.value,
    window: window.value,
    toolPolicyCorrupt: policy.corrupt,
    windowCorrupt: window.corrupt,
  };
}

function withCode(row) {
  if (!row) return null;
  return { ...row, scopes: parseJsonArray(row.scopes_json) };
}

function withToken(row) {
  if (!row) return null;
  const policy = decodeColumn(row.capabilities_json, "policy");
  const window = decodeColumn(row.window_json, "window");
  return {
    ...row,
    scopes: parseJsonArray(row.scopes_json),
    capabilities: policy.value,
    window: window.value,
    capabilitiesCorrupt: policy.corrupt,
    windowCorrupt: window.corrupt,
  };
}

export const clients = {
  create(db, {
    clientId,
    clientSecretHash = null,
    clientName,
    redirectUris,
    grantTypes = DEFAULT_GRANT_TYPES,
    tokenEndpointAuthMethod = "none",
    toolPolicy = null,
    window = null,
  }) {
    const row = db.prepare(`INSERT INTO oauth_clients(
      client_id,client_secret_hash,client_name,redirect_uris_json,grant_types_json,
      token_endpoint_auth_method,tool_policy_json,window_json,created_at
    ) VALUES(?,?,?,?,?,?,?,?,?)`).run(
      clientId,
      clientSecretHash,
      clientName,
      JSON.stringify(redirectUris ?? []),
      JSON.stringify(grantTypes ?? DEFAULT_GRANT_TYPES),
      tokenEndpointAuthMethod,
      encodeJson(toolPolicy),
      encodeJson(window),
      nowMs(),
    );
    return Number(row.lastInsertRowid);
  },

  get(db, id) {
    return withClient(db.prepare("SELECT * FROM oauth_clients WHERE id=?").get(id));
  },

  byClientId(db, clientId) {
    return withClient(db.prepare("SELECT * FROM oauth_clients WHERE client_id=?").get(clientId));
  },

  list(db) {
    return db.prepare("SELECT * FROM oauth_clients ORDER BY id").all().map(withClient);
  },

  // Two explicit functions: a client_id such as "12345" must never be read as
  // a row id, so the numeric-id path rejects anything that is not an integer.
  revoke(db, id) {
    if (!Number.isInteger(id)) {
      throw new TypeError("oauth.clients.revoke expects a numeric row id; use revokeByClientId");
    }
    db.prepare("UPDATE oauth_clients SET revoked_at=? WHERE id=? AND revoked_at IS NULL")
      .run(nowMs(), id);
  },

  revokeByClientId(db, clientId) {
    db.prepare("UPDATE oauth_clients SET revoked_at=? WHERE client_id=? AND revoked_at IS NULL")
      .run(nowMs(), clientId);
  },

  // The administrator's policy ceiling for one client. Explicit columns keep a
  // caller from writing anything else through this path.
  setGrants(db, id, patch = {}) {
    const sets = [];
    const values = [];
    if (Object.prototype.hasOwnProperty.call(patch, "toolPolicy")) {
      sets.push("tool_policy_json=?");
      values.push(encodeJson(patch.toolPolicy));
    }
    if (Object.prototype.hasOwnProperty.call(patch, "window")) {
      sets.push("window_json=?");
      values.push(encodeJson(patch.window));
    }
    if (sets.length === 0) return;
    db.prepare(`UPDATE oauth_clients SET ${sets.join(", ")} WHERE id=?`).run(...values, id);
  },
};

export const codes = {
  put(db, {
    codeHash,
    clientId,
    redirectUri,
    codeChallenge,
    scopes,
    resource,
    sessionSidHash,
    userId,
    username,
    userRevision,
    expiresAt,
  }) {
    db.prepare(`INSERT INTO oauth_codes(
      code_hash,client_id,redirect_uri,code_challenge,scopes_json,resource,
      session_sid_hash,user_id,username,user_revision,created_at,expires_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      codeHash,
      clientId,
      redirectUri,
      codeChallenge,
      JSON.stringify(scopes ?? []),
      resource,
      sessionSidHash,
      userId,
      username,
      userRevision,
      nowMs(),
      expiresAt,
    );
  },

  // One UPDATE does both checks and the write, so two concurrent exchanges of
  // the same code cannot both win.
  consume(db, codeHash) {
    const now = nowMs();
    const row = db.prepare(`UPDATE oauth_codes SET consumed_at=?
      WHERE code_hash=? AND consumed_at IS NULL AND expires_at>?
      RETURNING *`).get(now, codeHash, now);
    return withCode(row ?? null);
  },

  // A credential change or a client-wide revoke invalidates codes that were
  // already issued but not yet exchanged. Used rows stay for the replay window.
  deletePendingForUser(db, userId) {
    if (!Number.isInteger(Number(userId)) || Number(userId) < 0) return 0;
    const result = db.prepare(
      "DELETE FROM oauth_codes WHERE consumed_at IS NULL AND user_id=?",
    ).run(Number(userId));
    return Number(result.changes);
  },

  deletePendingForClient(db, clientId) {
    const result = db.prepare(
      "DELETE FROM oauth_codes WHERE consumed_at IS NULL AND client_id=?",
    ).run(String(clientId));
    return Number(result.changes);
  },

  // Unused codes go the moment they expire; used ones stay for 24h so a second
  // exchange can still be recognised as a replay. Without the consumed_at arm
  // the retention branch would never be reachable (expires_at is always past).
  deleteExpired(db, now = nowMs()) {
    const result = db.prepare(`DELETE FROM oauth_codes
      WHERE (consumed_at IS NULL AND expires_at<=?)
         OR (consumed_at IS NOT NULL AND consumed_at<=?)`)
      .run(now, now - USED_CODE_TTL_MS);
    return Number(result.changes);
  },
};

export const tokens = {
  put(db, {
    tokenHash,
    prefix,
    kind,
    clientId,
    familyId,
    scopes,
    capabilities = null,
    window = null,
    userId,
    username,
    userRevision,
    resource,
    expiresAt,
  }) {
    const row = db.prepare(`INSERT INTO oauth_tokens(
      token_hash,prefix,kind,client_id,family_id,scopes_json,capabilities_json,
      window_json,user_id,username,user_revision,resource,created_at,expires_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      tokenHash,
      prefix,
      kind,
      clientId,
      familyId,
      JSON.stringify(scopes ?? []),
      encodeJson(capabilities),
      encodeJson(window),
      userId,
      username,
      userRevision,
      resource,
      nowMs(),
      expiresAt,
    );
    return Number(row.lastInsertRowid);
  },

  // Revoked and expired rows are returned on purpose: refresh-token reuse is
  // detected by finding a *revoked* refresh token, and the caller decides.
  findAccess(db, tokenHash) {
    return withToken(db.prepare("SELECT * FROM oauth_tokens WHERE token_hash=? AND kind='access'").get(tokenHash) ?? null);
  },

  findRefresh(db, tokenHash) {
    return withToken(db.prepare("SELECT * FROM oauth_tokens WHERE token_hash=? AND kind='refresh'").get(tokenHash) ?? null);
  },

  revokeFamily(db, familyId) {
    const result = db.prepare("UPDATE oauth_tokens SET revoked_at=? WHERE family_id=? AND revoked_at IS NULL")
      .run(nowMs(), familyId);
    return Number(result.changes);
  },

  listActive(db, { clientId = null, kind = null } = {}) {
    const conditions = ["revoked_at IS NULL", "expires_at>?"];
    const params = [nowMs()];
    if (clientId !== null) {
      conditions.push("client_id=?");
      params.push(clientId);
    }
    if (kind !== null) {
      conditions.push("kind=?");
      params.push(kind);
    }
    return db.prepare(`SELECT * FROM oauth_tokens WHERE ${conditions.join(" AND ")} ORDER BY id`)
      .all(...params)
      .map(withToken);
  },

  // One row per refresh family for the account page: the client name, the
  // granted scopes and the most recent use. Only the owner's rows are read.
  listGrantsForUser(db, userId) {
    return db.prepare(`SELECT t.family_id, t.client_id, t.scopes_json,
        MAX(t.last_used_at) AS last_used_at, MAX(t.created_at) AS created_at,
        c.client_name
      FROM oauth_tokens t
      LEFT JOIN oauth_clients c ON c.client_id=t.client_id
      WHERE t.user_id=? AND t.revoked_at IS NULL AND t.expires_at>?
      GROUP BY t.family_id
      ORDER BY created_at DESC`).all(Number(userId), nowMs()).map((row) => ({
      familyId: row.family_id,
      clientId: row.client_id,
      clientName: row.client_name ?? row.client_id,
      scopes: (() => {
        const parsed = parseJson(row.scopes_json, []);
        return Array.isArray(parsed) ? parsed : [];
      })(),
      lastUsedAt: row.last_used_at,
      createdAt: row.created_at,
    }));
  },

  familyOwnedBy(db, familyId, userId) {
    return Boolean(db.prepare(`SELECT 1 AS ok FROM oauth_tokens
        WHERE family_id=? AND user_id=? LIMIT 1`).get(String(familyId), Number(userId)));
  },

  listFamily(db, familyId) {
    return db.prepare("SELECT * FROM oauth_tokens WHERE family_id=? ORDER BY id")
      .all(String(familyId)).map(withToken);
  },

  getById(db, id) {
    return withToken(db.prepare("SELECT * FROM oauth_tokens WHERE id=?").get(Number(id)) ?? null);
  },

  // Token-level narrowing from the admin page. Scope is not touched here: only
  // the tool policy and the time window can be made stricter.
  setGrants(db, id, patch = {}) {
    const sets = [];
    const values = [];
    if (Object.prototype.hasOwnProperty.call(patch, "capabilities")) {
      sets.push("capabilities_json=?");
      values.push(encodeJson(patch.capabilities));
    }
    if (Object.prototype.hasOwnProperty.call(patch, "window")) {
      sets.push("window_json=?");
      values.push(encodeJson(patch.window));
    }
    if (sets.length === 0) return;
    db.prepare(`UPDATE oauth_tokens SET ${sets.join(", ")} WHERE id=?`).run(...values, id);
  },

  // Token-level restrictions belong to the whole refresh family: the access
  // row an operator edits is often not the refresh row that a later refresh
  // inherits from. Update every live row in the family.
  setFamilyGrants(db, familyId, patch = {}) {
    const sets = [];
    const values = [];
    if (Object.prototype.hasOwnProperty.call(patch, "capabilities")) {
      sets.push("capabilities_json=?");
      values.push(encodeJson(patch.capabilities));
    }
    if (Object.prototype.hasOwnProperty.call(patch, "window")) {
      sets.push("window_json=?");
      values.push(encodeJson(patch.window));
    }
    if (sets.length === 0) return 0;
    const result = db.prepare(`UPDATE oauth_tokens SET ${sets.join(", ")}
      WHERE family_id=? AND revoked_at IS NULL`).run(...values, familyId);
    return Number(result.changes);
  },

  revokeForClient(db, clientId) {
    const result = db.prepare(`UPDATE oauth_tokens SET revoked_at=?
      WHERE client_id=? AND revoked_at IS NULL`).run(nowMs(), clientId);
    // A code issued to this client but not yet exchanged is the same grant.
    codes.deletePendingForClient(db, clientId);
    return Number(result.changes);
  },

  // Reset, disable and delete cut every OAuth family of the subject off at once.
  // A null user id would match nothing, so it is refused rather than widened.
  revokeUserFamilies(db, userId) {
    if (!Number.isInteger(Number(userId)) || Number(userId) < 0) return 0;
    const result = db.prepare(`UPDATE oauth_tokens SET revoked_at=?
      WHERE user_id=? AND revoked_at IS NULL`).run(nowMs(), Number(userId));
    codes.deletePendingForUser(db, Number(userId));
    return Number(result.changes);
  },

  activeCountsByUser(db) {
    return new Map(db.prepare(`SELECT user_id, COUNT(*) AS n FROM oauth_tokens
        WHERE revoked_at IS NULL AND expires_at>? GROUP BY user_id`)
      .all(nowMs()).map((row) => [Number(row.user_id), Number(row.n)]));
  },

  activeCountsByClient(db) {
    return new Map(db.prepare(`SELECT client_id, COUNT(*) AS n FROM oauth_tokens
        WHERE revoked_at IS NULL AND expires_at>? GROUP BY client_id`)
      .all(nowMs()).map((row) => [row.client_id, Number(row.n)]));
  },
};
