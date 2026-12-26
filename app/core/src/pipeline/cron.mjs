import { partsShanghai } from "../util/time.mjs";

function parseField(text, min, max, { sunday7 = false } = {}) {
  const values = new Set();
  for (const part of text.split(",")) {
    const [rangePart, stepText] = part.split("/");
    const step = stepText ? Number(stepText) : 1;
    if (!Number.isInteger(step) || step < 1) throw new Error(`cron step: ${text}`);
    let start; let end;
    if (rangePart === "*") { start = min; end = max; }
    else if (rangePart.includes("-")) {
      const [a, b] = rangePart.split("-").map(Number);
      start = a; end = b;
    } else if (stepText) {
      // `5/15` means "5 to max, step 15", not the single value 5.
      start = Number(rangePart); end = max;
    } else { start = Number(rangePart); end = start; }
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < min || end > max || start > end) {
      throw new Error(`cron field: ${text}`);
    }
    for (let v = start; v <= end; v += step) values.add(v);
  }
  if (sunday7 && values.has(7)) { values.delete(7); values.add(0); }
  return values;
}

export function parseCron(expr) {
  const parts = String(expr).trim().split(/\s+/);
  if (parts.length !== 5) throw new Error(`cron must have 5 fields: ${expr}`);
  return {
    minute: parseField(parts[0], 0, 59),
    hour: parseField(parts[1], 0, 23),
    dom: parseField(parts[2], 1, 31),
    month: parseField(parts[3], 1, 12),
    dow: parseField(parts[4], 0, 7, { sunday7: true }),
    // Classic cron semantics need to know which day fields were written as
    // "*" before expansion, so a wildcard does not make the other field's
    // restriction irrelevant.
    domWildcard: parts[2] === "*",
    dowWildcard: parts[4] === "*",
  };
}

function dayMatches(cron, p) {
  const domOk = cron.dom.has(p.day);
  const dowOk = cron.dow.has(p.weekday);
  if (cron.domWildcard && cron.dowWildcard) return true;
  if (cron.domWildcard) return dowOk;
  if (cron.dowWildcard) return domOk;
  return domOk || dowOk;
}

// Asia/Shanghai has no DST and no historical offset changes since 1991, so a
// minute-aligned timestamp can be moved to the next local day/hour boundary by
// plain arithmetic on the current wall-clock parts. This is what lets the
// search below skip instead of walking every minute.
function startOfNextDay(t, p) {
  return t + (24 * 60 - (p.hour * 60 + p.minute)) * 60_000;
}

function startOfNextHour(t, p) {
  return t + (60 - p.minute) * 60_000;
}

export function nextRunMs(expr, fromMs) {
  const cron = parseCron(expr);
  let t = fromMs + 60_000;
  t = t - (t % 60_000);
  const limit = t + 366 * 24 * 60 * 60_000;
  while (t < limit) {
    const p = partsShanghai(t);
    if (!cron.month.has(p.month) || !dayMatches(cron, p)) {
      t = startOfNextDay(t, p);
    } else if (!cron.hour.has(p.hour)) {
      t = startOfNextHour(t, p);
    } else if (!cron.minute.has(p.minute)) {
      t += 60_000;
    } else {
      return t;
    }
  }
  throw new Error(`cron has no next run: ${expr}`);
}
