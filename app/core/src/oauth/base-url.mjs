// Where this process says it is (design §5 / §6): the issuer, the endpoint
// prefixes in the two metadata documents and the canonical MCP resource all
// come from this one function.
//
// PUBLIC_BASE_URL is authoritative. Without it the request supplies the host,
// and the scheme is https only when the connection is really encrypted or a
// declared trusted proxy on a private peer says so -- the same rule the session
// cookie uses (isSecureRequest). Production may never advertise http.

import { isSecureRequest } from "../web/auth.mjs";
import { HubError } from "../util/errors.mjs";

// Host header: DNS name, IPv4 or bracketed IPv6, with an optional port. Anything
// else would be reflected into JSON and redirects, so it is refused.
const HOST = /^(?:\[[0-9a-f:.]+\]|[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)(?::\d{1,5})?$/i;

const configError = (message) => new HubError("CONFIG_ERROR", message, 500);

function explicitBase(value) {
  const raw = String(value ?? "").trim();
  if (raw === "") return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw configError("PUBLIC_BASE_URL 不是合法地址");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw configError("PUBLIC_BASE_URL 只支持 http 与 https");
  }
  if (url.pathname !== "/" && url.pathname !== "") {
    throw configError("PUBLIC_BASE_URL 不能带路径");
  }
  if (url.search || url.hash) throw configError("PUBLIC_BASE_URL 不能带查询串或 fragment");
  return url.origin;
}

export function publicBaseUrl(config = {}, req = null) {
  const configured = explicitBase(config?.publicBaseUrl);
  const production = config?.production === true;
  if (configured) {
    if (production && !configured.startsWith("https://")) {
      throw configError("生产环境要求 https 的公开地址");
    }
    return configured;
  }

  const host = String(req?.headers?.host ?? "").trim();
  if (!HOST.test(host)) throw new HubError("BAD_REQUEST", "Host 头无效", 400);
  const secure = isSecureRequest(req, { trustProxy: Boolean(config?.trustProxy) });
  if (production && !secure) throw configError("生产环境要求 https 的公开地址");
  return `${secure ? "https" : "http"}://${host}`;
}

export function canonicalResource(config, req) {
  return `${publicBaseUrl(config, req)}/mcp`;
}
