import { nowMs } from "../../util/time.mjs";

function encodeManifest(payload) {
  if (payload.manifest !== undefined) {
    return typeof payload.manifest === "string" ? payload.manifest : JSON.stringify(payload.manifest ?? {});
  }
  // The registry spreads the raw manifest into the payload, so persist
  // everything except the operational columns.
  const manifest = { ...payload };
  delete manifest.status;
  delete manifest.lastSeenAt;
  delete manifest.last_seen_at;
  delete manifest.error;
  delete manifest.displayName;
  return JSON.stringify(manifest);
}

export function upsert(db, payload) {
  if (!payload?.provider) throw new Error("providers.upsert requires provider");
  const displayName = payload.displayName ?? payload.display_name ?? payload.provider;
  const lastSeenAt = payload.lastSeenAt ?? payload.last_seen_at ?? nowMs();
  const version = payload.version ?? payload.manifest?.version ?? null;
  db.prepare(`INSERT INTO providers(provider,display_name,manifest_json,status,last_seen_at,error,version)
    VALUES(?,?,?,?,?,?,?)
    ON CONFLICT(provider) DO UPDATE SET
      display_name=excluded.display_name,
      manifest_json=excluded.manifest_json,
      status=excluded.status,
      last_seen_at=excluded.last_seen_at,
      error=excluded.error,
      version=COALESCE(excluded.version, providers.version)`)
    .run(payload.provider, displayName, encodeManifest(payload), payload.status ?? "ok", lastSeenAt, payload.error ?? null, version === null ? null : String(version));
  return get(db, payload.provider);
}

export function get(db, provider) {
  return db.prepare("SELECT * FROM providers WHERE provider=?").get(provider) ?? null;
}

export function list(db) {
  return db.prepare("SELECT * FROM providers ORDER BY provider").all();
}
