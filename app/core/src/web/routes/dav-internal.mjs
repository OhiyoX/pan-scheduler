import { randomBytes, timingSafeEqual } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import * as accountsRepo from "../../db/repositories/accounts.mjs";
import * as auditRepo from "../../db/repositories/audit.mjs";
import { createFileAccess } from "../../pan/file-access.mjs";
import { accountMounts } from "../dav-accounts.mjs";
import { HubError } from "../../util/errors.mjs";
import { warn } from "../../util/log.mjs";
import { safeRemotePath } from "../../util/paths.mjs";

// The core half of the WebDAV gateway. One endpoint (`POST /internal/dav`) takes
// `{op, credential, path, …}` and is called only by the webdav container, which
// authenticates with the shared token. Everything here is a translation of that
// call into one `own.*` adapter call (plus cache, temp files and error mapping);
// the protocol itself lives in the container.
export const MAX_BODY = 64 * 1024;
// A WebDAV client opens one PROPFIND per directory pane; ten seconds of
// per-directory cache collapses the burst without hiding a real write for long.
export const LIST_TTL_MS = 10_000;
// The cache is per path, so it must be bounded: a client that walks a large tree
// would otherwise grow this map for as long as the process lives.
export const LIST_CACHE_MAX = 512;
export const LIST_MAX_PAGES = 30;
export const LIST_PAGE_SIZE = 200;
export const MOVE_WAIT_MS = 20_000;
// A transfer is judged by progress, not by elapsed time. A 20 GiB file at an
// ordinary upstream rate takes hours, so a fixed ten-minute deadline turned
// every large GET into a 504 (and deleted the partial file under the adapter).
// Two limits replace that:
//   * the idle limit — no reported byte for this long means the adapter stalled;
//   * the hard cap — an absolute ceiling, so one request cannot hold a spool or
//     a staging file for days.
export const IO_IDLE_MS = 10 * 60_000;
export const TRANSFER_HARD_CAP_MS = 6 * 60 * 60_000;
// `WEBDAV_TRANSFER_TIMEOUT_MS` overrides the hard cap. A value outside the range
// is clamped, never accepted as "no cap", because a typo must not disable it.
export const TRANSFER_HARD_CAP_RANGE = Object.freeze({ min: 60_000, max: 48 * 60 * 60_000 });
export const POLL_MS = 250;
// Leftovers of a sync that crashed, or a fetch file the container never picked
// up. Anything newer may still belong to a live request.
export const STALE_TEMP_MS = 24 * 60 * 60_000;
// The container names its spool file `<uuid4().hex>`.
export const SPOOL_NAME = /^[A-Za-z0-9_-]{8,80}$/;

const OPS = new Set(["list", "stat", "quota", "mkdir", "delete", "move", "copy", "fetch", "upload", "roots"]);

// Temp files this process created are never swept, even when a second handler is
// built in the same process (tests do that). The set is capped because it only
// has to cover files a live request may still be reading.
const LIVE_TEMP_FILES = new Set();
const LIVE_MAX = 2_000;

