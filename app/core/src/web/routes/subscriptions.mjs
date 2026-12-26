import * as accountsRepo from "../../db/repositories/accounts.mjs";
import * as auditRepo from "../../db/repositories/audit.mjs";
import * as subsRepo from "../../db/repositories/subscriptions.mjs";
import * as itemsRepo from "../../db/repositories/items.mjs";
import * as runsRepo from "../../db/repositories/runs.mjs";
import * as downloadsRepo from "../../db/repositories/downloads.mjs";
import * as relaysRepo from "../../db/repositories/relays.mjs";
import { deriveKeys, encryptText } from "../../auth/crypto.mjs";
import { createFileAccess } from "../../pan/file-access.mjs";
import {
  collectSubscriptionValues, validateSubscription,
} from "../../domain/subscription-validation.mjs";
import { planManualTransfer, resolveMode } from "../../domain/transfer-layout.mjs";
import { nextRunMs } from "../../pipeline/cron.mjs";
import { safeRemotePath } from "../../util/paths.mjs";
import { HubError, NotFound } from "../../util/errors.mjs";
import { layout } from "../views/layout.mjs";
import {
  newSubscriptionPage, subscriptionDetailPage, subscriptionsImportPage, subscriptionsPage,
} from "../views/subscriptions.mjs";
import { banner, formatTime } from "../views/ui.mjs";
import { ASYNC_MARKER } from "../views/files.mjs";
import * as dirCacheRepo from "../../db/repositories/dir-cache.mjs";
import { collectDirs, rankDirs } from "../../domain/dir-suggest.mjs";
import { suggestPlacement } from "../../pipeline/placement-service.mjs";
import { withDone } from "../feedback.mjs";
import {
  csrfForm, finishHtmlStream, formValue, pathId, redirect, sendHtml, sendJson, startHtmlStream,
} from "./common.mjs";
import { providerRows } from "./providers.mjs";

const STATUS = {
  active: ["正常", "ok"],
  error: ["异常", "danger"],
  invalid: ["分享失效", "danger"],
  auth_error: ["认证失效", "danger"],
  disabled: ["已停用", "muted"],
};

const FILTERS = new Set(["all", "active", "paused", "attention"]);

function lookups(db) {
  const accounts = accountsRepo.list(db);
  const providers = providerRows(db);
  return {
    accounts,
    providers,
    accountsById: new Map(accounts.map((row) => [Number(row.id), row])),
    providersById: new Map(providers.map((row) => [row.provider, row])),
  };
}

function decorate(row, { accountsById, providersById }) {
  const sourceAccount = accountsById.get(Number(row.source_account_id));
  const targetAccount = accountsById.get(Number(row.target_account_id));
  const sourceProvider = providersById.get(row.source_provider)?.displayName ?? row.source_provider;
  const targetProvider = providersById.get(row.target_provider)?.displayName ?? row.target_provider;
  const [statusLabel, statusVariant] = STATUS[row.status] ?? [row.status, "muted"];
  return {
    ...row,
    sourceText: `${sourceProvider} · ${sourceAccount?.name ?? `#${row.source_account_id}`}`,
    targetText: `${targetProvider} · ${targetAccount?.name ?? `#${row.target_account_id}`}`,
    // The list renders a provider pill plus the account name, like the
    // prototype; the drawer keeps the combined text.
    sourceAccountName: sourceAccount?.name ?? `#${row.source_account_id}`,
    targetAccountName: targetAccount?.name ?? `#${row.target_account_id}`,
    modeLabel: resolveMode(row) === "relay" ? "中转" : "原生",
    statusLabel,
    statusVariant,
    enabled: Boolean(row.enabled),
    nextRunText: formatTime(row.next_run_at),
    lastRunText: formatTime(row.last_run_at),
  };
}

// The share secret is never rendered back into a 422 form.
function withoutSecret(values) {
  const { pwd, ...rest } = values;
  return rest;
}

// 最近更新 means "something appeared", so it is the newest item, falling back to
// the last run (a run that found nothing still touched the subscription).
function updatedAtBySubscription(db) {
  const rows = db.prepare(`SELECT subscription_id, MAX(first_seen_at) AS newest, COUNT(*) AS total
    FROM items GROUP BY subscription_id`).all();
  return new Map(rows.map((row) => [Number(row.subscription_id), Number(row.newest) || 0]));
}

function renderList(ctx, status, state) {
  const { accountsById, providersById } = lookups(ctx.db);
  const newest = updatedAtBySubscription(ctx.db);
  const all = subsRepo.list(ctx.db).map((row) => {
    const decorated = decorate(row, { accountsById, providersById });
    const content = newest.get(Number(row.id)) ?? 0;
    const lastRun = Number(row.last_run_at) || 0;
    return {
      ...decorated,
      // The drawer shows 「分享」 with the code on its own line, exactly like the
      // detail page; without this the list drawer said 无提取码 for a link that
      // has one.
      pwd: sharePwd(ctx, row),
      // Content change vs. last look are different questions: 最近更新 answers
      // "did anything arrive", 最近检查 answers "did we last look".
      updated_at: Math.max(content, lastRun),
      checked_at: Math.max(Number(row.last_checked_at) || 0, lastRun),
      item_count: content > 0 ? (newest.count?.get?.(Number(row.id)) ?? null) : null,
    };
  });
  // The four tabs partition the list: 运行中 / 已暂停 are the on-off axis and
  // 异常 is "still scheduled but unhealthy". A parked dead link is counted once,
  // under 已暂停, and its health shows as a second chip on the row -- otherwise
  // 「全部 25+6+6」 stops adding up to the total.
  const unhealthy = (row) => ["error", "invalid", "auth_error"].includes(row.status);
  // ?tag=杂志 只留带这个标签的订阅；没有标签就是不筛选。标签比较不分大小写。
  const tag = String(ctx.url?.searchParams?.get("tag") ?? "").trim().toLowerCase();
  const hasTag = (row) => {
    if (!tag) return true;
    try {
      const tags = JSON.parse(row.tags_json || "[]");
      return Array.isArray(tags) && tags.some((value) => String(value).trim().toLowerCase() === tag);
    } catch {
      return false;
    }
  };
  const inFilter = (row) => {
    if (!hasTag(row)) return false;
    if (state === "active") return row.enabled && row.status === "active";
    if (state === "paused") return !row.enabled;
    if (state === "attention") return row.enabled && unhealthy(row);
    return true;
  };
  const counts = {
    all: all.length,
    active: all.filter((row) => row.enabled && row.status === "active").length,
    paused: all.filter((row) => !row.enabled).length,
    attention: all.filter((row) => row.enabled && unhealthy(row)).length,
  };
  const body = subscriptionsPage({
    rows: all.filter(inFilter), csrf: ctx.csrf, state, counts, params: ctx.url?.searchParams ?? null,
  });
  sendHtml(ctx.res, status, layout({
    title: "订阅", csrf: ctx.csrf, current: "/subscriptions", body, db: ctx.db,
  }));
}

