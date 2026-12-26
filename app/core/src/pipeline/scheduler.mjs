import * as subs from "../db/repositories/subscriptions.mjs";
import { nextRunMs } from "./cron.mjs";

export function createScheduler({ db, runner, log, intervalMs = 15_000, leaseMs = 5 * 60_000 }) {
  let timer = null;
  let running = false;

  // 网络层失败的重试节奏（分钟）。连续第 5 次仍失败就交回 cron，避免一直打百度。
  // 状态必须活在工厂作用域里：放进 tick 里会每轮重建，「第几次」永远是 1。
  const NETWORK_RETRY_MINUTES = [5, 15, 30, 60];
  const networkAttempts = new Map();
  const networkBackoff = {
    // 返回本次连续网络失败的序号（0 = 不是网络失败，顺带清零）。
    next(id, summary) {
      if (summary && summary.errorCode === "NETWORK_ERROR") {
        const count = (networkAttempts.get(id) ?? 0) + 1;
        networkAttempts.set(id, count);
        return count;
      }
      networkAttempts.delete(id);
      return 0;
    },
  };

  async function tick() {
    if (running) return;
  const sub = subs.claimDue(db, Date.now(), leaseMs);
    if (!sub) return;
    running = true;
    let summary = null;
    try {
      try {
        summary = await runner.run(sub.id, "cron");
      } catch (error) {
        log("error", "scheduler.run_failed", { subscription: sub.id, error: error.message });
      }
      // Release the lease and stamp the attempt before any rescheduling work,
      // so a bad stored cron can never strand the row on a phantom lease.
      const now = Date.now();
      subs.update(db, sub.id, { lease_until: null, last_run_at: now });
      // The runner may have parked the row (invalid share, expired credential)
      // or cleared it while it ran. Reschedule from the fresh row and never
      // re-arm a row that is parked/disabled.
      const fresh = subs.get(db, sub.id);
      if (!fresh) return;
      if (!fresh.cron) {
        subs.update(db, sub.id, { next_run_at: null });
        return;
      }
      if (!fresh.enabled || fresh.status !== "active") return;
      // 网络层失败（DNS/连不上/超时）不该等于「今天就这样了」：一次 6 分钟的 DNS
      // 抖动会让整天的增量全部跳过。改成几分钟后重试，连续失败才退回 cron。
      const netAttempts = networkBackoff.next(Number(fresh.id), summary);
      if (netAttempts > 0) {
        const waitMinutes = NETWORK_RETRY_MINUTES[Math.min(netAttempts, NETWORK_RETRY_MINUTES.length) - 1];
        if (netAttempts <= NETWORK_RETRY_MINUTES.length) {
          log("warn", "scheduler.retry_after_network", {
            subscription: sub.id, attempt: netAttempts, waitMinutes,
          });
          subs.update(db, sub.id, { next_run_at: now + waitMinutes * 60_000 });
          return;
        }
        log("warn", "scheduler.network_retries_exhausted", { subscription: sub.id, attempt: netAttempts });
      }
      try {
        subs.update(db, sub.id, { next_run_at: nextRunMs(fresh.cron, now) });
      } catch (error) {
        // An unparseable/unsatisfiable cron is permanent until edited: park the
        // row dormant instead of retrying it every tick.
        log("error", "scheduler.bad_cron", { subscription: fresh.id, cron: fresh.cron, error: error.message });
        subs.update(db, sub.id, {
          status: "error",
          status_reason: `invalid cron: ${fresh.cron}`,
          next_run_at: null,
        });
      }
    } finally {
      running = false;
    }
  }

  return {
    tick,
    start() { timer = setInterval(tick, intervalMs); },
    stop() { if (timer) clearInterval(timer); timer = null; },
  };
}
