import {
  dirname,
  isAbsolute as nativeIsAbsolute,
  relative as nativeRelative,
  resolve as nativeResolve,
  sep,
} from "node:path";
import { mkdir, statfs } from "node:fs/promises";
import * as accounts from "../db/repositories/accounts.mjs";
import * as downloads from "../db/repositories/downloads.mjs";
import * as items from "../db/repositories/items.mjs";
import { AdapterUnavailable, CapabilityUnsupported, HubError } from "../util/errors.mjs";
import { safeLocalPath } from "../util/paths.mjs";
import { nowMs } from "../util/time.mjs";

const GIB = 1024 ** 3;
const MAX_ATTEMPTS = 3;
const BASE_BACKOFF_MS = 30_000;
const MAX_BACKOFF_MS = 3_600_000;
const DEFAULT_MIN_FREE_BYTES = 10 * GIB;

// Errors a retry cannot fix; retrying would only burn the attempt budget.
const TERMINAL_ERROR_CODES = new Set([
  "CAPABILITY_UNSUPPORTED",
  "ADAPTER_PROTOCOL",
  "INVALID_PATH",
  "PATH_ESCAPE",
]);

// 30s, 60s, then terminal (attempt 3): min(30s * 2^(attempts-1), 1h).
function retryDelay(attempts) {
  return Math.min(BASE_BACKOFF_MS * 2 ** Math.max(0, attempts - 1), MAX_BACKOFF_MS);
}

const messageOf = (error) => (error instanceof Error ? error.message : String(error));

function isTerminalError(error) {
  return error instanceof HubError && TERMINAL_ERROR_CODES.has(error.code);
}

async function statfsFreeBytes(root) {
  const stats = await statfs(root);
  return Number(stats.bavail) * Number(stats.bsize);
}

// Remote drive paths are absolute (`/Show/e01.mkv`); the leading slash is not
// part of the local layout, so it is stripped before safeLocalPath, which then
// rejects `..`, control characters, backslashes and anything that escapes.
function remoteRelativePath(remotePath) {
  return String(remotePath ?? "").replace(/^\/+/, "").replace(/\/+$/, "");
}

// Manual downloads have no item row; every status mirror is conditional on
// one so a NULL item_id never reaches the items table.
function markItem(db, job, status, localPath) {
  if (job.item_id === null || job.item_id === undefined) return;
  items.setDownload(db, job.item_id, status, localPath);
}

function resolveLocalPath(downloadRoot, job) {
  const previous = typeof job.local_path === "string" ? job.local_path : "";
  if (previous) {
    const rel = nativeRelative(nativeResolve(downloadRoot), nativeResolve(previous));
    if (rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !nativeIsAbsolute(rel)) {
      return safeLocalPath(downloadRoot, rel.split(sep).join("/"));
    }
  }
  return safeLocalPath(downloadRoot, remoteRelativePath(job.remote_path));
}

