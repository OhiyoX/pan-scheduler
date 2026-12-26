import * as providersRepo from "../../db/repositories/providers.mjs";
import * as auditRepo from "../../db/repositories/audit.mjs";
import { layout } from "../views/layout.mjs";
import { providersPage } from "../views/providers.mjs";
import { sendHtml, sendJson } from "./common.mjs";
import { verifyCsrf } from "../auth.mjs";

function parseManifest(raw) {
  try {
    const parsed = JSON.parse(raw || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

// Shared by every route that needs a display name for a provider id.
export function providerRows(db) {
  return providersRepo.list(db).map((row) => {
    const manifest = parseManifest(row.manifest_json);
    return {
      provider: row.provider,
      displayName: row.display_name,
      status: row.status,
      lastSeenAt: row.last_seen_at,
      error: row.error,
      capabilities: Array.isArray(manifest.capabilities) ? manifest.capabilities : [],
      version: row.version ?? manifest.version ?? null,
    };
  });
}

export function createProviderRoutes() {
  return [
    {
      method: "GET",
      match: (path) => path === "/providers",
      handler: ({ res, db, csrf }) => {
        sendHtml(res, 200, layout({
          title: "服务商",
          csrf,
          current: "/providers",
          body: providersPage({ providers: providerRows(db), csrf }),
          db,
        }));
      },
    },
    {
      method: "GET",
      match: (path) => path === "/api/v1/providers",
      handler: ({ res, db }) => {
        sendJson(res, 200, { providers: providerRows(db) });
      },
    },
    {
      // Re-read the adapter's manifest and time the round trip: the page used to
      // show "心跳" only, because nothing measured a check.
      method: "POST",
      match: (path) => /^\/api\/v1\/providers\/[A-Za-z0-9_-]+\/check$/.test(path),
      handler: async (ctx) => {
        const provider = decodeURIComponent(ctx.url.pathname.split("/")[4]);
        const token = String(ctx.req.headers["x-csrf-token"] ?? "");
        if (!verifyCsrf(ctx.config, ctx.session, token)) {
          return sendJson(ctx.res, 403, { error: "CSRF", message: "会话校验失败，请刷新页面重试。" });
        }
        const client = ctx.services.registry?.get?.(provider);
        if (!client) {
          return sendJson(ctx.res, 404, { provider, status: "down", error: "adapter 未注册" });
        }
        const started = Date.now();
        try {
          const manifest = typeof client.manifest === "function"
            ? await client.manifest()
            : await client.call("GET", "/v1/manifest", null, 5000);
          const latencyMs = Date.now() - started;
          const capabilities = Array.isArray(manifest?.capabilities) ? manifest.capabilities : [];
          providersRepo.upsert(ctx.db, {
            provider,
            displayName: manifest?.display_name ?? provider,
            manifest: { capabilities, version: manifest?.version ?? null },
            version: manifest?.version ?? null,
            status: "ok",
            lastSeenAt: Date.now(),
            error: null,
          });
          auditRepo.write(ctx.db, {
            actor: ctx.session?.username ?? "admin",
            action: "provider.check",
            payload: { provider },
          });
          return sendJson(ctx.res, 200, {
            provider, status: "ok", latencyMs, capabilities, checkedAt: Date.now(),
          });
        } catch (error) {
          const latencyMs = Date.now() - started;
          const existing = providersRepo.get(ctx.db, provider);
          providersRepo.upsert(ctx.db, {
            provider,
            displayName: existing?.display_name ?? provider,
            manifest: existing?.manifest_json ?? { capabilities: [] },
            status: "down",
            lastSeenAt: Date.now(),
            error: String(error?.message ?? error).slice(0, 200),
          });
          auditRepo.write(ctx.db, {
            actor: ctx.session?.username ?? "admin",
            action: "provider.check",
            payload: { provider },
            result: "error",
          });
          return sendJson(ctx.res, 502, {
            provider, status: "down", latencyMs, error: "adapter 无响应", checkedAt: Date.now(),
          });
        }
      },
    },
  ];
}
