// 工具策略表（设计 §8.2–§8.5）：工具 × 能力面，以及每次调用前的四层判定。
//
// TOOL_POLICY 给每个工具恰好一条策略：
//   {mode:"global"}                       与账号无关（providers / health / 建议目录）
//   {mode:"admin"}                        仅 admin
//   {mode:"account", args:[…]}            参数里的账号必须可见
//   {mode:"rows", scope:"account"|"subscription"|"download"|"relay"|"run"}
//                                         行级过滤交给仓储查询（见 visibility.mjs）
//
// 判定顺序与设计一致：admin-only → scope → 每层 tool policy（AND）→ 每层时间窗
// （AND）→ 参数里的账号可见性。参数级规则命中不了时调用返回 GRANT_DENIED。
import { TOOL_SCOPES } from "../oauth/scopes.mjs";
import { capabilityAllows, windowAllows } from "./authorize.mjs";

export const ADMIN_ONLY_TOOLS = Object.freeze([
  "list_audit",
  "create_account",
  "upload_account_credential",
  "toggle_account_status",
  "start_account_login",
  "get_account_login",
  // 唤醒条目是「叫醒人」的开关：它持 token、能向外部地址发文，只有管理员收。
  "list_wake_tasks",
  "add_wake_task",
  "update_wake_task",
  "delete_wake_task",
  "list_wakers",
  "add_waker",
  "update_waker",
  "delete_waker",
  "test_waker",
  "list_wake_deliveries",
]);

const ADMIN = new Set(ADMIN_ONLY_TOOLS);

const ACCOUNT = (...args) => ({ mode: "account", args });
const ROWS = (scope) => ({ mode: "rows", scope });
const GLOBAL = Object.freeze({ mode: "global" });
const ADMIN_ONLY = Object.freeze({ mode: "admin" });

// Catalogue order; the test asserts one entry per TOOL_DEFS tool and none left over.
export const TOOL_POLICY_ENTRIES = Object.freeze([
  // Providers and accounts
  ["list_providers", GLOBAL],
  ["get_provider", GLOBAL],
  ["list_accounts", ROWS("account")],
  ["get_account", ROWS("account")],

  // Subscriptions and placement
  ["list_subscriptions", ROWS("subscription")],
  ["get_subscription", ROWS("subscription")],
  ["suggest_save_dirs", GLOBAL],
  ["suggest_placement", ROWS("subscription")],
  ["apply_placement", ROWS("subscription")],
  ["set_subscription_filters", ROWS("subscription")],
  ["preview_filters", ROWS("subscription")],
  ["create_subscription", ACCOUNT("sourceAccountId", "targetAccountId")],
  ["update_subscription", ROWS("subscription")],
  ["delete_subscription", ROWS("subscription")],
  ["run_subscription_now", ROWS("subscription")],
  ["subscription_item_action", ROWS("subscription")],
  ["native_subscription_action", ROWS("subscription")],
  ["import_native_subscriptions", ACCOUNT("accountId", "targetAccountId")],

  // Runs, downloads and relays
  ["list_runs", ROWS("run")],
  ["get_run", ROWS("run")],
  ["list_downloads", ROWS("download")],
  ["retry_download", ROWS("download")],
  ["cancel_download", ROWS("download")],
  ["list_relays", ROWS("relay")],
  ["get_relay", ROWS("relay")],
  ["retry_relay", ROWS("relay")],
  ["cancel_relay", ROWS("relay")],
  ["get_health", GLOBAL],

  // Accounts / login / audit / providers
  ["check_account", ROWS("account")],
  ["create_account", ADMIN_ONLY],
  ["upload_account_credential", ADMIN_ONLY],
  ["toggle_account_status", ADMIN_ONLY],
  ["start_account_login", ADMIN_ONLY],
  ["get_account_login", ADMIN_ONLY],
  ["check_provider", GLOBAL],
  ["list_audit", ADMIN_ONLY],

  // Own-drive files: every file tool names the account it acts on
  ["list_files", ACCOUNT("accountId")],
  ["get_file_meta", ACCOUNT("accountId")],
  ["search_drive", ACCOUNT("accountId")],
  ["sweep_search_index", ACCOUNT("accountId")],
  ["list_recycle", ACCOUNT("accountId")],
  ["restore_recycle", ACCOUNT("accountId")],
  ["purge_recycle", ACCOUNT("accountId")],
  ["clear_recycle", ACCOUNT("accountId")],
  ["revert_revision", ACCOUNT("accountId")],
  ["list_revisions", ACCOUNT("accountId")],
  ["file_info", ACCOUNT("accountId")],
  ["search_files", ACCOUNT("accountId")],
  ["mkdir", ACCOUNT("accountId")],
  ["rename", ACCOUNT("accountId")],
  ["copy", ACCOUNT("accountId")],
  ["remove", ACCOUNT("accountId")],
  ["create_share", ACCOUNT("accountId")],
  ["list_shares", ACCOUNT("accountId")],
  ["cancel_share", ACCOUNT("accountId")],
  ["preview_subscription", ROWS("subscription")],
  ["list_items", ROWS("subscription")],
  ["transfer_share_items", ROWS("subscription")],
  ["enqueue_download", ACCOUNT("accountId")],
  ["upload_local", ACCOUNT("accountId")],
  ["get_upload_status", ACCOUNT("accountId")],

  // 批次唤醒：与审计、账号凭据同级，仅管理员。
  ["list_wake_tasks", ADMIN_ONLY],
  ["add_wake_task", ADMIN_ONLY],
  ["update_wake_task", ADMIN_ONLY],
  ["delete_wake_task", ADMIN_ONLY],
  ["list_wakers", ADMIN_ONLY],
  ["add_waker", ADMIN_ONLY],
  ["update_waker", ADMIN_ONLY],
  ["delete_waker", ADMIN_ONLY],
  ["test_waker", ADMIN_ONLY],
  ["list_wake_deliveries", ADMIN_ONLY],
].map(([name, policy]) => Object.freeze([name, Object.freeze(policy)])));

