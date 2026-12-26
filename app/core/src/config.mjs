import { ConfigError } from "./util/errors.mjs";
import { warn } from "./util/log.mjs";

const int = (value, fallback) => {
  const n = Number.parseInt(value ?? "", 10);
  return Number.isFinite(n) ? n : fallback;
};

function providerConfig(env) {
  const ids = (env.PROVIDERS || "baidu,quark").split(",").map((s) => s.trim()).filter(Boolean);
  const out = [];
  for (const id of ids) {
    const key = id.toUpperCase();
    const url = env[`${key}_ADAPTER_URL`];
    const token = env[`${key}_ADAPTER_TOKEN`];
    if (!url) throw new ConfigError(`${key}_ADAPTER_URL is required`);
    if (!token) throw new ConfigError(`${key}_ADAPTER_TOKEN is required`);
    out.push({ provider: id, url, token });
  }
  return out;
}

// The issuer must be an origin: the OAuth endpoints and the canonical /mcp
// resource are appended to it, so a path would produce wrong metadata.
function publicBaseUrlFromEnv(value, production) {
  const raw = String(value ?? "").trim();
  if (raw === "") {
    if (production) throw new ConfigError("PUBLIC_BASE_URL is required when NODE_ENV=production");
    warn("config.public_base_url.unset", { fallback: "request host" });
    return "";
  }
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigError("PUBLIC_BASE_URL must be an absolute URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new ConfigError("PUBLIC_BASE_URL must be http or https");
  }
  if (url.pathname !== "/" && url.pathname !== "") {
    throw new ConfigError("PUBLIC_BASE_URL must not contain a path");
  }
  if (url.search || url.hash) {
    throw new ConfigError("PUBLIC_BASE_URL must not contain a query or fragment");
  }
  if (production && url.protocol !== "https:") {
    throw new ConfigError("PUBLIC_BASE_URL must use https when NODE_ENV=production");
  }
  return url.origin;
}

export function loadConfig(env = process.env) {
  const secret = env.APP_SECRET ?? "";
  if (Buffer.byteLength(secret, "utf8") < 32) {
    throw new ConfigError("APP_SECRET must be at least 32 bytes");
  }
  const production = env.NODE_ENV === "production";
  return {
    port: int(env.PORT, 5277),
    dataDir: env.DATA_DIR || "/data",
    downloadRoot: env.DOWNLOAD_ROOT || "/downloads",
    appSecret: secret,
    adminPassword: env.ADMIN_PASSWORD || "",
    providers: providerConfig(env),
    sessionTtlMs: int(env.SESSION_TTL_SECONDS, 12 * 60 * 60) * 1000,
    // Set when the hub sits behind a loopback reverse proxy (edge nginx): then
    // x-forwarded-for/proto are meaningful and the login limiter can key on the
    // real client instead of the proxy.
    trustProxy: env.TRUST_PROXY === "1",
    // The issuer this service advertises (scheme + host). Empty means "derive
    // it from the request Host", which is what tests and a direct LAN install
    // use; production sets this to the public https origin.
    publicBaseUrl: publicBaseUrlFromEnv(env.PUBLIC_BASE_URL, production),
    production,
    auditRetentionDays: int(env.AUDIT_RETENTION_DAYS, 90),
    adminSessionTtlMs: int(env.ADMIN_SESSION_TTL_SECONDS, 4 * 60 * 60) * 1000,
    userSessionTtlMs: int(env.USER_SESSION_TTL_SECONDS, 12 * 60 * 60) * 1000,
    // OAuth request bodies are tiny; the browser forms keep their own 1 MiB cap.
    oauthFormBytes: int(env.OAUTH_FORM_BYTES, 16 * 1024),
    uploadRoots: (env.UPLOAD_ROOTS || "").split(",").map((s) => s.trim()).filter(Boolean),
    uploadMaxBytes: int(env.UPLOAD_MAX_BYTES, 2 * 1024 ** 3),
    // Where the adapter sees the core's `<dataDir>/tmp` directory. The web
    // route writes there and hands the adapter a path under this root.
    adapterUploadRoot: env.ADAPTER_UPLOAD_ROOT || "/uploads",
    notifyWebhookUrl: env.NOTIFY_WEBHOOK_URL || "",
    // Shared secret between the app and the webdav container. Empty disables
    // /internal/dav, so an existing deployment without it keeps working.
    webdavInternalToken: env.WEBDAV_INTERNAL_TOKEN || "",
    // The absolute ceiling for one WebDAV upload/download. The wait itself is
    // progress-based (a stalled adapter fails after ten minutes without a
    // byte); this only stops a transfer that keeps moving forever. The webdav
    // container's DAV_CORE_TIMEOUT default is above it.
    webdavTransferTimeoutMs: int(env.WEBDAV_TRANSFER_TIMEOUT_MS, 6 * 60 * 60 * 1000),
  };
}