function renderNew(ctx, status, { values = {}, errors = {} } = {}) {
  const { accounts, providers } = lookups(ctx.db);
  const body = layout({
    title: "创建订阅",
    csrf: ctx.csrf,
    current: "/subscriptions",
    db: ctx.db,
    body: newSubscriptionPage({ accounts, providers, csrf: ctx.csrf, values, errors }),
  });
  sendHtml(ctx.res, status, body);
}

// The contents block is a browser over the share's own tree, not a flat dump:
// the items table stores each file's source_path, so the current directory is
// derived from it and can be entered like the file manager's.
function detailContents(ctx, row) {
  const filterParam = ctx.url.searchParams.get("items") ?? "all";
  const filter = ["all", "new", "failed", "downloaded"].includes(filterParam) ? filterParam : "all";
  const summary = itemsRepo.summarize(ctx.db, row.id);
  const lastRun = runsRepo.list(ctx.db, 50).find((run) => Number(run.subscription_id) === Number(row.id)) ?? null;
  const since = Number(lastRun?.started_at ?? 0) || null;

  const all = itemsRepo.listBySubscription(ctx.db, row.id, { filter: "all", limit: 500 }).rows;
  const norm = (value) => {
    const path = String(value ?? "").replace(/\/+/g, "/");
    return path.startsWith("/") ? path : `/${path}`;
  };
  const dirOf = (path) => path.slice(0, path.lastIndexOf("/")) || "/";

  const current = norm(ctx.url.searchParams.get("dir") || "/").replace(/\/+$/, "") || "/";
  const prefix = current === "/" ? "/" : `${current}/`;

  const dirs = new Map();
  const files = [];
  for (const item of all) {
    const path = norm(item.source_path);
    if (!path.startsWith(prefix)) continue;
    const rest = path.slice(prefix.length);
    if (!rest) continue;
    const [head, ...tail] = rest.split("/");
    if (tail.length) {
      const childPath = `${prefix}${head}`.replace(/\/+/g, "/");
      const entry = dirs.get(childPath) ?? { path: childPath, name: head, count: 0, bytes: 0 };
      entry.count += 1;
      entry.bytes += Number(item.size) || 0;
      dirs.set(childPath, entry);
      continue;
    }
    files.push({ ...item, path });
  }

  const crumbs = [{ label: row.name, dir: "/" }];
  if (current !== "/") {
    let acc = "";
    for (const part of current.split("/").filter(Boolean)) {
      acc += `/${part}`;
      crumbs.push({ label: part, dir: acc });
    }
  }

  const fresh = (item) => since && Number(item.first_seen_at) >= since;
  const flagsOf = (item) => [
    fresh(item) ? "new" : null,
    item.download_status === "done" ? "downloaded" : null,
    item.save_status === "failed" || item.download_status === "failed" ? "failed" : null,
  ].filter(Boolean).join(" ");

  const counts = {
    all: files.length,
    new: files.filter((item) => fresh(item)).length,
    downloaded: files.filter((item) => item.download_status === "done").length,
    failed: files.filter((item) => item.save_status === "failed" || item.download_status === "failed").length,
  };

  return {
    filter,
    summary: {
      total: Number(summary.total ?? 0),
      saved: Number(summary.saved ?? 0),
      downloaded: Number(summary.downloaded ?? 0),
      failed: Number(summary.save_failed ?? 0) + Number(summary.download_failed ?? 0),
      newestAt: summary.newest_at ?? null,
    },
    lastRunAt: since,
    dir: current,
    crumbs,
    dirs: [...dirs.values()].sort((a, b) => a.name.localeCompare(b.name, "zh-CN", { numeric: true })),
    // Newest file first, by the file's own date when the provider gave one.
    files: files.sort((a, b) => (Number(b.mtime) || Number(b.first_seen_at)) - (Number(a.mtime) || Number(a.first_seen_at))),
    counts,
    total: Number(summary.total ?? 0),
    flagsOf,
    // 归位建议是**中性的**：只给目录、分数与信号，不给评语。算法名一并带出，页面常显。
    placementAlgorithm: files.find((item) => item.placement_algorithm)?.placement_algorithm ?? null,
    placementMode: String(row.placement_mode ?? "suggest"),
    // 空态里的「预览内容」按钮需要 csrf；没有就不渲染，宁缺不坏。
    csrf: ctx.csrf ?? "",
  };
}

function detailHtml(ctx, row, {
  values = {}, errors = {}, ran = false, error = "", native = null, nativeDone = "", asyncNative = false,
} = {}) {
  const { accounts, providers, accountsById, providersById } = lookups(ctx.db);
  return layout({
    title: `订阅：${row.name}`,
    csrf: ctx.csrf,
    current: "/subscriptions",
    db: ctx.db,
    body: subscriptionDetailPage({
      params: ctx.url?.searchParams ?? null,
      dirs: collectDirs(ctx.db),
      pwd: sharePwd(ctx, row),
      row: decorate(row, { accountsById, providersById }),
      accounts,
      providers,
      csrf: ctx.csrf,
      values: Object.keys(values).length ? values : undefined,
      errors,
      ran,
      error,
      native,
      nativeDone,
      contents: detailContents(ctx, row),
      tab: ctx.url.searchParams.get("tab") ?? "files",
      asyncNative,
    }),
  });
}

