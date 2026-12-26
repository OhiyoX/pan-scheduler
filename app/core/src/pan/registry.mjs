import * as providersRepo from "../db/repositories/providers.mjs";
import * as log from "../util/log.mjs";
import { nowMs } from "../util/time.mjs";

function emptyManifest(provider) {
  return { provider, display_name: provider, capabilities: [], auth_modes: [] };
}

// Persistence is best-effort: a failing DB must never change the in-memory
// health signal or abort the refresh loop for the remaining providers.
function persist(db, payload) {
  try {
    providersRepo.upsert(db, payload);
  } catch (error) {
    log.warn("provider.persist_failed", { provider: payload.provider, error: error.message });
  }
}

export class ProviderRegistry {
  constructor({ config, db, clientFactory }) {
    this.config = config; this.db = db; this.clientFactory = clientFactory;
    this.clients = new Map(); this.manifests = new Map(); this.status = new Map();
  }
  async refresh() {
    for (const item of this.config.providers) {
      try {
        const client = this.clientFactory(item);
        this.clients.set(item.provider, client);
        const manifest = await client.manifest();
        this.manifests.set(item.provider, manifest);
        this.status.set(item.provider, { status: "ok", error: null });
        // The repository accepts both `display_name` and `displayName`, and
        // persists a raw spread as the manifest when no `manifest` key exists.
        // Pin the configured provider id so a sparse manifest still upserts.
        persist(this.db, { ...manifest, provider: item.provider, status: "ok", lastSeenAt: nowMs(), error: null });
      } catch (error) {
        // A transient outage must not erase what we last learned about the
        // provider. Keeping the previous manifest keeps `can()` truthful, so
        // callers surface ADAPTER_UNAVAILABLE (down health) instead of
        // CAPABILITY_UNSUPPORTED for a capability the provider does support.
        const manifest = this.manifests.get(item.provider) ?? emptyManifest(item.provider);
        this.manifests.set(item.provider, manifest);
        this.status.set(item.provider, { status: "down", error: error.message });
        persist(this.db, {
          provider: item.provider,
          displayName: manifest.display_name ?? item.provider,
          manifest,
          status: "down",
          lastSeenAt: nowMs(),
          error: error.message,
        });
      }
    }
  }
  get(provider) { return this.clients.get(provider) ?? null; }
  // Status is set for every configured provider on each refresh, including
  // ones whose client factory threw, so health reporting never loses a row.
  list() { return [...this.status.keys()].map((p) => ({ provider: p, ...this.status.get(p) })); }
  can(provider, capability) {
    return Boolean(this.manifests.get(provider)?.capabilities?.includes(capability));
  }
  manifest(provider) { return this.manifests.get(provider) ?? null; }
}
