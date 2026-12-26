// A five-field cron expression in plain Chinese, or null when the shape is not
// covered. Pure and dependency-free on purpose: the views import it on the
// server, the browser imports the same file from /assets, and any other project
// can copy it as-is -- so one sentence cannot drift into three.
//
// Covered: every N minutes, every N hours (with or without a minute), hourly at
// a minute, daily HH:MM, weekly (single day or a list), monthly on a day.
// Everything else (ranges, L, W, #, 6-field) returns null; callers keep the
// expression they already show instead of inventing a wrong sentence.
const DAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

// What people actually pick, in the order they pick it: crontab.guru's front
// page, translated. A caller may show these as buttons.
export const CRON_PRESETS = [
  ["每天 03:00", "0 3 * * *"],
  ["每小时", "0 * * * *"],
  ["每 30 分钟", "*/30 * * * *"],
  ["每周一 03:00", "0 3 * * 1"],
  ["每月 1 日 03:00", "0 3 1 * *"],
];

export function describeCron(expr) {
  const parts = String(expr ?? "").trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const [minute, hour, day, month, weekday] = parts;
  const isNum = (value) => /^\d+$/.test(value);
  const step = (value) => (/^\*\/(\d+)$/.exec(value)?.[1] ?? null);
  const pad = (value) => String(value).padStart(2, "0");
  const simple = day === "*" && month === "*" && weekday === "*";

  if (minute === "*" && hour === "*" && simple) return "每分钟";
  const minuteStep = step(minute);
  if (minuteStep && hour === "*" && simple) return `每 ${minuteStep} 分钟`;
  if (hour === "*" && simple && isNum(minute)) {
    return minute === "0" ? "每小时" : `每小时的第 ${minute} 分`;
  }
  const hourStep = step(hour);
  if (hourStep && simple && isNum(minute)) {
    return minute === "0" ? `每 ${hourStep} 小时` : `每 ${hourStep} 小时的第 ${minute} 分`;
  }
  if (!isNum(minute) || !isNum(hour) || month !== "*") return null;

  const time = `${pad(hour)}:${pad(minute)}`;
  if (simple) return `每天 ${time}`;
  // 7 is Sunday in cron (parseCron folds it onto 0); print it as 周日, and treat
  // a number outside 0–7 as an unknown shape instead of inventing a weekday.
  const dayIndex = (value) => (Number(value) === 7 ? 0 : Number(value));
  if (day === "*" && isNum(weekday) && Number(weekday) <= 7) {
    return `每${DAYS[dayIndex(weekday)]} ${time}`;
  }
  if (day === "*" && /^[0-7](,[0-7])+$/.test(weekday)) {
    return `每 ${weekday.split(",").map((value) => DAYS[dayIndex(value)] ?? value).join("、")} ${time}`;
  }
  if (isNum(day) && weekday === "*") return `每月 ${day} 日 ${time}`;
  return null;
}
