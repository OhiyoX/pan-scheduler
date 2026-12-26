// 唤醒作用域的共享校验：任务与 waker 都用同一套规则，
// 否则同一份配置写在任务上能存、写在 waker 上被拒（或者反过来放宽了「全部」）。
import { HubError } from "../../util/errors.mjs";

const invalid = (message) => new HubError("VALIDATION_ERROR", message, 422);

// 空列表不等于「全部」：不限定订阅就不要传 subscriptionIds。
export function checkedSubscriptions(ids) {
  if (ids === null || ids === undefined) return null;
  const list = (Array.isArray(ids) ? ids : [ids]).map(Number).filter(Number.isFinite);
  if (!list.length) {
    throw invalid("subscriptionIds 不能是空数组；不限定订阅就不要传 subscriptionIds（空数组不等于全部）。");
  }
  return JSON.stringify(list);
}

// 标签组是 DNF：外层 OR、内层 AND。显式空数组是配置错误，理由同上。
export function checkedTagGroups(groups) {
  if (groups === null || groups === undefined) return null;
  if (!Array.isArray(groups) || !groups.length) {
    throw invalid("tagGroups 不能是空数组；不按标签限定就不要传 tagGroups（空数组不等于全部）。");
  }
  const out = groups.map((group) => {
    const list = (Array.isArray(group) ? group : [group]).map((tag) => String(tag).trim()).filter(Boolean);
    // 空组会命中任何订阅 —— 那是「全部」，不该从标签这条路配出来。
    if (!list.length) throw invalid("tagGroups 里每一组至少要有 1 个标签；空组会命中所有订阅。");
    return [...new Set(list)];
  });
  return JSON.stringify(out);
}

export function parseJson(value) {
  if (typeof value !== "string" || !value) return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

export const nullableText = (value) => (
  value === null || value === undefined || value === "" ? null : String(value)
);
