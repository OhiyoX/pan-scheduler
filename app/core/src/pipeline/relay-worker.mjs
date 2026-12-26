import {
  dirname,
  isAbsolute as nativeIsAbsolute,
  posix,
  relative as nativeRelative,
  resolve as nativeResolve,
  sep,
} from "node:path";
import { copyFile, mkdir, readdir, rename as renameFile, rm, stat, statfs, unlink } from "node:fs/promises";
import * as accounts from "../db/repositories/accounts.mjs";
import * as items from "../db/repositories/items.mjs";
import * as relays from "../db/repositories/relays.mjs";
import * as subs from "../db/repositories/subscriptions.mjs";
import { CapabilityUnsupported, HubError } from "../util/errors.mjs";
import { isPosixInside, safeLocalPath, sanitizeSegment } from "../util/paths.mjs";
import { nowMs } from "../util/time.mjs";

const GIB = 1024 ** 3;
const MAX_ATTEMPTS = 3;
const BASE_BACKOFF_MS = 30_000;
const MAX_BACKOFF_MS = 3_600_000;
const DEFAULT_MIN_FREE_BYTES = 20 * GIB;

// Errors that a retry cannot fix: a retry would just burn the attempt budget.
const TERMINAL_ERROR_CODES = new Set([
  "CAPABILITY_UNSUPPORTED",
  "ACCOUNT_MISSING",
  "ACCOUNT_DISABLED",
  "SUBSCRIPTION_MISSING",
  "ADAPTER_PROTOCOL",
  "INVALID_PATH",
  "PATH_ESCAPE",
]);

const TERMINAL_STATES = new Set(["uploaded", "failed", "canceled"]);

// Staging directories are removed by a successful handoff; a crash or a
// terminal failure leaves `<downloadRoot>/.relay/<itemId>` behind. The startup
// sweep only deletes a real directory (never a symlink, never outside `.relay`)
// that is older than a day and belongs to a terminal job or to no job at all.
export const STAGING_GC_AGE_MS = 24 * 60 * 60 * 1000;

export async function sweepRelayStaging({
  db, downloadRoot, now = nowMs, maxAgeMs = STAGING_GC_AGE_MS, log = null,
} = {}) {
  const logger = typeof log === "function" ? log : () => {};
  const summary = { removed: 0, kept: 0 };
  if (!db || !downloadRoot) return summary;
  const root = nativeResolve(downloadRoot, ".relay");
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    // No `.relay` yet (fresh install) is not an error.
    return summary;
  }
  for (const entry of entries) {
    // `isDirectory()` is false for a symlink, so nothing outside the root is
    // ever followed. Only numeric item ids are staging directories.
    if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
    const dir = nativeResolve(root, entry.name);
    if (dirname(dir) !== root) continue;
    let info;
    try {
      info = await stat(dir);
    } catch {
      continue;
    }
    if (now() - info.mtimeMs < maxAgeMs) {
      summary.kept += 1;
      continue;
    }
    const job = relays.byItem(db, Number(entry.name));
    if (job && !TERMINAL_STATES.has(job.state)) {
      summary.kept += 1;
      continue;
    }
    try {
      await rm(dir, { recursive: true, force: true });
      summary.removed += 1;
      logger("info", "relay.staging_gc", { itemId: Number(entry.name), dir, state: job?.state ?? null });
    } catch (error) {
      logger("warn", "relay.staging_gc_failed", {
        itemId: Number(entry.name), dir, error: messageOf(error),
      });
    }
  }
  return summary;
}

// A failed upload retries from the staging file (`downloaded`); only a failed
// download goes back to `queued`. Any other phase keeps the old behavior.
const RETRY_STATE_BY_PHASE = { uploading: "downloaded", downloaded: "downloaded", downloading: "queued" };

// 30s, 60s, then terminal (attempt 3): min(30s * 2^(attempts-1), 1h).
function retryDelay(attempts) {
  return Math.min(BASE_BACKOFF_MS * 2 ** Math.max(0, attempts - 1), MAX_BACKOFF_MS);
}

const messageOf = (error) => (error instanceof Error ? error.message : String(error));

function isTerminalError(error) {
  return error instanceof HubError && TERMINAL_ERROR_CODES.has(error.code);
}

async function fileExists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

