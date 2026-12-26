import { dirname, posix, relative, sep } from "node:path";
import { rm } from "node:fs/promises";
import * as accountsRepo from "../../db/repositories/accounts.mjs";
import * as downloadsRepo from "../../db/repositories/downloads.mjs";
import * as auditRepo from "../../db/repositories/audit.mjs";
import { createFileAccess } from "../../pan/file-access.mjs";
import { safeRemotePath } from "../../util/paths.mjs";
import { DEFAULT_FIELDS_LIMIT, parseMultipart } from "../../util/upload.mjs";
import { HubError } from "../../util/errors.mjs";
import { verifyCsrf } from "../auth.mjs";
import { layout } from "../views/layout.mjs";
import {
  ASYNC_MARKER, filesPage, recycleForbiddenPage, recyclePage, sharesPage, uploadPage,
} from "../views/files.mjs";
import { banner as bannerHtml } from "../views/ui.mjs";
import {
  csrfForm, finishHtmlStream, forbiddenPage, formValue, redirect, sendHtml, sendJson, startHtmlStream,
} from "./common.mjs";
import { providerRows } from "./providers.mjs";
import { error as logError } from "../../util/log.mjs";

const PAGE_SIZE = 200;

// Each upload owns a directory under the temp root; removing the file alone
// would leave an empty folder per upload behind.
function discardTemp(tempPath) {
  if (!tempPath) return Promise.resolve();
  return rm(dirname(tempPath), { recursive: true, force: true }).catch(() => {});
}
const MAX_ITEMS = 50;
// Handles become a URL segment for the adapter: no `:` (scheme separator) and
// no `.`/`..` segment; each dot must be followed by a real name character.
const HANDLE_RE = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/;
const HANDLE_MAX_LENGTH = 200;
// Upload handles outlive the transfer: a 2 GB upload on a slow link can run for
// hours, and pruning its entry would delete the source file mid-read.
const TRACK_MAX_MS = 6 * 60 * 60 * 1000;
const DEFAULT_MAX_UPLOAD = 2 * 1024 ** 3;
// A status query can fail transiently (adapter restart, a slow poll timing
// out). Only a missing handle is terminal; every other failure keeps the entry
// and the temp file, up to this many consecutive failures or one hour.
const STATUS_FAILURE_CAP = 10;
const STATUS_DEADLINE_MS = 60 * 60 * 1000;

// key -> [capability, operator-facing label]. `caps`/`reasons` in the views use
// the same keys so a control and its explanation can never disagree.
const CAPABILITIES = {
  list: ["own.list", "浏览文件"],
  mkdir: ["own.mkdir", "新建目录"],
  rename: ["own.rename", "重命名"],
  copy: ["own.copy", "复制"],
  remove: ["own.remove", "删除"],
  download: ["own.download", "下载到本地"],
  share: ["own.share", "创建分享"],
  recycle: ["own.recycle", "回收站"],
  upload: ["own.upload", "上传"],
};

const FAILURE_COPY = {
  AUTH_EXPIRED: "账号凭据已失效，请到账号页更新 Cookie 后重试。",
  RATE_LIMITED: "网盘接口限流，请稍后重试。",
  ADAPTER_UNAVAILABLE: "网盘适配器暂不可用，请稍后重试。",
  // A generic sentence sent the owner hunting in the UI while the adapter was the
  // one failing. Say who failed and what to do next; the code rides along in the
  // banner's mono line.
  UPSTREAM_ERROR: "网盘适配器返回了异常（不是页面故障）。可以先点「检查」确认服务商状态；若持续失败，把错误码和目录一起报过来。",
  NOT_FOUND: "远端路径不存在，可能已被移动或删除。",
  ACCOUNT_DISABLED: "该账号当前不可用，请到账号页检查。",
  PROVIDER_MISMATCH: "所选账号不属于该服务商。",
  CREDENTIAL_INVALID: "账号凭据无法解密，请重新保存 Cookie。",
  CAPABILITY_UNSUPPORTED: "该服务商不支持此操作。",
  // The link is one-shot and can open a page that offers nothing: an account
  // without a bound phone answers 「暂无验证方式」, and then no amount of retrying
  // here will help -- say that instead of letting the operator loop.
  SECURITY_VERIFICATION: "该操作需要百度人工安全校验：点右侧链接完成验证后重试。若验证页提示「暂无验证方式」，说明该百度账号没有可用验证方式（通常是未绑定手机号），需先在网盘账号安全里绑定手机号。",
  PAYLOAD_TOO_LARGE: "上传文件超过大小限制，请选择更小的文件。",
  FIELD_TOO_LARGE: "表单内容过大，请精简后重试。",
  FILE_REQUIRED: "请选择要上传的文件。",
  MULTIPART_INVALID: "上传数据格式不正确，请重新选择文件。",
  MULTIPART_ABORTED: "上传连接已中断，请重新选择文件上传。",
};

function failureCopy(error) {
  const code = error?.code;
  if (code === "INVALID_PATH" || code === "VALIDATION_ERROR" || code === "CONFIRM_REQUIRED") {
    return error.message || "请检查提交内容后重试。";
  }
  // Baidu answers errno 115 with its own words, "账号异常，禁止分享". Measured
  // 2026-11-01 on this account: a small .ens file, a music folder and a permanent
  // share were all refused, so it is the account that may not create shares, not
  // the folder. Say that instead of "adapter returned an exception", which sends
  // the operator looking at us.
  if (/error_code:?\s*115\b/.test(String(error?.message ?? ""))) {
    return "百度拒绝了这次分享请求（errno 115）。实测这个账号只在「无提取码」分享上被拒，带提取码的正常 —— 现在留空会自动生成 4 位提取码，所以不该再撞上；如果还出现，就是百度侧风控，稍后重试或到 pan.baidu.com 看账号提示。";
  }
  return FAILURE_COPY[code] ?? "操作失败，请稍后重试。";
}

// HTML routes keep 4xx semantics; adapter/infra failures collapse to 502 so a
// 5xx detail never leaks. Capability and payload errors get their own status.
function failureStatus(error) {
  if (error?.code === "CAPABILITY_UNSUPPORTED") return 403;
  if (error?.code === "PAYLOAD_TOO_LARGE" || error?.code === "FIELD_TOO_LARGE") return 413;
  const status = Number(error?.status);
  if (Number.isInteger(status) && status >= 400 && status < 500) {
    return status === 401 ? 422 : status;
  }
  return 502;
}

// Baidu answers /api/filemanager?opera=delete with errno 132 plus an
// interactive security check (authwidget), so delete and the recycle bin are
// unavailable there for a reason that is not "no such interface".
const VERIFIED_DELETE_REASON = {
  baidu: "百度网盘的删除需要人工安全验证（errno 132），暂不可用",
};