export function createDownloadWorker({
  db,
  registry,
  notifier,
  downloadRoot,
  decryptCredential,
  log = null,
  now = nowMs,
  freeBytes = statfsFreeBytes,
  minFreeBytes = DEFAULT_MIN_FREE_BYTES,
  batchWake = null,
} = {}) {
  if (!db) throw new Error("createDownloadWorker requires db");
  if (!downloadRoot) throw new Error("createDownloadWorker requires downloadRoot");
  if (typeof decryptCredential !== "function") {
    throw new Error("createDownloadWorker requires decryptCredential");
  }

  const logger = typeof log === "function" ? log : () => {};
  // In-memory only: SQLite is the source of truth, and every poll re-reads the
  // row so a terminal state written elsewhere always wins.
  const active = new Map();
  let diskLow = false;
  let busy = false;

  downloads.recover(db);

  async function notify(event) {
    if (!notifier || typeof notifier.send !== "function") return;
    try {
      await notifier.send(event);
    } catch (error) {
      logger("warn", "download.notify_failed", {
        kind: event.kind, itemId: event.itemId, error: messageOf(error),
      });
    }
  }

  function client(provider) {
    const found = registry.get(provider);
    if (!found) throw new AdapterUnavailable(`${provider} adapter 不可用`);
    return found;
  }

  async function failDownload(job, message, extra = {}) {
    if (!downloads.updateActive(db, job.id, {
      state: "failed", next_retry_at: null, error: message, ...extra,
    })) {
      // A cancel landed while the adapter call was in flight; keep the row and
      // the item canceled instead of marking a failure behind it.
      await cancelInFlight(job, active.get(job.id));
      active.delete(job.id);
      logger("warn", "download.cancel_race", { downloadId: job.id, state: "failed" });
      return;
    }
    markItem(db, job, "failed");
    active.delete(job.id);
    logger("error", "download.failed", { downloadId: job.id, itemId: job.item_id, error: message });
    await notify({
      kind: "download_failed",
      downloadId: job.id,
      itemId: job.item_id,
      provider: job.provider,
      error: message,
      ...extra,
    });
  }

  async function retryOrFail(job, error) {
    const message = messageOf(error);
    const fresh = downloads.get(db, job.id) ?? job;
    if (fresh.state === "done" || fresh.state === "canceled" || fresh.state === "failed") {
      // Finished or canceled elsewhere; never resurrect a terminal row. A
      // cancel that landed while the adapter call failed still owns a live
      // handle, so stop it before forgetting the entry.
      if (fresh.state === "canceled") await cancelInFlight(fresh, active.get(fresh.id));
      active.delete(fresh.id);
      return;
    }
    if (isTerminalError(error)) {
      await failDownload(fresh, message);
      return;
    }
    const attempts = Number(fresh.attempts ?? 0) + 1;
    if (attempts >= MAX_ATTEMPTS) {
      await failDownload(fresh, message, { attempts });
      return;
    }
    const nextRetryAt = now() + retryDelay(attempts);
    if (!downloads.updateActive(db, fresh.id, {
      state: "queued", handle: null, attempts, next_retry_at: nextRetryAt, error: message,
    })) {
      await cancelInFlight(fresh, active.get(fresh.id));
      active.delete(fresh.id);
      logger("warn", "download.cancel_race", { downloadId: fresh.id, state: "queued" });
      return;
    }
    markItem(db, fresh, "queued");
    active.delete(fresh.id);
    logger("warn", "download.retry", { downloadId: fresh.id, attempts, nextRetryAt, error: message });
  }

  async function readFreeBytes() {
    try {
      const value = Number(await freeBytes(downloadRoot));
      return Number.isFinite(value) ? value : Number.POSITIVE_INFINITY;
    } catch (error) {
      logger("warn", "download.disk_check_failed", { root: downloadRoot, error: messageOf(error) });
      return Number.POSITIVE_INFINITY;
    }
  }

  async function startDownload(job, account) {
    try {
      if (!registry.can(account.provider, "own.download")) {
        throw new CapabilityUnsupported(`own.download: ${account.provider}`);
      }
      const localPath = resolveLocalPath(downloadRoot, job);
      await mkdir(dirname(localPath), { recursive: true });
      const started = await client(account.provider).call("POST", "/v1/own/download", {
        credential: decryptCredential(account.credential_enc),
        remote_path: job.remote_path,
        dest_path: localPath,
      });
      const handle = started?.handle ?? null;
      if (!handle) throw new HubError("ADAPTER_PROTOCOL", "own.download 未返回 handle", 502);
      if (!downloads.updateActive(db, job.id, {
        state: "running", handle, local_path: localPath, next_retry_at: null, error: null,
      })) {
        // A retry/cancel landed while the adapter was starting: the new handle
        // is live but unowned, so stop it before dropping the entry.
        await cancelInFlight(job, { handle, provider: account.provider });
        active.delete(job.id);
        logger("warn", "download.cancel_race", { downloadId: job.id, state: "running" });
        return;
      }
      markItem(db, job, "downloading", localPath);
      active.set(job.id, {
        provider: account.provider, accountId: account.id, handle, localPath,
        // Speed is measured between two polls of this same transfer.
        progress: { bytes: Number(job.bytes_done) || 0, at: Date.now() },
      });
      logger("info", "download.started", {
        downloadId: job.id, itemId: job.item_id, localPath,
      });
    } catch (error) {
      await retryOrFail(job, error);
    }
  }

  // A UI/API cancel only flips the DB row; the adapter keeps transferring to
  // its destination. Tell the adapter to stop the live handle before it is
  // forgotten. Best-effort: a failing/unreachable adapter must never block the
  // cancel itself or keep the row in `active`.
  async function cancelInFlight(job, entry) {
    if (!entry?.handle || !entry?.provider) return;
    try {
      await client(entry.provider).call("POST", `/v1/own/download/${entry.handle}/cancel`);
      logger("info", "download.transfer_canceled", {
        downloadId: job.id, handle: entry.handle,
      });
    } catch (error) {
      logger("warn", "download.cancel_failed", {
        downloadId: job.id, handle: entry.handle, error: messageOf(error),
      });
    }
  }

  async function pollActive(id) {
    const job = downloads.get(db, id);
    if (!job) {
      active.delete(id);
      return;
    }
    const entry = active.get(id);
    if (job.state === "canceled") {
      // The cancel route wrote the row but cannot reach the transfer; stop the
      // adapter handle here. The row and item stay exactly as the cancel put them.
      await cancelInFlight(job, entry);
      active.delete(id);
      return;
    }
    if (job.state !== "running" || !entry) {
      // A retry written through another surface (MCP) put the row back in the
      // queue while this worker still owns the old handle. Stop that transfer
      // so the next claim cannot write a second copy to the same destination.
      if (entry && job.state === "queued") await cancelInFlight(job, entry);
      active.delete(id);
      return;
    }
    try {
      const poll = await client(entry.provider)
        .call("GET", `/v1/own/download/${entry.handle}`);
      const state = poll?.state;
      const bytesDone = Math.max(0, Number(poll?.bytes_done) || 0);
      const bytesTotal = poll?.bytes_total ?? job.bytes_total ?? null;
      // The page shows a speed column, so somebody has to measure one: bytes
      // gained since this worker's previous poll, over the wall time between
      // them. The adapter does not report a rate of its own.
      const now = Date.now();
      const last = entry.progress;
      const speed = last && now > last.at
        ? Math.max(0, Math.round(((bytesDone - last.bytes) * 1000) / (now - last.at)))
        : null;
      if (entry.progress && speed !== null && speed >= 0) entry.lastSpeed = speed;
      entry.progress = { bytes: bytesDone, at: now };
      if (!state || state === "running" || state === "queued") {
        const fields = { bytes_done: bytesDone, bytes_total: bytesTotal };
        // Write the measured rate (0 before the first interval, so the page says
        // "计算中" rather than inventing a number).
        if (entry.lastSpeed !== undefined) fields.speed_bps = entry.lastSpeed;
        if (!downloads.updateActive(db, id, fields)) {
          await cancelInFlight(job, entry);
          active.delete(id);
          logger("warn", "download.cancel_race", { downloadId: id, state: "running" });
        }
        return;
      }
      if (state !== "done") throw new Error(poll?.error || `下载未完成: ${state}`);
      if (!downloads.updateActive(db, id, {
        state: "done", bytes_done: bytesDone || job.bytes_total || 0, bytes_total: bytesTotal, error: null,
      })) {
        await cancelInFlight(job, entry);
        active.delete(id);
        logger("warn", "download.cancel_race", { downloadId: id, state: "done" });
        return;
      }
      markItem(db, job, "done", entry.localPath ?? job.local_path);
      active.delete(id);
      logger("info", "download.done", { downloadId: id, itemId: job.item_id });
      // 批次唤醒：下载行没有 subscription_id，靠 item 回到订阅；手工下载
      // （没有 item）归到全局桶，仍计入这一浪的总量。
      if (batchWake) {
        try {
          const subId = job.item_id === null || job.item_id === undefined
            ? null
            : (items.get(db, job.item_id)?.subscription_id ?? null);
          batchWake.noteDownload({ subscriptionId: subId, itemId: job.item_id ?? null });
        } catch (error) {
          logger("warn", "download.wake_note_failed", { downloadId: id, error: messageOf(error) });
        }
      }
    } catch (error) {
      await retryOrFail(job, error);
    }
  }

  function isAccountBusy(account) {
    for (const entry of active.values()) {
      if (entry.provider === account.provider && Number(entry.accountId) === Number(account.id)) {
        return true;
      }
    }
    return false;
  }

  async function runTick() {
    const summary = { polled: 0, claimed: 0, paused: false };

    // 1. Active downloads always continue, even below the watermark.
    for (const id of [...active.keys()]) {
      summary.polled += 1;
      await pollActive(id);
    }

    // 2. Disk watermark: pause new claims, notify once per low period.
    const free = await readFreeBytes();
    if (free < minFreeBytes) {
      summary.paused = true;
      if (!diskLow) {
        diskLow = true;
        logger("warn", "download.disk_low", { root: downloadRoot, freeBytes: free, minFreeBytes });
        await notify({
          kind: "disk_low",
          worker: "download",
          root: downloadRoot,
          freeBytes: free,
          minFreeBytes,
        });
      }
      return summary;
    }
    if (diskLow) {
      diskLow = false;
      logger("info", "download.disk_recovered", { root: downloadRoot, freeBytes: free });
    }

    // 3. One active download per provider+account. `claim` is an atomic
    //    queued->running update, and the busy check keeps a second tick from
    //    starting the same account twice.
    for (const account of accounts.list(db)) {
      if (account.status !== "ok") continue;
      if (isAccountBusy(account)) continue;
      const job = downloads.claim(db, account.provider, account.id, now());
      if (!job) continue;
      if (active.has(job.id)) continue;
      summary.claimed += 1;
      await startDownload(job, account);
    }
    return summary;
  }

  return {
    async tick() {
      if (busy) return { skipped: true, polled: 0, claimed: 0, paused: false };
      busy = true;
      try {
        return await runTick();
      } catch (error) {
        logger("error", "download.tick_failed", { error: messageOf(error) });
        return { error: messageOf(error) };
      } finally {
        busy = false;
      }
    },
  };
}
