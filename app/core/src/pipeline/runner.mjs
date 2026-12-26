import { compileFilters } from "../domain/subscription-filters.mjs";
import {
  relayStagingPath, relayTargetPath, resolveMode,
} from "../domain/transfer-layout.mjs";
import { suggestPlacement } from "./placement-service.mjs";
import * as accounts from "../db/repositories/accounts.mjs";
import * as downloads from "../db/repositories/downloads.mjs";
import * as driveIndex from "../db/repositories/drive-index.mjs";
import * as items from "../db/repositories/items.mjs";
import * as relays from "../db/repositories/relays.mjs";
import * as runItems from "../db/repositories/run-items.mjs";
import * as runs from "../db/repositories/runs.mjs";
import * as subs from "../db/repositories/subscriptions.mjs";
import {
  AuthExpired, CapabilityUnsupported, HubError, RateLimited, ShareInvalid,
} from "../util/errors.mjs";
import { nowMs } from "../util/time.mjs";

export { resolveMode };

const NATIVE = "native";
const RELAY = "relay";

// Job states the relay worker has given up on. Requeueing them is safe because
// the source copy is only cleaned up after a successful upload. `canceled` is
// deliberately absent: an operator cancel must stay terminal.
const RETRYABLE_RELAY_STATES = new Set(["failed"]);

// A run that would scatter into more directories than this had suggestions not
// worth following; the tail goes to the subscription's own folder instead.
const MAX_PLACEMENT_DIRS = 20;


