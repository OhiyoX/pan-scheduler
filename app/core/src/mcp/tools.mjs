import { posix } from "node:path";
import { lstat } from "node:fs/promises";
import { collectDirs, rankDirs } from "../domain/dir-suggest.mjs";
import * as accountsRepo from "../db/repositories/accounts.mjs";
import * as auditRepo from "../db/repositories/audit.mjs";
import { compileFilters, validateFilters } from "../domain/subscription-filters.mjs";
import { keywordPlan, searchAndIndex } from "../domain/drive-search.mjs";
import * as downloadsRepo from "../db/repositories/downloads.mjs";
import * as itemsRepo from "../db/repositories/items.mjs";
import * as providersRepo from "../db/repositories/providers.mjs";
import * as relaysRepo from "../db/repositories/relays.mjs";
import * as runsRepo from "../db/repositories/runs.mjs";
import * as subsRepo from "../db/repositories/subscriptions.mjs";
import * as wakersRepo from "../db/repositories/wakers.mjs";
import * as wakeTasksRepo from "../db/repositories/wake-tasks.mjs";
import { deriveKeys, decryptText, encryptText } from "../auth/crypto.mjs";
import { renderWakeText, sendWake, assertWakerReady, validateTemplate } from "../pipeline/batch-wake.mjs";
import { collectSubscriptionValues, validateSubscription } from "../domain/subscription-validation.mjs";
import {
  assertDownloadCancelable,
  assertDownloadRetryable,
  assertRelayCancelable,
  assertRelayRetryable,
} from "../domain/job-state.mjs";
import { planManualTransfer, resolveMode } from "../domain/transfer-layout.mjs";
import { placementIndexFor } from "../pipeline/placement-service.mjs";
import { PLACEMENT_ALGORITHM, placeFile } from "../domain/placement.mjs";
import { createFileAccess } from "../pan/file-access.mjs";
import { safeRemotePath } from "../util/paths.mjs";
import { HubError, NotFound } from "../util/errors.mjs";
import {
  accountVisible, subscriptionVisible, visibleAccountIds,
} from "./visibility.mjs";

// Hard cap on one search sweep: an unbounded walk of a large drive would hold
// the adapter for minutes and return a payload no agent can use.
const SEARCH_LIMIT = 2000;
const SEARCH_PAGE_SIZE = 200;
const SEARCH_MAX_DEPTH = 5;
const SEARCH_MAX_PAGES_PER_DIR = 20;
const SEARCH_MAX_LISTINGS = 500;

const LIST_LIMIT_MAX = 200;
const LIST_LIMIT_DEFAULT = 50;
const PAGE_SIZE_MAX = 200;
const PAGE_SIZE_DEFAULT = 100;

// Columns an update may clear with null; every other subscriptions column is
// NOT NULL, so a null there is "leave it alone" rather than a write.
const NULLABLE_SUBSCRIPTION_COLUMNS = new Set(["source_save_dir", "download_subdir"]);

// `limit` used to be forwarded raw, and SQLite reads `LIMIT -1` as "no limit",
// so a negative value dumped the whole table. Every listing tool clamps now.
function clamp(value, { min, max, fallback }) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(number)));
}

