// Shared transfer-shape decisions for the runner and the two manual
// "transfer selected items" entries (web route and MCP tool). Keeping the mode
// and relay path math in one pure module stops the three callers drifting.
import { posix } from "node:path";

const NATIVE = "native";
const RELAY = "relay";

// `auto` and any unknown value resolve by topology, and so does an explicit
// `native`: saving a cross-provider/cross-account pair "natively" would land in
// the source drive, so it must degrade to relay instead of trusting the label.
export function resolveMode(sub) {
  const sameDrive = sub.source_provider === sub.target_provider
    && String(sub.source_account_id) === String(sub.target_account_id);
  if (sub.transfer_mode === RELAY) return RELAY;
  return sameDrive ? NATIVE : RELAY;
}

// The relay job copies `source_save_dir/<rel>` to `target_dir/<rel>`. Anything
// that is not strictly inside the source save dir (empty, `..`, absolute) would
// escape the intended layout, so the caller fails that item instead.
export function relayRelativePath(root, savedPath) {
  if (!root || typeof savedPath !== "string") return null;
  if (!posix.isAbsolute(root) || !posix.isAbsolute(savedPath)) return null;
  const rel = posix.relative(root, savedPath);
  if (!rel || rel === ".." || rel.startsWith("../") || posix.isAbsolute(rel)) return null;
  return rel;
}

export function relayTargetPath(sub, savedPath) {
  const rel = relayRelativePath(sub?.source_save_dir, savedPath);
  if (!rel) return null;
  return posix.join(sub.target_dir, rel);
}

export function relayStagingPath(itemId, savedPath) {
  return `/downloads/.relay/${itemId}/${posix.basename(String(savedPath ?? ""))}`;
}

// Decide where a manual transfer of one item goes. Native keeps the old
// share/transfer into `target_dir`; relay transfers into `source_save_dir` and
// returns the job layout (or a readable error for an escaped saved path).
export function planManualTransfer(sub, savedPath, itemId) {
  const mode = resolveMode(sub);
  if (mode === NATIVE) {
    return { mode, targetDirForSource: sub.target_dir };
  }
  if (!sub.source_save_dir) {
    return {
      mode,
      targetDirForSource: null,
      error: "中转订阅缺少暂存目录（source_save_dir）",
    };
  }
  const targetPath = relayTargetPath(sub, savedPath);
  if (!targetPath) {
    return {
      mode,
      targetDirForSource: sub.source_save_dir,
      error: `relay 中转路径越界: ${savedPath} 不在 ${sub.source_save_dir} 下`,
    };
  }
  return {
    mode,
    targetDirForSource: sub.source_save_dir,
    relay: {
      targetPath,
      stagingPath: relayStagingPath(itemId, savedPath),
    },
  };
}
