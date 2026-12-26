import { redact } from "./redact.mjs";

const UNREPRESENTABLE = "[UNREPRESENTABLE]";

// `redact` clones structured input (and turns Errors into {name, message}), so
// the result is spreadable onto the log line. Non-object fields go under `data`.
function redactFields(fields) {
  const safe = redact(fields);
  if (safe !== null && typeof safe === "object" && !Array.isArray(safe)) return safe;
  return { data: safe };
}

export function log(level, event, fields = {}) {
  const line = {
    ts: new Date().toISOString(), level, event,
    ...redactFields(fields),
  };
  let text;
  try {
    text = JSON.stringify(line);
  } catch {
    // Defensive: never let an unrepresentable field (BigInt, exotic proxy)
    // break logging, and never fall back to the raw input.
    text = JSON.stringify({ ts: line.ts, level, event, fields: UNREPRESENTABLE });
  }
  process.stdout.write(`${text ?? "null"}\n`);
}
export const info = (event, fields) => log("info", event, fields);
export const warn = (event, fields) => log("warn", event, fields);
export const error = (event, fields) => log("error", event, fields);
