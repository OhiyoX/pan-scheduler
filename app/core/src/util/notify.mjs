import { redact } from "./redact.mjs";
import { warn } from "./log.mjs";

const TIMEOUT_MS = 5000;

// 事件通知：没有 webhook 时是空操作；发送前脱敏；任何失败都只记 warn。
export function createNotifier({ webhookUrl, log = warn } = {}) {
  const url = typeof webhookUrl === "string" ? webhookUrl.trim() : "";
  if (!url) return { send: async () => {} };

  return {
    async send(event) {
      try {
        const payload = redact(event ?? {});
        const res = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (!res.ok) log("notify.failed", { status: res.status });
      } catch (error) {
        log("notify.failed", { error });
      }
    },
  };
}
