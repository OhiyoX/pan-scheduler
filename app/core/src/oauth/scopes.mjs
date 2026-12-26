import { TOOL_DEFS } from "../mcp/defs.mjs";
import { HubError } from "../util/errors.mjs";

// Scope model (design §8.1): two scopes only. A tool not named here is a write
// tool on purpose — a new tool is closed until someone classifies it and its
// test starts passing.
export const SCOPES = Object.freeze(["mcp.read", "mcp.write"]);

const READ_TOOLS = Object.freeze([
  "list_providers",
  "get_provider",
  "list_accounts",
  "get_account",
  "list_subscriptions",
  "get_subscription",
  "suggest_save_dirs",
  "suggest_placement",
  "preview_filters",
  "list_runs",
  "get_run",
  "list_downloads",
  "list_relays",
  "get_relay",
  "get_health",
  "check_provider",
  "list_audit",
  "list_files",
  "get_file_meta",
  "search_drive",
  "list_recycle",
  "list_revisions",
  "file_info",
  "search_files",
  "list_shares",
  "preview_subscription",
  "list_items",
  "get_upload_status",
  "list_wakers",
  "list_wake_deliveries",
]);

const READ = new Set(READ_TOOLS);

// One entry per registered tool, in catalogue order. The test asserts the size
// equals TOOL_DEFS, so an unclassified tool cannot slip through.
export const TOOL_SCOPES = new Map(
  TOOL_DEFS.map(([name]) => [name, READ.has(name) ? "mcp.read" : "mcp.write"]),
);

export const READ_TOOL_NAMES = Object.freeze(
  TOOL_DEFS.map(([name]) => name).filter((name) => TOOL_SCOPES.get(name) === "mcp.read"),
);
export const WRITE_TOOL_NAMES = Object.freeze(
  TOOL_DEFS.map(([name]) => name).filter((name) => TOOL_SCOPES.get(name) === "mcp.write"),
);

function scopeError(message) {
  return new HubError("invalid_scope", message, 400);
}

// Accepts the usual space-separated form and an already-split array; unknown
// scopes fail loudly (invalid_scope) so typo'd or future scopes cannot grant.
export function normalizeScopes(input) {
  const list = Array.isArray(input)
    ? input
    : typeof input === "string"
      ? input.split(/\s+/)
      : input === null || input === undefined
        ? []
        : [String(input)];
  const out = [];
  for (const raw of list) {
    const scope = String(raw ?? "").trim();
    if (!scope) continue;
    if (!SCOPES.includes(scope)) throw scopeError(`不支持的 scope：${scope}`);
    if (!out.includes(scope)) out.push(scope);
  }
  return out;
}

export function isScopeSubset(scopes, allowed) {
  const ceiling = new Set(normalizeScopes(allowed));
  return normalizeScopes(scopes).every((scope) => ceiling.has(scope));
}

// NULL means "every tool" to the existing authorizeCall; both scopes therefore
// keep the old semantics. A single scope yields the matching whitelist. No
// scope at all is an error, never [] — [] would mean "all" to the old code.
export function capabilitiesForScopes(scopes) {
  const list = normalizeScopes(scopes);
  const hasRead = list.includes("mcp.read");
  const hasWrite = list.includes("mcp.write");
  if (hasRead && hasWrite) return null;
  if (hasRead) return [...READ_TOOL_NAMES];
  if (hasWrite) return [...WRITE_TOOL_NAMES];
  throw scopeError("至少需要一个 scope");
}
