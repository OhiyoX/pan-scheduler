import { isAbsolute as nativeIsAbsolute, posix, resolve, sep, win32 } from "node:path";
import { HubError } from "./errors.mjs";

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
// Characters that cannot appear in a folder name on at least one supported
// filesystem (Windows is the strictest). Runs collapse into a single "_".
const UNSAFE_SEGMENT_CHARS = /[\u0000-\u001f\u007f/\\:*?"<>|]+/g;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const MAX_SEGMENT_LENGTH = 120;
export const FALLBACK_SEGMENT = "drive";

function invalidPath(message) {
  return new HubError("INVALID_PATH", message, 422);
}

function pathEscape(message) {
  return new HubError("PATH_ESCAPE", message, 422);
}

// Resolves a remote (POSIX) relative path under a local root. The caller is
// responsible for stripping a leading "/" from a drive path: an absolute path
// is rejected here on purpose, so a remote path can never be written wherever
// the remote drive says.
export function safeLocalPath(root, rel) {
  if (typeof root !== "string" || root === "") throw invalidPath(`根目录无效: ${String(root)}`);
  if (typeof rel !== "string" || rel === "") throw invalidPath("相对路径为空");
  if (CONTROL_CHARS.test(rel)) throw invalidPath(`路径包含控制字符: ${JSON.stringify(rel)}`);
  if (rel.includes("\\")) throw invalidPath(`路径包含反斜杠: ${rel}`);
  if (posix.isAbsolute(rel) || win32.isAbsolute(rel) || nativeIsAbsolute(rel)) {
    throw invalidPath(`不允许绝对路径: ${rel}`);
  }
  if (rel.split("/").includes("..")) throw pathEscape(`路径不允许包含 "..": ${rel}`);

  const normalized = posix.normalize(rel);
  if (!normalized || normalized === "." || normalized === ".." || normalized.startsWith("../")) {
    throw invalidPath(`相对路径为空: ${rel}`);
  }

  const rootPath = resolve(root);
  const full = resolve(rootPath, normalized);
  const prefix = rootPath.endsWith(sep) ? rootPath : `${rootPath}${sep}`;
  if (full !== rootPath && !full.startsWith(prefix)) {
    throw pathEscape(`路径越界: ${rel} 不在 ${String(root)} 下`);
  }
  return full;
}

// One directory name; anything unsafe collapses to "_". Leading/trailing dots
// and spaces are trimmed (Windows rejects them), an empty result falls back.
export function sanitizeSegment(name, fallback = FALLBACK_SEGMENT) {
  let out = String(name ?? "").replace(UNSAFE_SEGMENT_CHARS, "_");
  out = out.replace(/\s+/g, " ");
  out = out.replace(/_+/g, "_");
  out = out.replace(/^[.\s_]+|[.\s_]+$/g, "");
  if (!out || out === "." || out === "..") return fallback;
  if (WINDOWS_RESERVED.test(out)) out = `_${out}`;
  return out.slice(0, MAX_SEGMENT_LENGTH);
}

// A remote (own-drive) path typed by an operator or agent. It must be absolute,
// may not contain `..`, a backslash or control characters, and is returned
// normalised so a trailing slash or doubled separator resolves to one form.
export function safeRemotePath(value, { label = "路径" } = {}) {
  if (typeof value !== "string") throw invalidPath(`${label}无效。`);
  const raw = value.trim();
  if (!raw) throw invalidPath(`${label}不能为空。`);
  if (CONTROL_CHARS.test(raw)) throw invalidPath(`${label}包含控制字符。`);
  if (raw.includes("\\")) throw invalidPath(`${label}不能包含反斜杠。`);
  if (!raw.startsWith("/")) throw invalidPath(`${label}必须以 / 开头。`);
  if (raw.split("/").includes("..")) throw invalidPath(`${label}不能包含 ".."。`);

  const normalized = posix.normalize(raw);
  if (!normalized.startsWith("/") || normalized.split("/").includes("..")) {
    throw invalidPath(`${label}无效。`);
  }
  return normalized === "/" ? "/" : normalized.replace(/\/+$/, "");
}

// Strict containment for remote POSIX paths: `/a/b` is inside `/a`, `/a` is not
// inside `/a`, and neither `..` nor an absolute relative path counts.
export function isPosixInside(root, target) {
  if (typeof root !== "string" || typeof target !== "string" || !root || !target) return false;
  if (!posix.isAbsolute(root) || !posix.isAbsolute(target)) return false;
  const rel = posix.relative(root, target);
  if (!rel || rel === "..") return false;
  if (rel.startsWith("../") || posix.isAbsolute(rel)) return false;
  return true;
}