// A rename inside one mount is atomic; across two mounts (EXDEV) the bytes must
// be copied and the source removed. A failed copy removes the partial
// destination first, so neither a retry nor the operator sees a truncated file.
// `rename`/`copyFile` are injectable so a test can drive the real fallback
// without a second mount.
export async function moveFile(src, dst, {
  rename = renameFile,
  copyFile: copyImpl = copyFile,
  unlink: unlinkImpl = unlink,
  rm: rmImpl = rm,
} = {}) {
  try {
    await rename(src, dst);
    return;
  } catch (error) {
    if (error?.code !== "EXDEV") throw error;
  }
  try {
    await copyImpl(src, dst);
  } catch (error) {
    await rmImpl(dst, { force: true }).catch(() => {});
    throw error;
  }
  await unlinkImpl(src);
}

async function statfsFreeBytes(root) {
  const stats = await statfs(root);
  return Number(stats.bavail) * Number(stats.bsize);
}

// A relay job carries an absolute staging path written by the runner
// (`/downloads/.relay/<id>/<name>`). Keep it only while it is strictly inside
// downloadRoot; otherwise re-root it instead of writing outside the configured
// mount.
function resolveStagingPath(downloadRoot, job) {
  const raw = typeof job.staging_path === "string" ? job.staging_path : "";
  if (raw) {
    const rel = nativeRelative(nativeResolve(downloadRoot), nativeResolve(raw));
    if (rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !nativeIsAbsolute(rel)) {
      return safeLocalPath(downloadRoot, rel.split(sep).join("/"));
    }
  }
  const base = posix.basename(raw.replace(/\/+$/, "")) || `relay-${job.id}`;
  return safeLocalPath(
    downloadRoot,
    posix.join(".relay", String(job.id), sanitizeSegment(base, `relay-${job.id}`)),
  );
}

// <downloadRoot>/<sanitizeSegment(download_subdir || name)>/<path relative to
// target_dir>. A target outside target_dir (or target_dir itself) falls back to
// the basename, so the download never escapes the subscription folder.
function finalDownloadPath(downloadRoot, sub, targetPath) {
  let rel = isPosixInside(sub.target_dir, targetPath)
    ? posix.relative(sub.target_dir, targetPath)
    : "";
  if (!rel) rel = posix.basename(targetPath || "");
  if (!rel || rel === "." || rel === "/") rel = "file";
  return safeLocalPath(
    downloadRoot,
    posix.join(sanitizeSegment(sub.download_subdir || sub.name), rel),
  );
}

