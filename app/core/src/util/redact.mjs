// Secret masking for logs and error payloads.
//
// `redact(value)` never stringifies structured input: objects/arrays are cloned
// with sensitive keys replaced, while strings are scrubbed with the patterns
// below (JSON-shaped members, `KEY=value` / `key: value` pairs, bearer tokens).
// Circular references and pathological nesting are cut off instead of throwing.

export const REDACTED = "[REDACTED]";
export const CIRCULAR = "[Circular]";
export const DEPTH_LIMIT = "[DepthLimit]";

const MAX_DEPTH = 8;

// Key names considered secret. Matching is case-insensitive and
// separator-insensitive by normalising the key first, so `PAN_ADAPTER_TOKEN`,
// `adapterToken` and `adapter_token` all match `adaptertoken`.
const KEY_SOURCE =
  "bduss|stoken|scrc|bdclnd|cookies?|token|authorization|password|secret|adaptertoken|mcptoken|session";

const SENSITIVE_KEY = new RegExp(KEY_SOURCE, "i");

// Same list for raw text, where separators inside a name must be allowed.
const TEXT_KEY_SOURCE =
  "bduss|stoken|scrc|bdclnd|cookies?|token|authorization|password|secret|adapter[_\\-]?token|mcp[_\\-]?token|session";
// Longest key may carry a prefix/suffix such as access_token or client_secret.
const TEXT_KEY_NAME = `[A-Za-z0-9_.-]*?(?:${TEXT_KEY_SOURCE})[A-Za-z0-9_.-]*`;

const STRING_RULES = [
  // {"BDUSS":"abc"} / {"token":"bp_x"} — double-quoted JSON members.
  {
    pattern: new RegExp(`("${TEXT_KEY_NAME}"\\s*:\\s*)"(?:[^"\\\\]|\\\\.)*"`, "gi"),
    replace: (_match, head) => `${head}"${REDACTED}"`,
  },
  // {'BDUSS': 'abc'} — single-quoted mappings (Python dict reprs).
  {
    pattern: new RegExp(`('${TEXT_KEY_NAME}'\\s*:\\s*)'(?:[^'\\\\]|\\\\.)*'`, "gi"),
    replace: (_match, head) => `${head}'${REDACTED}'`,
  },
  // {"password": 12345} — non-string JSON scalars (objects/arrays left alone).
  {
    pattern: new RegExp(`("${TEXT_KEY_NAME}"\\s*:\\s*)(?!["'{[])[^,{}\\[\\]\\s]+`, "gi"),
    replace: (_match, head) => `${head}"${REDACTED}"`,
  },
  // cookie=BDUSS=abc; STOKEN=def
  {
    pattern: new RegExp(`((?:${TEXT_KEY_NAME}))\\s*=\\s*[^;\\s,}]+`, "gi"),
    replace: (_match, key) => `${key}=${REDACTED}`,
  },
  // key: value, including the "Authorization: Bearer <token>" form.
  {
    pattern: new RegExp(`((?:${TEXT_KEY_NAME}))\\s*:\\s*(?:bearer\\s+)?[^\\s,}&}]+`, "gi"),
    replace: (_match, key) => `${key}: ${REDACTED}`,
  },
  // Bare Bearer tokens that appear without a key.
  {
    pattern: /\b(bearer)\s+[^\s,;)"']+/gi,
    replace: (_match, key) => `${key} ${REDACTED}`,
  },
  // Raw Baidu session values that appear without their key.
  { pattern: /\b(?:bp|oa|or|oc|cs)_[A-Za-z0-9_-]{10,}\b/g, replace: () => REDACTED },
];

function redactString(text) {
  let out = text;
  for (const rule of STRING_RULES) out = out.replace(rule.pattern, rule.replace);
  return out;
}

function isSensitiveKey(key) {
  return SENSITIVE_KEY.test(String(key).replace(/[^A-Za-z0-9]/g, ""));
}

function redactValue(value, seen, depth) {
  if (value === null || value === undefined) return value;

  const type = typeof value;
  if (type === "string") return redactString(value);
  if (type === "bigint") {
    const asNumber = Number(value);
    return Number.isSafeInteger(asNumber) ? asNumber : value.toString();
  }
  if (type !== "object") return value;

  // Errors have no enumerable own properties; keep the useful parts.
  if (value instanceof Error) {
    return { name: value.name, message: redactString(String(value.message)) };
  }
  if (depth >= MAX_DEPTH) return DEPTH_LIMIT;
  if (seen.has(value)) return CIRCULAR;

  seen.add(value);
  let out;
  if (Array.isArray(value)) {
    out = value.map((item) => redactValue(item, seen, depth + 1));
  } else if (value instanceof Date) {
    out = new Date(value.getTime());
  } else {
    out = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = isSensitiveKey(key) ? REDACTED : redactValue(item, seen, depth + 1);
    }
  }
  // Drop the marker again so shared (non-circular) references are still cloned.
  seen.delete(value);
  return out;
}

export function redact(value) {
  return redactValue(value, new WeakSet(), 0);
}
