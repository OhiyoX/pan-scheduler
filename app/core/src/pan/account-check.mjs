import * as accountsRepo from "../db/repositories/accounts.mjs";
import * as auditRepo from "../db/repositories/audit.mjs";

// 账号检查一直是「点一下才查」：`POST /api/v1/accounts/:id/check` 是唯一入口，
// 所以 /accounts 上的「最近检查」会永远停在最后一次手点的时间，cookie 过期、
// 配额用光、账号被踢下线全部只有等你发现页面不对才知道。这里给它一个周期。
//
// 语义与路由里那份内联实现逐条对齐（这就是为什么它被抽出来：同一件事有两份
// 实现，迟早各长各的）：
//   成功            → setQuota(total, used) + status=ok
//   凭据失效        → auth_error
//   其它失败        → error
//   本地解密失败    → auth_error，且不请求适配器
//   适配器未注册    → 跳过，只 warn（adapter 暂时不在不等于账号坏了）
export const ACCOUNT_CHECK_INTERVAL_MS = 6 * 60 * 60_000;
const TICK_MS = 10 * 60_000;
const FIRST_RUN_DELAY_MS = 30_000;
// 串行检查之间留一点空隙：百度对连续的 check 不友好，而这里一分钟也晚不了。
const PACE_MS = 800;

const AUTH_FAILED = new Set(["AUTH_EXPIRED", "CREDENTIAL_INVALID"]);

function quotaOf(result) {
  const total = result?.quota_total ?? result?.quota?.total;
  const used = result?.quota_used ?? result?.quota?.used;
  return [
    Number.isFinite(Number(total)) ? Number(total) : null,
    Number.isFinite(Number(used)) ? Number(used) : null,
  ];
}

export function createAccountChecker({
  db, registry, decryptCredential, notifier = null, log,
  intervalMs = ACCOUNT_CHECK_INTERVAL_MS,
  tickMs = TICK_MS,
  firstRunDelayMs = FIRST_RUN_DELAY_MS,
  paceMs = PACE_MS,
  now = () => Date.now(),
  sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
}) {
  let timer = null;
  let firstRun = null;
  let running = false;

  async function notify(event) {
    if (!notifier || typeof notifier.send !== "function") return;
    try {
      await notifier.send(event);
    } catch (error) {
      log("warn", "account.check.notify_failed", { account: event.accountId, error: error?.message });
    }
  }

  function audit(account, result, method, outcome = "ok") {
    try {
      auditRepo.write(db, {
        actor: "scheduler",
        action: "account.check",
        payload: { accountId: account.id, provider: account.provider, method, ...result },
        result: outcome,
      });
    } catch (error) {
      log("warn", "account.check.audit_failed", { account: account.id, error: error.message });
    }
  }

  async function checkOne(id) {
    const account = accountsRepo.get(db, id);
    if (!account) return { accountId: id, status: "missing", error: "账号不存在" };

    // 「停用」是操作员的决定，不是可被检查结果覆盖的状态：定时检查若把 disabled
    // 改回 ok，就等于偷偷把账号重新启用了。
    if (account.status === "disabled") {
      return { accountId: id, status: "disabled", skipped: true };
    }

    const started = now();
    let credential;
    try {
      credential = decryptCredential(account.credential_enc);
    } catch {
      // 本机的密钥都解不开了，再问适配器也没有意义。
      accountsRepo.markChecked(db, id, "auth_error");
      audit(account, { error: "credential_decrypt_failed" }, "scheduler", "error");
      return { accountId: id, status: "auth_error", error: "凭据无法解密，请重新保存 Cookie" };
    }

    const client = registry?.get?.(account.provider);
    if (!client) {
      // 不改状态：适配器没起来是部署问题，不是账号问题。
      log("warn", "account.check.adapter_unavailable", { account: id, provider: account.provider });
      return { accountId: id, status: "skipped", error: "adapter 未注册" };
    }

    try {
      const result = await client.call("POST", "/v1/account/check", { credential });
      const [quotaTotal, quotaUsed] = quotaOf(result);
      accountsRepo.setQuota(db, id, quotaTotal, quotaUsed);
      accountsRepo.setStatus(db, id, "ok");
      const transitioned = account.status !== "ok";
      if (transitioned) audit(account, { from: account.status }, "scheduler");
      return {
        accountId: id,
        status: "ok",
        quotaTotal,
        quotaUsed,
        latencyMs: now() - started,
        transitioned,
      };
    } catch (error) {
      const authFailed = AUTH_FAILED.has(error?.code);
      const status = authFailed ? "auth_error" : "error";
      accountsRepo.markChecked(db, id, status);
      audit(account, { from: account.status, error: error?.message ?? "" }, "scheduler", "error");
      // 凭据失效只会让订阅「什么都没做」，页面不看就没人知道。状态变化才推送，
      // 否则一个坏 cookie 每 6 小时推一次。
      if (authFailed && account.status !== "auth_error") {
        await notify({
          kind: "account_auth_error",
          accountId: id,
          provider: account.provider,
          name: account.name,
          message: `账号「${account.name}」（${account.provider}）凭据失效，订阅会停止转存，请重新登录。`,
        });
      }
      return {
        accountId: id,
        status,
        latencyMs: now() - started,
        error: authFailed ? "凭据失效，请重新登录或更新 Cookie" : (error?.message ?? "检查失败"),
      };
    }
  }

  function dueAccounts(at = now()) {
    return accountsRepo.list(db).filter((row) => {
      if (row.status === "disabled") return false;
      const last = Number(row.last_checked_at);
      return !Number.isFinite(last) || last <= 0 || at - last >= intervalMs;
    });
  }

  async function checkDue() {
    if (running) return [];
    running = true;
    const results = [];
    try {
      const due = dueAccounts();
      for (const [index, account] of due.entries()) {
        if (index > 0) await sleep(paceMs);
        try {
          results.push(await checkOne(account.id));
        } catch (error) {
          log("error", "account.check.failed", { account: account.id, error: error?.message });
          results.push({ accountId: account.id, status: "error", error: error?.message });
        }
      }
      if (due.length) {
        log("info", "account.check.pass", {
          checked: results.length,
          failed: results.filter((row) => row.status === "error" || row.status === "auth_error").length,
        });
      }
    } finally {
      running = false;
    }
    return results;
  }

  return {
    checkOne,
    checkDue,
    dueAccounts,
    start() {
      if (timer) return;
      firstRun = setTimeout(() => { checkDue().catch(() => {}); }, firstRunDelayMs);
      firstRun.unref?.();
      timer = setInterval(() => { checkDue().catch(() => {}); }, tickMs);
      timer.unref?.();
    },
    stop() {
      if (firstRun) clearTimeout(firstRun);
      if (timer) clearInterval(timer);
      firstRun = null;
      timer = null;
    },
  };
}
