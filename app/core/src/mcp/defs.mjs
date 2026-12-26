// Tool catalogue: names, descriptions, zod input schemas and the call adapter.
// It lives apart from server.mjs so policy code (scope classification) can import
// the list without pulling in the MCP SDK server, and so the list has exactly one home.
import * as z from "zod/v4";
import { TEMPLATE_MAX_LENGTH } from "../pipeline/batch-wake.mjs";

// `limit` and `pageSize` are bounded in the schema *and* clamped again in the
// tools, because SQLite reads `LIMIT -1` as "no limit".
const limitSchema = () => z.number().int().min(1).max(200).optional();
const pageSizeSchema = () => z.number().int().min(1).max(200).optional();

// Every file tool names the provider *and* the account; there is no implicit
// "first ok account" any more.
const accountScope = {
  provider: z.string(),
  accountId: z.number().int(),
};
const paths = () => z.array(z.string()).min(1);
// include/exclude 的形状与存储一一对应（见 domain/subscription-filters.mjs）。
// 这里只描述形状：正则合法性由 validateFilters 判，报错带字段级 details。
const filtersSchema = () => z.object({
  include_pattern: z.string().optional(),
  exclude_pattern: z.string().optional(),
  include_dirs: z.array(z.string()).optional(),
  exclude_dirs: z.array(z.string()).optional(),
  apply_to: z.object({
    transfer: z.boolean().optional(),
    download: z.boolean().optional(),
  }).optional(),
}).optional();