function parseJsonObject(raw, field) {
  try {
    const parsed = JSON.parse(raw || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    throw new HubError("INVALID_SUBSCRIPTION", `订阅字段 ${field} 不是合法的 JSON`);
  }
}

export function createRunner({ db, registry, notifier, decryptCredential, log = null, batchWake = null }) {
  const logger = typeof log === "function" ? log : () => {};

  async function notify(event) {
    if (!notifier || typeof notifier.send !== "function") return;
    try {
      await notifier.send(event);
    } catch (error) {
      // Best-effort: the run is already finalized, a dead webhook must never
      // turn it into a failure or rewrite its stats.
      logger("warn", "runner.notify_failed", {
        runId: event.runId,
        subscription: event.subscriptionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  function applyFailureSideEffects(sub, error) {
    try {
      if (error instanceof ShareInvalid) {
        // Parking disables the row, so the armed next_run_at has to go with it:
        // otherwise the schedule reads as live for a subscription nothing runs.
        subs.update(db, sub.id, {
          status: "invalid", enabled: 0, status_reason: error.message, next_run_at: null,
        });
      } else if (error instanceof AuthExpired) {
        accounts.setStatus(db, sub.source_account_id, "auth_error");
        for (const row of db.prepare("SELECT id FROM subscriptions WHERE source_account_id=?")
          .all(sub.source_account_id)) {
          subs.update(db, row.id, {
            status: "auth_error", enabled: 0, status_reason: error.message, next_run_at: null,
          });
        }
      }
    } catch (sideEffectError) {
      logger("error", "runner.side_effect_failed", {
        subscription: sub.id,
        error: sideEffectError instanceof Error ? sideEffectError.message : String(sideEffectError),
      });
    }
  }

  async function execute({ sub, mode, sourceAccount, stats, runId }) {
    const source = registry.get(sub.source_provider);
    if (!source || !registry.can(sub.source_provider, "share.probe")) {
      throw new CapabilityUnsupported(`share.probe: ${sub.source_provider}`);
    }
    if (!registry.can(sub.source_provider, "share.transfer")) {
      throw new CapabilityUnsupported(`share.transfer: ${sub.source_provider}`);
    }
    if (mode === RELAY) {
      if (!sub.source_save_dir) throw new CapabilityUnsupported("source_save_dir");
      if (!registry.can(sub.source_provider, "own.download")) {
        throw new CapabilityUnsupported(`own.download: ${sub.source_provider}`);
      }
      if (!registry.can(sub.target_provider, "own.upload") || !registry.can(sub.target_provider, "own.mkdir")) {
        throw new CapabilityUnsupported(`own.upload/own.mkdir: ${sub.target_provider}`);
      }
    }

    const credential = decryptCredential(sourceAccount.credential_enc);
    const pwd = sub.pwd_enc ? decryptCredential(sub.pwd_enc) : null;
    const snapshot = await source.call("POST", "/v1/share/probe", {
      credential, share_url: sub.share_url, pwd,
    });
    const probed = Array.isArray(snapshot?.items) ? snapshot.items : [];
    stats.discovered = probed.length;

    // Dedupe by remote_key: a repeated key in one snapshot must be transferred
    // and processed once.
    const known = items.knownKeys(db, sub.id, nowMs());
    // A relay item keeps save_status='pending' until the upload finishes, so it
    // is not "known" to the repository yet; re-transferring it would duplicate
    // the source copy and reset the queued job. The relay job is the source of
    // truth: only jobs the worker still owns make a key in-flight.
    for (const key of items.activeRemoteKeys(db, sub.id)) known.add(key);
    const fresh = new Map();
    // Content-level dedupe: a share that carries the same file twice (flat tree +
    // "合集" bundle) would otherwise be transferred twice and eat double space.
    const seenMd5 = sub.dedupe_by_md5 ? items.savedMd5s(db, sub.id) : null;
    // Duplicates inside one snapshot matter too: the first copy is not saved yet
    // when the second is examined, so the batch needs its own md5 set.
    const batchMd5 = new Set();
    let dedupedByMd5 = 0;
    // 跨订阅的「盘里已有」索引：内容可能早被别的订阅（或本订阅上一轮改名后的目录）存过，
    // 只看本订阅目标目录会反复重存。命中就记 skipped 并写清在哪，便于核对。
    // 连本订阅自己的历史记录也算进来：分享方重新列目录后 fs_id 全变，remote_key
    // 判重会失效，而「这条内容我已经存过」依然成立（目标目录换了也一样）。
    const elsewhere = items.savedContentIndex(db, { targetAccountId: sub.target_account_id });
    let dedupedElsewhere = 0;
    // One shape for every upsert in this loop. The provider's own timestamp has
    // to reach the row, or the detail page can only show when *we* first saw a
    // file — an entire back catalogue then looks like it arrived in one minute.
    const itemFields = (key, item) => ({
      remoteKey: key, path: item.path, name: item.name,
      size: item.size, md5: item.md5, isDir: Boolean(item.is_dir),
      mtime: item.mtime,
    });
    // 每条被这次运行处理过的文件都留一行结果。运行页据此回答「存了什么、
    // 存到哪、为什么失败」，而不是靠 first_seen_at 猜（重跑旧行时它会骗人）。
    const recordOutcome = (itemId, item, outcome, extra = {}) => runItems.record(db, runId, {
      itemId,
      remoteKey: item?.remote_key != null ? String(item.remote_key) : null,
      name: item?.name ?? "",
      size: item?.size,
      sourcePath: item?.path ?? null,
      outcome,
      ...extra,
    });
    for (const item of probed) {
      // A missing key cannot identify the file; upserting it would create a
      // single "null" row that shadows every future keyless probe entry.
      if (item.remote_key == null) {
        logger("warn", "runner.item_without_key", { subscription: sub.id, path: item.path });
        continue;
      }
      const key = String(item.remote_key);
      if (!key || known.has(key) || fresh.has(key)) continue;
      const md5 = item.md5 ? String(item.md5).toLowerCase() : "";
      if (seenMd5 && md5 && (seenMd5.has(md5) || batchMd5.has(md5))) {
        dedupedByMd5 += 1;
        const { id: dupId } = items.upsert(db, sub.id, itemFields(key, item));
        items.updateSave(db, dupId, { status: "skipped", error: "内容已存在（md5 去重）" });
        recordOutcome(dupId, item, "skipped", { error: "内容已存在（md5 去重）" });
        continue;
      }
      const hitPath = (md5 && elsewhere.byMd5.get(md5))
        || elsewhere.byNameSize.get(`${item.name} ${Number(item.size) || 0}`);
      if (hitPath) {
        dedupedElsewhere += 1;
        const { id: dupId } = items.upsert(db, sub.id, itemFields(key, item));
        items.updateSave(db, dupId, {
          status: "skipped",
          error: `网盘里已有同内容（${hitPath}）`,
        });
        recordOutcome(dupId, item, "skipped", { error: `网盘里已有同内容（${hitPath}）` });
        continue;
      }
      if (md5 && seenMd5) batchMd5.add(md5);
      fresh.set(key, item);
    }
    stats.newItems = fresh.size;
    if (dedupedByMd5) stats.deduped = dedupedByMd5;
    if (dedupedElsewhere) stats.alreadyStored = dedupedElsewhere;

    // 订阅级 include/exclude：对「分享内相对路径」判定，转存与下载各用各自的开关。
    const filter = compileFilters(sub.filters_json);
    if (filter.active && filter.applyTo.transfer) {
      let filteredOut = 0;
      for (const [key, item] of [...fresh]) {
        if (filter.allows(item.path, "transfer")) continue;
        filteredOut += 1;
        const { id: skipId } = items.upsert(db, sub.id, itemFields(key, item));
        items.updateSave(db, skipId, { status: "skipped", error: "被订阅规则排除（include/exclude）" });
        recordOutcome(skipId, item, "skipped", { error: "被订阅规则排除（include/exclude）" });
        fresh.delete(key);
      }
      if (filteredOut) stats.filteredOut = filteredOut;
      stats.newItems = fresh.size;
    }

    const rowIds = new Map();
    for (const [key, item] of fresh) {
      const row = items.upsert(db, sub.id, itemFields(key, item));
      rowIds.set(key, row.id);
    }
    if (!fresh.size) return;

    // Placement, part one: say where each new file would go. This runs in every
    // mode except 'off' and changes nothing about the destination — it writes the
    // suggestion columns only. The index is the union of what we already know:
    // files we saved on this target account, plus everything a search has ever
    // surfaced there.
    const placementMode = String(sub.placement_mode ?? "suggest");
    if (placementMode !== "off") {
      // The suggestion itself lives in one place (placement-service) so the run and
      // the detail page can never disagree about the order or the algorithm.
      suggestPlacement(db, sub, [...fresh].map(([key, item]) => ({ id: rowIds.get(key), name: item.name })));
      stats.suggested = fresh.size;
    }

    // A failed/canceled job leaves the item at relay_status='queued' with no
    // worker to pick it up, so the item would stall forever. The transferred
    // source copy is still there (cleanup only runs after a successful upload),
    // so the recovery is a requeue, not a second transfer.
    const batch = [];
    for (const key of fresh.keys()) {
      const itemId = rowIds.get(key);
      const job = relays.byItem(db, itemId);
      if (!job) {
        batch.push(key);
        continue;
      }
      if (job.state === "canceled") {
        // Belt-and-braces: even if a cancel path failed to mark the item, a
        // canceled job is intentional and must never be transferred again.
        // Marking it skipped also makes the key "known" for later runs.
        items.updateSave(db, itemId, { status: "skipped", error: "relay canceled" });
        items.updateRelay(db, itemId, "canceled");
        recordOutcome(itemId, fresh.get(key), "skipped", { error: "relay canceled" });
        stats.skipped += 1;
        continue;
      }
      if (RETRYABLE_RELAY_STATES.has(job.state)) {
        relays.requeue(db, job.id, {
          sourcePath: job.source_path, targetPath: job.target_path, stagingPath: job.staging_path,
        });
        items.updateRelay(db, itemId, "queued", job.source_path);
        stats.relayed += 1;
      }
      // Anything else is still owned by the worker (`uploaded` included: the
      // file already reached the target, only the item save is pending).
    }

    // Relay transfers into the source account's staging dir and is moved on by
    // the relay worker; native transfers straight into the target dir.
    const transferDir = mode === RELAY ? sub.source_save_dir : sub.target_dir;
    let result = null;
    if (batch.length) {
      if (mode === RELAY) {
        // The Quark adapter resolves target_dir up front and answers NOT_FOUND
        // when it is missing (Baidu mkdirs during transfer); the parent chain
        // must exist before any relay transfer.
        if (!registry.can(sub.source_provider, "own.mkdir")) {
          throw new CapabilityUnsupported(`own.mkdir: ${sub.source_provider}`);
        }
        await source.call("POST", "/v1/own/mkdir", { credential, path: sub.source_save_dir });
      }
      const transferBody = {
        credential,
        share_url: sub.share_url,
        pwd,
        filters: parseJsonObject(sub.filters_json, "filters_json"),
        rename: parseJsonObject(sub.rename_json, "rename_json"),
      };

      // Placement, part two: in 'apply' mode a file goes where a person or agent
      // accepted, but only for native transfers -- a relay's destination is
      // chosen by the relay worker from the subscription's target_dir, so moving
      // that decision belongs there, not here.
      const groups = new Map();
      const accepted = mode === NATIVE && placementMode === "apply"
        ? items.saveTargetsFor(db, batch.map((key) => rowIds.get(key)))
        : new Map();
      for (const key of batch) {
        const itemId = rowIds.get(key);
        const chosen = accepted.get(itemId) ?? null;
        const dir = chosen || transferDir;
        groups.set(dir, [...(groups.get(dir) ?? []), key]);
      }
      // A run that scatters into twenty folders is a run whose suggestions were
      // not worth following; keep the tail on the subscription's own folder.
      if (groups.size > MAX_PLACEMENT_DIRS) {
        const keep = [...groups.entries()]
          .sort((a, b) => b[1].length - a[1].length)
          .slice(0, MAX_PLACEMENT_DIRS);
        const dropped = [...groups.entries()].filter(([dir]) => !keep.some(([kept]) => kept === dir));
        groups.clear();
        for (const [dir, keys] of keep) groups.set(dir, keys);
        for (const [, keys] of dropped) {
          groups.set(transferDir, [...(groups.get(transferDir) ?? []), ...keys]);
          for (const key of keys) {
            stats.placementFellBack = (stats.placementFellBack ?? 0) + 1;
            items.appendPlacementNote(db, rowIds.get(key), "too_many_targets");
          }
        }
      }

      const results = [];
      for (const [dir, keys] of groups) {
        const sameDrive = sub.source_provider === sub.target_provider
          && Number(sub.source_account_id) === Number(sub.target_account_id);
        if (dir !== transferDir && sameDrive && registry.can(sub.source_provider, "own.mkdir")) {
          // The accepted directory may not exist yet: mkdir is idempotent in the
          // adapter (it lists the parent first). Only the same drive can be
          // prepared through the source adapter — a cross-account native transfer
          // cannot exist, so this guard is what keeps the call honest.
          await source.call("POST", "/v1/own/mkdir", { credential, path: dir });
        }
        results.push(await source.call("POST", "/v1/share/transfer", {
          ...transferBody, remote_keys: keys, target_dir: dir,
        }));
      }
      result = {
        saved: results.flatMap((one) => (Array.isArray(one?.saved) ? one.saved : [])),
        skipped: results.flatMap((one) => (Array.isArray(one?.skipped) ? one.skipped : [])),
      };
    }

    const savedByKey = new Map();
    for (const entry of Array.isArray(result?.saved) ? result.saved : []) {
      savedByKey.set(String(entry.remote_key), entry);
    }
    const skippedByKey = new Map();
    for (const entry of Array.isArray(result?.skipped) ? result.skipped : []) {
      skippedByKey.set(String(entry.remote_key), entry);
    }

    for (const key of batch) {
      const itemId = rowIds.get(key);
      const saved = savedByKey.get(key);
      if (saved) {
        if (mode === NATIVE) {
          items.updateSave(db, itemId, { status: "saved", savedPath: saved.path });
          let downloadId = null;
          if (sub.download_enabled && filter.allows(saved.path, "download")) {
            downloadId = downloads.create(db, {
              itemId,
              provider: sub.target_provider,
              accountId: sub.target_account_id,
              remotePath: saved.path,
              localPath: null,
            });
          }
          recordOutcome(itemId, fresh.get(key), "saved", { savedPath: saved.path, downloadId });
          stats.saved += 1;
        } else {
          const targetPath = relayTargetPath(sub, saved.path);
          if (!targetPath) {
            const error = `relay 中转路径越界: ${saved.path} 不在 ${sub.source_save_dir} 下`;
            items.updateSave(db, itemId, { status: "failed", error });
            recordOutcome(itemId, fresh.get(key), "failed", { savedPath: saved.path, error });
            stats.failed += 1;
            continue;
          }
          const relayId = relays.create(db, {
            itemId,
            subscriptionId: sub.id,
            sourceProvider: sub.source_provider,
            sourceAccountId: sub.source_account_id,
            targetProvider: sub.target_provider,
            targetAccountId: sub.target_account_id,
            sourcePath: saved.path,
            targetPath,
            stagingPath: relayStagingPath(itemId, saved.path),
          });
          items.updateRelay(db, itemId, "queued", saved.path);
          recordOutcome(itemId, fresh.get(key), "relayed", {
            savedPath: saved.path, targetPath, relayId,
          });
          stats.relayed += 1;
        }
        continue;
      }

      const skipped = skippedByKey.get(key);
      if (skipped) {
        // Filtered/unavailable keys are a normal outcome, not a failure.
        const error = skipped.reason ? String(skipped.reason) : "skipped";
        items.updateSave(db, itemId, { status: "skipped", error });
        recordOutcome(itemId, fresh.get(key), "skipped", { error });
        stats.skipped += 1;
        continue;
      }

      const error = `transfer 未返回该文件: ${key}`;
      items.updateSave(db, itemId, { status: "failed", error });
      recordOutcome(itemId, fresh.get(key), "failed", { error });
      stats.failed += 1;
    }
  }

  return {
    async run(subscriptionId, trigger) {
      const sub = subs.get(db, subscriptionId);
      if (!sub || !sub.enabled) {
        return { runId: 0, discovered: 0, newItems: 0, saved: 0, relayed: 0, skipped: 0, failed: 0 };
      }

      const runId = runs.create(db, subscriptionId, trigger);
      const stats = { discovered: 0, newItems: 0, saved: 0, relayed: 0, skipped: 0, failed: 0 };
      const mode = resolveMode(sub);
      let failure = null;
      try {
        const sourceAccount = accounts.get(db, sub.source_account_id);
        if (!sourceAccount) {
          throw new HubError("ACCOUNT_MISSING", `订阅 ${sub.id} 的源账号 #${sub.source_account_id} 不存在`);
        }
        if (sourceAccount.status === "disabled") {
          throw new HubError("ACCOUNT_DISABLED", `订阅 ${sub.id} 的账号 #${sourceAccount.id} 已停用`);
        }
        const targetAccount = accounts.get(db, sub.target_account_id);
        if (!targetAccount) {
          throw new HubError("ACCOUNT_MISSING", `订阅 ${sub.id} 的目标账号 #${sub.target_account_id} 不存在`);
        }
        if (targetAccount.status === "disabled") {
          throw new HubError("ACCOUNT_DISABLED", `订阅 ${sub.id} 的账号 #${targetAccount.id} 已停用`);
        }
        await execute({ sub, mode, sourceAccount, stats, runId });
      } catch (error) {
        failure = error instanceof Error ? error : new Error(String(error));
      }

      // The run is finalized exactly once, before any notification or
      // subscription/account status write.
      const status = failure
        ? (failure instanceof RateLimited ? "partial" : "failed")
        : (stats.failed > 0 ? "partial" : "ok");
      runs.finish(db, runId, status, stats, failure ? failure.message : null);

      if (failure) applyFailureSideEffects(sub, failure);

      // A no-op run has nothing to report; otherwise send one summary.
      if (failure || stats.newItems > 0) {
        const base = { subscriptionId: sub.id, runId, mode, stats };
        await notify(failure
          ? { kind: "run_failed", ...base, error: failure.message }
          : { kind: "run_summary", ...base });
      }

      // 批次唤醒：要不要叫醒谁由累加器自己判。唤醒只是旁听，一次坏的唤醒
      // 配置不能把一次成功的 run 变成失败。
      try {
        batchWake?.note?.({ subscriptionId: sub.id, runId, stats });
      } catch (error) {
        logger("warn", "runner.wake_note_failed", {
          subscription: sub.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }

      const summary = { runId, ...stats };
      if (failure) {
        summary.error = failure.message;
        // 调用方（调度器）要看的是「为什么失败」，不是失败文案；网络层失败要单独重试。
        if (failure.code) summary.errorCode = failure.code;
      }
      return summary;
    },
  };
}
