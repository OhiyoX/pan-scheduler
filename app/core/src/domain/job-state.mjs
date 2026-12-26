import { HubError } from "../util/errors.mjs";

// Operator actions have different terminal sets: a canceled row may be retried
// explicitly (the operator changed their mind), but it must never be
// re-cancelled, and an already-finished row may be neither retried nor
// cancelled. Automatic paths (the scheduler) never resurrect a canceled row.

const DOWNLOAD_RETRY_BLOCKED = new Set(["done", "uploaded"]);
const DOWNLOAD_CANCEL_BLOCKED = new Set(["done", "uploaded", "canceled"]);
const RELAY_RETRY_BLOCKED = new Set(["uploaded"]);
const RELAY_CANCEL_BLOCKED = new Set(["uploaded", "canceled"]);

function blocked(kind, row, states, action) {
  if (!states.has(row.state)) return;
  throw new HubError(
    "TERMINAL_STATE",
    `${kind}任务已结束（${row.state}），无法再${action}。`,
    409,
  );
}

export function assertDownloadRetryable(row) {
  blocked("下载", row, DOWNLOAD_RETRY_BLOCKED, "重试");
}

export function assertDownloadCancelable(row) {
  blocked("下载", row, DOWNLOAD_CANCEL_BLOCKED, "取消");
}

export function assertRelayRetryable(row) {
  blocked("中转", row, RELAY_RETRY_BLOCKED, "重试");
}

export function assertRelayCancelable(row) {
  blocked("中转", row, RELAY_CANCEL_BLOCKED, "取消");
}
