// MCP 调用授权：主体（token）× 工具 × 资源 × 时间窗。
//
// 语义与 mcp-admin-kit 的 guard 对齐（principal / exact capability / resource /
// optional time window），但**不引入依赖**：策略就存在 tokens 表上，审计写进现有
// 的 audit_log。这样今天就能上线，将来要并入 kit 后台时是数据迁移而非重写。
//
// tokens.capabilities_json：
//   null / []                         → 该 token 允许全部工具（向后兼容，存量 token 行为不变）
//   ["search_drive", "list_recycle"]  → 只允许这些工具
//   [{tool:"search_drive", args:{accountId:2}}] → 还要求参数匹配（资源级）
// tokens.window_json：
//   {tz:"Asia/Shanghai", days:[1,2,3,4,5], start:"09:00", end:"22:00",
//    from:"2026-11-01T00:00:00Z", until:"2026-12-01T00:00:00Z"}
//   days 用 1=周一 … 7=周日（与 ISO 一致）；from/until 是绝对生效区间，两者都可省。

import * as auditRepo from "../db/repositories/audit.mjs";
import { isPlainObject, policyShapeValid, windowShapeValid } from "../util/policy-shape.mjs";

export { policyShapeValid, windowShapeValid };

const MINUTE = 60_000;

function parseHhMm(value, fallback) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? ""));
  if (!match) return fallback;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) return fallback;
  return hours * 60 + minutes;
}

// 时区换算交给 Intl：手写夏令时会错，而 Node 自带完整的 IANA 数据库。
function localParts(now, timeZone) {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour12: false,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
  const parts = Object.fromEntries(formatter.formatToParts(now).map((part) => [part.type, part.value]));
  const weekdayIndex = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(parts.weekday);
  const hour = Number(parts.hour) % 24; // Intl 在午夜会给 "24"
  return { day: weekdayIndex + 1, minutes: hour * 60 + Number(parts.minute) };
}

export function windowAllows(window, now = new Date()) {
  if (window === null || window === undefined) return { allow: true, reason: null };
  if (!isPlainObject(window)) return { allow: false, reason: "时间窗格式无效" };
  const tz = window.tz || "Asia/Shanghai";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz }).format(now);
  } catch {
    return { allow: false, reason: "时间窗格式无效" };
  }
  if (window.from !== undefined && window.from !== null && window.from !== "") {
    if (!Number.isFinite(Date.parse(String(window.from)))) return { allow: false, reason: "时间窗格式无效" };
    if (now < new Date(window.from)) {
      return { allow: false, reason: `授权尚未生效（${window.from} 起）` };
    }
  }
  if (window.until !== undefined && window.until !== null && window.until !== "") {
    if (!Number.isFinite(Date.parse(String(window.until)))) return { allow: false, reason: "时间窗格式无效" };
    if (now > new Date(window.until)) {
      return { allow: false, reason: `授权已过期（${window.until} 止）` };
    }
  }
  let days = null;
  if (window.days !== undefined && window.days !== null) {
    if (!Array.isArray(window.days) || window.days.length === 0) {
      return { allow: false, reason: "时间窗格式无效" };
    }
    days = window.days.map(Number);
    if (!days.every((day) => Number.isInteger(day) && day >= 1 && day <= 7)) {
      return { allow: false, reason: "时间窗格式无效" };
    }
  }
  const hasStart = window.start !== undefined && window.start !== null && window.start !== "";
  const hasEnd = window.end !== undefined && window.end !== null && window.end !== "";
  if (hasStart !== hasEnd) return { allow: false, reason: "时间窗格式无效" };
  const start = hasStart ? parseHhMm(window.start, null) : null;
  const end = hasEnd ? parseHhMm(window.end, null) : null;
  if ((hasStart && start === null) || (hasEnd && end === null)) {
    return { allow: false, reason: "时间窗格式无效" };
  }
  if (!days && start === null && end === null) return { allow: true, reason: null };

  const local = localParts(now, tz);
  if (days && !days.includes(local.day)) {
    return { allow: false, reason: `今天不在授权日（${tz} 周 ${local.day}）` };
  }
  if (start !== null && end !== null) {
    // 跨午夜窗口（22:00–06:00）要按两段判断，否则会把整晚都拒掉。
    const insideWindow = start <= end
      ? local.minutes >= start && local.minutes < end
      : local.minutes >= start || local.minutes < end;
    if (!insideWindow) {
      return { allow: false, reason: `不在授权时段（${window.start}–${window.end} ${tz}）` };
    }
  }
  return { allow: true, reason: null };
}

function matchesResource(ruleArgs, callArgs) {
  if (!ruleArgs) return true;
  for (const [key, expected] of Object.entries(ruleArgs)) {
    const actual = callArgs?.[key];
    // 数组 = 任一命中（例如 provider: ["baidu","quark"]），比较按字符串，
    // 这样 2 与 "2" 视为同一个资源标识。
    const wanted = Array.isArray(expected) ? expected : [expected];
    if (!wanted.some((value) => String(actual ?? "") === String(value))) return false;
  }
  return true;
}

export function capabilityAllows(capabilities, tool, args) {
  if (capabilities === null || capabilities === undefined) {
    return { allow: true, reason: null }; // 未配置 = 全权（存量 token 不受影响）
  }
  if (!Array.isArray(capabilities)) {
    return { allow: false, reason: "工具策略格式无效" };
  }
  if (capabilities.length === 0) {
    return { allow: true, reason: null }; // spec §8.2：[] = 不限制（存量行为）
  }
  for (const entry of capabilities) {
    if (typeof entry === "string") {
      if (entry === tool) return { allow: true, reason: null };
      continue;
    }
    if (!entry || typeof entry !== "object") continue;
    if (entry.tool !== tool) continue;
    if (matchesResource(entry.args, args)) return { allow: true, reason: null };
  }
  return { allow: false, reason: `token 未被授权调用 ${tool}` };
}

/**
 * 一次调用的完整判定；拒绝时同时落一行审计（拒绝也必须有记录）。
 */
export function authorizeCall({ db, tokenRow, tool, args, now = new Date(), actor = null }) {
  const capabilities = parseJson(tokenRow?.capabilities_json);
  const window = parseJson(tokenRow?.window_json);

  const capability = capabilityAllows(capabilities, tool, args ?? {});
  const time = capability.allow ? windowAllows(window, now) : { allow: true, reason: null };
  const allow = capability.allow && time.allow;

  if (!allow) {
    auditRepo.write(db, {
      actor: actor ?? tokenRow?.label ?? "mcp",
      action: "mcp.deny",
      payload: { tool, reason: capability.reason ?? time.reason },
      result: "denied",
    });
  }
  return { allow, reason: capability.reason ?? time.reason };
}

// A corrupt column must deny, never widen. A string is not an array (policy)
// and not a plain object (window), so both shape checks reject it.
const INVALID_COLUMN = "__invalid_policy_column__";

function parseJson(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "object") return value;
  try {
    return JSON.parse(value);
  } catch {
    return INVALID_COLUMN;
  }
}

export const _internals = { parseHhMm, localParts, MINUTE };