// Share links can embed the extraction code (`?pwd=abcd`); the URL stays
// callable for the operator but the secret never leaves the box.
function redactShareUrl(value) {
  return String(value ?? "").replace(/([?&]pwd=)[^&#]*/gi, "$1***");
}

function parseJsonObject(raw) {
  try {
    const parsed = JSON.parse(raw || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function providerView(row, registry) {
  const manifest = parseJsonObject(row.manifest_json);
  const capabilities = Array.isArray(manifest.capabilities) ? manifest.capabilities : [];
  return {
    provider: row.provider,
    displayName: row.display_name,
    status: row.status,
    capabilities,
    // `can()` only reflects the last refresh; a persisted capability whose
    // provider is down is listed but not available.
    available: Object.fromEntries(
      capabilities.map((capability) => [capability, Boolean(registry?.can?.(row.provider, capability))]),
    ),
    lastSeenAt: row.last_seen_at,
    error: row.error,
  };
}

function accountView(row) {
  return {
    id: Number(row.id),
    name: row.name,
    provider: row.provider,
    status: row.status,
    quotaTotal: row.quota_total,
    quotaUsed: row.quota_used,
    lastCheckedAt: row.last_checked_at,
  };
}

// filters_json 在库里是字符串，在外面一律是对象；解析失败当「没有规则」，
// 因为一条坏 JSON 不该让整张订阅列表读不出来。
function filtersView(raw) {
  if (!raw) return null;
  if (typeof raw === "object") return raw;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && Object.keys(parsed).length ? parsed : null;
  } catch {
    return null;
  }
}

function tagsView(raw) {
  try {
    const parsed = JSON.parse(raw || "[]");
    return Array.isArray(parsed) ? parsed.map((tag) => String(tag)) : [];
  } catch {
    return [];
  }
}

function subscriptionView(row) {
  return {
    id: Number(row.id),
    name: row.name,
    sourceProvider: row.source_provider,
    sourceAccountId: Number(row.source_account_id),
    targetProvider: row.target_provider,
    targetAccountId: Number(row.target_account_id),
    shareUrl: redactShareUrl(row.share_url),
    targetDir: row.target_dir,
    sourceSaveDir: row.source_save_dir,
    transferMode: row.transfer_mode,
    mode: resolveMode(row),
    status: row.status,
    statusReason: row.status_reason,
    enabled: Boolean(row.enabled),
    cron: row.cron,
    downloadEnabled: Boolean(row.download_enabled),
    downloadSubdir: row.download_subdir,
    dedupeByMd5: Boolean(row.dedupe_by_md5),
    // include/exclude 是订阅的一部分，读的时候必须看得见，否则 agent 无法判断
    // 「为什么这个文件没被存」。
    filters: filtersView(row.filters_json),
    tags: tagsView(row.tags_json),
    placementMode: row.placement_mode ?? "suggest",
    nextRunAt: row.next_run_at,
    lastRunAt: row.last_run_at,
  };
}

function downloadView(row) {
  return {
    id: Number(row.id),
    itemId: Number(row.item_id),
    provider: row.provider,
    accountId: Number(row.account_id),
    remotePath: row.remote_path,
    state: row.state,
    bytesDone: row.bytes_done,
    bytesTotal: row.bytes_total,
    speedBps: row.speed_bps,
    attempts: row.attempts,
    nextRetryAt: row.next_retry_at,
    localPath: row.local_path,
    error: row.error,
  };
}

function relayView(row) {
  return {
    id: Number(row.id),
    itemId: Number(row.item_id),
    subscriptionId: Number(row.subscription_id),
    sourceProvider: row.source_provider,
    sourceAccountId: Number(row.source_account_id),
    targetProvider: row.target_provider,
    targetAccountId: Number(row.target_account_id),
    sourcePath: row.source_path,
    targetPath: row.target_path,
    state: row.state,
    bytesDone: row.bytes_done,
    bytesTotal: row.bytes_total,
    attempts: row.attempts,
    nextRetryAt: row.next_retry_at,
    error: row.error,
  };
}

// One discovered item, as an external caller needs it: which file, from where,
// and where it landed. There is no saved_at column; saved_path is the proof.
function itemView(row) {
  return {
    remote_key: String(row.remote_key),
    path: row.source_path,
    name: row.name,
    size: Number(row.size) || 0,
    is_dir: Boolean(row.is_dir),
    discovered_at: row.first_seen_at,
    saved_path: row.saved_path ?? null,
    save_status: row.save_status,
    download_state: row.download_status,
  };
}

function runView(row) {
  return {
    id: Number(row.id),
    subscriptionId: row.subscription_id === null ? null : Number(row.subscription_id),
    trigger: row.trigger,
    status: row.status,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    stats: parseJsonObject(row.stats_json),
    error: row.error,
  };
}

// A lexical prefix check alone accepts `/uploads/../../proc/self/environ`, and
// the adapter does no containment of its own. Reject the traversal input before
// comparing, then normalise so a trailing slash or a doubled separator still
// resolves to the same root.
function unsafeLocalPath(value) {
  if (typeof value !== "string" || value.length === 0) return true;
  if (value.includes("\\")) return true;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) return true;
  return value.split("/").some((segment) => segment === "." || segment === "..");
}

function normalizeRoot(value) {
  const raw = String(value ?? "");
  if (!raw) return "";
  const normalized = posix.normalize(raw);
  return normalized.replace(/\/+$/, "");
}

// A path is allowed when it is exactly a configured root or lives below one.
// The trailing-slash comparison keeps `/uploads-evil` out of `/uploads`.
// Returns the matched root so the caller can translate the core path into the
// path the adapter sees for that mount.
function matchUploadRoot(localPath, roots) {
  if (!Array.isArray(roots) || roots.length === 0) return null;
  if (unsafeLocalPath(localPath)) return null;
  const target = posix.normalize(localPath);
  if (!target || target === ".") return null;
  for (const root of roots) {
    const base = normalizeRoot(root);
    // A root of "/" normalises to an empty string and stays a denial.
    if (!base) continue;
    if (target === base || target.startsWith(`${base}/`)) return { root: base, target };
  }
  return null;
}

// The adapter mounts the core's upload dir somewhere else (`/uploads` in
// compose), so the core path (`/data/tmp/x.mkv`) must be rewritten relative to
// the matched root before it is sent. Forwarding it unchanged named a file the
// adapter could never see.
function adapterUploadPath(localPath, { root, target }, adapterRoot) {
  const base = normalizeRoot(adapterRoot) || "/uploads";
  const relative = posix.relative(root, target);
  return relative ? posix.join(base, relative) : base;
}

// The pure half of upload_local: which configured root owns this path, and
// what path the adapter sees for it. Exported so the shipped
// `UPLOAD_ROOTS=/data/tmp` + `ADAPTER_UPLOAD_ROOT=/uploads` pair can be tested
// without creating files at a production path.
export function resolveUploadPath(localPath, roots, adapterRoot) {
  const match = matchUploadRoot(localPath, roots);
  if (!match) return null;
  return {
    localPath: match.target,
    adapterPath: adapterUploadPath(localPath, match, adapterRoot),
  };
}

export function createTools({
  db, actor, registry, runner, config = {}, decryptCredential, principal = null,
}) {
  const write = (action, payload, result = "ok") => auditRepo.write(db, { actor, action, payload, result });

  // Account isolation is resolved once per call (design §8.4). NULL = every
  // account; [] = none. OAuth principals come from a live users read, so an
  // admin edit takes effect on the very next call.
  const accountIds = visibleAccountIds(db, principal);
  const requireVisibleAccount = (id) => {
    if (!accountVisible(accountIds, id)) throw new NotFound(`account ${id} not found`);
  };
  // A hidden row answers exactly like a missing one: no existence leak.
  const requireVisibleBoth = (row, label, id) => {
    if (!subscriptionVisible(accountIds, row)) throw new NotFound(`${label} ${id} not found`);
    return row;
  };
  const requireVisibleSubscription = (row) => requireVisibleBoth(row, "subscription", row?.id);
  const requireVisibleRelay = (row) => requireVisibleBoth(row, "relay", row?.id);

  const needConfirm = (confirm, expected) => {
    if (confirm !== expected) {
      throw new HubError("CONFIRM_REQUIRED", `confirm must be ${JSON.stringify(expected)}`, 400);
    }
  };

  const assertSubscriptionValid = (values, options = {}) => {
    const result = validateSubscription(db, values, { registry, ...options });
    const messages = Object.values(result.errors);
    if (messages.length) {
      const error = new HubError("VALIDATION_ERROR", messages.join(" "), 422);
      error.details = result.errors;
      throw error;
    }
    return result;
  };

  // filters 的形状校验只在这里做一次：表单与 MCP 都走同一个 validateFilters，
  // 非法正则不能悄悄变成「全放行」或「全拦住」。
  const filterValues = (input) => {
    if (input === undefined) return undefined;
    const verdict = validateFilters(input ?? {});
    if (!verdict.ok) {
      const error = new HubError("VALIDATION_ERROR", Object.values(verdict.errors).join(" "), 422);
      error.details = verdict.errors;
      throw error;
    }
    return verdict.value;
  };

  // 订阅标签：去空白、去重，空数组表示「清空标签」（与 subscriptionIds 不同，
  // 清空标签是合理操作，不是配置错误）。
  const tagsValue = (input) => {
    if (input === undefined) return undefined;
    if (!Array.isArray(input)) throw new HubError("VALIDATION_ERROR", "tags 必须是字符串数组", 422);
    const list = [...new Set(input.map((tag) => String(tag).trim()).filter(Boolean))];
    if (list.length > 50) throw new HubError("VALIDATION_ERROR", "标签最多 50 个", 422);
    if (list.some((tag) => tag.length > 40)) throw new HubError("VALIDATION_ERROR", "单个标签最长 40 字符", 422);
    return list;
  };

  const encryptPwd = (pwd) => {
    if (!pwd) return null;
    if (!config.appSecret) {
      throw new HubError("CONFIG_ERROR", "APP_SECRET is required to store a share password", 500);
    }
    return encryptText(deriveKeys(config.appSecret).cookieKey, pwd);
  };

  // 唤醒条目的 token 只写不读：密文入库，明文只在那一次发送的请求头里。
  const wakerKey = () => {
    if (!config.appSecret) {
      throw new HubError("CONFIG_ERROR", "APP_SECRET is required to store a waker token", 500);
    }
    return deriveKeys(config.appSecret).wakerKey;
  };
  const encryptWakerToken = (token) => (token ? encryptText(wakerKey(), String(token)) : null);

  // Provider-scoped resolution is shared with the web file routes so the two
  // surfaces can never drift on status or capability checks.
  const { connect, ownCall } = createFileAccess({ db, registry, decryptCredential });

  const entriesOf = (data) => (Array.isArray(data?.entries) ? data.entries : []);
  const remotePath = (value, label = "路径") => safeRemotePath(String(value ?? ""), { label });
  const remotePaths = (list, label = "路径") => list.map((value) => remotePath(value, label));

  return {
    // ---- read-only ----------------------------------------------------
    listProviders() {
      return providersRepo.list(db).map((row) => providerView(row, registry));
    },
    getProvider({ provider }) {
      const row = providersRepo.get(db, provider);
      if (!row) throw new NotFound(`provider ${provider} not found`);
      return providerView(row, registry);
    },
    listAccounts() {
      return accountsRepo.list(db, { accountIds }).map(accountView);
    },
    getAccount({ id }) {
      const row = accountsRepo.get(db, Number(id));
      if (!row) throw new NotFound(`account ${id} not found`);
      requireVisibleAccount(row.id);
      return accountView(row);
    },
    listSubscriptions() {
      return subsRepo.list(db, { accountIds }).map(subscriptionView);
    },
    getSubscription({ id }) {
      const row = subsRepo.get(db, Number(id));
      if (!row) throw new NotFound(`subscription ${id} not found`);
      requireVisibleSubscription(row);
      return subscriptionView(row);
    },
    // Where a new subscription should save: the directories this hub already
    // uses, ranked against the title. Same scoring the web form uses, so an
    // agent creating a subscription lands in the same folder a person would.
    // ---- placement: proposals for an agent, decisions recorded with a label ---
    suggestPlacement({ subscriptionId, keys = null } = {}) {
      const sub = subsRepo.get(db, Number(subscriptionId));
      if (!sub) throw new NotFound("订阅不存在");
      requireVisibleSubscription(sub);
      const rows = itemsRepo.placementOf(db, sub.id, keys);
      if (!rows.length) return { algorithm: PLACEMENT_ALGORITHM, coverage: { dirs: 0 }, items: [] };
      const index = placementIndexFor(db, sub);
      return {
        algorithm: PLACEMENT_ALGORITHM,
        coverage: { dirs: index.count },
        items: rows.map((row) => ({
          key: row.remote_key,
          name: row.name,
          savedPath: row.saved_path,
          decided: row.save_target ?? null,
          candidates: placeFile(row.name ?? "", index).candidates,
        })),
      };
    },
    applyPlacement({ subscriptionId, targets = {}, confirm } = {}) {
      const sub = subsRepo.get(db, Number(subscriptionId));
      if (!sub) throw new NotFound("订阅不存在");
      requireVisibleSubscription(sub);
      const entries = Object.entries(targets ?? {});
      // The confirm value is the number of decisions, so a mis-serialised batch
      // cannot quietly write one target for every file.
      if (String(confirm) !== String(entries.length)) {
        throw new HubError("CONFIRM_REQUIRED", `确认值必须等于 targets 的数量（${entries.length}）。`, 400);
      }
      const own = new Map(itemsRepo.placementOf(db, sub.id).map((row) => [String(row.remote_key), row]));
      let applied = 0;
      for (const [key, dir] of entries) {
        const row = own.get(String(key));
        if (!row) throw new HubError("VALIDATION_ERROR", `remote_key ${key} 不属于该订阅。`, 422);
        let path = String(dir ?? "").trim();
        if (path && !path.startsWith("/")) throw new HubError("VALIDATION_ERROR", "目标目录必须是绝对路径。", 422);
        if (path) {
          try {
            path = safeRemotePath(path, { label: "目标目录" });
          } catch (error) {
            throw new HubError("VALIDATION_ERROR", error.message, 422);
          }
        }
        itemsRepo.setSaveTarget(db, row.id, { dir: path || null, by: "agent" });
        applied += 1;
      }
      auditRepo.write(db, {
        actor: "agent", action: "placement.apply", payload: { subscriptionId: sub.id, applied }, result: "ok",
      });
      return { applied, targetBy: "agent" };
    },
    suggestSaveDirs({ name = "", limit = 10 } = {}) {
      const ranked = rankDirs(collectDirs(db, { accountIds }), String(name), {
        limit: clamp(limit, { min: 1, max: 50, fallback: 10 }),
      });
      return ranked.map((targetDir, index) => ({ targetDir, rank: index + 1 }));
    },
    listRuns({ limit = LIST_LIMIT_DEFAULT } = {}) {
      return runsRepo.list(db, clamp(limit, {
        min: 1, max: LIST_LIMIT_MAX, fallback: LIST_LIMIT_DEFAULT,
      }), { accountIds }).map(runView);
    },
    getRun({ id }) {
      const row = runsRepo.get(db, Number(id));
      if (!row) throw new NotFound(`run ${id} not found`);
      // A run follows its subscription. When isolation is active, an orphaned
      // run (subscription_id NULL after the subscription was deleted) has no
      // visible owner, so it is hidden instead of leaking across accounts.
      if (accountIds !== null) {
        const sub = row.subscription_id === null || row.subscription_id === undefined
          ? null
          : subsRepo.get(db, Number(row.subscription_id));
        if (!subscriptionVisible(accountIds, sub)) throw new NotFound(`run ${id} not found`);
      }
      return runView(row);
    },
    listDownloads({ state = null, limit = LIST_LIMIT_DEFAULT } = {}) {
      return downloadsRepo.list(db, {
        state: state || null,
        accountIds,
        limit: clamp(limit, { min: 1, max: LIST_LIMIT_MAX, fallback: LIST_LIMIT_DEFAULT }),
      }).map(downloadView);
    },
    listRelays({ state = null, limit = LIST_LIMIT_DEFAULT } = {}) {
      return relaysRepo.list(db, {
        state: state || null,
        accountIds,
        limit: clamp(limit, { min: 1, max: LIST_LIMIT_MAX, fallback: LIST_LIMIT_DEFAULT }),
      }).map(relayView);
    },
    getRelay({ id }) {
      const row = relaysRepo.get(db, Number(id));
      if (!row) throw new NotFound(`relay ${id} not found`);
      requireVisibleRelay(row);
      return relayView(row);
    },
    getHealth() {
      const providers = typeof registry?.list === "function" ? registry.list() : [];
      const down = providers.filter((item) => item.status !== "ok").length;
      return {
        status: down > 0 ? "degraded" : "ok",
        providers: {
          total: providers.length,
          ok: providers.length - down,
          down,
          entries: providers,
        },
        downloads: {
          queued: downloadsRepo.count(db, { state: "queued", accountIds }),
          inFlight: downloadsRepo.count(db, { state: ["running", "downloading"], accountIds }),
          failed: downloadsRepo.count(db, { state: "failed", accountIds }),
        },
        relays: {
          queued: relaysRepo.count(db, { state: "queued", accountIds }),
          inFlight: relaysRepo.count(db, { state: ["downloading", "uploading"], accountIds }),
          failed: relaysRepo.count(db, { state: "failed", accountIds }),
        },
      };
    },

    // ---- subscriptions and runs ---------------------------------------
    createSubscription(input) {
      requireVisibleAccount(input.sourceAccountId);
      requireVisibleAccount(input.targetAccountId);
      // MCP callers may omit `cron`; the tool supplies the house default and
      // then runs the same validator as the web form, which requires one.
      const { values, nextRunAt } = assertSubscriptionValid(collectSubscriptionValues({
        source_provider: input.sourceProvider,
        source_account_id: input.sourceAccountId,
        target_provider: input.targetProvider,
        target_account_id: input.targetAccountId,
        name: input.name,
        share_url: input.shareUrl,
        target_dir: input.targetDir,
        source_save_dir: input.sourceSaveDir ?? "",
        transfer_mode: input.transferMode ?? "auto",
        keep_source_copy: input.keepSourceCopy === true,
        download_enabled: input.downloadEnabled !== false,
        download_subdir: input.downloadSubdir ?? "",
        dedupe_by_md5: input.dedupeByMd5 ? 1 : 0,
        cron: input.cron ?? "0 3 * * *",
      }), { mode: "create" });

      const filters = filterValues(input.filters);
      const tags = tagsValue(input.tags) ?? [];
      const id = subsRepo.create(db, {
        sourceProvider: values.source_provider,
        sourceAccountId: Number(values.source_account_id),
        targetProvider: values.target_provider,
        targetAccountId: Number(values.target_account_id),
        name: values.name,
        shareUrl: values.share_url,
        filters: filters ?? {},
        pwdEnc: encryptPwd(input.pwd),
        targetDir: values.target_dir,
        sourceSaveDir: values.source_save_dir || null,
        transferMode: values.transfer_mode,
        keepSourceCopy: values.keep_source_copy === true,
        cron: values.cron,
        downloadEnabled: values.download_enabled !== false,
        downloadSubdir: values.download_subdir || null,
        dedupeByMd5: values.dedupe_by_md5 ? 1 : 0,
        tags,
        enabled: true,
        status: "active",
        nextRunAt: null,
      });
      subsRepo.update(db, id, { next_run_at: nextRunAt });
      write("create_subscription", {
        id,
        sourceProvider: values.source_provider,
        sourceAccountId: Number(values.source_account_id),
        targetProvider: values.target_provider,
        targetAccountId: Number(values.target_account_id),
        targetDir: values.target_dir,
        sourceSaveDir: values.source_save_dir || null,
        transferMode: values.transfer_mode,
        cron: values.cron,
        filters: filters ?? null,
      });
      return { id, nextRunAt, filters: filters ?? null, tags };
    },
    updateSubscription({ id, ...input }) {
      const subId = Number(id);
      const row = subsRepo.get(db, subId);
      if (!row) throw new NotFound(`subscription ${subId} not found`);
      requireVisibleSubscription(row);

      // Only these fields may change through the API; providers, accounts,
      // name and share link stay untouched (they would change the identity the
      // scheduler and relay layout depend on).
      const columns = {
        targetDir: "target_dir",
        sourceSaveDir: "source_save_dir",
        transferMode: "transfer_mode",
        keepSourceCopy: "keep_source_copy",
        downloadEnabled: "download_enabled",
        downloadSubdir: "download_subdir",
        dedupeByMd5: "dedupe_by_md5",
        cron: "cron",
      };
      const changes = {};
      const partial = {};
      const provided = new Set();
      for (const [key, column] of Object.entries(columns)) {
        if (input[key] === undefined) continue;
        changes[column] = input[key];
        partial[column] = column === "source_save_dir" ? (input[key] ?? "") : input[key];
        provided.add(column);
      }

      // filters 不参与 validateSubscription（它不是订阅身份的一部分），
      // 单独校验后直接写列。传 {} 表示「清空规则」。
      const filters = filterValues(input.filters);
      if (filters !== undefined) changes.filters_json = filters;

      const tags = tagsValue(input.tags);
      if (tags !== undefined) changes.tags_json = tags;

      // 归位模式：off | suggest | apply。默认 suggest，只有显式传才改。
      if (input.placementMode !== undefined) {
        if (!["off", "suggest", "apply"].includes(input.placementMode)) {
          throw new HubError("VALIDATION_ERROR", "placementMode must be off, suggest or apply", 422);
        }
        changes.placement_mode = input.placementMode;
      }

      // The stored row fills every field the caller left out, then the shared
      // validator applies the create rules to the merged result. Write back the
      // validated (trimmed/normalised) values rather than the raw arguments.
      const { nextRunAt, values } = assertSubscriptionValid(partial, { mode: "update", existing: row });
      for (const [key, column] of Object.entries(columns)) {
        if (!provided.has(column) || input[key] === null) continue;
        const value = values[column];
        changes[column] = column === "source_save_dir" ? (value || null) : value;
      }

      // A null for a NOT NULL column never reaches the write. The validator
      // rejects null for the required fields; elsewhere it means "unchanged",
      // and writing it would collapse the update into an INTERNAL error.
      const writable = Object.fromEntries(
        Object.entries(changes)
          .filter(([column, value]) => value !== null || NULLABLE_SUBSCRIPTION_COLUMNS.has(column)),
      );

      // Saving a subscription is also the recovery path: clear the parked
      // status and re-arm the schedule. Pausing is only opt-in -- and it must
      // not unpark: pausing a dead link would otherwise report 正常 while the
      // share stays broken.
      const enabled = input.enabled === false ? 0 : 1;
      const keepParked = !enabled && row.status !== "active";
      subsRepo.update(db, subId, {
        ...writable,
        enabled,
        status: keepParked ? row.status : "active",
        status_reason: keepParked ? row.status_reason : null,
        // A paused row has no next run; leaving the old timestamp set would make
        // the schedule look armed while the scheduler skips it.
        next_run_at: enabled ? nextRunAt : null,
      });
      write("update_subscription", {
        id: subId,
        // The new values, not just the key names: none of these fields is a
        // secret, and an operator reading the audit needs to know what changed to.
        fields: writable,
        enabled: Boolean(enabled),
        nextRunAt,
      });
      return {
        id: subId, enabled: Boolean(enabled), status: "active", nextRunAt,
        filters: filters === undefined ? filtersView(row.filters_json) : filters,
        tags: tags === undefined ? tagsView(row.tags_json) : tags,
        placementMode: changes.placement_mode ?? row.placement_mode ?? "suggest",
      };
    },
    // 按条目操作：转存/下载指定的（或某个目录范围下的）条目。
    // 与页面共用同一条路径：只认这条订阅已发现的行，key/目录都不接受任意值。
    async subscriptionItemAction({ subscriptionId, action, keys = [], dirScopes = [], confirm }) {
      const subId = Number(subscriptionId);
      const sub = subsRepo.get(db, subId);
      if (!sub) throw new NotFound(`subscription ${subId} not found`);
      requireVisibleSubscription(sub);
      if (!["transfer", "download"].includes(action)) {
        throw new HubError("VALIDATION_ERROR", "action must be transfer or download", 422);
      }
      const wantedKeys = (Array.isArray(keys) ? keys : []).map((key) => String(key)).filter(Boolean);
      const scopes = (Array.isArray(dirScopes) ? dirScopes : [])
        .map((dir) => String(dir ?? "").trim())
        .filter((dir) => dir.startsWith("/"))
        .map((dir) => (dir.length > 1 ? dir.replace(/\/+$/, "") : dir));
      if (!wantedKeys.length && !scopes.length) {
        throw new HubError("VALIDATION_ERROR", "keys or dirScopes is required", 422);
      }
      needConfirm(confirm, Number(wantedKeys.length + scopes.length));

      const rows = db.prepare("SELECT * FROM items WHERE subscription_id=? AND is_dir=0").all(subId);
      const under = (path) => scopes.some((dir) => path === dir
        || path.startsWith(dir === "/" ? "/" : `${dir}/`));
      const picked = rows.filter((item) => {
        const key = String(item.remote_key);
        const path = String(item.source_path ?? "");
        return wantedKeys.includes(key) || (scopes.length > 0 && under(path));
      });
      if (!picked.length) {
        throw new HubError("VALIDATION_ERROR", "所选项都不属于这条订阅", 422);
      }

      if (action === "transfer") {
        const pending = picked.filter((item) => item.save_status !== "saved");
        if (!pending.length) return { subscriptionId: subId, action, saved: 0, note: "都已经是已存状态" };
        const mode = resolveMode(sub);
        if (mode === "relay") {
          if (!sub.source_save_dir) {
            throw new HubError("VALIDATION_ERROR", "中转订阅缺少暂存目录（source_save_dir）", 422);
          }
          await ownCall(sub.source_provider, Number(sub.source_account_id), "own.mkdir", "/v1/own/mkdir", {
            path: sub.source_save_dir,
          });
        }
        const pwd = sub.pwd_enc && decryptCredential ? decryptCredential(sub.pwd_enc) : null;
        const { client } = connect(sub.source_provider, sub.source_account_id, "share.transfer");
        const credential = decryptCredential(accountsRepo.get(db, Number(sub.source_account_id)).credential_enc);
        const result = await client.call("POST", "/v1/share/transfer", {
          credential,
          share_url: sub.share_url,
          pwd,
          remote_keys: pending.map((item) => String(item.remote_key)),
          target_dir: mode === "relay" ? sub.source_save_dir : sub.target_dir,
        });
        const saved = new Map((result?.saved ?? []).map((entry) => [String(entry.remote_key), entry.path]));
        for (const item of pending) {
          const path = saved.get(String(item.remote_key));
          if (!path) {
            itemsRepo.updateSave(db, item.id, { status: "failed", error: "所选条目未能转存（分享可能已变更）" });
            continue;
          }
          if (mode !== "relay") {
            itemsRepo.updateSave(db, item.id, { status: "saved", savedPath: path });
            continue;
          }
          const plan = planManualTransfer(sub, path, item.id);
          if (!plan.relay) {
            itemsRepo.updateSave(db, item.id, { status: "failed", error: plan.error });
            continue;
          }
          relaysRepo.create(db, {
            itemId: item.id,
            subscriptionId: sub.id,
            sourceProvider: sub.source_provider,
            sourceAccountId: sub.source_account_id,
            targetProvider: sub.target_provider,
            targetAccountId: sub.target_account_id,
            sourcePath: path,
            targetPath: plan.relay.targetPath,
            stagingPath: plan.relay.stagingPath,
          });
          itemsRepo.updateRelay(db, item.id, "queued", path);
        }
        write("transfer_selected_items", { id: subId, keys: pending.length, saved: saved.size, via: "mcp" });
        return { subscriptionId: subId, action, requested: picked.length, transferred: pending.length, saved: saved.size };
      }

      // download：只有已转存（有 saved_path）的条目能进队列。
      const downloadable = picked.filter((item) => item.save_status === "saved" && item.saved_path);
      let queued = 0;
      for (const item of downloadable) {
        downloadsRepo.create(db, {
          itemId: item.id,
          provider: sub.target_provider,
          accountId: Number(sub.target_account_id),
          remotePath: item.saved_path,
          state: "queued",
        });
        queued += 1;
      }
      write("download_selected_items", { id: subId, keys: queued, via: "mcp" });
      return {
        subscriptionId: subId, action, requested: picked.length, queued,
        skipped: picked.length - queued,
        note: downloadable.length ? null : "只有已转存的条目能下载",
      };
    },
    // 把这条订阅在源账号上登记/取消「原生订阅」（百度网盘的分享订阅）。
    async nativeSubscriptionAction({ subscriptionId, action }) {
      const subId = Number(subscriptionId);
      const sub = subsRepo.get(db, subId);
      if (!sub) throw new NotFound(`subscription ${subId} not found`);
      requireVisibleSubscription(sub);
      if (!["add", "cancel"].includes(action)) {
        throw new HubError("VALIDATION_ERROR", "action must be add or cancel", 422);
      }
      const pwd = sub.pwd_enc && decryptCredential ? decryptCredential(sub.pwd_enc) : null;
      const shareUrl = pwd ? { share_url: sub.share_url, pwd } : { share_url: sub.share_url };
      await ownCall(sub.source_provider, Number(sub.source_account_id), "share.subscribe", "/v1/share/subscribe", {
        action, share_urls: [shareUrl],
      });
      write(`native_subscribe_${action}`, { id: subId, name: sub.name, via: "mcp" });
      return { subscriptionId: subId, action };
    },
    // 从源账号的原生订阅批量建订阅。dryRun 默认 true：先看清会建哪几条、跳过哪几条。
    async importNativeSubscriptions({
      provider = null, accountId, picks = null, targetAccountId = null, targetDir = "/",
      cron = "0 3 * * *", enabled = true, downloadEnabled = false, dedupeByMd5 = false,
      filters = null, dryRun = true,
    }) {
      const account = accountsRepo.get(db, Number(accountId));
      if (!account) throw new NotFound(`account ${accountId} not found`);
      requireVisibleAccount(account.id);
      if (provider && account.provider !== provider) {
        throw new HubError("VALIDATION_ERROR", "account does not belong to that provider", 422);
      }
      if (!String(targetDir).startsWith("/")) {
        throw new HubError("VALIDATION_ERROR", "targetDir must start with /", 422);
      }
      const target = accountsRepo.get(db, Number(targetAccountId ?? accountId));
      if (!target) throw new NotFound("target account not found");
      requireVisibleAccount(target.id);
      const surlOf = (url) => {
        const match = /s\/([A-Za-z0-9_-]+)/.exec(String(url ?? ""));
        return match ? `surl:${match[1]}` : String(url ?? "");
      };
      const native = await ownCall(account.provider, Number(account.id), "share.subscribe", "/v1/share/subscribe/list", {});
      const nativeItems = Array.isArray(native?.items) ? native.items : [];
      const existing = new Set(subsRepo.list(db, { accountIds }).map((row) => surlOf(row.share_url)));
      const wanted = Array.isArray(picks) && picks.length
        ? new Set(picks.map((pick) => surlOf(pick)))
        : null;
      const nextFilters = filterValues(filters ?? undefined);
      const plan = [];
      const toCreate = [];
      for (const item of nativeItems) {
        const surl = surlOf(item.share_url);
        if (wanted && !wanted.has(surl)) continue;
        if (existing.has(surl)) {
          plan.push({ name: item.title || surl, shareUrl: item.share_url, action: "skip", reason: "已存在同一条订阅" });
          continue;
        }
        const values = {
          source_provider: account.provider,
          source_account_id: String(account.id),
          target_provider: target.provider,
          target_account_id: String(target.id),
          name: item.title || surl,
          share_url: item.share_url,
          pwd: item.pwd || "",
          target_dir: targetDir,
          cron,
          transfer_mode: "auto",
          keep_source_copy: false,
          download_enabled: downloadEnabled,
          download_subdir: "",
          dedupe_by_md5: dedupeByMd5 ? 1 : 0,
        };
        const validation = validateSubscription(db, values, { mode: "create", registry });
        if (Object.keys(validation.errors).length) {
          plan.push({ name: values.name, shareUrl: item.share_url, action: "skip", reason: Object.values(validation.errors)[0] });
          continue;
        }
        const entry = { name: validation.values.name, shareUrl: item.share_url, action: "create", nextRunAt: null };
        plan.push(entry);
        toCreate.push({
          ...entry,
          pwd: item.pwd || "",
          targetDir: validation.values.target_dir,
          cron: validation.values.cron,
          downloadEnabled: validation.values.download_enabled !== false,
          dedupeByMd5: validation.values.dedupe_by_md5 ? 1 : 0,
          nextRunAt: validation.nextRunAt ?? null,
        });
      }
      if (dryRun) {
        return {
          dryRun: true, provider: account.provider, accountId: Number(account.id),
          native: nativeItems.length, selected: plan.length,
          create: toCreate.length, skip: plan.length - toCreate.length,
          plan, note: "dryRun only: pass dryRun=false to create them",
        };
      }
      let created = 0;
      for (const entry of toCreate) {
        const id = subsRepo.create(db, {
          sourceProvider: account.provider,
          sourceAccountId: Number(account.id),
          targetProvider: target.provider,
          targetAccountId: Number(target.id),
          name: entry.name,
          shareUrl: entry.shareUrl,
          pwdEnc: entry.pwd ? encryptPwd(entry.pwd) : null,
          targetDir: entry.targetDir,
          sourceSaveDir: null,
          transferMode: "auto",
          keepSourceCopy: false,
          cron: entry.cron,
          filters: nextFilters ?? {},
          downloadEnabled: entry.downloadEnabled,
          downloadSubdir: null,
          dedupeByMd5: entry.dedupeByMd5,
          enabled,
          status: "active",
          nextRunAt: null,
        });
        subsRepo.update(db, id, { next_run_at: enabled ? entry.nextRunAt : null });
        created += 1;
      }
      write("import_native_subscriptions", {
        sourceAccountId: Number(account.id), targetAccountId: Number(target.id), created, via: "mcp",
      });
      return { dryRun: false, native: nativeItems.length, created, skipped: plan.length - created, plan };
    },

    // ---- 索引扫描 / 审计只读 / provider 检查 ---------------------------
    async sweepSearchIndex({ provider = null, accountId = null, keywords = null, limit = 24 }) {
      if (accountId !== null && accountId !== undefined) requireVisibleAccount(accountId);
      const accounts = accountsRepo.list(db, { accountIds }).filter((row) => row.status !== "disabled");
      const account = provider && accountId
        ? accounts.find((row) => row.provider === provider && Number(row.id) === Number(accountId))
        : accounts.find((row) => registry?.can?.(row.provider, "own.search"));
      if (!account) throw new HubError("VALIDATION_ERROR", "没有可用于搜索的账号", 422);
      if (typeof registry?.can === "function" && !registry.can(account.provider, "own.search")) {
        throw new HubError("CAPABILITY_UNSUPPORTED", `${account.provider} 不支持搜索`, 422);
      }
      const plan = Array.isArray(keywords) && keywords.length
        ? keywords.map((word) => String(word)).slice(0, limit)
        : keywordPlan(db, { limit, accountIds });
      let asked = 0;
      let failed = 0;
      let found = 0;
      for (const keyword of plan) {
        try {
          const one = await searchAndIndex({ ownCall }, db, {
            provider: account.provider, accountId: Number(account.id), keyword, source: "sweep",
          });
          asked += 1;
          found += (one.hits ?? []).length;
        } catch {
          failed += 1;
        }
      }
      write("search.sweep", { provider: account.provider, accountId: Number(account.id), asked, failed, found, via: "mcp" });
      return { provider: account.provider, accountId: Number(account.id), keywords: plan.length, asked, failed, found };
    },
    listAudit({ limit = 20, offset = 0, actor = null, action = null, result = null } = {}) {
      const size = Math.min(Math.max(Number(limit) || 20, 1), 100);
      const skip = Math.max(Number(offset) || 0, 0);
      const where = [];
      const args = [];
      if (actor) { where.push("actor=?"); args.push(String(actor)); }
      if (action) { where.push("action=?"); args.push(String(action)); }
      if (result) { where.push("result=?"); args.push(String(result)); }
      const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
      const total = Number(db.prepare(`SELECT COUNT(*) AS c FROM audit_log ${clause}`).get(...args).c);
      const rows = db.prepare(`SELECT id, actor, action, payload_json, result, created_at FROM audit_log ${clause}
        ORDER BY id DESC LIMIT ? OFFSET ?`).all(...args, size, skip);
      const entries = rows.map((row) => ({
        id: Number(row.id),
        actor: row.actor,
        action: row.action,
        result: row.result,
        payload: (() => { try { return JSON.parse(row.payload_json || "{}"); } catch { return {}; } })(),
        at: row.created_at,
      }));
      return {
        total, returned: entries.length, offset: skip,
        hasMore: skip + entries.length < total,
        nextOffset: skip + entries.length < total ? skip + entries.length : null,
        entries,
      };
    },
    async checkProvider({ provider }) {
      const row = providersRepo.get(db, provider);
      if (!row) throw new NotFound(`provider ${provider} not found`);
      const client = registry?.get?.(provider);
      if (!client) throw new HubError("ADAPTER_UNAVAILABLE", `provider ${provider} 未注册`, 503);
      // 与页面同一个检查动作：重读 manifest 并计时。早先这里调 /v1/health 并带了一个
      // 空 body，适配器直接回「GET 不能带 body」—— 线上实测发现的，别再改回去。
      const started = Date.now();
      try {
        const manifest = typeof client.manifest === "function"
          ? await client.manifest()
          : await client.call("GET", "/v1/manifest", null, 5000);
        const latencyMs = Date.now() - started;
        const capabilities = Array.isArray(manifest?.capabilities) ? manifest.capabilities : [];
        providersRepo.upsert(db, {
          provider,
          displayName: manifest?.display_name ?? provider,
          manifest: { capabilities, version: manifest?.version ?? null },
          version: manifest?.version ?? null,
          status: "ok",
          lastSeenAt: Date.now(),
          error: null,
        });
        write("provider.check", { provider, via: "mcp" });
        return { provider, status: "ok", latencyMs, capabilities, checkedAt: Date.now() };
      } catch (error) {
        const latencyMs = Date.now() - started;
        const existing = providersRepo.get(db, provider);
        providersRepo.upsert(db, {
          provider,
          displayName: existing?.display_name ?? provider,
          manifest: existing?.manifest_json ?? { capabilities: [] },
          status: "down",
          error: error?.message ?? String(error),
          lastSeenAt: Date.now(),
        });
        write("provider.check", { provider, via: "mcp" }, "error");
        throw error;
      }
    },

    // ---- 账号（登录、上传、检查、状态） --------------------------------
    // 凭据只进不出：入参里的 cookie / 二维码凭据只做加密与校验，任何返回与审计
    // 都不带原文（审计只写 provider / accountId / 结果）。
    async checkAccount({ id }) {
      const accountId = Number(id);
      const row = accountsRepo.get(db, accountId);
      if (!row) throw new NotFound(`account ${accountId} not found`);
      requireVisibleAccount(row.id);
      if (row.status === "disabled") {
        return { accountId, status: "disabled", skipped: true };
      }
      let credential;
      try {
        credential = decryptCredential(row.credential_enc);
      } catch {
        accountsRepo.markChecked(db, accountId, "auth_error");
        const error = new HubError("CREDENTIAL_INVALID", "凭据无法解密，请重新保存 Cookie", 422);
        error.details = { accountId, status: "auth_error" };
        throw error;
      }
      const client = registry?.get?.(row.provider);
      if (!client) {
        throw new HubError("ADAPTER_UNAVAILABLE", `provider ${row.provider} 未注册`, 503);
      }
      const started = Date.now();
      try {
        const result = await client.call("POST", "/v1/account/check", { credential });
        const total = Number(result?.quota_total ?? result?.quota?.total);
        const used = Number(result?.quota_used ?? result?.quota?.used);
        accountsRepo.setQuota(db, accountId, Number.isFinite(total) ? total : null, Number.isFinite(used) ? used : null);
        accountsRepo.setStatus(db, accountId, "ok");
        write("account.check", { accountId, provider: row.provider, via: "mcp" });
        return {
          accountId, status: "ok",
          quotaTotal: Number.isFinite(total) ? total : null,
          quotaUsed: Number.isFinite(used) ? used : null,
          latencyMs: Date.now() - started, checkedAt: Date.now(),
        };
      } catch (error) {
        const authFailed = error?.code === "AUTH_EXPIRED" || error?.code === "CREDENTIAL_INVALID";
        accountsRepo.markChecked(db, accountId, authFailed ? "auth_error" : "error");
        write("account.check", { accountId, provider: row.provider, via: "mcp" }, "error");
        throw error;
      }
    },
    async createAccount({ provider, name, cookie, confirm }) {
      const cleanName = String(name ?? "").trim();
      const cleanCookie = String(cookie ?? "").trim();
      if (!cleanName || !cleanCookie) {
        throw new HubError("VALIDATION_ERROR", "provider, name and cookie are required", 422);
      }
      needConfirm(confirm, `${provider}:${cleanName}`);
      if (!providersRepo.get(db, provider)) {
        throw new HubError("VALIDATION_ERROR", `unknown provider ${provider}`, 422);
      }
      if (accountsRepo.list(db).some((row) => row.provider === provider && row.name === cleanName)) {
        throw new HubError("VALIDATION_ERROR", "同名账号已存在", 422);
      }
      const client = registry?.get?.(provider);
      if (!client) throw new HubError("ADAPTER_UNAVAILABLE", `provider ${provider} 未注册`, 503);
      // 先验后用：一条验不过的 cookie 不该落库成一个看起来正常的账号。
      const checked = await client.call("POST", "/v1/account/check", { credential: cleanCookie });
      if (checked && checked.ok === false) {
        throw new HubError("CREDENTIAL_INVALID", "凭据无效或已过期", 422);
      }
      const total = Number(checked?.quota_total ?? checked?.quota?.total);
      const used = Number(checked?.quota_used ?? checked?.quota?.used);
      const accountId = accountsRepo.create(db, {
        provider,
        name: cleanName,
        credentialEnc: encryptText(deriveKeys(config.appSecret).cookieKey, cleanCookie),
        lastCheckedAt: Date.now(),
      });
      accountsRepo.setQuota(db, accountId, Number.isFinite(total) ? total : null, Number.isFinite(used) ? used : null);
      accountsRepo.setStatus(db, accountId, "ok");
      write("create_account", { accountId, provider, name: cleanName, via: "mcp" });
      return { accountId, provider, name: cleanName, status: "ok", credentialStored: true };
    },
    async uploadAccountCredential({ id, cookie, confirm }) {
      const accountId = Number(id);
      const row = accountsRepo.get(db, accountId);
      if (!row) throw new NotFound(`account ${accountId} not found`);
      const cleanCookie = String(cookie ?? "").trim();
      if (!cleanCookie) throw new HubError("VALIDATION_ERROR", "cookie is required", 422);
      needConfirm(confirm, `${row.provider}:${accountId}`);
      const client = registry?.get?.(row.provider);
      if (!client) throw new HubError("ADAPTER_UNAVAILABLE", `provider ${row.provider} 未注册`, 503);
      const checked = await client.call("POST", "/v1/account/check", { credential: cleanCookie });
      if (checked && checked.ok === false) {
        throw new HubError("CREDENTIAL_INVALID", "凭据无效或已过期", 422);
      }
      accountsRepo.updateCookie(db, accountId, encryptText(deriveKeys(config.appSecret).cookieKey, cleanCookie));
      const total = Number(checked?.quota_total ?? checked?.quota?.total);
      const used = Number(checked?.quota_used ?? checked?.quota?.used);
      accountsRepo.setQuota(db, accountId, Number.isFinite(total) ? total : null, Number.isFinite(used) ? used : null);
      accountsRepo.setStatus(db, accountId, "ok");
      write("update_account_cookie", { accountId, provider: row.provider, via: "mcp" });
      return { accountId, provider: row.provider, status: "ok", credentialStored: true };
    },
    toggleAccountStatus({ id }) {
      const accountId = Number(id);
      const row = accountsRepo.get(db, accountId);
      if (!row) throw new NotFound(`account ${accountId} not found`);
      const status = row.status === "disabled" ? "ok" : "disabled";
      accountsRepo.setStatus(db, accountId, status);
      write("toggle_account_status", { accountId, provider: row.provider, status, via: "mcp" });
      return { accountId, status };
    },
    async startAccountLogin({ provider = "baidu" }) {
      const client = registry?.get?.(provider);
      if (!client) throw new HubError("ADAPTER_UNAVAILABLE", `provider ${provider} 未注册`, 503);
      if (typeof registry.can === "function" && !registry.can(provider, "account.qr")) {
        throw new HubError("CAPABILITY_UNSUPPORTED", `${provider} 不支持扫码登录`, 422);
      }
      const started = await client.call("POST", "/v1/account/qr/start", {});
      // 二维码内容与 token 都只在本次登录里有效，不落库。
      return {
        status: "started", provider,
        token: started.token, image: started.image, expiresIn: started.expires_in ?? null,
        next: "poll get_account_login with this token until status is confirmed or expired",
      };
    },
    async getAccountLogin({ provider = "baidu", token, accountId = null }) {
      if (!/^[a-f0-9]{32}$/i.test(String(token ?? ""))) {
        throw new HubError("VALIDATION_ERROR", "invalid login token", 422);
      }
      const client = registry?.get?.(provider);
      if (!client) throw new HubError("ADAPTER_UNAVAILABLE", `provider ${provider} 未注册`, 503);
      const polled = await client.call("POST", "/v1/account/qr/poll", { token });
      if (polled?.status !== "confirmed" || !polled.credential) {
        return { status: polled?.status ?? "waiting", message: polled?.message ?? null };
      }
      if (accountId) {
        const existing = accountsRepo.get(db, Number(accountId));
        if (!existing) throw new NotFound(`account ${accountId} not found`);
        if (existing.provider !== provider) {
          throw new HubError("VALIDATION_ERROR", "扫码的服务商与该账号不一致", 422);
        }
        accountsRepo.updateCookie(db, existing.id, encryptText(deriveKeys(config.appSecret).cookieKey, polled.credential));
        write("account_login_qr", { provider, accountId: existing.id, mode: "reauth", via: "mcp" });
        return { status: "confirmed", accountId: existing.id, updated: true };
      }
      const base = String(polled.display_name || `${provider}-扫码`).trim() || `${provider}-扫码`;
      let name = base;
      for (let attempt = 2; accountsRepo.list(db).some((row) => row.provider === provider && row.name === name); attempt += 1) {
        name = `${base} (${attempt})`;
      }
      const newId = accountsRepo.create(db, {
        provider, name,
        credentialEnc: encryptText(deriveKeys(config.appSecret).cookieKey, polled.credential),
        lastCheckedAt: Date.now(),
      });
      write("account_login_qr", { provider, accountId: newId, via: "mcp" });
      return { status: "confirmed", accountId: newId, name };
    },

    // 只改过滤规则：比 update_subscription 窄，agent 想调「存哪些文件」时
    // 不会顺手动到 cron/target_dir。
    setSubscriptionFilters({ id, filters, confirm }) {
      const subId = Number(id);
      const row = subsRepo.get(db, subId);
      if (!row) throw new NotFound(`subscription ${subId} not found`);
      requireVisibleSubscription(row);
      const next = filterValues(filters) ?? {};
      needConfirm(confirm, next === null ? true : String(subId));
      subsRepo.update(db, subId, { filters: next });
      write("set_subscription_filters", { id: subId, filters: next });
      return { id: subId, filters: next };
    },
    // 用订阅里**已经发现**的条目跑一遍规则：不写库、不调 provider，
    // 所以 agent 可以先试再存。scope=open 只看还没存成的（默认），
    // scope=all 看全部已发现条目。
    previewFilters({ subscriptionId, filters = null, scope = "open", kind = "transfer", limit = 50 }) {
      const subId = Number(subscriptionId);
      const sub = subsRepo.get(db, subId);
      if (!sub) throw new NotFound(`subscription ${subId} not found`);
      requireVisibleSubscription(sub);
      const next = filters === null || filters === undefined ? filtersView(sub.filters_json) : filterValues(filters);
      let compiled;
      try {
        compiled = compileFilters(next ?? {});
      } catch (error) {
        const wrapped = new HubError("VALIDATION_ERROR", error.message, 422);
        wrapped.details = { filters: error.message };
        throw wrapped;
      }
      const open = scope !== "all";
      const rows = db.prepare(`SELECT remote_key, name, source_path, save_status FROM items
        WHERE subscription_id=? AND is_dir=0 ${open ? "AND save_status NOT IN ('saved')" : ""}
        ORDER BY id LIMIT ?`).all(subId, Math.min(Math.max(Number(limit) || 50, 1), 200));
      const entries = rows.map((item) => {
        const path = item.source_path || item.name;
        const verdict = compiled.explain(path, kind);
        return {
          remoteKey: String(item.remote_key),
          path,
          saveStatus: item.save_status,
          allowed: verdict.allowed,
          reason: verdict.reason,
          detail: verdict.detail,
        };
      });
      return {
        subscriptionId: subId,
        kind,
        scope: open ? "open" : "all",
        algorithm: "subscription-filters",
        active: compiled.active,
        total: entries.length,
        allowed: entries.filter((entry) => entry.allowed).length,
        excluded: entries.filter((entry) => !entry.allowed).length,
        entries,
        note: entries.length === 0
          ? "这条订阅还没有已发现的条目：先 run_subscription_now 或 preview_subscription 再看" : null,
      };
    },
    deleteSubscription({ id, confirm }) {
      needConfirm(confirm, true);
      const subId = Number(id);
      const row = subsRepo.get(db, subId);
      if (!row) throw new NotFound(`subscription ${subId} not found`);
      requireVisibleSubscription(row);
      subsRepo.remove(db, subId);
      write("delete_subscription", { id: subId });
      return { id: subId, deleted: true };
    },
    async runSubscriptionNow({ id }) {
      const subId = Number(id);
      const row = subsRepo.get(db, subId);
      if (!row) throw new NotFound(`subscription ${subId} not found`);
      requireVisibleSubscription(row);
      // Only `enabled` gates a manual run, matching the web /run endpoint and
      // the runner: an enabled row parked in `status='error'` is still runnable
      // (the run itself re-arms or re-parks it).
      if (!row.enabled) {
        throw new HubError("SUBSCRIPTION_DISABLED", "订阅已停用，请先启用", 422);
      }
      if (!runner || typeof runner.run !== "function") {
        throw new HubError("RUNNER_UNAVAILABLE", "runner is not available", 503);
      }
      const summary = await runner.run(subId, "mcp");
      const runId = Number(summary?.runId ?? 0);
      // The run id belongs in the payload: writing it into `result` put "9" in a
      // column the page renders as an outcome.
      if (runId > 0) write("run_subscription_now", { id: subId, runId }, "ok");
      return summary;
    },

    // ---- download / relay transitions ---------------------------------
    retryDownload({ id }) {
      const downloadId = Number(id);
      const row = downloadsRepo.get(db, downloadId);
      if (!row) throw new NotFound(`download ${downloadId} not found`);
      requireVisibleAccount(row.account_id);
      assertDownloadRetryable(row);
      downloadsRepo.update(db, downloadId, {
        state: "queued", attempts: 0, next_retry_at: null, error: null,
      });
      if (row.item_id) itemsRepo.setDownload(db, row.item_id, "queued");
      write("retry_download", { id: downloadId, itemId: Number(row.item_id) });
      return { id: downloadId, state: "queued" };
    },
    cancelDownload({ id }) {
      const downloadId = Number(id);
      const row = downloadsRepo.get(db, downloadId);
      if (!row) throw new NotFound(`download ${downloadId} not found`);
      requireVisibleAccount(row.account_id);
      assertDownloadCancelable(row);
      downloadsRepo.update(db, downloadId, { state: "canceled", handle: null });
      if (row.item_id) itemsRepo.setDownload(db, row.item_id, "canceled");
      write("cancel_download", { id: downloadId, itemId: Number(row.item_id) });
      return { id: downloadId, state: "canceled" };
    },
    retryRelay({ id }) {
      const relayId = Number(id);
      const row = relaysRepo.get(db, relayId);
      if (!row) throw new NotFound(`relay ${relayId} not found`);
      requireVisibleRelay(row);
      assertRelayRetryable(row);
      // A failed or operator-canceled row's item may still be parked; the
      // explicit retry makes it eligible for work again.
      if (row.item_id) {
        itemsRepo.updateSave(db, row.item_id, { status: "pending" });
        itemsRepo.updateRelay(db, row.item_id, "queued");
      }
      relaysRepo.update(db, relayId, {
        state: "queued", handle: null, attempts: 0, next_retry_at: null, error: null,
      });
      write("retry_relay", { id: relayId, itemId: Number(row.item_id) });
      return { id: relayId, state: "queued" };
    },
    cancelRelay({ id }) {
      const relayId = Number(id);
      const row = relaysRepo.get(db, relayId);
      if (!row) throw new NotFound(`relay ${relayId} not found`);
      requireVisibleRelay(row);
      assertRelayCancelable(row);
      relaysRepo.update(db, relayId, { state: "canceled", handle: null });
      // A saved item keeps its saved state; only an unfinished one is skipped.
      const item = row.item_id ? itemsRepo.get(db, row.item_id) : null;
      if (row.item_id && item?.save_status !== "saved") {
        itemsRepo.updateSave(db, row.item_id, { status: "skipped", error: "relay canceled" });
        itemsRepo.updateRelay(db, row.item_id, "canceled");
      }
      write("cancel_relay", { id: relayId, itemId: Number(row.item_id) });
      return { id: relayId, state: "canceled" };
    },

    // ---- own-drive files ----------------------------------------------
    async listFiles({ provider, accountId, path = "/", page = 1, pageSize = PAGE_SIZE_DEFAULT }) {
      const currentPage = clamp(page, { min: 1, max: Number.MAX_SAFE_INTEGER, fallback: 1 });
      const size = clamp(pageSize, { min: 1, max: PAGE_SIZE_MAX, fallback: PAGE_SIZE_DEFAULT });
      const safePath = remotePath(path || "/", "目录路径");
      const data = await ownCall(provider, accountId, "own.list", "/v1/own/list", {
        path: safePath,
        page: currentPage,
        page_size: size,
      });
      return {
        path: safePath,
        page: currentPage,
        pageSize: size,
        total: data?.total ?? null,
        entries: entriesOf(data),
      };
    },
    async getFileMeta({ provider, accountId, paths }) {
      const safePaths = remotePaths(paths);
      const data = await ownCall(provider, accountId, "own.meta", "/v1/own/meta", { paths: safePaths });
      return { entries: entriesOf(data) };
    },
    // 2026-10-31 逆向桌面端后新增的查询面（真端点，不是遍历模拟）：
    // /api/search、/api/recycle/list、/api/revision/list、/api/filemetas。
    // Baidu answers one fuzzy window of ~500 rows and ignores page/num, so the
    // paging that matters for an agent is the one we do here: a caller asks for a
    // page and gets a page, plus enough metadata to ask for the next one. Handing
    // an agent 500 rows to read is how a context window disappears.
    async searchDrive({ provider, accountId, keyword, path = "/", limit = 20, offset = 0 }) {
      const { client, credential } = connect(provider, accountId, "own.search");
      const data = await client.call("POST", "/v1/own/search", {
        credential, keyword, dir: remotePath(path || "/", "目录路径"), num: 500,
      });
      const all = entriesOf(data);
      const size = clamp(limit, { min: 1, max: 100, fallback: 20 });
      const start = Math.max(0, Number(offset) || 0);
      const page = all.slice(start, start + size);
      return {
        keyword,
        total: Number(data?.total ?? all.length),
        window: all.length,
        offset: start,
        returned: page.length,
        hasMore: start + page.length < all.length,
        nextOffset: start + page.length < all.length ? start + page.length : null,
        entries: page,
      };
    },

    async listRecycle({ provider, accountId, limit = 50 }) {
      const { client, credential } = connect(provider, accountId, "own.recycle");
      const data = await client.call("POST", "/v1/own/recycle/list", {
        credential, num: clamp(limit, { min: 1, max: 200, fallback: 50 }),
      });
      return { total: Number(data?.total ?? 0), entries: entriesOf(data) };
    },

    async restoreRecycle({ provider, accountId, ids, confirm }) {
      needConfirm(confirm, true);
      if (!Array.isArray(ids) || ids.length === 0) {
        throw new HubError("VALIDATION_ERROR", "ids 不能为空", 422);
      }
      const { client, credential } = connect(provider, accountId, "own.recycle");
      await client.call("POST", "/v1/own/recycle/restore", { credential, fs_ids: ids });
      write("restore_recycle", { provider, accountId, ids }, "ok");
      return { restored: ids.length };
    },

    async purgeRecycle({ provider, accountId, ids, confirm }) {
      needConfirm(confirm, true);
      if (!Array.isArray(ids) || ids.length === 0) {
        throw new HubError("VALIDATION_ERROR", "ids 不能为空", 422);
      }
      const { client, credential } = connect(provider, accountId, "own.recycle");
      await client.call("POST", "/v1/own/recycle/delete", { credential, fs_ids: ids });
      write("purge_recycle", { provider, accountId, ids }, "ok");
      return { purged: ids.length };
    },

    async clearRecycle({ provider, accountId, confirm }) {
      needConfirm(confirm, true);
      const { client, credential } = connect(provider, accountId, "own.recycle");
      await client.call("POST", "/v1/own/recycle/clear", { credential });
      write("clear_recycle", { provider, accountId }, "ok");
      return { cleared: true };
    },

    async revertRevision({ provider, accountId, path, fsId, revision, confirm }) {
      // 覆盖式操作：回滚会用历史版本替换当前文件，所以必须显式确认。
      needConfirm(confirm, true);
      const safePath = remotePath(path, "路径");
      const { client, credential } = connect(provider, accountId, "own.revision");
      await client.call("POST", "/v1/own/revision/revert", {
        credential, fs_id: fsId, revision, path: safePath,
      });
      write("revert_revision", { provider, accountId, path: safePath, fsId, revision }, "ok");
      return { reverted: true, revision };
    },

    async listRevisions({ provider, accountId, path, fsId, limit = 20 }) {
      const safePath = remotePath(path, "路径");
      const { client, credential } = connect(provider, accountId, "own.revision");
      const data = await client.call("POST", "/v1/own/revision/list", {
        credential, path: safePath, fs_id: fsId, num: clamp(limit, { min: 1, max: 100, fallback: 20 }),
      });
      return { total: Number(data?.total ?? 0), entries: data?.entries ?? [] };
    },

    async fileInfo({ provider, accountId, fsId }) {
      const { client, credential } = connect(provider, accountId, "own.info");
      const data = await client.call("POST", "/v1/own/info", { credential, fs_ids: [fsId] });
      return { entry: entriesOf(data)[0] ?? null };
    },

    async searchFiles({ provider, accountId, query, path = "/", depth = 2 }) {
      const safePath = remotePath(path || "/", "目录路径");
      const { client, credential } = connect(provider, accountId, "own.list");
      const maxDepth = clamp(depth, { min: 0, max: SEARCH_MAX_DEPTH, fallback: 2 });
      const found = [];
      // Budgets: one directory may need many pages, and a wide tree may need
      // many directories. Both stop the sweep and flag the result as truncated
      // instead of silently returning a partial set.
      let listings = 0;
      let truncated = false;

      const listPage = async (dir, page) => {
        listings += 1;
        const data = await client.call("POST", "/v1/own/list", {
          credential, path: dir, page, page_size: SEARCH_PAGE_SIZE,
        });
        // An omitted or null total is unknown, not zero.
        const rawTotal = data?.total;
        const total = rawTotal === null || rawTotal === undefined ? Number.NaN : Number(rawTotal);
        return { entries: entriesOf(data), total };
      };

      const walk = async (dir, level) => {
        if (found.length >= SEARCH_LIMIT) {
          truncated = true;
          return;
        }
        const entries = [];
        for (let page = 1; ; page += 1) {
          if (listings >= SEARCH_MAX_LISTINGS) {
            truncated = true;
            return;
          }
          const batch = await listPage(dir, page);
          entries.push(...batch.entries);
          for (const entry of batch.entries) {
            if (found.length >= SEARCH_LIMIT) break;
            if (String(entry.name ?? "").includes(query)) found.push(entry);
          }
          if (found.length >= SEARCH_LIMIT) {
            truncated = true;
            return;
          }
          // A page that is not full ends the directory. A total only proves
          // more pages exist when it exceeds what this walk has already seen:
          // the Baidu adapter reports the *page length* as `total`, so
          // `total === entries.length` is not evidence of another page, while
          // Quark reports the real folder total (useful when the upstream API
          // caps a page below the requested size).
          const more = batch.entries.length === SEARCH_PAGE_SIZE
            || (Number.isFinite(batch.total) && batch.total > entries.length);
          if (!more) break;
          if (page >= SEARCH_MAX_PAGES_PER_DIR) {
            truncated = true;
            break;
          }
        }
        const dirs = entries.filter((entry) => entry.is_dir);
        if (level >= maxDepth) {
          if (dirs.length) truncated = true;
          return;
        }
        for (const entry of dirs) {
          await walk(entry.path, level + 1);
          if (found.length >= SEARCH_LIMIT) {
            truncated = true;
            return;
          }
        }
      };

      await walk(safePath, 0);
      return { query, entries: found, truncated };
    },
    async mkdir({ provider, accountId, path }) {
      const safePath = remotePath(path, "目录路径");
      await ownCall(provider, accountId, "own.mkdir", "/v1/own/mkdir", { path: safePath });
      write("mkdir", { provider, accountId: Number(accountId), path: safePath });
      return { ok: true };
    },
    async rename({ provider, accountId, from, to, confirm }) {
      needConfirm(confirm, true);
      const safeFrom = remotePath(from, "原路径");
      const safeTo = remotePath(to, "新路径");
      await ownCall(provider, accountId, "own.rename", "/v1/own/rename", { from: safeFrom, to: safeTo });
      write("rename", { provider, accountId: Number(accountId), from: safeFrom, to: safeTo });
      return { ok: true };
    },
    async copy({ provider, accountId, from, to, confirm }) {
      needConfirm(confirm, true);
      const safeFrom = remotePath(from, "原路径");
      const safeTo = remotePath(to, "新路径");
      await ownCall(provider, accountId, "own.copy", "/v1/own/copy", { from: safeFrom, to: safeTo });
      write("copy", { provider, accountId: Number(accountId), from: safeFrom, to: safeTo });
      return { ok: true };
    },
    async remove({ provider, accountId, paths, confirm }) {
      needConfirm(confirm, paths.join(","));
      const safePaths = remotePaths(paths);
      await ownCall(provider, accountId, "own.remove", "/v1/own/remove", { paths: safePaths });
      write("remove", { provider, accountId: Number(accountId), paths: safePaths });
      return { ok: true };
    },
    async createShare({ provider, accountId, paths, periodDays = 7, password = null, confirm }) {
      needConfirm(confirm, true);
      const safePaths = remotePaths(paths);
      const data = await ownCall(provider, accountId, "own.share", "/v1/own/share/create", {
        paths: safePaths,
        period_days: Number(periodDays) || 7,
        password: password || null,
      });
      write("create_share", { provider, accountId: Number(accountId), paths: safePaths, periodDays });
      const { ok: _ok, ...share } = data ?? {};
      return share;
    },
    async listShares({ provider, accountId }) {
      const data = await ownCall(provider, accountId, "own.share", "/v1/own/share/list", {});
      return { shares: Array.isArray(data?.shares) ? data.shares : [] };
    },
    async cancelShare({ provider, accountId, shareIds, confirm }) {
      needConfirm(confirm, shareIds.join(","));
      await ownCall(provider, accountId, "own.share", "/v1/own/share/cancel", { share_ids: shareIds });
      write("cancel_share", { provider, accountId: Number(accountId), shareIds });
      return { ok: true };
    },
    // Read-only: what the share holds right now, and which of those keys the
    // hub already knows. This is the missing step between "is there anything
    // new?" and transferring a whole back catalogue.
    async previewSubscription({ subscriptionId }) {
      const sub = subsRepo.get(db, Number(subscriptionId));
      if (!sub) throw new NotFound("订阅不存在");
      requireVisibleSubscription(sub);
      const pwd = sub.pwd_enc && decryptCredential
        ? decryptCredential(sub.pwd_enc)
        : null;
      const data = await ownCall(sub.source_provider, sub.source_account_id, "share.probe", "/v1/share/probe", {
        share_url: sub.share_url,
        pwd,
      });
      // The adapter answers {items:[…]} for a share probe (own-drive listings
      // use {entries:[…]}), so accept both instead of silently returning none.
      const probed = Array.isArray(data?.items) ? data.items : entriesOf(data);

      // A preview also records what it saw (save_status stays 'pending'), so the
      // detail page can show the tree before anything is transferred and 最近更新
      // stops being blank for a subscription that was only ever looked at.
      for (const entry of probed) {
        if (entry.is_dir || entry.remote_key == null) continue;
        itemsRepo.upsert(db, sub.id, {
          remoteKey: String(entry.remote_key),
          path: entry.path,
          name: entry.name,
          size: Number(entry.size) || 0,
          mtime: entry.mtime,
          isDir: false,
        });
      }

      // "known" means *transferred* (or deliberately skipped), not merely seen:
      // a queued-but-pending row is still new work.
      const known = new Set(
        db.prepare(`SELECT remote_key FROM items WHERE subscription_id=?
          AND save_status IN ('saved','skipped')`).all(sub.id)
          .map((row) => String(row.remote_key)),
      );
      const entries = probed.map((entry) => ({
        remote_key: entry.remote_key == null ? null : String(entry.remote_key),
        path: entry.path,
        name: entry.name,
        size: Number(entry.size) || 0,
        is_dir: Boolean(entry.is_dir),
        known: entry.remote_key != null && known.has(String(entry.remote_key)),
      }));
      const files = entries.filter((entry) => !entry.is_dir);
      // A preview is read-only for the share, but it does record that the hub
      // looked: without this a never-run subscription shows nothing at all.
      db.prepare("UPDATE subscriptions SET last_checked_at=? WHERE id=?").run(Date.now(), sub.id);
      return {
        subscriptionId: Number(sub.id),
        name: sub.name,
        targetDir: sub.target_dir,
        total: files.length,
        known: files.filter((entry) => entry.known).length,
        new: files.filter((entry) => !entry.known).length,
        entries,
      };
    },
    // The items behind a run's counters: run stats say saved=1, this says which
    // file and where. Pure database read, no provider call, so a caller can ask
    // after every run without spending quota.
    listItems({ subscriptionId, filter = "all", limit = 100, offset = 0 }) {
      const subId = Number(subscriptionId);
      const sub = subsRepo.get(db, subId);
      if (!sub) throw new NotFound(`subscription ${subId} not found`);
      requireVisibleSubscription(sub);
      const pageSize = clamp(limit, { min: 1, max: 500, fallback: 100 });
      const skip = clamp(offset, { min: 0, max: Number.MAX_SAFE_INTEGER, fallback: 0 });
      // "discovered" is the whole table -- every row is a discovered entry.
      const { rows, total } = itemsRepo.listBySubscription(db, subId, {
        filter: filter === "discovered" ? "all" : filter,
        limit: pageSize,
        offset: skip,
      });
      return {
        subscriptionId: subId,
        filter,
        limit: pageSize,
        offset: skip,
        total,
        rows: rows.map(itemView),
      };
    },
    // Transfer exactly the given keys out of a share (not a whole run): the
    // operator picks from previewSubscription and only those move. Passing a
    // subscriptionId is the normal form -- the share url, its stored extract
    // code and the target dir come from the row, so no password is ever typed
    // or returned.
    async transferShareItems({
      subscriptionId = null, provider = null, accountId = null,
      shareUrl = null, pwd = null, remoteKeys, targetDir = null, confirm,
    }) {
      needConfirm(confirm, remoteKeys.join(","));
      let source = null;
      if (subscriptionId !== null && subscriptionId !== undefined) {
        source = subsRepo.get(db, Number(subscriptionId));
        if (!source) throw new NotFound("订阅不存在");
        requireVisibleSubscription(source);
        provider = source.source_provider;
        accountId = source.source_account_id;
        shareUrl = source.share_url;
        targetDir = targetDir || source.target_dir;
        pwd = source.pwd_enc && decryptCredential ? decryptCredential(source.pwd_enc) : null;
      }
      if (!provider || !accountId || !shareUrl || !targetDir) {
        throw new HubError("VALIDATION_ERROR", "subscriptionId（或 provider/accountId/shareUrl/targetDir）都是必需的", 422);
      }
      let safeTargetDir;
      try {
        safeTargetDir = remotePath(targetDir, "目标目录");
      } catch (error) {
        throw new HubError("VALIDATION_ERROR", error.message, 422);
      }
      if (!source) requireVisibleAccount(accountId);
      const data = await ownCall(provider, accountId, "share.transfer", "/v1/share/transfer", {
        share_url: shareUrl,
        pwd: pwd || null,
        remote_keys: remoteKeys,
        target_dir: safeTargetDir,
      });
      write("transfer_share_items", {
        provider, accountId: Number(accountId), shareUrl, remoteKeys, targetDir: safeTargetDir,
        subscriptionId: subscriptionId ?? null,
        saved: Array.isArray(data?.saved) ? data.saved.length : 0,
      });
      return {
        saved: Array.isArray(data?.saved) ? data.saved : [],
        skipped: Array.isArray(data?.skipped) ? data.skipped : [],
      };
    },
    // Queue own-drive paths for download to the NAS (the same row the file page
    // writes, so the worker picks them up unchanged).
    async enqueueDownload({ provider, accountId, paths, confirm }) {
      needConfirm(confirm, paths.join(","));
      const safePaths = remotePaths(paths);
      const queued = safePaths.map((remotePath) => ({
        remotePath,
        ...downloadsRepo.createManual(db, { provider, accountId: Number(accountId), remotePath }),
      }));
      write("enqueue_download", {
        provider, accountId: Number(accountId), paths: safePaths, downloadIds: queued.map((row) => row.id),
      });
      return { queued };
    },
    async uploadLocal({ provider, accountId, localPath, targetPath, confirm }) {
      needConfirm(confirm, true);
      const resolved = resolveUploadPath(localPath, config.uploadRoots, config.adapterUploadRoot);
      if (!resolved) {
        throw new HubError("UPLOAD_PATH_DENIED", "localPath is outside UPLOAD_ROOTS", 403);
      }
      // The core path is checked against the real filesystem before the adapter
      // is asked to read it: a directory or a missing file is a caller error.
      let info;
      try {
        info = await lstat(resolved.localPath);
      } catch {
        throw new HubError("UPLOAD_PATH_DENIED", `localPath does not exist: ${localPath}`, 403);
      }
      if (!info.isFile()) {
        throw new HubError("UPLOAD_PATH_DENIED", `localPath is not a regular file: ${localPath}`, 403);
      }
      const safeTarget = remotePath(targetPath, "目标路径");
      const data = await ownCall(provider, accountId, "own.upload", "/v1/own/upload", {
        local_path: resolved.adapterPath,
        target_path: safeTarget,
      });
      write("upload_local", { provider, accountId: Number(accountId), localPath, targetPath: safeTarget });
      return { handle: data?.handle ?? null };
    },
    async getUploadStatus({ provider, accountId, handle }) {
      const value = String(handle ?? "").trim();
      if (!value || value.length > 200) {
        throw new HubError("VALIDATION_ERROR", "handle is required", 422);
      }
      // Same resolution as every other file tool: the account must belong to
      // the provider, be usable, and the provider must support own.upload.
      const { client } = connect(provider, accountId, "own.upload");
      const data = await client.call("GET", `/v1/own/upload/${encodeURIComponent(value)}`);
      return {
        state: String(data?.state ?? "running"),
        bytes_done: Number(data?.bytes_done) || 0,
        bytes_total: Number(data?.bytes_total) || 0,
        error: data?.error ? String(data.error) : null,
      };
    },

    // ---- 批次唤醒：配置存 DB，token 密文入库、只回 hasToken ----------------
    listWakers() {
      return wakersRepo.list(db);
    },
    addWaker({ token, template, ...rest } = {}) {
      assertWakerReady(rest);
      const id = wakersRepo.create(db, {
        ...rest,
        template: validateTemplate(template),
        tokenEnc: encryptWakerToken(token),
      });
      write("add_waker", { id, name: rest.name, kind: rest.kind });
      return wakersRepo.get(db, id);
    },
    updateWaker({ id, token, template, ...rest } = {}) {
      const target = Number(id);
      const current = wakersRepo.get(db, target);
      if (!current) throw new NotFound(`waker ${id} not found`);
      const fields = { ...rest };
      // 只改部分字段时，必填项按合并后的条目判（改成 intercom 而不给 target 就拒）。
      assertWakerReady({ ...current, ...fields, url: fields.url ?? current.url });
      // 模板白名单与长度在写入前校验，错误信息指出那个变量。
      if (template !== undefined) fields.template = validateTemplate(template);
      if (token !== undefined) fields.tokenEnc = encryptWakerToken(token);
      const updated = wakersRepo.update(db, target, fields);
      write("update_waker", { id: target, fields: Object.keys(fields) });
      return updated;
    },
    // ---- 事件任务：一组 waker 共享的 scope / skill / 模板 ----
    listWakeTasks() {
      return wakeTasksRepo.list(db);
    },
    addWakeTask({ template, ...rest } = {}) {
      const id = wakeTasksRepo.create(db, {
        ...rest,
        template: template === undefined ? null : validateTemplate(template),
      });
      write("add_wake_task", { id, name: rest.name });
      return wakeTasksRepo.get(db, id);
    },
    updateWakeTask({ id, template, ...rest } = {}) {
      const target = Number(id);
      if (!wakeTasksRepo.get(db, target)) throw new NotFound(`wake task ${id} not found`);
      const fields = { ...rest };
      if (template !== undefined) fields.template = validateTemplate(template);
      const updated = wakeTasksRepo.update(db, target, fields);
      write("update_wake_task", { id: target, fields: Object.keys(fields) });
      return updated;
    },
    deleteWakeTask({ id }) {
      const target = Number(id);
      if (!wakeTasksRepo.remove(db, target)) throw new NotFound(`wake task ${id} not found`);
      write("delete_wake_task", { id: target });
      return { id: target, deleted: true };
    },
    deleteWaker({ id }) {
      const target = Number(id);
      if (!wakersRepo.remove(db, target)) throw new NotFound(`waker ${id} not found`);
      write("delete_waker", { id: target });
      return { id: target, deleted: true };
    },
    // 真发一次：这是「这条条目到底能不能叫醒人」的唯一可靠证据。
    async testWaker({ id, text } = {}) {
      const waker = wakersRepo.get(db, Number(id), { withToken: true });
      if (!waker) throw new NotFound(`waker ${id} not found`);
      const at = Date.now();
      const batchId = `test-${new Date(at).toISOString().replace(/\.\d{3}Z$/, "Z")}`;
      const facts = {
        kind: "batch",
        batchId,
        window: { from: at, to: at, runs: 1 },
        totals: { newItems: 1, saved: 1, downloaded: 1, downloading: 0, failed: 0 },
        subscriptions: [{
          id: 0, name: "test", newItems: 1, saved: 1, downloaded: 1,
          downloading: 0, failed: 0, lastRunId: 0,
        }],
      };
      const body = text
        ? `pan-scheduler 批次 ${batchId}\n${String(text).trim()}`
        : renderWakeText(waker, facts);
      const token = waker.tokenEnc ? decryptText(wakerKey(), waker.tokenEnc) : null;
      // 探路不是投递：只发一次，不重试。
      const outcome = await sendWake({ waker: { ...waker, token }, text: body, facts, retryDelays: [] });
      wakersRepo.recordDelivery(db, {
        wakerId: waker.id,
        batchId,
        status: outcome.status,
        httpStatus: outcome.httpStatus,
        durationMs: outcome.durationMs,
        response: outcome.response,
        error: outcome.error,
        payload: body,
      });
      write("test_waker", { id: waker.id, status: outcome.status, httpStatus: outcome.httpStatus });
      return {
        wakerId: waker.id,
        batchId,
        status: outcome.status,
        httpStatus: outcome.httpStatus,
        durationMs: outcome.durationMs,
        error: outcome.error,
      };
    },
    listWakeDeliveries({ wakerId = null, batchId = null, limit = 50 } = {}) {
      return {
        rows: wakersRepo.listDeliveries(db, { wakerId, batchId, limit }),
      };
    },
  };
}