export const TOOL_POLICY = Object.freeze(Object.fromEntries(TOOL_POLICY_ENTRIES));

export function isAdminOnly(tool) {
  return ADMIN.has(tool);
}

// Policy columns are JSON in the database; NULL / [] both mean "this layer adds
// no restriction" (the existing capabilities_json semantics). A corrupt value
// behaves like NULL, exactly as authorizeCall already did.
export function parsePolicyJson(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "object") return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

// allowed_accounts_json: NULL = every account, [] = none, [ids] = only those.
// A corrupt value fails closed (none) rather than silently granting all.
export function parseAccountIds(value) {
  if (value === null || value === undefined || value === "") return null;
  if (Array.isArray(value)) return value.map(Number).filter(Number.isFinite);
  try {
    const parsed = JSON.parse(value);
    if (parsed === null) return null;
    return Array.isArray(parsed) ? parsed.map(Number).filter(Number.isFinite) : [];
  } catch {
    return [];
  }
}

export function windowsAllow(windows, now = new Date()) {
  if (!Array.isArray(windows)) return { allow: true, reason: null };
  for (const window of windows) {
    const verdict = windowAllows(window, now);
    if (!verdict.allow) return verdict;
  }
  return { allow: true, reason: null };
}

// tools/list judges by name only: a parameter rule such as
// {tool:"list_files", args:{accountId:2}} still permits list_files here.
export function capabilityAllowsName(capabilities, tool) {
  if (capabilities === null || capabilities === undefined) return true;
  if (!Array.isArray(capabilities)) return false;
  if (capabilities.length === 0) return true;
  return capabilities.some((entry) => {
    if (typeof entry === "string") return entry === tool;
    return Boolean(entry) && typeof entry === "object" && entry.tool === tool;
  });
}

function scopeAllows(scopes, tool) {
  if (!Array.isArray(scopes)) return { allow: true, reason: null };
  const scope = TOOL_SCOPES.get(tool);
  if (scope && scopes.includes(scope)) return { allow: true, reason: null };
  return { allow: false, reason: `工具 ${tool} 超出令牌 scope` };
}

function deny(reason, stage) {
  return { allow: false, reason, stage };
}

function accountArgsAllow(entry, args, accountIds) {
  if (entry?.mode !== "account" || accountIds === null) return { allow: true, reason: null };
  for (const key of entry.args ?? []) {
    const raw = args?.[key];
    if (raw === null || raw === undefined) continue;
    const id = Number(raw);
    if (!Number.isFinite(id) || !accountIds.includes(id)) {
      return deny(`账号 ${raw} 不在可见范围`, "account");
    }
  }
  return { allow: true, reason: null };
}

/**
 * One call's policy verdict. The caller (buildMcpServer) turns a denial into
 * GRANT_DENIED and audits it; no tool body runs after this returns false.
 */
export function enforcePolicy({ db = null, principal = null, tool, args = {}, now = new Date() } = {}) {
  const entry = TOOL_POLICY[tool];
  if (!entry) return deny(`工具 ${tool} 没有策略，已拒绝`, "unknown");

  // No principal means legacy/offline callers (tests, internal use): no layer
  // to evaluate. A configured principal always takes the full path.
  if (!principal) return { allow: true, reason: null };

  if (entry.mode === "admin" && principal.kind !== "admin") {
    return deny("该工具仅管理员可用", "admin");
  }

  const scope = scopeAllows(principal.scopes, tool);
  if (!scope.allow) return deny(scope.reason, "scope");

  const policies = Array.isArray(principal.toolPolicies) ? principal.toolPolicies : [];
  for (const policy of policies) {
    const verdict = capabilityAllows(policy, tool, args ?? {});
    if (!verdict.allow) return deny(verdict.reason, "tool");
  }

  // admin 不受时间窗限制（设计 §8.3）；其余主体每层都要在窗内。
  if (principal.kind !== "admin") {
    const time = windowsAllow(principal.windows, now);
    if (!time.allow) return deny(time.reason, "window");
  }

  return accountArgsAllow(entry, args ?? {}, principal.accountIds ?? null);
}

/**
 * Tool names a principal may see in tools/list: scope + every tool policy by
 * name. Account visibility and parameter rules are call-time only.
 */
export function listAllowedTools(principal) {
  const names = TOOL_POLICY_ENTRIES.map(([name]) => name);
  if (!principal) return names;
  return names.filter((name) => {
    // Admin-only names are not advertised to anyone else; a call would be
    // denied anyway, so listing them would only invite trial and error.
    if (isAdminOnly(name) && principal.kind !== "admin") return false;
    if (!scopeAllows(principal.scopes, name).allow) return false;
    const policies = Array.isArray(principal.toolPolicies) ? principal.toolPolicies : [];
    return policies.every((policy) => capabilityAllowsName(policy, name));
  });
}