function capabilityReason(displayName, capability, label, provider = "") {
  if (capability === "own.remove" && VERIFIED_DELETE_REASON[provider]) {
    return VERIFIED_DELETE_REASON[provider];
  }
  if (capability === "own.recycle") {
    return VERIFIED_DELETE_REASON[provider]
      ? "百度网盘的回收站同样受删除安全验证限制，暂不可用"
      : `${displayName}没有回收站接口`;
  }
  return `${displayName}不支持${label}`;
}

function providerCaption(db, provider) {
  return providerRows(db).find((row) => row.provider === provider)?.displayName ?? provider;
}

function defaultProvider(providers, accounts) {
  const healthyWithAccount = providers.find(
    (row) => row.status === "ok" && accounts.some((account) => account.provider === row.provider),
  );
  const healthy = providers.find((row) => row.status === "ok");
  return (healthyWithAccount ?? healthy ?? providers[0])?.provider ?? "";
}

// Never throws: an error page still has to render a coherent header, so an
// unknown provider falls back to the default and reports the problem.
function resolvePageScope({ db, provider, accountId }) {
  const providers = providerRows(db);
  const accounts = accountsRepo.list(db);
  let chosen = String(provider ?? "").trim();
  let problem = "";

  if (!chosen) chosen = defaultProvider(providers, accounts);
  let providerRow = providers.find((row) => row.provider === chosen) ?? null;
  if (chosen && !providerRow) {
    problem = "所选服务商不存在。";
    chosen = defaultProvider(providers, accounts);
    providerRow = providers.find((row) => row.provider === chosen) ?? null;
  }

  const explicit = Number(accountId) > 0;
  let account = null;
  if (explicit) {
    account = accounts.find((row) => Number(row.id) === Number(accountId)) ?? null;
    if (!account) problem = "所选账号不存在，请重新选择。";
    else if (account.provider !== chosen) {
      problem = "所选账号不属于该服务商。";
      account = null;
    }
  } else {
    account = accounts.find((row) => row.provider === chosen && row.status === "ok") ?? null;
    if (!account && accounts.some((row) => row.provider === chosen)) {
      problem = "该服务商暂无状态正常的账号，请到账号页处理。";
    }
  }

  return { providers, accounts, provider: chosen, providerRow, account, problem };
}

function emptyCaps() {
  return Object.fromEntries(Object.keys(CAPABILITIES).map((key) => [key, false]));
}

export function capsOf(registry, provider) {
  const caps = {};
  for (const [key, [capability]] of Object.entries(CAPABILITIES)) {
    caps[key] = Boolean(registry?.can?.(provider, capability));
  }
  return caps;
}

export function reasonsFor(provider, displayName) {
  const reasons = {};
  for (const [key, [capability, label]] of Object.entries(CAPABILITIES)) {
    reasons[key] = capabilityReason(displayName || provider, capability, label, provider);
  }
  return reasons;
}

function navDisabledFor(caps, reasons, provider) {
  if (!provider) return {};
  const disabled = {};
  if (!caps.share) disabled["/shares"] = reasons.share;
  if (!caps.recycle) disabled["/recycle"] = reasons.recycle;
  return disabled;
}

function requireConfirm(value, expected) {
  if (String(value ?? "") !== String(expected)) {
    throw new HubError("CONFIRM_REQUIRED", "确认内容与目标不一致，请重新输入。", 400);
  }
}

function pathItems(raw) {
  return String(raw ?? "").split(",").map((item) => item.trim()).filter(Boolean);
}

// The same normalisation the path list gets, so "/a.mkv, /b.mkv" is an
// acceptable confirm for the parsed pair.
function normalizePathList(raw) {
  return pathItems(raw).join(",");
}

function parsePathList(raw) {
  const items = pathItems(raw);
  if (items.length === 0) throw new HubError("VALIDATION_ERROR", "请填写至少一个路径。", 422);
  if (items.length > MAX_ITEMS) {
    throw new HubError("VALIDATION_ERROR", `一次最多处理 ${MAX_ITEMS} 项。`, 422);
  }
  return items.map((item) => safeRemotePath(item, { label: "路径" }));
}

function safePathOr(value, fallback = "/") {
  try {
    return safeRemotePath(String(value ?? ""), { label: "目录路径" });
  } catch {
    return fallback;
  }
}