function markLive(path) {
  LIVE_TEMP_FILES.delete(path);
  LIVE_TEMP_FILES.add(path);
  while (LIVE_TEMP_FILES.size > LIVE_MAX) {
    const oldest = LIVE_TEMP_FILES.values().next();
    if (oldest.done) break;
    LIVE_TEMP_FILES.delete(oldest.value);
  }
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

// Parse `WEBDAV_TRANSFER_TIMEOUT_MS`: milliseconds, clamped into
// `TRANSFER_HARD_CAP_RANGE`; anything unparsable keeps the default.
export function transferHardCapMs(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return TRANSFER_HARD_CAP_MS;
  const { min, max } = TRANSFER_HARD_CAP_RANGE;
  return Math.min(max, Math.max(min, Math.trunc(parsed)));
}

function json(res, status, body) {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

// The token is a shared secret compared once per request; a length-independent
// comparison costs nothing and keeps the byte-by-byte leak out of reach.
function tokenMatches(supplied, expected) {
  if (typeof supplied !== "string" || typeof expected !== "string") return false;
  const given = Buffer.from(supplied, "utf8");
  const wanted = Buffer.from(expected, "utf8");
  if (given.length !== wanted.length) return false;
  return timingSafeEqual(given, wanted);
}

async function readJson(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HubError("PAYLOAD_TOO_LARGE", "请求体过大", 413);
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HubError("VALIDATION_ERROR", "请求体不是合法 JSON", 400);
  }
}

// Provider errors carry a code, not a status the core can trust (paths.mjs
// throws 422 for anything it refuses). The WebDAV client only sees this table.
export function statusFor(error) {
  const code = error?.code;
  if (code === "NOT_FOUND") return 404;
  if (code === "AUTH_EXPIRED") return 401;
  if (code === "SECURITY_VERIFICATION") return 403;
  if (code === "PATH_ESCAPE" || code === "ROOT_PROTECTED") return 403;
  if (code === "CAPABILITY_UNSUPPORTED") return 501;
  if (code === "RATE_LIMITED") return 429;
  if (code === "INVALID_PATH" || code === "VALIDATION_ERROR") return 400;
  if (code === "METHOD_NOT_ALLOWED") return 405;
  if (code === "ACCOUNT_DISABLED" || code === "PROVIDER_MISMATCH" || code === "CONFLICT") return 409;
  if (code === "PAYLOAD_TOO_LARGE") return 413;
  // A directory the core cannot enumerate completely: the client must see a
  // distinct failure instead of a partial 207 that looks like deletions.
  if (code === "LIST_TOO_LARGE") return 507;
  // A transfer we stopped waiting for: the adapter may still be working, so the
  // client must see a retryable gateway timeout, not an adapter failure.
  if (code === "TRANSFER_TIMEOUT") return 504;
  if (code === "ADAPTER_UNAVAILABLE" || code === "NETWORK_ERROR") return 503;
  if (code === "CREDENTIAL_INVALID") return 500;
  return 502;
}

function entryOf(row) {
  const path = String(row.path ?? "");
  const name = String(row.name ?? path.split("/").pop() ?? "");
  return {
    name,
    path,
    isDir: Boolean(row.is_dir ?? row.isDir),
    size: Number(row.size) || 0,
    // Milliseconds everywhere: the container divides by 1000 for WebDAV.
    mtime: Number(row.mtime ?? row.server_mtime ?? row.modified_at) || null,
    md5: row.md5 ? String(row.md5).toLowerCase() : null,
    remoteKey: row.remote_key == null ? null : String(row.remote_key),
    fsId: row.fs_id == null ? null : String(row.fs_id),
  };
}

function parentOf(path) {
  const cut = path.lastIndexOf("/");
  return cut <= 0 ? "/" : path.slice(0, cut);
}

function insideRoot(root, path) {
  if (root === "/") return true;
  return path === root || path.startsWith(`${root}/`);
}

// `/a` is under `/`, under itself and under nothing else; the bare `/` entry has
// no trailing segment, which is what a naive `startsWith(path + "/")` misses.
function isUnder(ancestor, candidate) {
  if (ancestor === candidate) return true;
  if (ancestor === "/") return candidate.startsWith("/");
  return candidate.startsWith(`${ancestor}/`);
}

function etagOf(row, fallback, size) {
  const key = row?.md5 || row?.remoteKey || fallback;
  return `${key}-${size}-${row?.mtime ?? 0}`;
}

// Size of a file the caller handed us. lstat (not stat) so a symlink dropped in
// the spool directory is refused instead of following it out of the mount.
function regularFileSize(path) {
  try {
    const info = lstatSync(path);
    return info.isFile() ? info.size : null;
  } catch {
    return null;
  }
}

// Remove files a previous process left behind. Only regular files that are both
// older than `staleMs` and unknown to this process go; a directory (or a symlink,
// which lstat does not follow) is never touched.
export function sweepStaleTemp(dir, { staleMs = STALE_TEMP_MS, keep = LIVE_TEMP_FILES, now = Date.now() } = {}) {
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    const full = join(dir, name);
    if (keep.has(full)) continue;
    let info;
    try {
      info = lstatSync(full);
    } catch {
      continue;
    }
    if (!info.isFile()) continue;
    if (now - info.mtimeMs < staleMs) continue;
    try {
      rmSync(full, { force: true });
      removed += 1;
    } catch {
      // One unremovable file must not stop the sweep or fail the start-up.
    }
  }
  return removed;
}

