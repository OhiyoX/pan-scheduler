import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { resolveToken } from "../auth/session.mjs";
import { publicBaseUrl } from "../oauth/base-url.mjs";
import { getClient, verifyAccessToken } from "../oauth/provider.mjs";
import { HubError } from "../util/errors.mjs";
import { TOOL_DEFS } from "./defs.mjs";
import { createTools } from "./tools.mjs";
import { authorizeCall } from "./authorize.mjs";
import {
  enforcePolicy, listAllowedTools, parseAccountIds, parsePolicyJson,
} from "./policy.mjs";
import * as auditRepo from "../db/repositories/audit.mjs";

// The catalogue lives in defs.mjs (scope classification imports it too); this
// module re-exports it so existing imports keep working.
export { TOOL_DEFS };

// A policy column that does not parse fails closed. [] and NULL both mean
// "unrestricted" to authorizeCall, so the deny sentinels have to be explicit.
const DENY_POLICY = Object.freeze(["__none__"]);
const DENY_WINDOW = Object.freeze({ start: "00:00", end: "00:00" });

const asText = (payload) => ({
  content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
});

// HubError codes and messages are safe to hand to an agent; anything else is
// reduced to a generic code so no SQL/stack/path detail ever leaves the box.
// The gate is the class, not the presence of a `code`: a node:sqlite error also
// carries one and would otherwise leak its message.
export function asError(error) {
  const payload = error instanceof HubError
    ? { error: error.code, message: error.message }
    : { error: "INTERNAL", message: "服务器内部错误" };
  if (error instanceof HubError) {
    // 字段级校验错误（例如 filters 里某条规则写错）：调用方要能指到字段。
    if (error.details && typeof error.details === "object") payload.details = error.details;
    // 适配器给的一次性指引（百度的 SECURITY_VERIFICATION 会带 verify_url）。
    // 白名单只放 verify_url：detail 里其它东西是适配器内部结构，不该出现在协议层。
    const verifyUrl = error?.detail?.verify_url;
    if (typeof verifyUrl === "string" && verifyUrl) {
      payload.verifyUrl = verifyUrl;
      payload.hint = "open verifyUrl in a browser to finish the manual check, then retry the same call";
    }
  }
  return { isError: true, content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
}

export function buildMcpServer(tools, {
  db = null, tokenRow = null, principal = null, actor = null,
} = {}) {
  // Static keys keep their tokens row; an OAuth principal carries a synthetic
  // row whose capabilities_json is the token-level tool policy. Task 5 layers
  // user/client policy on top of the same principal object.
  const guardRow = tokenRow ?? principal?.tokenRow ?? null;
  // admin is exempt from time windows (design §8.3); authorizeCall still runs
  // for the capability list, so only the window column is cleared.
  const callRow = principal?.kind === "admin" && guardRow
    ? { ...guardRow, window_json: null }
    : guardRow;
  const callActor = actor ?? principal?.actor ?? "mcp";
  const server = new McpServer(
    { name: "pan-scheduler", version: "2.0.0" },
    { capabilities: { tools: {} } },
  );
  for (const [name, description, inputSchema, call] of TOOL_DEFS) {
    server.registerTool(name, { description, inputSchema }, async (args) => {
      try {
        // Four-layer policy (admin-only / scope / tool policies / windows /
        // account arguments) runs before the body; authorizeCall stays the
        // second gate for the token row's capability and window columns.
        if (principal) {
          const policy = enforcePolicy({ db, principal, tool: name, args: args ?? {} });
          if (!policy.allow) {
            if (db) {
              auditRepo.write(db, {
                actor: callActor,
                action: "mcp.deny",
                payload: { tool: name, reason: policy.reason, stage: policy.stage ?? null },
                result: "denied",
              });
            }
            return asError(new HubError("GRANT_DENIED", `未授权：${policy.reason}`, 403));
          }
        }
        if (db && callRow) {
          const verdict = authorizeCall({ db, tokenRow: callRow, tool: name, args: args ?? {}, actor: callActor });
          if (!verdict.allow) {
            // 明确的能力/时间窗拒绝：客户端要能分辨「没权限」和「服务坏了」。
            return asError(new HubError("GRANT_DENIED", `未授权：${verdict.reason}`, 403));
          }
          auditRepo.write(db, { actor: callActor, action: "mcp.call", payload: { tool: name }, result: "ok" });
        }
        return asText(await call(tools, args ?? {}));
      } catch (error) {
        return asError(error);
      }
    });
  }
  // tools/list advertises only the tools every policy layer permits by name.
  // Calls still reach the registered handler so a denied call answers
  // GRANT_DENIED (not the SDK's unknown-tool error).
  if (principal) {
    const allowed = new Set(listAllowedTools(principal));
    const listHandler = server.server._requestHandlers.get("tools/list");
    if (typeof listHandler !== "function") {
      // Never serve an unfiltered catalogue because the SDK changed its shape.
      throw new Error("MCP tools/list handler is missing; cannot apply the tool policy");
    }
    server.server.setRequestHandler(ListToolsRequestSchema, async (request, extra) => {
      const listed = await listHandler(request, extra);
      return { ...listed, tools: listed.tools.filter((tool) => allowed.has(tool.name)) };
    });
  }
  return server;
}

function unauthorized(req, res, metadataUrl = null) {
  // Read the request body out before answering, the same convention the 405
  // path and the web server use, so the client can receive the JSON instead of
  // a connection reset.
  if (typeof req.resume === "function" && !req.readableEnded) req.resume();
  const headers = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    pragma: "no-cache",
  };
  // RFC 9728: this is how an MCP client walks from "no token" to discovery.
  if (metadataUrl) headers["www-authenticate"] = `Bearer resource_metadata="${metadataUrl}"`;
  res.writeHead(401, headers);
  res.end(JSON.stringify({ error: "unauthorized" }));
}