function renderDetail(ctx, status, row, opts = {}) {
  sendHtml(ctx.res, status, detailHtml(ctx, row, opts));
}

function encryptPwd(ctx, pwd) {
  if (!pwd) return null;
  return encryptText(deriveKeys(ctx.config.appSecret).cookieKey, pwd);
}

// Baidu keeps a per-link subscription (``/share/subscribe``) independent of the
// hub's own polling. The panel is only rendered when the source provider
// declares the capability, and every failure is shown inline -- a missing
// native subscription must never break the subscription page itself.
const NATIVE_HINT = "百度原生订阅：订阅后百度会自己跟踪该链接的更新（并给出上次更新时间）。";

// A subscription may sit behind an extract code; the adapter needs it to
// unlock the share before Baidu answers /share/list. The stored pwd is
// decrypted here and never logged. It *is* shown on the subscription's own page
// (this is the admin's own data, and copying 「链接+提取码」 is the everyday action);
// forms still never echo it back.
function sharePwd(ctx, row) {
  if (!row.pwd_enc) return null;
  try {
    return ctx.services?.decryptCredential?.(row.pwd_enc) ?? null;
  } catch {
    return null;
  }
}

function shareItem(ctx, row) {
  let pwd = null;
  if (row.pwd_enc) {
    try {
      pwd = ctx.services?.decryptCredential?.(row.pwd_enc) ?? null;
    } catch {
      pwd = null;
    }
  }
  return pwd ? { share_url: row.share_url, pwd } : { share_url: row.share_url };
}

// Baidu can enumerate the share links an account already follows
// (``/share/subscribe?method=list``), so the import page reads that list and
// turns picked rows into hub subscriptions. Rows keep Baidu's own change
// signal (``has_update`` / ``last_update_time``) visible.
function surlOf(url) {
  const match = String(url || "").match(/\/s\/([A-Za-z0-9_-]+)/);
  return match ? match[1] : String(url || "").trim();
}

// 列一个目录的子目录（只读，能力 own.list）。契约见 adapter /v1/own/list：
// page_size 上限 100（问 1000 会被静默截断，之前就是这样把 101 项以后当成不存在），
// 末页判据是 has_more；错误码 NOT_FOUND / AUTH_EXPIRED / NETWORK_ERROR（可重试）/
// SECURITY_VERIFICATION（不可自动重试）。
async function listDirs(ctx, { provider, accountId, path, refresh = false }) {
  const cached = dirCacheRepo.get(ctx.db, { provider, accountId, path });
  if (cached?.fresh && !refresh) return { dirs: cached.dirs, cached: true, fetchedAt: cached.fetchedAt };
  const access = createFileAccess({
    db: ctx.db,
    registry: ctx.services?.registry,
    decryptCredential: ctx.services?.decryptCredential,
  });
  const dirs = [];
  let hasMore = false;
  // A folder with more than ~1000 subdirectories is not a save target anybody
  // browses by hand. Refuse an incomplete listing instead of caching a silent
  // truncation; the operator can type the path or split the folder.
  for (let page = 1; page <= 10; page += 1) {
    const data = await access.ownCall(provider, Number(accountId), "own.list", "/v1/own/list", {
      path, page, page_size: 100, dirs_only: true,
    });
    for (const entry of data?.entries ?? []) {
      if (entry?.is_dir && entry.path) dirs.push(String(entry.path));
    }
    hasMore = Boolean(data?.has_more);
    if (!hasMore) break;
  }
  if (hasMore) {
    throw new HubError(
      "LIST_TOO_LARGE",
      `目录项过多（超过 ${10 * 100} 项），无法完整列举；请在网盘侧拆分该目录或直接输入路径`,
      422,
    );
  }
  dirCacheRepo.put(ctx.db, { provider, accountId, path, dirs });
  return { dirs, cached: false, fetchedAt: Date.now() };
}

// The form asks for a directory listing the moment the picker opens; a submit
// re-asks with refresh=1 so a directory deleted in the browser cannot be saved
// silently.
const DIR_ERROR_STATUS = {
  NOT_FOUND: 404, AUTH_EXPIRED: 409, SECURITY_VERIFICATION: 409, NETWORK_ERROR: 502,
  LIST_TOO_LARGE: 422,
};

async function nativeList(ctx, account) {
  const access = createFileAccess({
    db: ctx.db,
    registry: ctx.services?.registry,
    decryptCredential: ctx.services?.decryptCredential,
  });
  return access.ownCall(
    account.provider, Number(account.id), "share.subscribe", "/v1/share/subscribe/list", {},
  );
}

async function nativeRows(ctx, account) {
  const data = await nativeList(ctx, account);
  const imported = new Set(subsRepo.list(ctx.db).map((row) => surlOf(row.share_url)));
  return (data.items ?? []).map((item) => {
    const surl = surlOf(item.share_url);
    const known = imported.has(surl) || (item.surl ? imported.has(item.surl) : false);
    const invalid = Number(item.status) !== 0;
    return {
      ...item,
      key: surl,
      imported: known,
      statusLabel: invalid ? item.status_tips || "分享不可用" : "有效",
      statusVariant: invalid ? "danger" : "ok",
      updatedText: item.updated_at ? formatTime(item.updated_at) : "—",
    };
  });
}

// 每行按分享名在已有目录里挑一个最近的；挑不到就留空，交给「保存目录」兜底。
function withRecommendedDirs(ctx, rows, accountIds) {
  const pool = collectDirs(ctx.db, { accountIds });
  return rows.map((row) => {
    const best = rankDirs(pool, row.title || row.key, { limit: 1, withScores: true })[0];
    return { ...row, rec: best && best.score >= 20 ? best.dir : "" };
  });
}

async function nativeStatus(ctx, row) {
  const services = ctx.services ?? {};
  const provider = row.source_provider;
  if (!services.registry?.can?.(provider, "share.subscribe")) return null;
  const access = createFileAccess({
    db: ctx.db, registry: services.registry, decryptCredential: services.decryptCredential,
  });
  try {
    const data = await access.ownCall(
      provider, Number(row.source_account_id), "share.subscribe", "/v1/share/subscribe",
      { action: "query", share_urls: [shareItem(ctx, row)] },
    );
    const item = (data.items ?? [])[0] ?? null;
    const skipped = (data.skipped ?? [])[0] ?? null;
    return { item, skipped, error: "" };
  } catch (error) {
    return { item: null, skipped: null, error: error?.message || String(error) };
  }
}