export function createDavInternalHandler({
  db, config, registry, decryptCredential, logger = warn, ...options
} = {}) {
  const access = createFileAccess({ db, registry, decryptCredential });
  const limits = {
    listTtlMs: options.listTtlMs ?? LIST_TTL_MS,
    listCacheMax: options.listCacheMax ?? LIST_CACHE_MAX,
    moveWaitMs: options.moveWaitMs ?? MOVE_WAIT_MS,
    ioIdleMs: options.ioIdleMs ?? IO_IDLE_MS,
    // `WEBDAV_TRANSFER_TIMEOUT_MS` (through the config) is clamped, so a
    // deployment typo cannot remove the ceiling. An explicit handler option is
    // the test seam and is taken as given.
    transferTimeoutMs: options.transferTimeoutMs != null
      ? Math.max(1, Math.trunc(Number(options.transferTimeoutMs) || 0))
      : transferHardCapMs(config?.webdavTransferTimeoutMs),
    pollMs: options.pollMs ?? POLL_MS,
    maxBody: options.maxBody ?? MAX_BODY,
    staleTempMs: options.staleTempMs ?? STALE_TEMP_MS,
    maxUploadBytes: Number(options.maxUploadBytes ?? config?.uploadMaxBytes ?? 0) || 0,
  };
  const dataDir = String(config?.dataDir ?? "/data");
  const downloadRoot = String(config?.downloadRoot ?? "/downloads");
  const adapterUploadRoot = String(config?.adapterUploadRoot ?? "/uploads");
  const spoolRoot = join(dataDir, "tmp", "webdav");
  const fetchRoot = join(downloadRoot, ".webdav");
  for (const dir of [spoolRoot, fetchRoot]) {
    mkdirSync(dir, { recursive: true });
    sweepStaleTemp(dir, { staleMs: limits.staleTempMs });
  }

  const listCache = new Map();
  const inFlight = new Map();

  function cached(key) {
    const hit = listCache.get(key);
    if (!hit) return null;
    if (Date.now() - hit.at > limits.listTtlMs) {
      listCache.delete(key);
      return null;
    }
    return hit.value;
  }

  function remember(key, value) {
    // Re-insert so insertion order stays eviction order (oldest first).
    listCache.delete(key);
    listCache.set(key, { at: Date.now(), value });
    while (listCache.size > limits.listCacheMax) {
      const oldest = listCache.keys().next();
      if (oldest.done) break;
      listCache.delete(oldest.value);
    }
  }

  function invalidate(credential, path) {
    const prefix = `${credential.provider}:${credential.accountId}:`;
    for (const key of listCache.keys()) {
      if (!key.startsWith(prefix)) continue;
      const cachedPath = key.slice(prefix.length);
      if (isUnder(cachedPath, path) || isUnder(path, cachedPath)) listCache.delete(key);
    }
  }

  function credentialOf(body) {
    const c = body?.credential ?? {};
    const scope = c.scope === "all" ? "all" : "account";
    if (scope === "all") {
      // The virtual root has no account to point at. File operations must name
      // one, so runOp rejects this shape before anything reaches an adapter.
      return { scope, username: String(c.username ?? ""), root: "/" };
    }
    const provider = String(c.provider ?? "").trim();
    const accountId = Number(c.accountId);
    if (!provider || !Number.isInteger(accountId) || accountId <= 0) {
      throw new HubError("VALIDATION_ERROR", "缺少 provider 或 accountId", 400);
    }
    return {
      scope,
      provider,
      accountId,
      root: safeRemotePath(c.root || "/", { label: "WebDAV 根路径" }),
      username: String(c.username ?? ""),
    };
  }

  function pathOf(body, credential, field = "path", { required = false } = {}) {
    const raw = body?.[field];
    const given = raw == null || raw === "" ? null : raw;
    if (!given && required) {
      throw new HubError("VALIDATION_ERROR", `缺少 ${field}`, 400);
    }
    // An omitted `path` means the credential root, not the drive root; `to` is
    // always required, and a missing one must not fall back to the root.
    const path = safeRemotePath(given ?? credential.root, { label: field === "to" ? "目标路径" : "路径" });
    if (!insideRoot(credential.root, path)) {
      throw new HubError("PATH_ESCAPE", "路径不在该凭据的根目录下", 403);
    }
    return path;
  }

  // The credential root is the mount point itself. Deleting or moving it would
  // reach above what the credential was created for.
  function guardRoot(credential, path, action) {
    if (path === credential.root) {
      throw new HubError("ROOT_PROTECTED", `不能${action}该凭据的根目录`, 403);
    }
  }

  async function listAll(credential, path, { fresh = false } = {}) {
    const key = `${credential.provider}:${credential.accountId}:${path}`;
    if (!fresh) {
      const hit = cached(key);
      if (hit) return hit;
      const running = inFlight.get(key);
      if (running) return running;
    }

    const task = (async () => {
      const entries = [];
      let page = 1;
      for (; page <= LIST_MAX_PAGES; page += 1) {
        const data = await access.ownCall(credential.provider, credential.accountId, "own.list", "/v1/own/list", {
          path, page, page_size: LIST_PAGE_SIZE,
        });
        const rows = Array.isArray(data?.entries) ? data.entries : [];
        entries.push(...rows.map(entryOf));
        const more = data?.has_more === true
          || (data?.has_more == null && rows.length >= LIST_PAGE_SIZE);
        if (!more || rows.length === 0) break;
      }
      const value = { entries, truncated: page > LIST_MAX_PAGES };
      remember(key, value);
      return value;
    })();
    if (fresh) return task;
    inFlight.set(key, task);
    try {
      return await task;
    } finally {
      inFlight.delete(key);
    }
  }

  // `own.meta` is one call per file; a provider that does not implement it (or a
  // file it does not see) falls back to the parent listing, which is cached.
  async function stat(credential, path, { fresh = false } = {}) {
    if (path === credential.root) {
      return {
        name: path.split("/").pop() || String(credential.username || ""),
        path,
        isDir: true,
        size: 0,
        mtime: null,
        md5: null,
        remoteKey: null,
        fsId: null,
      };
    }
    const data = await access.ownCall(credential.provider, credential.accountId, "own.meta", "/v1/own/meta", {
      paths: [path],
    }).catch((error) => {
      const code = error?.code;
      if (code === "NOT_FOUND" || code === "CAPABILITY_UNSUPPORTED") return null;
      throw error;
    });
    const row = Array.isArray(data?.entries) ? data.entries[0] : null;
    if (row) return entryOf(row);
    const listed = await listAll(credential, parentOf(path), { fresh });
    return listed.entries.find((entry) => entry.path === path) ?? null;
  }

  async function statOr404(credential, path, options) {
    const found = await stat(credential, path, options);
    if (!found) throw new HubError("NOT_FOUND", "路径不存在", 404);
    return found;
  }

  // Baidu renames asynchronously: the call returns before the target exists, so
  // a MOVE that answered 201 with no target would make the client's next
  // PROPFIND fail. Poll the target itself, bypassing the directory cache.
  async function waitFor(credential, path) {
    const deadline = Date.now() + limits.moveWaitMs;
    let lastError = null;
    while (Date.now() <= deadline) {
      try {
        const found = await stat(credential, path, { fresh: true });
        if (found) return found;
      } catch (error) {
        // A transient adapter error while polling is not the move failing; keep
        // trying until the deadline and report the last cause only then.
        lastError = error;
      }
      await sleep(limits.pollMs);
    }
    throw lastError ?? new HubError("UPSTREAM_ERROR", "移动操作未在预期时间内到达目标路径", 502);
  }

  // A timeout is not a failed transfer while the adapter still reports bytes:
  // the spool or staging file still belongs to it, so `keepPartial` tells the
  // cleanup paths to leave it alone. Only a stall is safe to clean up.
  function transferTimeout(reason, kind, { idleForMs }) {
    const stalled = reason === "idle";
    const error = new HubError(
      "TRANSFER_TIMEOUT",
      stalled
        ? `网盘${kind === "upload" ? "上传" : "下载"}长时间没有进展`
        : `网盘${kind === "upload" ? "上传" : "下载"}超过最长等待时间`,
      504,
    );
    error.reason = reason;
    error.keepPartial = !stalled && idleForMs != null && idleForMs < limits.ioIdleMs;
    return error;
  }

  async function poll(credential, kind, handle) {
    const { client } = access.connect(credential.provider, credential.accountId, `own.${kind}`);
    const startedAt = Date.now();
    const hardDeadline = startedAt + limits.transferTimeoutMs;
    let idleDeadline = startedAt + limits.ioIdleMs;
    let seenBytes = 0;
    let progressedAt = null;
    for (;;) {
      const state = await client.call("GET", `/v1/own/${kind}/${encodeURIComponent(handle)}`);
      if (state?.state === "done") return state;
      if (state?.state === "failed" || state?.state === "canceled") {
        throw new HubError("UPSTREAM_ERROR", state.error || `网盘${kind === "upload" ? "上传" : "下载"}失败`, 502);
      }
      const now = Date.now();
      const done = Number(state?.bytes_done);
      // Progress is the only thing that extends the wait; a byte counter that
      // did not move (or is missing) leaves the idle deadline where it was.
      if (Number.isFinite(done) && done > seenBytes) {
        seenBytes = done;
        progressedAt = now;
        idleDeadline = now + limits.ioIdleMs;
      }
      const idleForMs = now - (progressedAt ?? startedAt);
      if (now >= hardDeadline) throw transferTimeout("hard-cap", kind, { idleForMs });
      if (now >= idleDeadline) throw transferTimeout("idle", kind, { idleForMs });
      await sleep(limits.pollMs);
    }
  }

  async function audit(credential, action, path, fields = {}, result = "ok") {
    try {
      auditRepo.write(db, {
        actor: `webdav:${credential.username || "unknown"}`,
        action,
        // Only these fields: never the credential blob, the spool name, the
        // token or anything that came out of the file.
        payload: { provider: credential.provider, accountId: credential.accountId, path, ...fields },
        result,
      });
    } catch (error) {
      // Auditing must not break the transfer, but a swallowed audit failure
      // must not be invisible either.
      logger("webdav.audit_failed", {
        action,
        provider: credential.provider,
        accountId: credential.accountId,
        path,
        code: error?.code ?? "error",
      });
    }
  }

  // Every write op reports one audit row, with the failure code when it failed,
  // and the row is written before the caller learns the outcome.
  async function audited(credential, action, path, fields, work) {
    try {
      const extra = await work();
      await audit(credential, action, path, { ...fields, ...(extra ?? {}) });
      return extra ?? {};
    } catch (error) {
      await audit(credential, action, path, { ...fields, error: error?.code ?? "error" }, "error");
      throw error;
    }
  }

  // The container writes `<spool>/<name>` before it calls us, so the file is ours
  // from the moment the body says `op: "upload"` — a request we reject for its
  // credential or its path must still remove it. Nothing else ever would: the
  // stale sweep only runs at handler creation, and the container raises its own
  // DAV error before its os.remove.
  function claimSpool(body) {
    if (String(body?.op ?? "").trim() !== "upload") return null;
    const name = String(body?.spool ?? "");
    if (!SPOOL_NAME.test(name)) throw new HubError("VALIDATION_ERROR", "临时文件名无效", 400);
    const local = join(spoolRoot, name);
    markLive(local);
    return { name, local };
  }

  // One owner, one deletion: `handle` releases the claim in a `finally`, so the
  // upload path itself never removes the file a second time.
  function releaseSpool(spool) {
    if (!spool) return;
    LIVE_TEMP_FILES.delete(spool.local);
    rmSync(spool.local, { force: true });
  }

  async function runOp(op, body, credential, ctx, spool, trace = {}) {
    if (op === "roots") {
      if (credential.scope !== "all") {
        throw new HubError("VALIDATION_ERROR", "roots 仅用于全盘凭据", 400);
      }
      json(ctx.res, 200, { ok: true, accounts: accountMounts(accountsRepo.list(db)) });
      return;
    }
    if (credential.scope === "all") {
      throw new HubError("VALIDATION_ERROR", "全盘凭据必须指定网盘账号", 400);
    }
    if (op === "quota") {
      const data = await access.ownCall(credential.provider, credential.accountId, "account.quota", "/v1/account/quota", {});
      json(ctx.res, 200, { ok: true, total: Number(data?.total) || 0, used: Number(data?.used) || 0 });
      return;
    }

    const path = pathOf(body, credential);
    trace.path = path;

    if (op === "list") {
      const listed = await listAll(credential, path);
      // A cut-off listing looks to a sync client like "the rest was deleted",
      // and it propagates that. Refuse with a status the client can report
      // instead of answering 207 with a partial member set.
      if (listed.truncated) {
        throw new HubError(
          "LIST_TOO_LARGE",
          `目录项超过 ${LIST_MAX_PAGES * LIST_PAGE_SIZE} 项，无法完整列举；请在网盘侧拆分该目录`,
          507,
        );
      }
      json(ctx.res, 200, { ok: true, entries: listed.entries, truncated: false });
      return;
    }

    if (op === "stat") {
      const entry = await statOr404(credential, path);
      json(ctx.res, 200, { ok: true, entry });
      return;
    }

    if (op === "mkdir") {
      await audited(credential, "webdav.mkdir", path, {}, async () => {
        await access.ownCall(credential.provider, credential.accountId, "own.mkdir", "/v1/own/mkdir", { path });
        invalidate(credential, path);
        invalidate(credential, parentOf(path));
      });
      json(ctx.res, 200, { ok: true });
      return;
    }

    if (op === "delete") {
      guardRoot(credential, path, "删除");
      await audited(credential, "webdav.delete", path, {}, async () => {
        await access.ownCall(credential.provider, credential.accountId, "own.remove", "/v1/own/remove", { paths: [path] });
        invalidate(credential, path);
        invalidate(credential, parentOf(path));
      });
      json(ctx.res, 200, { ok: true });
      return;
    }

    if (op === "move" || op === "copy") {
      const to = pathOf(body, credential, "to", { required: true });
      if (to === path) throw new HubError("VALIDATION_ERROR", "源路径与目标路径相同", 400);
      guardRoot(credential, path, op === "move" ? "移动" : "复制");
      guardRoot(credential, to, op === "move" ? "移动到" : "复制到");
      await audited(credential, `webdav.${op}`, path, { to }, async () => {
        if (op === "move") {
          await access.ownCall(credential.provider, credential.accountId, "own.rename", "/v1/own/rename", { from: path, to });
          // Invalidate before waiting: the poll must not read a list taken
          // before the rename landed.
          invalidate(credential, to);
          invalidate(credential, parentOf(to));
          await waitFor(credential, to);
        } else {
          await access.ownCall(credential.provider, credential.accountId, "own.copy", "/v1/own/copy", { from: path, to });
        }
        invalidate(credential, path);
        invalidate(credential, parentOf(path));
      });
      json(ctx.res, 200, { ok: true });
      return;
    }

    if (op === "fetch") {
      const id = `${Date.now().toString(36)}-${randomBytes(6).toString("hex")}`;
      const dest = join(fetchRoot, id);
      let handed = false;
      let keep = false;
      markLive(dest);
      try {
        const data = await access.ownCall(credential.provider, credential.accountId, "own.download", "/v1/own/download", {
          remote_path: path, dest_path: dest,
        });
        const handle = String(data?.handle ?? "");
        if (!handle) throw new HubError("UPSTREAM_ERROR", "下载句柄缺失", 502);
        const state = await poll(credential, "download", handle);
        const onDisk = regularFileSize(dest);
        if (onDisk == null) throw new HubError("UPSTREAM_ERROR", "下载文件缺失", 502);
        const reported = Number(state?.bytes_total);
        const size = Number.isFinite(reported) && reported > 0 ? reported : onDisk;
        const row = await stat(credential, path).catch(() => null);
        // The container takes the file over: Range is served from it, then it
        // deletes it. Only a failed fetch cleans up here.
        json(ctx.res, 200, {
          ok: true, file: dest, size, mtime: row?.mtime ?? null, etag: etagOf(row, id, size),
        });
        handed = true;
      } catch (error) {
        // A download the adapter still reports progress on keeps writing into
        // this path: keep the file and let the stale sweep remove it, instead
        // of pulling it out from under a live transfer.
        keep = error?.keepPartial === true;
        if (keep) LIVE_TEMP_FILES.delete(dest);
        throw error;
      } finally {
        if (!handed && !keep) {
          LIVE_TEMP_FILES.delete(dest);
          rmSync(dest, { force: true });
        }
      }
      return;
    }

    // upload: `spool` was claimed (and its file owned) before this ran.
    guardRoot(credential, path, "上传到");
    const size = regularFileSize(spool.local);
    if (size == null) throw new HubError("UPSTREAM_ERROR", "上传临时文件不存在", 502);
    const adapterPath = `${adapterUploadRoot}/webdav/${spool.name}`;
    await audited(credential, "webdav.put", path, { size }, async () => {
      if (limits.maxUploadBytes > 0 && size > limits.maxUploadBytes) {
        throw new HubError("PAYLOAD_TOO_LARGE", "上传文件超过上限", 413);
      }
      const data = await access.ownCall(credential.provider, credential.accountId, "own.upload", "/v1/own/upload", {
        local_path: adapterPath, target_path: path,
      });
      const handle = String(data?.handle ?? "");
      if (!handle) throw new HubError("UPSTREAM_ERROR", "上传句柄缺失", 502);
      await poll(credential, "upload", handle);
      invalidate(credential, path);
      invalidate(credential, parentOf(path));
    });
    json(ctx.res, 200, { ok: true, size });
  }

  return async function handle(ctx) {
    const { req, res } = ctx;
    if (!config?.webdavInternalToken) {
      if (!req.readableEnded) req.resume();
      json(res, 503, { ok: false, error: "WEBDAV_DISABLED", message: "WebDAV 内部接口未配置" });
      return;
    }
    if (req.method !== "POST") {
      if (!req.readableEnded) req.resume();
      json(res, 405, { ok: false, error: "METHOD_NOT_ALLOWED", message: "仅支持 POST" });
      return;
    }
    if (!tokenMatches(req.headers["x-dav-token"], config.webdavInternalToken)) {
      if (!req.readableEnded) req.resume();
      json(res, 401, { ok: false, error: "UNAUTHORIZED", message: "内部令牌无效" });
      return;
    }

    let spool = null;
    // The fields the failure warn may carry. Set as soon as they are validated,
    // so a rejected request still says which op, provider and path failed.
    const trace = {};
    let keepPartial = false;
    try {
      const body = await readJson(req, limits.maxBody);
      const op = String(body?.op ?? "").trim();
      trace.op = op || null;
      if (!OPS.has(op)) throw new HubError("VALIDATION_ERROR", `未知 op: ${op || "(空)"}`, 400);
      // Before the credential and path checks: each of them can reject the
      // request, and the spool file has to be gone either way.
      spool = claimSpool(body);
      const credential = credentialOf(body);
      trace.provider = credential.provider;
      await runOp(op, body, credential, ctx, spool, trace);
    } catch (error) {
      keepPartial = error?.keepPartial === true;
      if (res.writableEnded || res.destroyed) return;
      if (error?.code === "PAYLOAD_TOO_LARGE" && !req.readableEnded) req.resume();
      const code = error?.code || "UPSTREAM_ERROR";
      const status = statusFor(error);
      // A failed read has no audit row, so this is the only trace it leaves.
      // Only op/code/provider/path: never the credential, the shared token, the
      // adapter message or anything that came out of the file. A NOT_FOUND is an
      // ordinary answer (a PROPFIND for a path that is gone), not a failure.
      if (code !== "NOT_FOUND") {
        logger("webdav.op_failed", {
          op: trace.op ?? null,
          code,
          provider: trace.provider ?? null,
          path: trace.path ?? null,
          status,
          keepPartial,
        });
      }
      json(res, status, {
        ok: false,
        error: code,
        message: error?.message || String(error),
        // e.g. the Baidu verify url for an interactive security check.
        ...(error?.detail ? { detail: error.detail } : {}),
      });
    } finally {
      if (keepPartial && spool) {
        // The adapter still reports progress on this upload, so it still reads
        // the spool file: unlinking it would break the transfer. Drop the live
        // mark instead, and let the 24 h stale sweep remove it later.
        LIVE_TEMP_FILES.delete(spool.local);
        logger("webdav.spool_kept", {
          op: trace.op ?? null, provider: trace.provider ?? null, path: trace.path ?? null,
        });
      } else {
        // The spool file is consumed or refused by now; the measured size in the
        // audit row never comes from a file that has already been removed.
        releaseSpool(spool);
      }
    }
  };
}