export function createFileRoutes({ db, registry, config, uploadDir, decryptCredential } = {}) {
  const access = createFileAccess({ db, registry, decryptCredential });
  const tempDir = uploadDir || joinSafe(config?.dataDir);
  const adapterUploadRoot = config?.adapterUploadRoot || "/uploads";
  const maxUploadBytes = Number(config?.uploadMaxBytes) > 0
    ? Number(config.uploadMaxBytes)
    : DEFAULT_MAX_UPLOAD;
  // handle -> { tempPath, provider, accountId, targetPath, size, actor, finalized, createdAt }
  // The temp file is deleted as soon as the adapter reports a terminal state;
  // the entry lingers (bound to the account that accepted it) so a repeated
  // poll is answered idempotently without a second audit row.
  const uploads = new Map();

  function pruneUploads(now = Date.now()) {
    for (const [handle, entry] of uploads) {
      if (now - entry.createdAt <= TRACK_MAX_MS) continue;
      uploads.delete(handle);
      if (!entry.finalized) discardTemp(entry.tempPath);
    }
  }

  // Exactly one completion row per handle; the acceptance row was written when
  // the 202 page was returned, so closing the tab no longer loses the audit.
  async function finalizeUpload(entry, ok) {
    if (entry.finalized) return;
    entry.finalized = true;
    await discardTemp(entry.tempPath);
    try {
      auditRepo.write(db, {
        actor: entry.actor,
        action: "upload_complete",
        payload: {
          provider: entry.provider,
          accountId: entry.accountId,
          targetPath: entry.targetPath,
          size: entry.size,
        },
        result: ok ? "ok" : "failed",
      });
    } catch (error) {
      logError("upload.audit_failed", { error });
    }
  }

  // A transient status failure must never destroy a multi-GB upload: the temp
  // file and the entry stay until the adapter answers again, the failure cap is
  // reached, or the deadline passes. Returns the terminal reason, or null while
  // the upload may still be retried.
  function statusFailure(entry) {
    entry.statusFailures = (Number(entry.statusFailures) || 0) + 1;
    const expired = Date.now() - entry.createdAt >= STATUS_DEADLINE_MS;
    if (entry.statusFailures >= STATUS_FAILURE_CAP) {
      return "状态查询连续失败，已放弃跟踪该上传。";
    }
    if (expired) return "状态查询失败超过 1 小时，已放弃跟踪该上传。";
    return null;
  }

  async function failStatusQuery(ctx, entry, reason) {
    await finalizeUpload(entry, false);
    sendJson(ctx.res, 200, { state: "failed", error: reason });
  }

  // The named row may live on a later page (a big directory, sorted after the
  // first 200). This walks at most 10 pages, the same rule the page used before
  // it could answer with a 302. It is only called after the page has painted.
  async function locateHighlightPage(scope, { path, highlight }) {
    const pageSize = Number(PAGE_SIZE) || 200;
    let firstSize = null;
    for (let probe = 1; probe <= 10; probe += 1) {
      const data = await access.ownCall(scope.provider, scope.account.id, "own.list", "/v1/own/list", {
        path, page: probe, page_size: pageSize,
      });
      const rows = Array.isArray(data?.entries) ? data.entries : [];
      if (firstSize === null) firstSize = rows.length;
      if (rows.some((entry) => String(entry.name ?? "") === highlight)) return probe;
      if (rows.length === 0 || rows.length < firstSize) break;
    }
    return null;
  }

  // Best-effort list fetch used when a rejected write re-renders the page, so
  // the operator keeps the table they were working on.
  async function reloadShares(provider, accountId) {
    try {
      const data = await access.ownCall(provider, accountId, "own.share", "/v1/own/share/list", {});
      return Array.isArray(data?.shares) ? data.shares : [];
    } catch {
      return null;
    }
  }

  async function reloadRecycle(provider, accountId) {
    try {
      const data = await access.ownCall(provider, accountId, "own.recycle", "/v1/own/recycle/list", {});
      return Array.isArray(data?.entries) ? data.entries : [];
    } catch {
      return null;
    }
  }

  function filesHtml(ctx, {
    status = 200, banner = null, bannerAction = null, provider = "", accountId = "", path = "/",
    entries = null, total = null, page = 1, values = {}, done = "", highlight = "",
    async = false, asyncBanner = "",
  }) {
    const scope = resolvePageScope({ db: ctx.db, provider, accountId });
    const caps = scope.provider ? capsOf(registry, scope.provider) : emptyCaps();
    const reasons = reasonsFor(scope.provider, scope.providerRow?.displayName);
    const body = filesPage({
      providers: scope.providers,
      accounts: scope.accounts,
      provider: scope.provider,
      accountId: scope.account?.id ?? accountId,
      path: safePathOr(path),
      entries,
      total,
      page,
      pageSize: PAGE_SIZE,
      csrf: ctx.csrf,
      banner,
      bannerAction,
      done,
      caps,
      reasons,
      values,
      // 从别处跳进来的点名行（订阅抽屉的「转存路径」会带 highlight=文件名）。
      highlight,
      async,
      asyncBanner,
    });
    return layout({
      title: "文件",
      csrf: ctx.csrf,
      current: "/files",
      db: ctx.db,
      navDisabled: navDisabledFor(caps, reasons, scope.provider),
      body,
    });
  }

  function renderFiles(ctx, opts) {
    sendHtml(ctx.res, opts.status ?? 200, filesHtml(ctx, opts));
  }

  function sharesHtml(ctx, {
    status = 200, banner = null, provider = "", accountId = "", shares = null, done = "",
    async = false, asyncBanner = "", asyncCount = null,
  }) {
    const scope = resolvePageScope({ db: ctx.db, provider, accountId });
    const caps = scope.provider ? capsOf(registry, scope.provider) : emptyCaps();
    const reasons = reasonsFor(scope.provider, scope.providerRow?.displayName);
    const allowed = Boolean(scope.provider) && caps.share;
    const body = sharesPage({
      providers: scope.providers,
      accounts: scope.accounts,
      provider: scope.provider,
      accountId: scope.account?.id ?? accountId,
      csrf: ctx.csrf,
      shares,
      allowed,
      reason: reasons.share,
      banner,
      done,
      caps,
      reasons,
      async,
      asyncBanner,
      asyncCount,
    });
    return layout({
      title: "分享",
      csrf: ctx.csrf,
      current: "/shares",
      db: ctx.db,
      navDisabled: navDisabledFor(caps, reasons, scope.provider),
      body,
    });
  }

  function renderShares(ctx, opts) {
    sendHtml(ctx.res, opts.status ?? 200, sharesHtml(ctx, opts));
  }

  function recycleHtml(ctx, {
    status = 200, banner = null, provider = "", accountId = "", entries = null, done = "",
    async = false, asyncBanner = "", asyncCount = null,
  }) {
    const scope = resolvePageScope({ db: ctx.db, provider, accountId });
    const caps = scope.provider ? capsOf(registry, scope.provider) : emptyCaps();
    const reasons = reasonsFor(scope.provider, scope.providerRow?.displayName);
    const body = recyclePage({
      providers: scope.providers,
      accounts: scope.accounts,
      provider: scope.provider,
      accountId: scope.account?.id ?? accountId,
      csrf: ctx.csrf,
      entries,
      banner,
      done,
      caps,
      reasons,
      async,
      asyncBanner,
      asyncCount,
    });
    return layout({
      title: "回收站",
      csrf: ctx.csrf,
      current: "/recycle",
      db: ctx.db,
      navDisabled: navDisabledFor(caps, reasons, scope.provider),
      body,
    });
  }

  function renderRecycle(ctx, opts) {
    sendHtml(ctx.res, opts.status ?? 200, recycleHtml(ctx, opts));
  }

  function renderRecycleForbidden(ctx, { provider = "", accountId = "" } = {}) {
    const scope = resolvePageScope({ db: ctx.db, provider, accountId });
    const caps = scope.provider ? capsOf(registry, scope.provider) : emptyCaps();
    const reasons = reasonsFor(scope.provider, scope.providerRow?.displayName);
    sendHtml(ctx.res, 403, layout({
      title: "回收站",
      csrf: ctx.csrf,
      current: "/recycle",
      navDisabled: navDisabledFor(caps, reasons, scope.provider),
      body: recycleForbiddenPage({
        csrf: ctx.csrf,
        provider: scope.provider,
        accountId: scope.account?.id ?? accountId,
        providerName: scope.providerRow?.displayName ?? scope.provider,
      }),
    }));
  }

  // Every write form resolves through the same layers: CSRF, fields, confirm,
  // account/provider/capability, then the adapter, then exactly one audit row.
  async function mutation(ctx, {
    capability, label, action, adapterPath, prepare, preserve,
    auditAction = action, normalizeConfirm = null,
  }) {
    const form = await csrfForm(ctx);
    if (!form) return;
    const provider = formValue(form, "provider");
    const accountId = Number(formValue(form, "account"));
    let path = "/";
    // The submitted values are captured before validation so a rejected path
    // still comes back in the form instead of an empty control.
    let values = preserve ? preserve(form) : {};
    try {
      if (!provider) throw new HubError("VALIDATION_ERROR", "请选择服务商。", 422);
      if (!Number.isInteger(accountId) || accountId <= 0) {
        throw new HubError("VALIDATION_ERROR", "请选择账号。", 422);
      }
      path = safeRemotePath(formValue(form, "path") || "/", { label: "当前目录" });
      const prepared = prepare(form);
      if (prepared.confirm !== null && prepared.confirm !== undefined) {
        const supplied = formValue(form, "confirm");
        requireConfirm(normalizeConfirm ? normalizeConfirm(supplied) : supplied, prepared.confirm);
      }
      const { client, credential } = access.connect(provider, accountId, capability);
      await client.call("POST", adapterPath, { credential, ...prepared.body });
      auditRepo.write(ctx.db, {
        actor: ctx.session.username,
        action: auditAction,
        payload: { provider, accountId, paths: prepared.auditPaths },
        result: "ok",
      });
      redirect(
        ctx.res,
        `/files?provider=${encodeURIComponent(provider)}&account=${accountId}&path=${encodeURIComponent(path)}&done=${action}`,
        303,
      );
    } catch (error) {
      let message = failureCopy(error);
      if (error?.code === "CAPABILITY_UNSUPPORTED") {
        message = capabilityReason(providerCaption(ctx.db, provider), capability, label, provider);
      }
      // Baidu's interactive security check returns a one-shot verify link (SMS
      // on the account holder's phone); surfacing it is the whole point of not
      // hiding the failure behind a generic message.
      const verifyUrl = error?.detail?.verify_url;
      renderFiles(ctx, {
        status: failureStatus(error),
        banner: { kind: "danger", message },
        bannerAction: verifyUrl ? { href: verifyUrl, label: "去验证" } : null,
        provider, accountId, path, values,
      });
    }
  }

  const routes = [
    {
      method: "GET",
      match: (path) => path === "/files",
      handler: async (ctx) => {
        const provider = ctx.url.searchParams.get("provider") ?? "";
        const accountParam = ctx.url.searchParams.get("account") ?? "";
        const done = ctx.url.searchParams.get("done") ?? "";
        const pageParam = Number.parseInt(ctx.url.searchParams.get("page") ?? "1", 10);
        const page = Number.isInteger(pageParam) && pageParam > 0 ? pageParam : 1;
        // 命名要跳过去的那一条；只作为渲染提示，不参与任何查找或权限判断。
        const highlight = String(ctx.url.searchParams.get("highlight") ?? "").slice(0, 300);
        let path = "/";
        let banner = null;
        try {
          path = safeRemotePath(ctx.url.searchParams.get("path") ?? "/", { label: "目录路径" });
        } catch (error) {
          banner = { kind: "danger", message: failureCopy(error) };
        }

        const scope = resolvePageScope({ db: ctx.db, provider, accountId: accountParam });
        const caps = scope.provider ? capsOf(registry, scope.provider) : emptyCaps();
        if (!banner && scope.problem) banner = { kind: "danger", message: scope.problem };

        let entries = null;
        let total = null;
        let status = 200;
        const account = scope.account;
        // The shell goes out before the adapter is called. `highlight` is the one
        // exception: it may need to probe other pages and answer with a 302, which
        // is impossible after the first bytes are sent.
        const streamable = Boolean(account && account.status === "ok" && !scope.problem && caps.list);
        let streaming = false;
        if (streamable) {
          const shell = filesHtml(ctx, {
            provider, accountId: accountParam, path, entries: null, total: null, page, done, highlight, async: true,
          });
          streaming = startHtmlStream(ctx.res, shell, ASYNC_MARKER);
        }
        if (account && account.status === "ok" && !scope.problem) {
          if (!caps.list) {
            banner = {
              kind: "danger",
              message: capabilityReason(scope.providerRow?.displayName ?? scope.provider, "own.list", "浏览文件"),
            };
            status = 403;
          } else {
            try {
              const data = await access.ownCall(scope.provider, account.id, "own.list", "/v1/own/list", {
                path, page, page_size: PAGE_SIZE,
              });
              entries = Array.isArray(data?.entries) ? data.entries : [];
              total = data?.total ?? null;

            } catch (error) {
              banner = { kind: "danger", message: failureCopy(error) };
              status = failureStatus(error);
            }
          }
        } else if (account && account.status !== "ok" && !scope.problem) {
          banner = { kind: "danger", message: "该账号当前不可用，请先在账号页恢复。" };
        }

        if (streaming) {
          const asyncBanner = banner
            ? bannerHtml(banner.kind === "danger" ? "danger" : "info", banner.message)
            : "";
          finishHtmlStream(ctx.res, filesHtml(ctx, {
            provider, accountId: accountParam, path, entries, total, page, done, highlight, async: true, asyncBanner,
          }), ASYNC_MARKER);
          return;
        }

        renderFiles(ctx, {
          status, banner, provider, accountId: accountParam, path, entries, total, page, done, highlight,
        });
      },
    },
    {
      method: "GET",
      match: (path) => path === "/shares",
      handler: async (ctx) => {
        const provider = ctx.url.searchParams.get("provider") ?? "";
        const accountParam = ctx.url.searchParams.get("account") ?? "";
        const done = ctx.url.searchParams.get("done") ?? "";
        const scope = resolvePageScope({ db: ctx.db, provider, accountId: accountParam });
        const caps = scope.provider ? capsOf(registry, scope.provider) : emptyCaps();
        const allowed = Boolean(scope.provider) && caps.share;

        let banner = scope.problem ? { kind: "danger", message: scope.problem } : null;
        let shares = null;
        let status = 200;
        const account = scope.account;
        let streaming = false;
        if (account && account.status === "ok" && !scope.problem && allowed) {
          const shell = sharesHtml(ctx, {
            provider, accountId: accountParam, shares: null, done, async: true,
          });
          streaming = startHtmlStream(ctx.res, shell, ASYNC_MARKER);
        }
        if (account && account.status === "ok" && !scope.problem && allowed) {
          try {
            const data = await access.ownCall(scope.provider, account.id, "own.share", "/v1/own/share/list", {});
            shares = Array.isArray(data?.shares) ? data.shares : [];
          } catch (error) {
            banner = { kind: "danger", message: failureCopy(error) };
            status = failureStatus(error);
          }
        } else if (account && account.status !== "ok" && !scope.problem) {
          banner = { kind: "danger", message: "该账号当前不可用，请先在账号页恢复。" };
        }

        if (streaming) {
          const asyncBanner = banner
            ? bannerHtml(banner.kind === "danger" ? "danger" : "info", banner.message)
            : "";
          finishHtmlStream(ctx.res, sharesHtml(ctx, {
            provider, accountId: accountParam, shares, done, async: true, asyncBanner,
            asyncCount: Array.isArray(shares) ? shares.length : null,
          }), ASYNC_MARKER);
          return;
        }

        renderShares(ctx, {
          status, banner, provider, accountId: accountParam, shares, done,
        });
      },
    },
    {
      method: "GET",
      match: (path) => path === "/api/v1/shares",
      handler: async (ctx) => {
        const provider = ctx.url.searchParams.get("provider") ?? "";
        const accountId = Number(ctx.url.searchParams.get("account") ?? "");
        if (!provider || !Number.isInteger(accountId) || accountId <= 0) {
          return sendJson(ctx.res, 400, { error: "VALIDATION_ERROR", message: "provider and account are required" });
        }
        try {
          const data = await access.ownCall(provider, accountId, "own.share", "/v1/own/share/list", {});
          return sendJson(ctx.res, 200, {
            shares: Array.isArray(data?.shares) ? data.shares : [],
          });
        } catch (error) {
          return sendJson(ctx.res, failureStatus(error), {
            error: error.code || "UPSTREAM_ERROR",
            message: failureCopy(error),
          });
        }
      },
    },
    {
      // After the page has painted: which page holds the named row? A page
      // response can no longer answer with a 302 (the shell is already sent),
      // so the browser asks this and replaces the URL when the target is elsewhere.
      method: "GET",
      match: (path) => path === "/api/v1/files/locate",
      handler: async (ctx) => {
        const provider = ctx.url.searchParams.get("provider") ?? "";
        const accountId = Number(ctx.url.searchParams.get("account") ?? "");
        const highlight = String(ctx.url.searchParams.get("name") ?? "").slice(0, 300);
        let path = "/";
        try {
          path = safeRemotePath(ctx.url.searchParams.get("path") ?? "/", { label: "目录路径" });
        } catch (error) {
          return sendJson(ctx.res, 400, { error: error.code || "VALIDATION_ERROR", message: failureCopy(error) });
        }
        if (!provider || !Number.isInteger(accountId) || accountId <= 0 || !highlight) {
          return sendJson(ctx.res, 400, { error: "VALIDATION_ERROR", message: "provider, account and name are required" });
        }
        const scope = resolvePageScope({ db: ctx.db, provider, accountId: String(accountId) });
        if (scope.problem || !scope.account) {
          return sendJson(ctx.res, 400, { error: "VALIDATION_ERROR", message: scope.problem || "账号不存在" });
        }
        if (scope.account.status !== "ok") {
          return sendJson(ctx.res, 409, { error: "ACCOUNT_DISABLED", message: "该账号当前不可用。" });
        }
        if (!capsOf(registry, scope.provider).list) {
          return sendJson(ctx.res, 403, { error: "CAPABILITY_UNSUPPORTED", message: "该服务商不支持浏览文件。" });
        }
        try {
          const page = await locateHighlightPage(scope, { path, highlight });
          return sendJson(ctx.res, 200, { page });
        } catch (error) {
          return sendJson(ctx.res, failureStatus(error), {
            error: error.code || "UPSTREAM_ERROR",
            message: failureCopy(error),
          });
        }
      },
    },
    {
      method: "GET",
      match: (path) => path === "/recycle",
      handler: async (ctx) => {
        const provider = ctx.url.searchParams.get("provider") ?? "";
        const accountParam = ctx.url.searchParams.get("account") ?? "";
        const done = ctx.url.searchParams.get("done") ?? "";
        const scope = resolvePageScope({ db: ctx.db, provider, accountId: accountParam });
        const caps = scope.provider ? capsOf(registry, scope.provider) : emptyCaps();
        const allowed = Boolean(scope.provider) && caps.recycle;

        // The capability decides the page before any account is resolved: a
        // provider without a recycle API simply has no such surface.
        if (scope.provider && !allowed) {
          renderRecycleForbidden(ctx, { provider: scope.provider, accountId: scope.account?.id ?? accountParam });
          return;
        }

        let banner = scope.problem ? { kind: "danger", message: scope.problem } : null;
        let entries = null;
        let status = 200;
        const account = scope.account;
        let streaming = false;
        if (account && account.status === "ok" && !scope.problem && allowed) {
          const shell = recycleHtml(ctx, {
            provider, accountId: accountParam, entries: null, done, async: true,
          });
          streaming = startHtmlStream(ctx.res, shell, ASYNC_MARKER);
        }
        if (account && account.status === "ok" && !scope.problem && allowed) {
          try {
            const data = await access.ownCall(scope.provider, account.id, "own.recycle", "/v1/own/recycle/list", {});
            entries = Array.isArray(data?.entries) ? data.entries : [];
          } catch (error) {
            banner = { kind: "danger", message: failureCopy(error) };
            status = failureStatus(error);
          }
        } else if (account && account.status !== "ok" && !scope.problem) {
          banner = { kind: "danger", message: "该账号当前不可用，请先在账号页恢复。" };
        }

        if (streaming) {
          const asyncBanner = banner
            ? bannerHtml(banner.kind === "danger" ? "danger" : "info", banner.message)
            : "";
          finishHtmlStream(ctx.res, recycleHtml(ctx, {
            provider, accountId: accountParam, entries, done, async: true, asyncBanner,
            asyncCount: Array.isArray(entries) ? entries.length : null,
          }), ASYNC_MARKER);
          return;
        }

        renderRecycle(ctx, {
          status, banner, provider, accountId: accountParam, entries, done,
        });
      },
    },
    {
      method: "POST",
      match: (path) => path === "/files/mkdir",
      handler: (ctx) => mutation(ctx, {
        capability: "own.mkdir",
        label: "新建目录",
        action: "mkdir",
        adapterPath: "/v1/own/mkdir",
        preserve: (form) => ({ mkdir: { name: formValue(form, "name") } }),
        prepare: (form) => {
          const parent = safeRemotePath(formValue(form, "path") || "/", { label: "当前目录" });
          const name = formValue(form, "name");
          if (!name) throw new HubError("VALIDATION_ERROR", "请填写目录名。", 422);
          // eslint-disable-next-line no-control-regex
          if (name === "." || name === ".." || /[\\/\u0000-\u001f\u007f]/.test(name)) {
            throw new HubError("VALIDATION_ERROR", "目录名不能包含 /、\\ 或控制字符。", 422);
          }
          const target = safeRemotePath(posix.join(parent, name), { label: "目录路径" });
          return { body: { path: target }, auditPaths: [target], confirm: null };
        },
      }),
    },
    {
      method: "POST",
      match: (path) => path === "/files/rename",
      handler: (ctx) => mutation(ctx, {
        capability: "own.rename",
        label: "重命名",
        action: "rename",
        adapterPath: "/v1/own/rename",
        preserve: (form) => ({ rename: { from: formValue(form, "from"), to: formValue(form, "to") } }),
        prepare: (form) => {
          const fromRaw = formValue(form, "from");
          const toRaw = formValue(form, "to");
          const from = safeRemotePath(fromRaw, { label: "原路径" });
          const to = safeRemotePath(toRaw, { label: "新路径" });
          return { body: { from, to }, auditPaths: [from, to], confirm: "true" };
        },
      }),
    },
    {
      method: "POST",
      match: (path) => path === "/files/copy",
      handler: (ctx) => mutation(ctx, {
        capability: "own.copy",
        label: "复制",
        action: "copy",
        adapterPath: "/v1/own/copy",
        preserve: (form) => ({ copy: { from: formValue(form, "from"), to: formValue(form, "to") } }),
        prepare: (form) => {
          const fromRaw = formValue(form, "from");
          const toRaw = formValue(form, "to");
          const from = safeRemotePath(fromRaw, { label: "原路径" });
          const to = safeRemotePath(toRaw, { label: "新路径" });
          return { body: { from, to }, auditPaths: [from, to], confirm: "true" };
        },
      }),
    },
    {
      // Download to the NAS: no adapter call, only a queue row. The worker
      // resolves the destination from remote_path (same layout as a
      // subscription download) and talks to the adapter itself.
      method: "POST",
      match: (path) => path === "/files/download",
      handler: async (ctx) => {
        const form = await csrfForm(ctx);
        if (!form) return;
        const provider = formValue(form, "provider");
        const accountId = Number(formValue(form, "account"));
        const values = {
          download: { paths: formValue(form, "paths"), confirm: formValue(form, "confirm") },
        };
        let path = "/";
        try {
          if (!provider) throw new HubError("VALIDATION_ERROR", "请选择服务商。", 422);
          if (!Number.isInteger(accountId) || accountId <= 0) {
            throw new HubError("VALIDATION_ERROR", "请选择账号。", 422);
          }
          path = safeRemotePath(formValue(form, "path") || "/", { label: "当前目录" });
          const paths = parsePathList(formValue(form, "paths"));
          // Same reasoning as 删除: queueing a download is reversible (cancel it),
          // so the gate is the checkbox that says which paths were picked, and
          // the paths themselves are already listed above it.
          requireConfirm(formValue(form, "confirm"), "true");
          // connect() is the capability gate: it throws CAPABILITY_UNSUPPORTED
          // before any row is written, and rejects a provider/account mismatch.
          access.connect(provider, accountId, "own.download");
          const queued = paths.map((remotePath) => {
            const row = downloadsRepo.createManual(ctx.db, { provider, accountId, remotePath });
            return { remotePath, ...row };
          });
          auditRepo.write(ctx.db, {
            actor: ctx.session.username,
            action: "enqueue_download",
            payload: {
              provider,
              accountId,
              paths,
              downloadIds: queued.map((row) => row.id),
            },
            result: "ok",
          });
          redirect(
            ctx.res,
            `/files?provider=${encodeURIComponent(provider)}&account=${accountId}&path=${encodeURIComponent(path)}&done=download`,
            303,
          );
        } catch (error) {
          let message = failureCopy(error);
          if (error?.code === "CAPABILITY_UNSUPPORTED") {
            message = capabilityReason(
              providerCaption(ctx.db, provider), "own.download", "下载到本地", provider,
            );
          }
          renderFiles(ctx, {
            status: failureStatus(error),
            banner: { kind: "danger", message },
            provider, accountId, path, values,
          });
        }
      },
    },
    {
      method: "POST",
      match: (path) => path === "/files/remove",
      handler: (ctx) => mutation(ctx, {
        capability: "own.remove",
        label: "删除",
        action: "remove",
        adapterPath: "/v1/own/remove",
        // own.remove only moves entries to the provider's recycle bin, so the
        // gate is a checkbox, not the path list: retyping a directory on every
        // delete was the slowest part of the job and it protected nothing that
        // 回收站 does not already protect. Purging the recycle bin, which really
        // destroys data, still asks for the key typed out.
        preserve: (form) => ({
          remove: { paths: formValue(form, "paths"), confirm: formValue(form, "confirm") },
        }),
        prepare: (form) => {
          const raw = formValue(form, "paths");
          const paths = parsePathList(raw);
          return {
            body: { paths },
            auditPaths: paths,
            confirm: "true",
          };
        },
      }),
    },
    {
      method: "POST",
      match: (path) => path === "/files/share",
      handler: (ctx) => mutation(ctx, {
        capability: "own.share",
        label: "创建分享",
        action: "share",
        auditAction: "create_share",
        adapterPath: "/v1/own/share/create",
        preserve: (form) => ({
          share: {
            paths: formValue(form, "paths"),
            period_days: formValue(form, "period_days") || "7",
            knowledge: formValue(form, "knowledge") === "true",
            auto_transfer: formValue(form, "auto_transfer") === "true",
          },
        }),
        prepare: (form) => {
          const raw = formValue(form, "paths");
          const paths = parsePathList(raw);
          const knowledge = formValue(form, "knowledge") === "true";
          const autoTransfer = formValue(form, "auto_transfer") === "true";
          const password = String(form.get("password") ?? "").trim();
          // A knowledge share is public and permanent by definition, so the
          // period/password fields do not apply and are not validated.
          let periodDays = 0;
          if (knowledge) {
            if (password) {
              throw new HubError("VALIDATION_ERROR", "知识库分享不接受提取码。", 422);
            }
          } else {
            const periodRaw = formValue(form, "period_days") || "7";
            periodDays = Number(periodRaw);
            if (!Number.isInteger(periodDays) || periodDays < 1 || periodDays > 365) {
              throw new HubError("VALIDATION_ERROR", "有效期需为 1 到 365 天。", 422);
            }
            // Measured 2026-11-01: Baidu answers errno 2 for anything that is
            // not exactly four ASCII letters/digits ("pwd length param error" /
            // "pwd invalid param error"), so 16 characters was never a real
            // limit — 2 and 8 both fail. Check it here, where the operator can
            // fix it, instead of letting the adapter turn it into a 502.
            if (password && !/^[A-Za-z0-9]{4}$/.test(password)) {
              throw new HubError("VALIDATION_ERROR", "提取码必须是 4 位字母或数字（百度只接受这个格式）；留空会自动生成。", 422);
            }
          }
          return {
            body: {
              paths,
              period_days: periodDays,
              password: knowledge ? null : (password || null),
              ...(knowledge ? { knowledge: true } : {}),
              ...(autoTransfer ? { auto_transfer: true } : {}),
            },
            auditPaths: paths,
            confirm: "true",
          };
        },
      }),
    },
    {
      method: "POST",
      match: (path) => path === "/files/upload",
      handler: async (ctx) => {
        // A header token is checked before the body is read: an expired session
        // must never stream a large upload to disk just to reject it later.
        const headerToken = String(ctx.req.headers["x-csrf-token"] ?? "");
        if (headerToken && !verifyCsrf(ctx.config, ctx.session, headerToken)) {
          if (!ctx.req.readableEnded) ctx.req.resume?.();
          sendHtml(ctx.res, 403, forbiddenPage({ csrf: ctx.csrf }));
          return;
        }

        let parsed;
        try {
          parsed = await parseMultipart(ctx.req, {
            maxBytes: maxUploadBytes,
            uploadDir: tempDir,
            fieldsLimit: DEFAULT_FIELDS_LIMIT,
          });
        } catch (error) {
          // The parser may have stopped reading an oversized body; drain the
          // rest so the 413 page can be delivered and the socket reused.
          if (!ctx.req.readableEnded) ctx.req.resume?.();
          renderFiles(ctx, {
            status: failureStatus(error),
            banner: { kind: "danger", message: failureCopy(error) },
          });
          return;
        }

        const { fields, file } = parsed;
        const provider = String(fields.provider ?? "").trim();
        const accountId = Number(fields.account);
        let returnPath = "/";
        let targetDirValue = String(fields.target_dir ?? "").trim();
        try {
          const token = headerToken || String(fields.csrf ?? "");
          if (!verifyCsrf(ctx.config, ctx.session, token)) {
            await discardTemp(file.tempPath);
            sendHtml(ctx.res, 403, forbiddenPage({ csrf: ctx.csrf }));
            return;
          }

          returnPath = safeRemotePath(String(fields.path ?? "/") || "/", { label: "当前目录" });
          targetDirValue = targetDirValue || returnPath;
          const targetDir = safeRemotePath(targetDirValue, { label: "目标目录" });
          requireConfirm(String(fields.confirm ?? ""), "true");
          if (!provider) throw new HubError("VALIDATION_ERROR", "请选择服务商。", 422);
          if (!Number.isInteger(accountId) || accountId <= 0) {
            throw new HubError("VALIDATION_ERROR", "请选择账号。", 422);
          }

          const { client, credential } = access.connect(provider, accountId, "own.upload");
          // The sanitized name has no separator, so the joined path stays
          // inside the chosen target directory.
          const targetPath = safeRemotePath(posix.join(targetDir, file.name), { label: "上传路径" });
          // The adapter reads the bytes from its mount of `uploadDir`, so the
          // adapter path mirrors the temp file's path below that mount
          // (`/uploads/<upload-dir>/<name>`); the remote file keeps only the
          // sanitized basename.
          const relativePath = relative(tempDir, file.tempPath).split(sep).join("/");
          const localPath = posix.join(adapterUploadRoot, relativePath);
          const data = await client.call("POST", "/v1/own/upload", {
            credential, local_path: localPath, target_path: targetPath,
          });
          const handle = String(data?.handle ?? "");
          if (!HANDLE_RE.test(handle) || handle.length > HANDLE_MAX_LENGTH) {
            throw new HubError("UPSTREAM_ERROR", "upload handle missing", 502);
          }
          if (uploads.has(handle)) {
            throw new HubError("UPSTREAM_ERROR", "upload handle reused", 502);
          }

          pruneUploads();
          uploads.set(handle, {
            tempPath: file.tempPath,
            provider,
            accountId,
            targetPath,
            size: file.size,
            actor: ctx.session.username,
            finalized: false,
            createdAt: Date.now(),
          });
          // Acceptance is audited here, not on the first poll, so closing the
          // tab right after the 202 still leaves a trace. No temp path.
          try {
            auditRepo.write(ctx.db, {
              actor: ctx.session.username,
              action: "upload",
              payload: { provider, accountId, targetPath },
              result: "accepted",
            });
          } catch (error) {
            logError("upload.audit_failed", { error });
          }

          const scope = resolvePageScope({ db: ctx.db, provider, accountId });
          sendHtml(ctx.res, 202, layout({
            title: "正在上传",
            csrf: ctx.csrf,
            current: "/files",
            db: ctx.db,
            body: uploadPage({
              provider,
              accountId,
              providerName: scope.providerRow?.displayName ?? provider,
              handle,
              fileName: file.name,
              targetDir,
            }),
          }));
        } catch (error) {
          await discardTemp(file.tempPath);
          let message = failureCopy(error);
          if (error?.code === "CAPABILITY_UNSUPPORTED") {
            message = capabilityReason(providerCaption(ctx.db, provider), "own.upload", "上传");
          }
          renderFiles(ctx, {
            status: failureStatus(error),
            banner: { kind: "danger", message },
            provider,
            accountId: Number.isInteger(accountId) && accountId > 0 ? accountId : "",
            path: returnPath,
            values: { upload: { target_dir: targetDirValue || returnPath } },
          });
        }
      },
    },
    {
      method: "POST",
      match: (path) => path === "/shares/cancel",
      handler: async (ctx) => {
        const form = await csrfForm(ctx);
        if (!form) return;
        const provider = formValue(form, "provider");
        const accountId = Number(formValue(form, "account"));
        try {
          if (!provider) throw new HubError("VALIDATION_ERROR", "请选择服务商。", 422);
          if (!Number.isInteger(accountId) || accountId <= 0) {
            throw new HubError("VALIDATION_ERROR", "请选择账号。", 422);
          }
          const shareId = formValue(form, "share_id");
          if (!shareId || shareId.length > 200 || /[\u0000-\u001f\u007f]/.test(shareId)) {
            throw new HubError("VALIDATION_ERROR", "请选择要取消的分享。", 422);
          }
          requireConfirm(formValue(form, "confirm"), shareId);
          const { client, credential } = access.connect(provider, accountId, "own.share");
          await client.call("POST", "/v1/own/share/cancel", {
            credential, share_ids: [shareId],
          });
          auditRepo.write(ctx.db, {
            actor: ctx.session.username,
            action: "cancel_share",
            payload: { provider, accountId, paths: [shareId] },
            result: "ok",
          });
          redirect(
            ctx.res,
            `/shares?provider=${encodeURIComponent(provider)}&account=${accountId}&done=share.cancel`,
            303,
          );
        } catch (error) {
          let message = failureCopy(error);
          if (error?.code === "CAPABILITY_UNSUPPORTED") {
            message = capabilityReason(providerCaption(ctx.db, provider), "own.share", "创建分享");
          }
          const status = failureStatus(error);
          // A rejected confirm/validation must not also drop the list the
          // operator was working from.
          let shares = null;
          if (status < 500) {
            const scope = resolvePageScope({ db: ctx.db, provider, accountId });
            if (scope.account?.status === "ok" && scope.provider && capsOf(registry, scope.provider).share) {
              shares = await reloadShares(scope.provider, scope.account.id);
            }
          }
          renderShares(ctx, {
            status,
            banner: { kind: "danger", message },
            provider, accountId, shares,
          });
        }
      },
    },
    ...["restore", "purge"].map((action) => ({
      method: "POST",
      match: (path) => path === `/recycle/${action}`,
      handler: async (ctx) => {
        const form = await csrfForm(ctx);
        if (!form) return;
        const provider = formValue(form, "provider");
        const accountId = Number(formValue(form, "account"));
        try {
          if (!provider) throw new HubError("VALIDATION_ERROR", "请选择服务商。", 422);
          if (!Number.isInteger(accountId) || accountId <= 0) {
            throw new HubError("VALIDATION_ERROR", "请选择账号。", 422);
          }
          const remoteKey = formValue(form, "remote_key");
          if (!remoteKey || remoteKey.length > 200 || /[\u0000-\u001f\u007f]/.test(remoteKey)) {
            throw new HubError("VALIDATION_ERROR", "请选择回收站项目。", 422);
          }
          requireConfirm(formValue(form, "confirm"), remoteKey);
          const { client, credential } = access.connect(provider, accountId, "own.recycle");
          // 2026-10-31：真实端点是 restore / delete，参数是 fs_id 列表（`fidlist`），
          // 之前写的 /purge + remote_keys 在百度侧根本不存在。
          await client.call("POST", action === "restore" ? "/v1/own/recycle/restore" : "/v1/own/recycle/delete", {
            credential, fs_ids: [remoteKey],
          });
          auditRepo.write(ctx.db, {
            actor: ctx.session.username,
            action: action === "restore" ? "restore_recycle" : "purge_recycle",
            payload: { provider, accountId, paths: [remoteKey] },
            result: "ok",
          });
          redirect(
            ctx.res,
            `/recycle?provider=${encodeURIComponent(provider)}&account=${accountId}&done=${action}`,
            303,
          );
        } catch (error) {
          if (error?.code === "CAPABILITY_UNSUPPORTED") {
            renderRecycleForbidden(ctx, { provider, accountId });
            return;
          }
          const status = failureStatus(error);
          // Keep the table visible when a confirm is rejected.
          let entries = null;
          if (status < 500) {
            const scope = resolvePageScope({ db: ctx.db, provider, accountId });
            if (scope.account?.status === "ok" && scope.provider && capsOf(registry, scope.provider).recycle) {
              entries = await reloadRecycle(scope.provider, scope.account.id);
            }
          }
          renderRecycle(ctx, {
            status,
            banner: { kind: "danger", message: failureCopy(error) },
            provider, accountId, entries,
          });
        }
      },
    })),
    {
      method: "GET",
      match: (path) => path === "/api/v1/uploads",
      handler: async (ctx) => {
        const provider = ctx.url.searchParams.get("provider") ?? "";
        const accountId = Number(ctx.url.searchParams.get("account"));
        const handle = ctx.url.searchParams.get("handle") ?? "";
        pruneUploads();
        const entry = uploads.get(handle);
        // The handle is bound to the account that accepted it; another session
        // (or another account) can never finalise or read this upload.
        if (!entry || entry.provider !== provider || !Number.isInteger(accountId)
          || accountId <= 0 || entry.accountId !== accountId) {
          sendJson(ctx.res, 404, { error: "NOT_FOUND" });
          return;
        }
        const client = registry?.get?.(provider);
        if (!client) {
          const reason = statusFailure(entry);
          if (reason) {
            await failStatusQuery(ctx, entry, reason);
            return;
          }
          sendJson(ctx.res, 503, {
            error: "ADAPTER_UNAVAILABLE", message: "状态查询失败，正在重试",
          });
          return;
        }

        let data;
        try {
          data = await client.call("GET", `/v1/own/upload/${encodeURIComponent(handle)}`);
        } catch (error) {
          // The handle is gone (adapter restart, pruned job): nothing left to
          // poll, so the upload is over and the temp file must go.
          if (error?.code === "NOT_FOUND" || Number(error?.status) === 404) {
            await finalizeUpload(entry, false);
            sendJson(ctx.res, 200, { state: "failed", error: "上传任务已失效，请重新上传。" });
            return;
          }
          const reason = statusFailure(entry);
          if (reason) {
            await failStatusQuery(ctx, entry, reason);
            return;
          }
          sendJson(ctx.res, 503, {
            error: error?.code || "UPLOAD_STATUS_UNAVAILABLE",
            message: "状态查询失败，正在重试",
            failures: entry.statusFailures,
          });
          return;
        }
        // A successful answer proves the adapter is back; the counter is about
        // *consecutive* failures.
        entry.statusFailures = 0;

        const state = String(data?.state ?? "running");
        const bytesDone = Number(data?.bytes_done) || 0;
        const bytesTotal = Number(data?.bytes_total) || 0;
        if (state === "done") {
          await finalizeUpload(entry, true);
          sendJson(ctx.res, 200, { state: "done", bytes_done: bytesDone, bytes_total: bytesTotal });
          return;
        }
        if (state === "failed") {
          await finalizeUpload(entry, false);
          sendJson(ctx.res, 200, { state: "failed", error: "网盘上传失败，请重试。" });
          return;
        }
        sendJson(ctx.res, 200, {
          state: "running", bytes_done: bytesDone, bytes_total: bytesTotal,
        });
      },
    },
  ];

  return routes;
}

function joinSafe(dataDir) {
  // `uploadDir` is always supplied by main.mjs; this fallback keeps the factory
  // usable from a route-inventory test that never invokes a handler.
  const base = String(dataDir ?? ".");
  return base.endsWith("/") || base.endsWith("\\") ? `${base}tmp` : `${base}/tmp`;
}