export function createRelayWorker({
  db,
  registry,
  notifier,
  downloadRoot,
  decryptCredential,
  log = null,
  now = nowMs,
  freeBytes = statfsFreeBytes,
  minFreeBytes = DEFAULT_MIN_FREE_BYTES,
  moveFile: moveFileImpl = moveFile,
  batchWake = null,
} = {}) {
  if (!db) throw new Error("createRelayWorker requires db");
  if (!downloadRoot) throw new Error("createRelayWorker requires downloadRoot");
  if (typeof decryptCredential !== "function") {
    throw new Error("createRelayWorker requires decryptCredential");
  }

  const logger = typeof log === "function" ? log : () => {};
  // In-memory bookkeeping only: SQLite stays the source of truth, so every
  // poll re-reads the row and terminal rows are dropped from the map.
  const active = new Map();
  let diskLow = false;
  let busy = false;

  relays.recover(db);

  // Startup GC: terminal jobs (and jobs that no longer exist) must not leave
  // their staging directories behind forever. Best-effort and never awaited —
  // a slow disk must not delay the first tick.
  void sweepRelayStaging({ db, downloadRoot, now, log: logger }).catch((error) => {
    logger("warn", "relay.staging_gc_failed", { error: messageOf(error) });
  });

  async function notify(event) {
    if (!notifier || typeof notifier.send !== "function") return;
    try {
      await notifier.send(event);
    } catch (error) {
      // Best-effort: a dead webhook must never change a job or an item.
      logger("warn", "relay.notify_failed", {
        kind: event.kind, relayId: event.relayId, itemId: event.itemId, error: messageOf(error),
      });
    }
  }

  function client(provider) {
    const found = registry.get(provider);
    if (!found) throw new HubError("ADAPTER_UNAVAILABLE", `provider ${provider} 不可用`, 503);
    return found;
  }

  function checkedAccount(accountId, label) {
    const account = accounts.get(db, accountId);
    if (!account) throw new HubError("ACCOUNT_MISSING", `${label}账号 #${accountId} 不存在`, 404);
    if (account.status === "disabled") {
      throw new HubError("ACCOUNT_DISABLED", `${label}账号 #${accountId} 已停用`, 409);
    }
    return account;
  }

  function assertCapabilities(job, { download }) {
    if (download && !registry.can(job.source_provider, "own.download")) {
      throw new CapabilityUnsupported(`own.download: ${job.source_provider}`);
    }
    if (!registry.can(job.target_provider, "own.upload")) {
      throw new CapabilityUnsupported(`own.upload: ${job.target_provider}`);
    }
    if (!registry.can(job.target_provider, "own.mkdir")) {
      throw new CapabilityUnsupported(`own.mkdir: ${job.target_provider}`);
    }
  }

  // Terminal failure: the job stops, the item is marked failed and the operator
  // is told once. Never retried.
  async function failJob(job, message, extra = {}) {
    if (!relays.updateActive(db, job.id, {
      state: "failed", next_retry_at: null, error: message, ...extra,
    })) {
      // A cancel landed while the adapter call was in flight; the canceled row
      // wins and the item must not be marked failed behind it.
      await cancelInFlight(job, active.get(job.id));
      active.delete(job.id);
      logger("warn", "relay.cancel_race", { relayId: job.id, state: "failed" });
      return;
    }
    items.updateSave(db, job.item_id, { status: "failed", error: message });
    items.updateRelay(db, job.item_id, "failed");
    active.delete(job.id);
    logger("error", "relay.failed", { relayId: job.id, itemId: job.item_id, error: message });
    await notify({
      kind: "relay_failed",
      relayId: job.id,
      itemId: job.item_id,
      subscriptionId: job.subscription_id,
      error: message,
      ...extra,
    });
  }

  async function retryOrFail(job, error) {
    const message = messageOf(error);
    const fresh = relays.get(db, job.id) ?? job;
    if (fresh.state === "canceled" || fresh.state === "failed") {
      // Terminal on purpose (UI cancel, or a job another path already failed);
      // a retry must never resurrect it. A cancel still owns a live handle.
      if (fresh.state === "canceled") await cancelInFlight(fresh, active.get(fresh.id));
      active.delete(fresh.id);
      logger("warn", "relay.terminal_state_kept", { relayId: fresh.id, state: fresh.state });
      return;
    }
    if (fresh.state === "uploaded") {
      // The upload already landed; only the local finalization threw. A retry
      // would upload the file a second time.
      active.delete(fresh.id);
      logger("error", "relay.finalize_failed", { relayId: fresh.id, error: message });
      return;
    }
    if (isTerminalError(error)) {
      await failJob(fresh, message);
      return;
    }
    const attempts = Number(fresh.attempts ?? 0) + 1;
    if (attempts >= MAX_ATTEMPTS) {
      await failJob(fresh, message, { attempts });
      return;
    }
    const nextRetryAt = now() + retryDelay(attempts);
    // Retry the phase that failed: the staging file is complete once the
    // download finished, so an upload retry must not download it again.
    const retryState = RETRY_STATE_BY_PHASE[fresh.state] ?? "queued";
    if (!relays.updateActive(db, fresh.id, {
      state: retryState, handle: null, attempts, next_retry_at: nextRetryAt, error: message,
    })) {
      await cancelInFlight(fresh, active.get(fresh.id));
      active.delete(fresh.id);
      logger("warn", "relay.cancel_race", { relayId: fresh.id, state: retryState });
      return;
    }
    items.updateRelay(db, fresh.item_id, "queued");
    active.delete(fresh.id);
    logger("warn", "relay.retry", {
      relayId: fresh.id, state: retryState, attempts, nextRetryAt, error: message,
    });
  }

  async function readFreeBytes() {
    try {
      const value = Number(await freeBytes(downloadRoot));
      return Number.isFinite(value) ? value : Number.POSITIVE_INFINITY;
    } catch (error) {
      // An unreadable disk must not stall the queue; treat it as "unknown".
      logger("warn", "relay.disk_check_failed", { root: downloadRoot, error: messageOf(error) });
      return Number.POSITIVE_INFINITY;
    }
  }

  async function startDownload(job) {
    try {
      assertCapabilities(job, { download: true });
      const sub = subs.get(db, job.subscription_id);
      if (!sub) {
        throw new HubError("SUBSCRIPTION_MISSING", `订阅 #${job.subscription_id} 不存在`, 404);
      }
      const sourceAccount = checkedAccount(job.source_account_id, "源");
      checkedAccount(job.target_account_id, "目标");
      const staging = resolveStagingPath(downloadRoot, job);
      await mkdir(dirname(staging), { recursive: true });
      const started = await client(job.source_provider).call("POST", "/v1/own/download", {
        credential: decryptCredential(sourceAccount.credential_enc),
        remote_path: job.source_path,
        dest_path: staging,
      });
      const handle = started?.handle ?? null;
      if (!handle) throw new HubError("ADAPTER_PROTOCOL", "own.download 未返回 handle", 502);
      if (!relays.updateActive(db, job.id, {
        state: "downloading", handle, bytes_done: 0, next_retry_at: null, error: null,
      })) {
        // A retry/cancel landed while the download was starting; stop the new
        // unowned handle before dropping the entry.
        await cancelInFlight(job, { phase: "download", handle, provider: job.source_provider });
        active.delete(job.id);
        logger("warn", "relay.cancel_race", { relayId: job.id, state: "downloading" });
        return;
      }
      active.set(job.id, {
        stagingPath: staging, phase: "download", handle, provider: job.source_provider,
      });
      logger("info", "relay.download_started", {
        relayId: job.id, itemId: job.item_id, staging,
      });
    } catch (error) {
      await retryOrFail(job, error);
    }
  }

  async function startUpload(job, { checkStaging = false } = {}) {
    try {
      assertCapabilities(job, { download: false });
      checkedAccount(job.source_account_id, "源");
      const targetAccount = checkedAccount(job.target_account_id, "目标");
      const staging = resolveStagingPath(downloadRoot, job);
      if (checkStaging && !(await fileExists(staging))) {
        // The staging file is gone (crash before the adapter wrote it): the job
        // must download again rather than upload nothing.
        if (!relays.updateActive(db, job.id, { state: "queued", handle: null })) {
          active.delete(job.id);
          logger("warn", "relay.cancel_race", { relayId: job.id, state: "queued" });
          return;
        }
        items.updateRelay(db, job.item_id, "queued");
        active.delete(job.id);
        logger("warn", "relay.staging_missing", { relayId: job.id, staging });
        return;
      }
      // Atomic downloaded->uploading claim before the adapter call: a row read
      // by a second process (or an overlapping restart) can never start the
      // same upload twice.
      if (!relays.beginUpload(db, job.id)) {
        // The row left `downloaded` (retry or cancel) while this tick waited;
        // any adapter handle the old entry still owns has to be stopped.
        await cancelInFlight(job, active.get(job.id));
        active.delete(job.id);
        logger("warn", "relay.upload_claim_lost", { relayId: job.id });
        return;
      }
      const started = await client(job.target_provider).call("POST", "/v1/own/upload", {
        credential: decryptCredential(targetAccount.credential_enc),
        local_path: staging,
        target_path: job.target_path,
      });
      const handle = started?.handle ?? null;
      if (!handle) throw new HubError("ADAPTER_PROTOCOL", "own.upload 未返回 handle", 502);
      if (!relays.updateActive(db, job.id, {
        state: "uploading", handle, bytes_done: 0, next_retry_at: null, error: null,
      })) {
        // A retry/cancel landed while the upload was starting; stop the new
        // unowned handle before dropping the entry.
        await cancelInFlight(job, { phase: "upload", handle, provider: job.target_provider });
        active.delete(job.id);
        logger("warn", "relay.cancel_race", { relayId: job.id, state: "uploading" });
        return;
      }
      active.set(job.id, {
        stagingPath: staging, phase: "upload", handle, provider: job.target_provider,
      });
      logger("info", "relay.upload_started", { relayId: job.id, itemId: job.item_id, staging });
    } catch (error) {
      await retryOrFail(job, error);
    }
  }

  async function finalize(job) {
    // Order matters (R4): the item is saved while the job is still `uploading`,
    // then the job becomes `uploaded`, and only then does any cleanup run.
    const fresh = relays.get(db, job.id) ?? job;
    if (fresh.state === "canceled") {
      // Canceled while the upload poll was in flight: keep the row and the item.
      active.delete(job.id);
      logger("warn", "relay.cancel_race", { relayId: job.id, state: "uploaded" });
      return;
    }
    items.updateSave(db, job.item_id, { status: "saved", savedPath: job.target_path });
    items.updateRelay(db, job.item_id, "done", job.source_path);
    if (!relays.updateActive(db, job.id, {
      state: "uploaded", bytes_done: job.bytes_done ?? 0, error: null,
    })) {
      active.delete(job.id);
      logger("warn", "relay.cancel_race", { relayId: job.id, state: "uploaded" });
      return;
    }
    active.delete(job.id);

    let sub = null;
    try {
      sub = subs.get(db, job.subscription_id);
    } catch (error) {
      logger("error", "relay.subscription_read_failed", {
        relayId: job.id, subscriptionId: job.subscription_id, error: messageOf(error),
      });
    }
    // Both post-upload steps are independent: one failing must not skip the
    // other, and neither may undo the `uploaded` state.
    try {
      await cleanupSource(job, sub);
    } catch (error) {
      logger("error", "relay.cleanup_error", { relayId: job.id, error: messageOf(error) });
    }
    try {
      await handoffDownload(job, sub);
    } catch (error) {
      logger("error", "relay.handoff_error", { relayId: job.id, error: messageOf(error) });
    }
  }

  async function cleanupSource(job, sub) {
    if (!sub || sub.keep_source_copy) return;
    try {
      if (!isPosixInside(sub.source_save_dir, job.source_path)) {
        logger("warn", "relay.cleanup_outside_source_dir", {
          relayId: job.id, path: job.source_path, sourceSaveDir: sub.source_save_dir,
        });
        await notify({
          kind: "relay_cleanup_skipped",
          relayId: job.id,
          itemId: job.item_id,
          path: job.source_path,
          reason: "outside_source_dir",
        });
        return;
      }
      if (!registry.can(job.source_provider, "own.remove")) {
        // own.remove is optional; leaving the source copy is safe, failing the
        // relay over it is not.
        logger("info", "relay.cleanup_unsupported", {
          relayId: job.id, provider: job.source_provider, path: job.source_path,
        });
        await notify({
          kind: "relay_cleanup_skipped",
          relayId: job.id,
          itemId: job.item_id,
          path: job.source_path,
          reason: "own.remove",
        });
        return;
      }
      const sourceAccount = accounts.get(db, job.source_account_id);
      if (!sourceAccount) {
        throw new HubError("ACCOUNT_MISSING", `源账号 #${job.source_account_id} 不存在`, 404);
      }
      await client(job.source_provider).call("POST", "/v1/own/remove", {
        credential: decryptCredential(sourceAccount.credential_enc),
        paths: [job.source_path],
      });
      logger("info", "relay.source_removed", { relayId: job.id, path: job.source_path });
    } catch (error) {
      logger("warn", "relay.cleanup_failed", {
        relayId: job.id, path: job.source_path, error: messageOf(error),
      });
      await notify({
        kind: "relay_cleanup_failed",
        relayId: job.id,
        itemId: job.item_id,
        path: job.source_path,
        error: messageOf(error),
      });
    }
  }

  // A successful handoff empties the per-job staging directory
  // (`<downloadRoot>/.relay/<jobId>`); removing it keeps `.relay` from filling
  // with empty folders. Only a `.relay` child is ever removed, never the
  // `.relay` root itself and never anything outside `downloadRoot`.
  async function removeStagingDir(job, staging) {
    const dir = dirname(staging);
    const rel = nativeRelative(nativeResolve(downloadRoot), nativeResolve(dir));
    if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || nativeIsAbsolute(rel)) return;
    const parts = rel.split(sep);
    if (parts[0] !== ".relay" || parts.length < 2) return;
    try {
      await rm(dir, { recursive: true, force: true });
    } catch (error) {
      logger("warn", "relay.staging_dir_remove_failed", {
        relayId: job.id, dir, error: messageOf(error),
      });
    }
  }

  async function handoffDownload(job, sub) {
    if (!sub) return;
    const staging = resolveStagingPath(downloadRoot, job);

    if (!sub.download_enabled) {
      try {
        await rm(staging, { force: true });
      } catch (error) {
        logger("warn", "relay.staging_remove_failed", {
          relayId: job.id, staging, error: messageOf(error),
        });
        return;
      }
      await removeStagingDir(job, staging);
      return;
    }

    let finalPath;
    try {
      finalPath = finalDownloadPath(downloadRoot, sub, job.target_path);
    } catch (error) {
      items.setDownload(db, job.item_id, "failed");
      await notify({
        kind: "download_failed",
        itemId: job.item_id,
        relayId: job.id,
        path: job.target_path,
        error: messageOf(error),
      });
      return;
    }

    try {
      await mkdir(dirname(finalPath), { recursive: true });
      await moveFileImpl(staging, finalPath);
      items.setDownload(db, job.item_id, "done", finalPath);
      logger("info", "relay.download_handoff", { relayId: job.id, itemId: job.item_id, path: finalPath });
      if (batchWake) {
        try {
          batchWake.noteDownload({ subscriptionId: job.subscription_id, itemId: job.item_id });
        } catch (error) {
          logger("warn", "relay.wake_note_failed", {
            relayId: job.id, itemId: job.item_id, error: messageOf(error),
          });
        }
      }
      await removeStagingDir(job, staging);
    } catch (error) {
      // The relay itself succeeded; only the local copy failed.
      items.setDownload(db, job.item_id, "failed");
      logger("warn", "relay.download_handoff_failed", {
        relayId: job.id, staging, finalPath, error: messageOf(error),
      });
      await notify({
        kind: "download_failed",
        itemId: job.item_id,
        relayId: job.id,
        path: finalPath,
        error: messageOf(error),
      });
    }
  }

  async function pollDownload(job) {
    try {
      const poll = await client(job.source_provider)
        .call("GET", `/v1/own/download/${job.handle}`);
      const state = poll?.state;
      const bytesDone = Math.max(0, Number(poll?.bytes_done) || 0);
      const bytesTotal = poll?.bytes_total ?? job.bytes_total ?? null;
      if (!state || state === "running" || state === "queued") {
        if (!relays.updateActive(db, job.id, { bytes_done: bytesDone, bytes_total: bytesTotal })) {
          await cancelInFlight(job, active.get(job.id));
          active.delete(job.id);
          logger("warn", "relay.cancel_race", { relayId: job.id, state: "downloading" });
        }
        return;
      }
      if (state !== "done") throw new Error(poll?.error || `下载未完成: ${state}`);
      if (!relays.updateActive(db, job.id, {
        state: "downloaded", bytes_done: bytesDone || job.bytes_total || 0, bytes_total: bytesTotal,
      })) {
        await cancelInFlight(job, active.get(job.id));
        active.delete(job.id);
        logger("warn", "relay.cancel_race", { relayId: job.id, state: "downloaded" });
        return;
      }
      await startUpload(relays.get(db, job.id) ?? job, { checkStaging: false });
    } catch (error) {
      await retryOrFail(job, error);
    }
  }

  async function pollUpload(job) {
    try {
      const poll = await client(job.target_provider)
        .call("GET", `/v1/own/upload/${job.handle}`);
      const state = poll?.state;
      const bytesDone = Math.max(0, Number(poll?.bytes_done) || 0);
      const bytesTotal = poll?.bytes_total ?? job.bytes_total ?? null;
      if (!state || state === "running" || state === "queued") {
        if (!relays.updateActive(db, job.id, { bytes_done: bytesDone, bytes_total: bytesTotal })) {
          await cancelInFlight(job, active.get(job.id));
          active.delete(job.id);
          logger("warn", "relay.cancel_race", { relayId: job.id, state: "uploading" });
        }
        return;
      }
      if (state !== "done") throw new Error(poll?.error || `上传未完成: ${state}`);
      if (!relays.updateActive(db, job.id, {
        bytes_done: bytesDone || job.bytes_total || 0, bytes_total: bytesTotal,
      })) {
        await cancelInFlight(job, active.get(job.id));
        active.delete(job.id);
        logger("warn", "relay.cancel_race", { relayId: job.id, state: "uploaded" });
        return;
      }
      await finalize(relays.get(db, job.id) ?? job);
    } catch (error) {
      await retryOrFail(job, error);
    }
  }

  // A UI/API cancel only flips the DB row; the adapter keeps transferring to
  // its destination. Tell the adapter to stop the live handle before it is
  // forgotten. Best-effort: a failing/unreachable adapter must never block the
  // cancel itself or keep the job in `active`.
  async function cancelInFlight(job, entry) {
    if (!entry?.handle || !entry?.provider || !entry?.phase) return;
    try {
      await client(entry.provider).call(
        "POST", `/v1/own/${entry.phase}/${entry.handle}/cancel`,
      );
      logger("info", "relay.transfer_canceled", {
        relayId: job.id, phase: entry.phase, handle: entry.handle,
      });
    } catch (error) {
      logger("warn", "relay.cancel_failed", {
        relayId: job.id, phase: entry.phase, handle: entry.handle, error: messageOf(error),
      });
    }
  }

  async function pollActive(id) {
    const job = relays.get(db, id);
    if (!job) {
      active.delete(id);
      return false;
    }
    const entry = active.get(id);
    if (job.state === "canceled") {
      // The cancel route wrote the row but cannot reach the transfer; stop the
      // adapter handle here. The row and item are left exactly as the cancel
      // put them, and the terminal `failed`/`uploaded` rows below are untouched.
      await cancelInFlight(job, entry);
      active.delete(id);
      return false;
    }
    if (TERMINAL_STATES.has(job.state)) {
      active.delete(id);
      return false;
    }
    if (job.state === "downloading") {
      if (!job.handle) {
        // Lost the handle but the state says in flight: re-run the transfer.
        relays.update(db, id, { state: "queued", handle: null });
        active.delete(id);
        return false;
      }
      await pollDownload(job);
      return true;
    }
    if (job.state === "uploading") {
      if (!job.handle) {
        relays.update(db, id, { state: "downloaded", handle: null });
        await startUpload(relays.get(db, id) ?? job, { checkStaging: true });
        return true;
      }
      await pollUpload(job);
      return true;
    }
    if (job.state === "downloaded") {
      await startUpload(job, { checkStaging: true });
      return true;
    }
    if (entry && job.state === "queued") {
      // A retry written through another surface (MCP) requeued the job while
      // this worker still owns an adapter handle; stop it before the row is
      // claimed and a second transfer starts.
      await cancelInFlight(job, entry);
    }
    active.delete(id);
    return false;
  }

  function findResumableDownloadedJob() {
    return relays.nextDue(db, "downloaded", now(), 10)[0] ?? null;
  }

  async function runTick() {
    const summary = { polled: 0, claimed: 0, paused: false };

    // 1. Active work always continues, even below the watermark.
    for (const id of [...active.keys()]) {
      summary.polled += 1;
      await pollActive(id);
    }

    // 2. One relay job at a time, globally.
    if (active.size > 0) return summary;

    // 3. Resume an upload whose download already finished (restart, or a
    //    recovered `uploaded` row). The bytes are already on disk, so the disk
    //    watermark does not apply; `startUpload` still claims the row atomically
    //    before it calls the adapter.
    const resumable = findResumableDownloadedJob();
    if (resumable) {
      summary.claimed += 1;
      await startUpload(resumable, { checkStaging: true });
      return summary;
    }

    // 4. Disk watermark: pause new claims, notify once per low period.
    const free = await readFreeBytes();
    if (free < minFreeBytes) {
      summary.paused = true;
      if (!diskLow) {
        diskLow = true;
        logger("warn", "relay.disk_low", { root: downloadRoot, freeBytes: free, minFreeBytes });
        await notify({
          kind: "disk_low",
          worker: "relay",
          root: downloadRoot,
          freeBytes: free,
          minFreeBytes,
        });
      }
      return summary;
    }
    if (diskLow) {
      diskLow = false;
      logger("info", "relay.disk_recovered", { root: downloadRoot, freeBytes: free });
    }

    // 5. Claim exactly one queued job. `claim` is an atomic queued->downloading
    //    update, so a duplicate claim can never start a second adapter call.
    const job = relays.claim(db, now());
    if (!job) return summary;
    summary.claimed += 1;
    await startDownload(job);
    return summary;
  }

  return {
    async tick() {
      if (busy) return { skipped: true, polled: 0, claimed: 0, paused: false };
      busy = true;
      try {
        return await runTick();
      } catch (error) {
        // Expected adapter failures are handled per job; this is the last line
        // of defence so one bad tick can never kill the polling loop.
        logger("error", "relay.tick_failed", { error: messageOf(error) });
        return { error: messageOf(error) };
      } finally {
        busy = false;
      }
    },
  };
}