function bearerToken(authorization) {
  if (typeof authorization !== "string" || !authorization.startsWith("Bearer ")) return null;
  const raw = authorization.slice(7).trim();
  return raw === "" ? null : raw;
}

// OAuth first, static key second. An expired or revoked oa_ token therefore
// fails as an OAuth token and never falls through to a same-looking static key.
function oauthPrincipal(authorization, { db, config, req }) {
  const raw = bearerToken(authorization);
  if (!raw || !raw.startsWith("oa_")) return null;
  let canonical;
  try {
    canonical = `${publicBaseUrl(config, req)}/mcp`;
  } catch {
    return null;
  }
  const token = verifyAccessToken(db, raw, { canonicalResource: canonical });
  if (!token) return null;
  const client = getClient(db, token.clientId);
  const clientName = client?.client_name ?? token.clientId;
  const actor = `${token.username}@oauth:${token.clientId.slice(0, 8)}`;
  const isAdmin = token.userId === 0;
  return {
    kind: isAdmin ? "admin" : "user",
    userId: token.userId,
    username: token.username,
    revision: token.revision,
    scopes: token.scopes,
    resource: token.resource,
    clientId: token.clientId,
    actor,
    // Every layer is evaluated on each call (design §8.2/§8.3): user, client,
    // then token. NULL means that layer adds no restriction.
    toolPolicies: [
      token.user?.toolPolicyCorrupt ? DENY_POLICY : (token.user?.toolPolicy ?? null),
      client?.toolPolicyCorrupt ? DENY_POLICY : (client?.toolPolicy ?? null),
      token.toolPolicy,
    ],
    windows: [
      token.user?.windowCorrupt ? DENY_WINDOW : (token.user?.window ?? null),
      client?.windowCorrupt ? DENY_WINDOW : (client?.window ?? null),
      token.window,
    ],
    // NULL is "every account", not "no accounts": only a real array is a list.
    accountIds: isAdmin ? null : (token.user?.allowedAccounts ?? null),
    tokenRow: {
      label: `oauth:${token.username}:${clientName}`,
      capabilities_json: token.toolPolicy === null ? null : JSON.stringify(token.toolPolicy),
      window_json: null,
    },
  };
}

function methodNotAllowed(req, res) {
  if (typeof req.resume === "function") req.resume();
  res.writeHead(405, {
    "content-type": "application/json; charset=utf-8",
    allow: "POST",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify({ error: "METHOD_NOT_ALLOWED", message: "only POST is supported" }));
}

// MCP is token-authenticated: it never reads the browser session or CSRF token.
// A static key keeps its tokens row and its old grant columns: one tool policy
// layer and one window layer, plus its account list (NULL = every account, so
// tokens issued before the migration are unchanged).
function policyOrDeny(raw) {
  const parsed = parsePolicyJson(raw);
  if (parsed !== null) return parsed;
  // parsePolicyJson returns null for NULL/empty *and* for corrupt JSON. Only a
  // non-empty string that fails to parse gets the deny sentinel.
  if (raw === null || raw === undefined || raw === "") return null;
  try {
    JSON.parse(raw);
    return null;
  } catch {
    return DENY_POLICY;
  }
}

function windowOrDeny(raw) {
  const parsed = parsePolicyJson(raw);
  if (parsed !== null) return parsed;
  if (raw === null || raw === undefined || raw === "") return null;
  try {
    JSON.parse(raw);
    return null;
  } catch {
    return DENY_WINDOW;
  }
}

export function principalFromStaticToken({ label, role, row } = {}) {
  return {
    kind: role === "admin" ? "admin" : "token",
    role,
    username: label,
    actor: label,
    toolPolicies: [policyOrDeny(row?.capabilities_json)],
    windows: [windowOrDeny(row?.window_json)],
    // admin always sees every account (design §8.4); the column is ignored.
    accountIds: role === "admin" ? null : parseAccountIds(row?.allowed_accounts_json),
    tokenRow: row,
  };
}

export async function mcpHandler({
  req, res, db, config, services = {}, readPrincipal = null,
}) {
  if (req.method !== "POST") {
    methodNotAllowed(req, res);
    return;
  }
  const authorization = req.headers.authorization;
  const oauth = typeof readPrincipal === "function"
    ? readPrincipal(authorization)
    : oauthPrincipal(authorization, { db, config, req });
  const bearer = bearerToken(authorization);
  // An oa_ credential is an OAuth token, full stop: an invalid one must not
  // fall through to the static-key table.
  const legacy = oauth || bearer?.startsWith("oa_")
    ? null
    : resolveToken(db, authorization);
  if (!oauth && !legacy) {
    let metadataUrl = null;
    try {
      metadataUrl = `${publicBaseUrl(config, req)}/.well-known/oauth-protected-resource/mcp`;
    } catch {
      // A misconfigured issuer must not turn a 401 into a crash.
    }
    unauthorized(req, res, metadataUrl);
    return;
  }
  const principal = oauth ?? principalFromStaticToken(legacy);

  const tools = createTools({
    db,
    actor: principal.actor,
    registry: services.registry,
    runner: services.runner,
    config,
    decryptCredential: services.decryptCredential,
    principal,
  });
  const server = buildMcpServer(tools, {
    db, principal, tokenRow: principal.tokenRow, actor: principal.actor,
  });
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  const shutdown = async () => {
    try {
      await transport.close();
    } catch {
      // The client may already be gone; closing is best-effort.
    }
    try {
      await server.close();
    } catch {
      // Same as above.
    }
  };
  res.on("close", () => { void shutdown(); });

  await server.connect(transport);
  await transport.handleRequest(req, res);
}
