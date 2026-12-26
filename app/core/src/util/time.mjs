const SHANGHAI = "Asia/Shanghai";
export const nowMs = () => Date.now();
export function formatShanghai(ms) {
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: SHANGHAI, hour12: false,
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).format(new Date(ms));
}
export function partsShanghai(ms) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: SHANGHAI, hour12: false,
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
    weekday: "short",
  }).formatToParts(new Date(ms));
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return {
    year: Number(map.year), month: Number(map.month), day: Number(map.day),
    hour: Number(map.hour), minute: Number(map.minute), second: Number(map.second),
    weekday: { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }[map.weekday],
  };
}