export const TOOL_DEFS = [
  // Providers and accounts
  ["list_providers", "List configured pan providers with persisted capabilities and live availability", {}, (t) => t.listProviders()],
  ["get_provider", "Get one pan provider with persisted capabilities and live availability", { provider: z.string() }, (t, a) => t.getProvider(a)],
  ["list_accounts", "List pan accounts (no credentials are ever returned)", {}, (t) => t.listAccounts()],
  ["get_account", "Get one pan account with its provider, status and quota", { id: z.number().int() }, (t, a) => t.getAccount(a)],

  // Subscriptions
  ["list_subscriptions", "List subscriptions with source/target identity, mode, status and next run", {}, (t) => t.listSubscriptions()],
  ["get_subscription", "Get one subscription", { id: z.number().int() }, (t, a) => t.getSubscription(a)],
  // Agents asked the same question the form answers: where does this go?
  ["suggest_save_dirs", "Recommend target directories for a subscription, ranked by how well the directory name matches the title", {
    name: z.string().max(300).optional(),
    limit: z.number().int().min(1).max(50).optional(),
  }, (t, a) => ({ suggestions: t.suggestSaveDirs(a ?? {}) })],
  // Placement: the machine proposes, a person or agent decides. Both tools read
  // and write the database only — they never touch the provider, so an agent can
  // look at every suggestion without spending a single API call.
  ["suggest_placement", "Rank where a subscription's new files would go, with per-signal scores and the algorithm id (neutral: no verdicts)", {
    subscriptionId: z.number().int(),
    keys: z.array(z.string()).max(500).optional(),
  }, (t, a) => t.suggestPlacement(a)],
  ["apply_placement", "Accept a destination for specific files (targets = { remoteKey: dir }); confirm must equal the number of targets", {
    subscriptionId: z.number().int(),
    targets: z.record(z.string()),
    confirm: z.string(),
  }, (t, a) => t.applyPlacement(a)],
  ["set_subscription_filters", "Set the include/exclude rules that decide which share paths are transferred or downloaded ({} clears them)", {
    id: z.number().int(),
    filters: filtersSchema(),
    confirm: z.string(),
  }, (t, a) => t.setSubscriptionFilters(a)],
  // 「哪些会被排除、为什么」——先看再存，规则才敢用。只读库，不碰网盘。
  ["preview_filters", "Dry-run include/exclude rules against this subscription's already-discovered items: per path allowed + the rule that decided it", {
    subscriptionId: z.number().int(),
    filters: filtersSchema(),
    scope: z.enum(["open", "all"]).optional(),
    kind: z.enum(["transfer", "download"]).optional(),
    limit: z.number().int().min(1).max(200).optional(),
  }, (t, a) => t.previewFilters(a)],
  ["create_subscription", "Create a share-to-drive subscription", {
    sourceProvider: z.string(),
    sourceAccountId: z.number().int(),
    targetProvider: z.string(),
    targetAccountId: z.number().int(),
    name: z.string(),
    shareUrl: z.string(),
    targetDir: z.string(),
    sourceSaveDir: z.string().optional(),
    transferMode: z.enum(["auto", "native", "relay"]).optional(),
    keepSourceCopy: z.boolean().optional(),
    downloadEnabled: z.boolean().optional(),
    downloadSubdir: z.string().optional(),
    dedupeByMd5: z.boolean().optional(),
    tags: z.array(z.string()).optional()
      .describe("订阅标签，数量不限（单个最长 40 字符，最多 50 个）；用于页面筛选与 waker 的标签作用域"),
    pwd: z.string().optional(),
    cron: z.string().optional(),
    filters: filtersSchema(),
  }, (t, a) => t.createSubscription(a)],
  ["update_subscription", "Update a subscription schedule/layout; saving un-parks an errored row", {
    id: z.number().int(),
    targetDir: z.string().optional(),
    sourceSaveDir: z.string().optional(),
    transferMode: z.enum(["auto", "native", "relay"]).optional(),
    keepSourceCopy: z.boolean().optional(),
    downloadEnabled: z.boolean().optional(),
    downloadSubdir: z.string().optional(),
    dedupeByMd5: z.boolean().optional(),
    tags: z.array(z.string()).optional()
      .describe("整体替换订阅标签；传 [] 清空标签"),
    cron: z.string().optional(),
    enabled: z.boolean().optional(),
    filters: filtersSchema(),
    placementMode: z.enum(["off", "suggest", "apply"]).optional(),
  }, (t, a) => t.updateSubscription(a)],
  ["delete_subscription", "Delete a subscription (confirm must be true)", {
    id: z.number().int(), confirm: z.boolean(),
  }, (t, a) => t.deleteSubscription(a)],
  ["run_subscription_now", "Run a subscription immediately", { id: z.number().int() }, (t, a) => t.runSubscriptionNow(a)],
  // 下面是「按条目/按目录范围」与「原生订阅」这两类操作：页面早就有了，
  // 之前没有 MCP 入口。dirScopes 是分享内目录前缀，服务端按前缀展开成 keys。
  ["subscription_item_action", "Transfer or download specific discovered items (keys and/or dirScopes); confirm must equal the number of keys plus scopes", {
    subscriptionId: z.number().int(),
    action: z.enum(["transfer", "download"]),
    keys: z.array(z.string()).optional(),
    dirScopes: z.array(z.string()).optional(),
    confirm: z.number().int(),
  }, (t, a) => t.subscriptionItemAction(a)],
  ["native_subscription_action", "Follow or unfollow this subscription in the source account's native share list", {
    subscriptionId: z.number().int(),
    action: z.enum(["add", "cancel"]),
  }, (t, a) => t.nativeSubscriptionAction(a)],
  ["import_native_subscriptions", "Turn the source account's native shares into subscriptions; dryRun defaults to true and shows the plan", {
    provider: z.string().optional(),
    accountId: z.number().int(),
    picks: z.array(z.string()).optional(),
    targetAccountId: z.number().int().optional(),
    targetDir: z.string().optional(),
    cron: z.string().optional(),
    enabled: z.boolean().optional(),
    downloadEnabled: z.boolean().optional(),
    dedupeByMd5: z.boolean().optional(),
    filters: filtersSchema(),
    dryRun: z.boolean().optional(),
  }, (t, a) => t.importNativeSubscriptions(a)],

  // Runs, downloads and relays
  ["list_runs", "List recent runs", { limit: limitSchema() }, (t, a) => t.listRuns(a)],
  ["get_run", "Get one run", { id: z.number().int() }, (t, a) => t.getRun(a)],
  ["list_downloads", "List downloads, optionally filtered by state", {
    state: z.string().optional(), limit: limitSchema(),
  }, (t, a) => t.listDownloads(a)],
  ["retry_download", "Requeue a download", { id: z.number().int() }, (t, a) => t.retryDownload(a)],
  ["cancel_download", "Cancel a download", { id: z.number().int() }, (t, a) => t.cancelDownload(a)],
  ["list_relays", "List relay jobs, optionally filtered by state", {
    state: z.string().optional(), limit: limitSchema(),
  }, (t, a) => t.listRelays(a)],
  ["get_relay", "Get one relay job", { id: z.number().int() }, (t, a) => t.getRelay(a)],
  ["retry_relay", "Requeue a relay job", { id: z.number().int() }, (t, a) => t.retryRelay(a)],
  ["cancel_relay", "Cancel a relay job", { id: z.number().int() }, (t, a) => t.cancelRelay(a)],
  ["get_health", "Provider health plus queued and in-flight download/relay counts", {}, (t) => t.getHealth()],
  // 账号面：登录、上传凭据、检查、启停。凭据只进不出 —— 返回里永远没有 cookie。
  ["check_account", "Check one account's credential with its provider and refresh quota/status", {
    id: z.number().int(),
  }, (t, a) => t.checkAccount(a)],
  ["create_account", "Create an account from a cookie (confirm must be \"provider:name\"); the cookie is verified, encrypted and never returned", {
    provider: z.string(), name: z.string(), cookie: z.string(), confirm: z.string(),
  }, (t, a) => t.createAccount(a)],
  ["upload_account_credential", "Replace an account's cookie (confirm must be \"provider:accountId\"); verified before it is stored, never returned", {
    id: z.number().int(), cookie: z.string(), confirm: z.string(),
  }, (t, a) => t.uploadAccountCredential(a)],
  ["toggle_account_status", "Disable an account or bring it back (never touches the credential)", {
    id: z.number().int(),
  }, (t, a) => t.toggleAccountStatus(a)],
  ["start_account_login", "Start a QR login: returns a short-lived token plus the QR image; poll get_account_login until confirmed", {
    provider: z.string().optional(),
  }, (t, a) => t.startAccountLogin(a)],
  ["get_account_login", "Poll a QR login; on confirmation the credential is stored on the account (or a new one) and never echoed", {
    provider: z.string().optional(), token: z.string(), accountId: z.number().int().optional(),
  }, (t, a) => t.getAccountLogin(a)],
  ["check_provider", "Ask a provider adapter for its health", { provider: z.string() }, (t, a) => t.checkProvider(a)],
  ["list_audit", "Read the audit log (read-only, newest first, paged)", {
    limit: limitSchema(), offset: z.number().int().min(0).optional(),
    actor: z.string().optional(), action: z.string().optional(),
    result: z.enum(["ok", "denied", "error", "accepted"]).optional(),
  }, (t, a) => t.listAudit(a)],

  // Own-drive files, all scoped by provider + account
  ["list_files", "List own-drive entries under a path", {
    ...accountScope, path: z.string().optional(), page: z.number().int().min(1).optional(),
    pageSize: pageSizeSchema(),
  }, (t, a) => t.listFiles(a)],
  ["get_file_meta", "Get metadata for own-drive paths", {
    ...accountScope, paths: paths(),
  }, (t, a) => t.getFileMeta(a)],
  ["search_drive", "Search the drive by keyword through Baidu /api/search (fast, server-side); returns one page plus total/hasMore/nextOffset", {
    ...accountScope,
    keyword: z.string(),
    path: z.string().optional(),
    limit: z.number().int().min(1).max(100).optional(),
    offset: z.number().int().min(0).optional(),
  }, (t, a) => t.searchDrive(a)],
  ["sweep_search_index", "Run one index sweep now (records what the drive says for a set of keywords); returns how many keywords were asked and how many hits came back", {
    provider: z.string().optional(),
    accountId: z.number().int().optional(),
    keywords: z.array(z.string()).optional(),
    limit: z.number().int().min(1).max(48).optional(),
  }, (t, a) => t.sweepSearchIndex(a)],
  ["list_recycle", "List the recycle bin", {
    ...accountScope, limit: z.number().int().optional(),
  }, (t, a) => t.listRecycle(a)],
  ["restore_recycle", "Restore recycle-bin entries by fs_id (confirm must be true)", {
    ...accountScope, ids: z.array(z.string()), confirm: z.boolean(),
  }, (t, a) => t.restoreRecycle(a)],
  ["purge_recycle", "Permanently delete recycle-bin entries by fs_id (confirm must be true)", {
    ...accountScope, ids: z.array(z.string()).min(1), confirm: z.boolean(),
  }, (t, a) => t.purgeRecycle(a)],
  ["clear_recycle", "Empty the whole recycle bin (confirm must be true)", {
    ...accountScope, confirm: z.boolean(),
  }, (t, a) => t.clearRecycle(a)],
  ["revert_revision", "Revert one file to a previous revision — overwrites the current copy (confirm must be true)", {
    ...accountScope, path: z.string(), fsId: z.string(), revision: z.number().int(), confirm: z.boolean(),
  }, (t, a) => t.revertRevision(a)],
  ["list_revisions", "List one file's version history", {
    ...accountScope, path: z.string(), fsId: z.string(), limit: z.number().int().optional(),
  }, (t, a) => t.listRevisions(a)],
  ["file_info", "Full metadata for one entry, including dlink", {
    ...accountScope, fsId: z.string(),
  }, (t, a) => t.fileInfo(a)],
  ["search_files", "Search own-drive filenames, walking at most `depth` levels", {
    ...accountScope, query: z.string(), path: z.string().optional(), depth: z.number().int().optional(),
  }, (t, a) => t.searchFiles(a)],
  ["mkdir", "Create an own-drive directory", { ...accountScope, path: z.string() }, (t, a) => t.mkdir(a)],
  ["rename", "Rename or move an own-drive entry (confirm must be true)", {
    ...accountScope, from: z.string(), to: z.string(), confirm: z.boolean(),
  }, (t, a) => t.rename(a)],
  ["copy", "Copy an own-drive entry (confirm must be true)", {
    ...accountScope, from: z.string(), to: z.string(), confirm: z.boolean(),
  }, (t, a) => t.copy(a)],
  ["remove", "Remove own-drive entries (confirm must equal the comma-joined paths)", {
    ...accountScope, paths: paths(), confirm: z.string(),
  }, (t, a) => t.remove(a)],
  ["create_share", "Create a share for own-drive paths (confirm must be true)", {
    ...accountScope,
    paths: paths(),
    periodDays: z.number().int().optional(),
    password: z.string().optional(),
    confirm: z.boolean(),
  }, (t, a) => t.createShare(a)],
  ["list_shares", "List shares of an account", { ...accountScope }, (t, a) => t.listShares(a)],
  ["cancel_share", "Cancel shares (confirm must equal the comma-joined share ids)", {
    ...accountScope, shareIds: z.array(z.string()).min(1), confirm: z.string(),
  }, (t, a) => t.cancelShare(a)],
  ["preview_subscription", "Read-only preview: list a subscription's share contents and mark which keys are already known", {
    subscriptionId: z.number().int(),
  }, (t, a) => t.previewSubscription(a)],
  // 「这条订阅到底发现/保存了哪些文件」—— list_runs 只给计数，调用方要路径。
  // discovered 与 all 是同一批行：items 表里只有已发现的条目。
  ["list_items", "List one subscription's discovered items with the paths they were saved to (read-only; no saved_at column exists, saved_path does)", {
    subscriptionId: z.number().int(),
    filter: z.enum(["all", "discovered", "saved", "downloaded", "failed"]).optional(),
    limit: z.number().int().min(1).max(500).optional(),
    offset: z.number().int().min(0).optional(),
  }, (t, a) => t.listItems(a)],
  ["transfer_share_items", "Transfer specific share keys (by subscriptionId, which supplies url/pwd/target) — confirm must equal the comma-joined keys", {
    subscriptionId: z.number().int().optional(),
    provider: z.string().optional(),
    accountId: z.number().int().optional(),
    shareUrl: z.string().optional(),
    pwd: z.string().optional(),
    remoteKeys: z.array(z.string()).min(1),
    targetDir: z.string().optional(),
    confirm: z.string(),
  }, (t, a) => t.transferShareItems(a)],
  ["enqueue_download", "Queue own-drive paths for download to the NAS (confirm must equal the comma-joined paths)", {
    ...accountScope,
    paths: paths(),
    confirm: z.string(),
  }, (t, a) => t.enqueueDownload(a)],
  ["upload_local", "Upload a local file under UPLOAD_ROOTS (confirm must be true)", {
    ...accountScope, localPath: z.string(), targetPath: z.string(), confirm: z.boolean(),
  }, (t, a) => t.uploadLocal(a)],
  ["get_upload_status", "Get the state and byte progress of an own-drive upload handle", {
    ...accountScope, handle: z.string(),
  }, (t, a) => t.getUploadStatus(a)],

  // 批次唤醒（设计 §7）。token 只写不读：没有任何参数或返回值带明文。
  ["list_wakers", "List batch-wake targets (tokens are never returned; hasToken says whether one is set)", {}, (t) => t.listWakers()],
  ["list_wake_tasks", "List event tasks: the scope, skill and template a group of wake targets shares", {}, (t) => t.listWakeTasks()],
  ["add_wake_task", "Add an event task. Its subscriptionIds/tagGroups/skill/template are the defaults for every waker linked to it", {
    name: z.string().min(1).max(100),
    description: z.string().max(500).optional(),
    skill: z.string().max(200).optional(),
    template: z.string().max(TEMPLATE_MAX_LENGTH).optional(),
    subscriptionIds: z.array(z.number().int()).optional()
      .describe("任务的订阅范围；不限定就不要传（空数组会被拒）"),
    tagGroups: z.array(z.array(z.string())).optional()
      .describe("按标签限定唤醒范围：外层 OR、内层 AND，例如 [[\"杂志\"],[\"视频\",\"4K\"]]；与 subscriptionIds 取并集；空数组会被拒"),
    onSaved: z.boolean().optional(),
    onDownloaded: z.boolean().optional(),
    minItems: z.number().int().min(1).max(1000).optional(),
    enabled: z.boolean().optional(),
  }, (t, a) => t.addWakeTask(a)],
  ["update_wake_task", "Edit an event task (only the fields given change). A waker that sets its own value keeps it", {
    id: z.number().int(),
    name: z.string().min(1).max(100).optional(),
    description: z.string().max(500).optional(),
    skill: z.string().max(200).optional(),
    template: z.string().max(TEMPLATE_MAX_LENGTH).optional(),
    subscriptionIds: z.array(z.number().int()).optional(),
    tagGroups: z.array(z.array(z.string())).optional()
      .describe("按标签限定唤醒范围：外层 OR、内层 AND，例如 [[\"杂志\"],[\"视频\",\"4K\"]]；与 subscriptionIds 取并集；空数组会被拒"),
    onSaved: z.boolean().optional(),
    onDownloaded: z.boolean().optional(),
    minItems: z.number().int().min(1).max(1000).optional(),
    enabled: z.boolean().optional(),
  }, (t, a) => t.updateWakeTask(a)],
  ["delete_wake_task", "Delete an event task; its wakers stay and fall back to their own settings", {
    id: z.number().int(),
  }, (t, a) => t.deleteWakeTask(a)],
  ["add_waker", "Add a batch-wake target: after a batch of runs, wake this intercom session, a Hermes run or any HTTP endpoint", {
    name: z.string().min(1).max(100),
    kind: z.enum(["intercom", "hermes", "generic"]),
    url: z.string().min(1),
    description: z.string().max(500).optional(),
    skill: z.string().max(200).optional(),
    template: z.string().max(TEMPLATE_MAX_LENGTH).optional(),
    token: z.string().optional(),
    target: z.string().max(300).optional(),
    headers: z.record(z.string()).optional(),
    onSaved: z.boolean().optional()
      .describe("留空则继承事件任务的；传 true/false 覆盖自己这一份"),
    onDownloaded: z.boolean().optional()
      .describe("留空则继承事件任务的"),
    taskId: z.number().int().nullable().optional()
      .describe("挂到哪个事件任务下；范围/skill/模板默认继承该任务，自己不填就用任务的。null 表示不挂任务"),
    subscriptionIds: z.array(z.number().int()).optional()
      .describe("不限定订阅就不要传 subscriptionIds；空数组不等于全部（会被拒）"),
    tagGroups: z.array(z.array(z.string())).optional()
      .describe("按标签限定唤醒范围：外层 OR、内层 AND，例如 [[\"杂志\"],[\"视频\",\"4K\"]]；与 subscriptionIds 取并集；空数组会被拒"),
    minItems: z.number().int().min(1).max(1000).optional(),
    enabled: z.boolean().optional(),
  }, (t, a) => t.addWaker(a)],
  ["update_waker", "Edit a batch-wake target (only the fields given change; token is write-only)", {
    id: z.number().int(),
    name: z.string().min(1).max(100).optional(),
    kind: z.enum(["intercom", "hermes", "generic"]).optional(),
    url: z.string().min(1).optional(),
    description: z.string().max(500).optional(),
    skill: z.string().max(200).optional(),
    template: z.string().max(TEMPLATE_MAX_LENGTH).optional(),
    token: z.string().optional(),
    target: z.string().max(300).optional(),
    headers: z.record(z.string()).optional(),
    onSaved: z.boolean().optional()
      .describe("留空则继承事件任务的；传 true/false 覆盖自己这一份"),
    onDownloaded: z.boolean().optional()
      .describe("留空则继承事件任务的"),
    taskId: z.number().int().nullable().optional()
      .describe("挂到哪个事件任务下；范围/skill/模板默认继承该任务，自己不填就用任务的。null 表示不挂任务"),
    subscriptionIds: z.array(z.number().int()).optional()
      .describe("不限定订阅就不要传 subscriptionIds；空数组不等于全部（会被拒）"),
    tagGroups: z.array(z.array(z.string())).optional()
      .describe("按标签限定唤醒范围：外层 OR、内层 AND，例如 [[\"杂志\"],[\"视频\",\"4K\"]]；与 subscriptionIds 取并集；空数组会被拒"),
    minItems: z.number().int().min(1).max(1000).optional(),
    enabled: z.boolean().optional(),
  }, (t, a) => t.updateWaker(a)],
  ["delete_waker", "Delete a batch-wake target and keep its delivery history", {
    id: z.number().int(),
  }, (t, a) => t.deleteWaker(a)],
  ["test_waker", "Send one test wake to a target now (it really posts to the configured url) and return the HTTP outcome", {
    id: z.number().int(),
    text: z.string().max(2000).optional(),
  }, (t, a) => t.testWaker(a)],
  ["list_wake_deliveries", "List batch-wake deliveries with HTTP status, duration, error and the body that was sent", {
    wakerId: z.number().int().optional(),
    batchId: z.string().max(100).optional(),
    limit: limitSchema(),
  }, (t, a) => t.listWakeDeliveries(a)],
];