// Every subscription mutation is audited at the route boundary, matching the
// MCP tools. Only ids/providers/name/paths/mode/cron are recorded; pwd and any
// credential stay out of audit_log.
// 表单里的标签是一行文本（逗号或空格分隔）；页面只做搬运，去重与上限在仓库层判。
function parseTags(raw) {
  return String(raw ?? "")
    .split(/[,，;；\s]+/)
    .map((tag) => tag.trim())
    .filter(Boolean);
}

function auditWrite(ctx, action, payload) {
  auditRepo.write(ctx.db, {
    actor: ctx.session?.username ?? "unknown",
    action,
    payload,
  });
}

function auditPayload(id, values) {
  return {
    id,
    sourceProvider: values.source_provider,
    sourceAccountId: Number(values.source_account_id),
    targetProvider: values.target_provider,
    targetAccountId: Number(values.target_account_id),
    name: values.name,
    targetDir: values.target_dir,
    sourceSaveDir: values.source_save_dir || null,
    downloadSubdir: values.download_subdir || null,
    transferMode: values.transfer_mode,
    cron: values.cron,
  };
}

export function createSubscriptionRoutes({ runner } = {}) {
  return [
    {
      method: "GET",
      match: (path) => path === "/subscriptions",
      handler: ({ res, db, csrf, url, services }) => {
        const requested = url.searchParams.get("state") ?? "all";
        const state = FILTERS.has(requested) ? requested : "all";
        // `services` travels with the ctx: the drawer decrypts the share's code
        // with it, and a ctx built without it silently rendered 「无提取码」.
        const ctx = { res, db, csrf, url, services };
        renderList(ctx, 200, state);
      },
    },
    {
      // 保存目录选择器：本地缓存先渲染，refresh=1 才去网盘现列。
      method: "GET",
      match: (path) => path === "/subscriptions/dirs",
      handler: async (ctx) => {
        const provider = ctx.url.searchParams.get("provider") ?? "";
        const accountId = Number(ctx.url.searchParams.get("account")) || 0;
        const path = ctx.url.searchParams.get("path") || "/";
        const refresh = ctx.url.searchParams.get("refresh") === "1";
        if (!provider || !accountId) {
          sendJson(ctx.res, 422, { error: "VALIDATION_ERROR", message: "缺少 provider 或 account" });
          return;
        }
        try {
          const { dirs, cached, fetchedAt } = await listDirs(ctx, { provider, accountId, path, refresh });
          sendJson(ctx.res, 200, { path, dirs, cached, fetchedAt });
        } catch (error) {
          const code = String(error?.code ?? "UNKNOWN");
          sendJson(ctx.res, DIR_ERROR_STATUS[code] ?? 502, {
            error: code,
            message: error?.message ?? "列目录失败",
            // 人机校验要把链接带出去；其余错误没有可执行的东西。
            verifyUrl: error?.detail?.verify_url ?? null,
            retryable: code === "NETWORK_ERROR",
          });
        }
      },
    },
    {
      method: "GET",
      match: (path) => path === "/subscriptions/new",
      handler: (ctx) => {
        renderNew(ctx, 200);
      },
    },
    {
      method: "GET",
      match: (path) => path === "/subscriptions/import",
      handler: async (ctx) => {
        const accounts = accountsRepo.list(ctx.db);
        const capable = (row) => ctx.services?.registry?.can?.(row.provider, "share.subscribe");
        const requested = Number(ctx.url.searchParams.get("account")) || null;
        const account = accounts.find((row) => Number(row.id) === requested)
          ?? accounts.find(capable)
          ?? null;
        const imported = ctx.url.searchParams.get("imported");
        const done = imported === null
          ? null
          : {
            imported: Number(imported) || 0,
            skipped: Number(ctx.url.searchParams.get("skipped")) || 0,
          };
        const providers = providerRows(ctx.db);
        const display = (row) => ({
          ...row,
          label: `${providers.find((p) => p.provider === row.provider)?.displayName ?? row.provider} · ${row.name}`,
        });
        const html = ({ rows = null, error = "", async = false, asyncShell = false, asyncBanner = "" }) => layout({
          title: "从网盘原生订阅导入",
          csrf: ctx.csrf,
          current: "/subscriptions",
          db: ctx.db,
          body: subscriptionsImportPage({
            accounts: accounts.map(display),
            csrf: ctx.csrf,
            sourceAccountId: account?.id ?? null,
            targetAccountId: account?.id ?? null,
            rows,
            error,
            canToggle: false,
            done,
            async,
            asyncShell,
            asyncBanner,
          }),
        });

        let streaming = false;
        if (account) {
          const shell = html({ async: true, asyncShell: true });
          streaming = startHtmlStream(ctx.res, shell, ASYNC_MARKER);
        }

        let rows = null;
        let error = "";
        if (account) {
          try {
            rows = withRecommendedDirs(ctx, await nativeRows(ctx, account), [account.id]);
          } catch (failure) {
            error = `读取原生订阅失败：${failure?.message || failure}`;
          }
        }

        if (streaming) {
          const asyncBanner = error ? banner("danger", error) : "";
          finishHtmlStream(ctx.res, html({
            rows, error: "", async: true, asyncShell: false, asyncBanner,
          }), ASYNC_MARKER);
          return;
        }

        sendHtml(ctx.res, 200, html({ rows, error }));
      },
    },
    {
      method: "POST",
      match: (path) => path === "/subscriptions/import",
      handler: async (ctx) => {
        const form = await csrfForm(ctx);
        if (!form) return;
        const accounts = accountsRepo.list(ctx.db);
        const accountId = Number(formValue(form, "source_account"));
        const account = accounts.find((row) => Number(row.id) === accountId) ?? null;
        const targetId = Number(formValue(form, "target_account_id")) || accountId;
        const target = accounts.find((row) => Number(row.id) === targetId) ?? null;
        const picks = new Set(
          form.getAll("picks").flatMap((value) => String(value).split(",")).map((value) => surlOf(value)),
        );
        const targetDir = formValue(form, "target_dir") || "/";
        const cron = formValue(form, "cron") || "0 3 * * *";
        const enabled = form.get("enabled") === "on";
        const downloadEnabled = form.get("download_enabled") === "on";
        const dedupeByMd5 = form.get("dedupe_by_md5") === "on";

        const fail = (message) => {
          sendHtml(ctx.res, 422, layout({
            title: "从网盘原生订阅导入",
            csrf: ctx.csrf,
            current: "/subscriptions",
            db: ctx.db,
            body: subscriptionsImportPage({
              accounts: accounts.map((row) => ({ ...row, label: `${row.provider} · ${row.name}` })),
              csrf: ctx.csrf,
              sourceAccountId: account?.id ?? null,
              targetAccountId: target?.id ?? account?.id ?? null,
              rows: null,
              error: message,
            }),
          }));
        };

        if (!account || !target) return fail("请选择源账号与目标账号。");
        if (!targetDir.startsWith("/")) return fail("保存目录需以 / 开头。");
        if (!picks.size) return fail("没有勾选任何原生订阅。");

        let items = [];
        try {
          items = (await nativeList(ctx, account)).items ?? [];
        } catch (error) {
          return fail(`读取原生订阅失败：${error?.message || error}`);
        }

        const existing = new Set(subsRepo.list(ctx.db).map((row) => surlOf(row.share_url)));
        let imported = 0;
        let skipped = 0;
        const failures = [];
        for (const item of items) {
          const surl = surlOf(item.share_url);
          if (!picks.has(surl) && !(item.surl && picks.has(item.surl))) continue;
          if (existing.has(surl)) {
            skipped += 1;
            continue;
          }
          // 这一行在表格里填的目录优先；留空才用统一的「保存目录」。
          const chosenDir = String(form.get(`d:${surl}`) ?? "").trim();
          if (chosenDir && !chosenDir.startsWith("/")) {
            failures.push(`${item.title || surl}: 保存目录需以 / 开头`);
            continue;
          }
          const dirForItem = chosenDir || targetDir;
          const values = {
            source_provider: account.provider,
            source_account_id: String(account.id),
            target_provider: target.provider,
            target_account_id: String(target.id),
            name: item.title || surl,
            share_url: item.share_url,
            pwd: item.pwd || "",
            target_dir: dirForItem,
            cron,
            transfer_mode: "auto",
            keep_source_copy: false,
            download_enabled: downloadEnabled,
            download_subdir: "",
            dedupe_by_md5: dedupeByMd5 ? 1 : 0,
          };
          const { errors, nextRunAt, values: validated } = validateSubscription(ctx.db, values, {
            mode: "create", registry: ctx.services?.registry,
          });
          if (Object.keys(errors).length) {
            failures.push(`${item.title || surl}: ${Object.values(errors)[0]}`);
            continue;
          }
          subsRepo.create(ctx.db, {
            sourceProvider: account.provider,
            sourceAccountId: Number(account.id),
            targetProvider: target.provider,
            targetAccountId: Number(target.id),
            name: validated.name,
            shareUrl: item.share_url,
            pwdEnc: item.pwd ? encryptPwd(ctx, item.pwd) : null,
            targetDir: validated.target_dir,
            sourceSaveDir: null,
            transferMode: "auto",
            keepSourceCopy: false,
            cron: validated.cron,
            downloadEnabled: validated.download_enabled === true || validated.download_enabled === 1,
            downloadSubdir: null,
            dedupeByMd5: validated.dedupe_by_md5 ? 1 : 0,
            enabled,
            status: "active",
            nextRunAt: enabled ? nextRunAt ?? null : null,
          });
          existing.add(surl);
          imported += 1;
        }
        auditWrite(ctx, "import_native_subscriptions", {
          sourceAccountId: account.id,
          targetAccountId: target.id,
          imported,
          skipped,
          enabled,
          downloadEnabled,
        });
        if (!imported && failures.length) {
          return fail(`没有导入成功：${failures.slice(0, 3).join("；")}`);
        }
        redirect(
          ctx.res,
          `/subscriptions/import?account=${account.id}&imported=${imported}&skipped=${skipped + failures.length}`,
        );
      },
    },
    {
      method: "POST",
      match: (path) => path === "/subscriptions",
      handler: async (ctx) => {
        const form = await csrfForm(ctx);
        if (!form) return;
        const collected = collectSubscriptionValues(form);
        const { errors, values, nextRunAt } = validateSubscription(ctx.db, collected, {
          mode: "create", registry: ctx.services.registry,
        });
        if (Object.keys(errors).length) {
          renderNew(ctx, 422, { values: withoutSecret(values), errors });
          return;
        }

        const id = subsRepo.create(ctx.db, {
          sourceProvider: values.source_provider,
          sourceAccountId: Number(values.source_account_id),
          targetProvider: values.target_provider,
          targetAccountId: Number(values.target_account_id),
          name: values.name,
          shareUrl: values.share_url,
          pwdEnc: encryptPwd(ctx, values.pwd),
          targetDir: values.target_dir,
          sourceSaveDir: values.source_save_dir || null,
          transferMode: values.transfer_mode,
          keepSourceCopy: values.keep_source_copy,
          cron: values.cron,
          downloadEnabled: values.download_enabled,
          downloadSubdir: values.download_subdir || null,
          dedupeByMd5: values.dedupe_by_md5 ? 1 : 0,
          tags: parseTags(values.tags),
          enabled: true,
          status: "active",
          nextRunAt: null,
        });
        subsRepo.update(ctx.db, id, { next_run_at: nextRunAt });
        auditWrite(ctx, "create_subscription", auditPayload(id, values));
        redirect(ctx.res, withDone("/subscriptions", "sub.create"));
      },
    },
    {
      method: "GET",
      match: (path) => /^\/subscriptions\/\d+$/.test(path),
      handler: async (ctx) => {
        const id = pathId(ctx.url.pathname);
        const row = id ? subsRepo.get(ctx.db, id) : null;
        if (!row) throw new NotFound("订阅不存在");
        const ran = ctx.url.searchParams.get("ran") === "1";
        const nativeDone = ctx.url.searchParams.get("native") ?? "";
        // The page itself is DB-only; only the 原生订阅 tab asks Baidu. Send the
        // page first, with a skeleton in that tab, and append its panel when the
        // adapter answers.
        const expectsNative = Boolean(
          ctx.services?.registry?.can?.(row.source_provider, "share.subscribe"),
        );
        let streaming = false;
        if (expectsNative) {
          const shell = detailHtml(ctx, row, {
            ran, nativeDone, native: { pending: true }, asyncNative: true,
          });
          streaming = startHtmlStream(ctx.res, shell, ASYNC_MARKER);
        }
        const native = expectsNative ? await nativeStatus(ctx, row) : null;
        if (streaming) {
          finishHtmlStream(ctx.res, detailHtml(ctx, row, {
            ran, nativeDone, native, asyncNative: true,
          }), ASYNC_MARKER);
          return;
        }
        renderDetail(ctx, 200, row, { ran, native, nativeDone });
      },
    },
    {
      method: "POST",
      match: (path) => /^\/subscriptions\/\d+\/native$/.test(path),
      handler: async (ctx) => {
        const form = await csrfForm(ctx);
        if (!form) return;
        const id = pathId(ctx.url.pathname);
        const row = id ? subsRepo.get(ctx.db, id) : null;
        if (!row) throw new NotFound("订阅不存在");
        const action = String(form.get("action") ?? "");
        if (!["add", "cancel"].includes(action)) {
          renderDetail(ctx, 422, row, { error: "未知的原生订阅操作。" });
          return;
        }
        try {
          const access = createFileAccess({
            db: ctx.db,
            registry: ctx.services?.registry,
            decryptCredential: ctx.services?.decryptCredential,
          });
          await access.ownCall(
            row.source_provider, Number(row.source_account_id), "share.subscribe",
            "/v1/share/subscribe", { action, share_urls: [shareItem(ctx, row)] },
          );
          auditWrite(ctx, `native_subscribe_${action}`, { id, name: row.name });
          redirect(ctx.res, withDone(`/subscriptions/${id}`, action === "add" ? "sub.native.on" : "sub.native.off"));
        } catch (error) {
          renderDetail(ctx, 422, row, {
            error: `原生订阅操作失败：${error?.message || error}`,
            native: await nativeStatus(ctx, row),
          });
        }
      },
    },
    {
      method: "POST",
      match: (path) => /^\/subscriptions\/\d+$/.test(path),
      handler: async (ctx) => {
        const form = await csrfForm(ctx);
        if (!form) return;
        const id = pathId(ctx.url.pathname);
        const row = id ? subsRepo.get(ctx.db, id) : null;
        if (!row) throw new NotFound("订阅不存在");

        const collected = collectSubscriptionValues(form);
        const { errors, values, nextRunAt } = validateSubscription(ctx.db, collected, {
          mode: "update", existing: row, registry: ctx.services.registry,
        });
        if (Object.keys(errors).length) {
          renderDetail(ctx, 422, row, { values: withoutSecret(values), errors });
          return;
        }

        const changes = {
          source_provider: values.source_provider,
          source_account_id: Number(values.source_account_id),
          target_provider: values.target_provider,
          target_account_id: Number(values.target_account_id),
          name: values.name,
          share_url: values.share_url,
          target_dir: values.target_dir,
          source_save_dir: values.source_save_dir || null,
          transfer_mode: values.transfer_mode,
          keep_source_copy: values.keep_source_copy,
          download_enabled: values.download_enabled,
          download_subdir: values.download_subdir || null,
          dedupe_by_md5: values.dedupe_by_md5 ? 1 : 0,
          tags_json: parseTags(values.tags),
          cron: values.cron,
          // Saving is the recovery path for a row the scheduler parked, so the
          // saved row is always enabled again; pausing is not part of this form.
          enabled: true,
          status: "active",
          status_reason: null,
          next_run_at: nextRunAt,
        };
        // An empty field means "keep the existing pwd"; a new value replaces it.
        if (values.pwd) changes.pwd_enc = encryptPwd(ctx, values.pwd);
        subsRepo.update(ctx.db, id, changes);
        auditWrite(ctx, "update_subscription", auditPayload(id, values));
        redirect(ctx.res, withDone(`/subscriptions/${id}`, "sub.update"));
      },
    },
    {
      method: "POST",
      match: (path) => /^\/subscriptions\/\d+\/toggle$/.test(path),
      handler: async (ctx) => {
        const form = await csrfForm(ctx);
        if (!form) return;
        const id = pathId(ctx.url.pathname);
        const row = id ? subsRepo.get(ctx.db, id) : null;
        if (!row) throw new NotFound("订阅不存在");
        const enabled = !row.enabled;
        const changes = {
          enabled,
          status: enabled ? "active" : row.status,
          status_reason: enabled ? null : row.status_reason,
        };
        if (enabled && row.next_run_at == null) {
          try {
            changes.next_run_at = nextRunMs(row.cron, Date.now());
          } catch (error) {
            changes.status = "error";
            changes.status_reason = `invalid cron: ${row.cron}`;
            changes.next_run_at = null;
          }
        }
        subsRepo.update(ctx.db, id, changes);
        auditWrite(ctx, enabled ? "enable_subscription" : "pause_subscription", {
          id, name: row.name,
        });
        redirect(ctx.res, withDone("/subscriptions", enabled ? "sub.resume" : "sub.pause"));
      },
    },
    {
      // 重算归位建议。只写 suggestion 列，绝不写 save_target：那是人或 agent 的决定。
      method: "POST",
      match: (path) => /^\/subscriptions\/\d+\/placement\/suggest$/.test(path),
      handler: async (ctx) => {
        const form = await csrfForm(ctx);
        if (!form) return;
        const id = pathId(ctx.url.pathname);
        const row = id ? subsRepo.get(ctx.db, id) : null;
        if (!row) throw new NotFound("订阅不存在");
        const keys = String(formValue(form, "remote_keys") ?? "").trim();
        let wanted = null;
        if (keys) {
          try {
            wanted = JSON.parse(keys);
          } catch {
            throw new HubError("VALIDATION_ERROR", "remote_keys 不是合法 JSON。", 422);
          }
        }
        const rows = itemsRepo.listBySubscription(ctx.db, id, { filter: "all", limit: 500 }).rows
          .filter((item) => (Array.isArray(wanted) ? wanted.includes(String(item.remote_key)) : true));
        const result = suggestPlacement(ctx.db, row, rows.map((item) => ({ id: item.id, name: item.name })));
        redirect(ctx.res, withDone(`/subscriptions/${id}?items=all`, "placement.suggest"));
        void result;
      },
    },
    {
      // 采纳：把人（或 agent）选定的目录写成决定。targets 是 { remote_key: dir }。
      method: "POST",
      match: (path) => /^\/subscriptions\/\d+\/placement\/apply$/.test(path),
      handler: async (ctx) => {
        const form = await csrfForm(ctx);
        if (!form) return;
        const id = pathId(ctx.url.pathname);
        const row = id ? subsRepo.get(ctx.db, id) : null;
        if (!row) throw new NotFound("订阅不存在");
        let targets;
        try {
          targets = JSON.parse(String(form.get("targets") ?? "{}"));
        } catch {
          throw new HubError("VALIDATION_ERROR", "targets 不是合法 JSON。", 422);
        }
        const own = new Map(itemsRepo.listBySubscription(ctx.db, id, { filter: "all", limit: 500 }).rows
          .map((item) => [String(item.remote_key), item]));
        let applied = 0;
        for (const [key, dir] of Object.entries(targets ?? {})) {
          const item = own.get(String(key));
          // A key from another subscription is not a placement, it is an attempt
          // to write into someone else's row.
          if (!item) throw new HubError("VALIDATION_ERROR", `remote_key ${key} 不属于该订阅。`, 422);
          let path = String(dir ?? "").trim();
          if (path && !path.startsWith("/")) throw new HubError("VALIDATION_ERROR", "目标目录必须是绝对路径。", 422);
          if (path) {
            try {
              path = safeRemotePath(path, { label: "目标目录" });
            } catch (error) {
              throw new HubError("VALIDATION_ERROR", error.message, 422);
            }
          }
          itemsRepo.setSaveTarget(ctx.db, item.id, { dir: path || null, by: ctx.session?.username ?? "human" });
          applied += 1;
        }
        auditRepo.write(ctx.db, {
          actor: ctx.session?.username ?? "unknown",
          action: "placement.apply",
          payload: { subscriptionId: id, applied },
          result: "ok",
        });
        redirect(ctx.res, withDone(`/subscriptions/${id}?items=all`, "placement.apply"));
      },
    },
    {
      // 只读预览：读一次分享目录，把条目落成 pending（不转存）。订阅「看起来有效但
      // 打开没有内容」时（多半是从原生订阅导入后还没跑过），点这个就能看到文件树。
      method: "POST",
      match: (path) => /^\/subscriptions\/\d+\/preview$/.test(path),
      handler: async (ctx) => {
        const form = await csrfForm(ctx);
        if (!form) return;
        const id = pathId(ctx.url.pathname);
        const row = id ? subsRepo.get(ctx.db, id) : null;
        if (!row) throw new NotFound("订阅不存在");
        const access = createFileAccess({
          db: ctx.db, registry: ctx.services.registry, decryptCredential: ctx.services.decryptCredential,
        });
        const pwd = row.pwd_enc ? ctx.services.decryptCredential(row.pwd_enc) : null;
        const data = await access.ownCall(row.source_provider, row.source_account_id, "share.probe", "/v1/share/probe", {
          share_url: row.share_url, pwd,
        });
        const probed = Array.isArray(data?.items) ? data.items : (data?.entries ?? []);
        let added = 0;
        for (const entry of probed) {
          if (entry.is_dir || entry.remote_key == null) continue;
          itemsRepo.upsert(ctx.db, row.id, {
            remoteKey: String(entry.remote_key),
            path: entry.path,
            name: entry.name,
            size: Number(entry.size) || 0,
            isDir: false,
          });
          added += 1;
        }
        subsRepo.update(ctx.db, row.id, { last_checked_at: Date.now() });
        auditRepo.write(ctx.db, {
          actor: ctx.session.username,
          action: "subscription.preview",
          payload: { id: row.id, entries: added },
          result: "ok",
        });
        redirect(ctx.res, withDone(`/subscriptions/${row.id}`, "sub.preview"));
      },
    },

    {
      method: "POST",
      match: (path) => /^\/subscriptions\/\d+\/run$/.test(path),
      handler: async (ctx) => {
        const form = await csrfForm(ctx);
        if (!form) return;
        const id = pathId(ctx.url.pathname);
        const row = id ? subsRepo.get(ctx.db, id) : null;
        if (!row) throw new NotFound("订阅不存在");
        if (!row.enabled) {
          renderDetail(ctx, 422, row, { error: "订阅已停用，请先启用。" });
          return;
        }
        const activeRunner = ctx.services.runner ?? runner;
        if (!activeRunner) throw new HubError("RUNNER_UNAVAILABLE", "运行器不可用", 503);
        await activeRunner.run(id, "manual");
        auditWrite(ctx, "run_subscription_now", { id, name: row.name });
        redirect(ctx.res, withDone(`/subscriptions/${id}`, "sub.run"));
      },
    },
    {
      // 选定若干条已发现的条目单独转存/下载：不必为了一条文件去跑整条订阅。
      method: "POST",
      match: (path) => /^\/subscriptions\/\d+\/items\/(transfer|download)$/.test(path),
      handler: async (ctx) => {
        const form = await csrfForm(ctx);
        if (!form) return;
        const id = pathId(ctx.url.pathname);
        const row = id ? subsRepo.get(ctx.db, id) : null;
        if (!row) throw new NotFound("订阅不存在");
        const action = ctx.url.pathname.endsWith("/download") ? "download" : "transfer";

        let keys = [];
        try {
          keys = JSON.parse(form.get("remote_keys") || "[]");
        } catch {
          keys = [];
        }
        keys = (Array.isArray(keys) ? keys : []).map((key) => String(key)).filter(Boolean);

        // 目录是「范围」：勾一个文件夹等于勾它下面已经被发现的条目。展开放在
        // 服务端，因为浏览器只看到当前目录这一层。路径必须以 / 开头，且只能
        // 命中这条订阅自己的行。
        let scopes = [];
        try {
          scopes = JSON.parse(form.get("dir_scopes") || "[]");
        } catch {
          scopes = [];
        }
        scopes = (Array.isArray(scopes) ? scopes : [])
          .map((scope) => String(scope ?? "").trim())
          .filter((scope) => scope.startsWith("/"))
          .map((scope) => (scope.length > 1 ? scope.replace(/\/+$/, "") : scope));

        if (!keys.length && !scopes.length) {
          renderDetail(ctx, 422, row, { error: "没有选中任何条目。" });
          return;
        }

        // 只认属于这条订阅、且已发现的行；key 由前面查出，不接受任意 fs_id。
        const under = (path) => scopes.some((scope) => {
          const value = String(path ?? "");
          return value === scope || value.startsWith(scope === "/" ? "/" : `${scope}/`);
        });
        const wanted = new Set(keys);
        // items 的路径列叫 source_path（发现时的分享内路径），不是 path。
        const rows = itemsRepo.listBySubscription(ctx.db, id, { filter: "all", limit: 500 }).rows
          .filter((item) => wanted.has(String(item.remote_key))
            || under(item.source_path ?? item.path));
        if (!rows.length) {
          renderDetail(ctx, 422, row, { error: "所选项都不属于这条订阅。" });
          return;
        }

        const access = createFileAccess({
          db: ctx.db, registry: ctx.services.registry, decryptCredential: ctx.services.decryptCredential,
        });
        const credential = ctx.services.decryptCredential(
          accountsRepo.get(ctx.db, row.source_account_id).credential_enc,
        );
        const pwd = row.pwd_enc ? ctx.services.decryptCredential(row.pwd_enc) : null;

        if (action === "transfer") {
          const pending = rows.filter((item) => item.save_status !== "saved");
          if (!pending.length) {
            redirect(ctx.res, withDone(`/subscriptions/${id}`, "items.saved"));
            return;
          }
          const mode = resolveMode(row);
          if (mode === "relay") {
            if (!row.source_save_dir) {
              throw new HubError("VALIDATION_ERROR", "中转订阅缺少暂存目录（source_save_dir）", 422);
            }
            const mkdir = access.connect(row.source_provider, row.source_account_id, "own.mkdir");
            await mkdir.client.call("POST", "/v1/own/mkdir", {
              credential: mkdir.credential, path: row.source_save_dir,
            });
          }
          // 能力门禁与凭据都走同一条解析路径：connect 会校验 provider/账号/能力。
          const { client } = access.connect(row.source_provider, row.source_account_id, "share.transfer");
          const result = await client.call("POST", "/v1/share/transfer", {
            credential,
            share_url: row.share_url,
            pwd,
            remote_keys: pending.map((item) => String(item.remote_key)),
            target_dir: mode === "relay" ? row.source_save_dir : row.target_dir,
          });
          const saved = new Map((result?.saved ?? []).map((entry) => [String(entry.remote_key), entry.path]));
          for (const item of pending) {
            const path = saved.get(String(item.remote_key));
            if (!path) {
              itemsRepo.updateSave(ctx.db, item.id, { status: "failed", error: "所选条目未能转存（分享可能已变更）" });
              continue;
            }
            if (mode !== "relay") {
              itemsRepo.updateSave(ctx.db, item.id, { status: "saved", savedPath: path });
              continue;
            }
            const plan = planManualTransfer(row, path, item.id);
            if (!plan.relay) {
              itemsRepo.updateSave(ctx.db, item.id, { status: "failed", error: plan.error });
              continue;
            }
            relaysRepo.create(ctx.db, {
              itemId: item.id,
              subscriptionId: row.id,
              sourceProvider: row.source_provider,
              sourceAccountId: row.source_account_id,
              targetProvider: row.target_provider,
              targetAccountId: row.target_account_id,
              sourcePath: path,
              targetPath: plan.relay.targetPath,
              stagingPath: plan.relay.stagingPath,
            });
            itemsRepo.updateRelay(ctx.db, item.id, "queued", path);
          }
          auditWrite(ctx, "transfer_selected_items", { id, keys: pending.length, saved: saved.size });
          redirect(ctx.res, withDone(`/subscriptions/${id}`, "items.transfer"));
          return;
        }

        // download：只有已经转存（有 saved_path）的条目能下载
        const downloadable = rows.filter((item) => item.save_status === "saved" && item.saved_path);
        let queued = 0;
        for (const item of downloadable) {
          downloadsRepo.create(ctx.db, {
            itemId: item.id,
            provider: row.target_provider,
            accountId: row.target_account_id,
            remotePath: item.saved_path,
            localPath: null,
          });
          queued += 1;
        }
        auditWrite(ctx, "download_selected_items", { id, keys: rows.length, queued });
        if (!queued) {
          renderDetail(ctx, 422, row, { error: "所选项还没有转存到网盘，先转存再下载。" });
          return;
        }
        redirect(ctx.res, withDone(`/subscriptions/${id}`, "items.download"));
      },
    },
    {
      method: "POST",
      match: (path) => /^\/subscriptions\/\d+\/delete$/.test(path),
      handler: async (ctx) => {
        const form = await csrfForm(ctx);
        if (!form) return;
        const id = pathId(ctx.url.pathname);
        const row = id ? subsRepo.get(ctx.db, id) : null;
        if (!row) throw new NotFound("订阅不存在");
        if (!form.get("confirm")) {
          renderDetail(ctx, 422, row, { errors: { confirm: "请勾选确认后再删除订阅。" } });
          return;
        }
        subsRepo.remove(ctx.db, id);
        auditWrite(ctx, "delete_subscription", { id, name: row.name });
        redirect(ctx.res, withDone("/subscriptions", "sub.delete"));
      },
    },
  ];
}
