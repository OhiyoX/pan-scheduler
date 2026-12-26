// One definition of "a usable policy column" for repositories, the resource
// server and the admin editors. Per spec §8.2, NULL or [] both mean
// "unrestricted" for a tool policy; any other array is a whitelist. A window is
// NULL or a plain object. Non-array policies, arrays used as windows, strings,
// numbers and broken JSON are corrupt and must fail closed.

export function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function policyShapeValid(value) {
  return value === null || value === undefined || Array.isArray(value);
}

export function windowShapeValid(value) {
  return value === null || value === undefined || isPlainObject(value);
}

// Decode a raw JSON column. `value` is the parsed value when usable (or null),
// `corrupt` is true for broken JSON or valid JSON of the wrong shape.
export function decodeColumn(raw, kind) {
  if (raw === null || raw === undefined || raw === "") return { value: null, corrupt: false };
  let parsed = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { value: null, corrupt: true };
    }
  }
  const valid = kind === "window" ? windowShapeValid(parsed) : policyShapeValid(parsed);
  if (!valid) return { value: null, corrupt: true };
  return { value: parsed === undefined ? null : parsed, corrupt: false };
}

export function columnCorrupt(raw, kind) {
  return decodeColumn(raw, kind).corrupt;
}
