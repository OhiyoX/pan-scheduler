import { randomBytes } from "node:crypto";
import { mkdir, open, readdir, rm, stat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { HubError } from "./errors.mjs";

// Streamed multipart parsing for the upload route. The request is never
// buffered: the file part is written straight to a temp file, small text
// fields are capped, and the byte counter stops an oversized body before it
// fills the disk.

export const DEFAULT_FIELDS_LIMIT = 16 * 1024;
export const TEMP_PREFIX = "upload-";
const HEADER_LIMIT = 16 * 1024;
const BOUNDARY_LIMIT = 200;
const MAX_NAME_LENGTH = 180;
const CRLF = "\r\n";

function malformed(message) {
  return new HubError("MULTIPART_INVALID", message, 400);
}

export function multipartBoundary(header) {
  const raw = String(header ?? "").trim();
  if (!/^multipart\/form-data(?:;|$)/i.test(raw)) return null;
  const quoted = raw.match(/;\s*boundary="([^"]*)"/i);
  const plain = raw.match(/;\s*boundary=([^;\s]+)/i);
  return quoted?.[1] || plain?.[1] || null;
}

// Keeps the extension when a long name has to be shortened.
function capName(name, max) {
  if (name.length <= max) return name;
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return name.slice(0, max);
  const ext = name.slice(dot);
  if (ext.length >= max) return name.slice(0, max);
  return `${name.slice(0, max - ext.length)}${ext}`;
}

// One file name safe for a temp path and for the adapter's local path:
// separators are stripped, anything that is not a Unicode letter, digit, dot,
// dash or underscore collapses to "_" (so Chinese names survive), leading dots
// (hidden / ".." tricks) are removed, and the length is capped at 180 while
// keeping the extension.
export function sanitizeFilename(name) {
  const base = String(name ?? "").split(/[\\/]/).pop() ?? "";
  const out = base
    .replace(/[^\p{L}\p{N}._-]+/gu, "_")
    .replace(/^[.\s]+/, "");
  if (!out || out === "." || out === "..") return "upload.bin";
  return capName(out, MAX_NAME_LENGTH);
}

function dispositionParams(value) {
  const params = {};
  const re = /;\s*([a-zA-Z0-9_-]+)=(?:"([^"]*)"|([^;\s]*))/g;
  let match;
  while ((match = re.exec(String(value ?? "")))) {
    params[match[1].toLowerCase()] = match[2] ?? match[3] ?? "";
  }
  return params;
}

function headerMap(raw) {
  const map = {};
  for (const line of String(raw).split(CRLF)) {
    const index = line.indexOf(":");
    if (index <= 0) continue;
    map[line.slice(0, index).trim().toLowerCase()] = line.slice(index + 1).trim();
  }
  return map;
}

// Event-driven reader with backpressure: pause before an async write, resume
// after it. On an error the request is only paused (never destroyed) so the
// 413/400 response can still reach the client through the server's drain.
function readChunks(req, maxBytes, onChunk) {
  return new Promise((resolve, reject) => {
    let total = 0;
    let settled = false;
    // `end` is seen before `close` on a healthy request; the flag keeps the
    // trailing `close` from being mistaken for a dropped connection.
    let complete = false;
    // Chunk writes are chained so `end` (which some sources emit even while
    // paused) can never overtake the last write.
    let pending = Promise.resolve();

    const cleanup = () => {
      req.off?.("data", onData);
      req.off?.("end", onEnd);
      req.off?.("error", onError);
      req.off?.("aborted", onAborted);
      req.off?.("close", onClose);
    };
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn(value);
    };
    const fail = (error) => {
      if (settled) return;
      req.pause?.();
      finish(reject, error);
    };
    const aborted = () => new HubError("MULTIPART_ABORTED", "上传连接已中断，请重新上传。", 400);
    const onData = (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        fail(new HubError("PAYLOAD_TOO_LARGE", "上传文件超过大小限制。", 413));
        return;
      }
      req.pause?.();
      pending = pending.then(() => onChunk(chunk));
      pending.then(() => {
        if (!settled) req.resume?.();
      }, fail);
    };
    const onEnd = () => {
      if (settled) return;
      complete = true;
      pending.then(() => finish(resolve), fail);
    };
    const onError = (error) => finish(reject, error);
    // A dropped connection emits `aborted`, then `close` without `end`.
    // The rejection waits for the chunk writes already queued: rejecting first
    // let the caller's cleanup delete the temp directory before `onChunk` had
    // created it, leaving an orphan behind (and a mkdir race under load).
    const onAborted = () => pending.then(() => fail(aborted()), fail);
    const onClose = () => {
      if (complete || settled) return;
      pending.then(() => fail(aborted()), fail);
    };

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
    req.on("close", onClose);
  });
}

class MultipartParser {
  constructor({ boundary, uploadDir, fieldsLimit, fieldsTotalLimit }) {
    this.boundary = boundary;
    this.uploadDir = uploadDir;
    this.fieldsLimit = fieldsLimit;
    // Per-field and aggregate caps: without the aggregate one a text-only body
    // could buffer a chunk per field up to `maxBytes`.
    this.fieldsTotalLimit = fieldsTotalLimit ?? fieldsLimit;
    this.fieldsTotal = 0;
    this.buf = Buffer.alloc(0);
    this.state = "start";
    this.fields = new Map();
    this.file = null;
    this.handle = null;
    this.field = null;
  }

  async push(chunk) {
    if (!chunk?.length) return;
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    for (;;) {
      let progressed = false;
      if (this.state === "start") progressed = await this.startPart();
      else if (this.state === "headers") progressed = await this.readHeaders();
      else if (this.state === "body") progressed = await this.readBody();
      else if (this.state === "boundaryEnd") progressed = await this.readBoundaryEnd();
      else return;
      if (!progressed) return;
    }
  }

  async startPart() {
    const marker = Buffer.from(`--${this.boundary}`);
    const index = this.buf.indexOf(marker);
    if (index < 0) {
      if (this.buf.length > marker.length + 64) throw malformed("请求体缺少 multipart 起始边界。");
      return false;
    }
    this.buf = this.buf.subarray(index + marker.length);
    this.state = "boundaryEnd";
    return true;
  }

  async readBoundaryEnd() {
    if (this.buf.length < 2) return false;
    const pair = this.buf.subarray(0, 2).toString("latin1");
    if (pair === "--") {
      this.buf = this.buf.subarray(2);
      this.state = "done";
      return true;
    }
    if (pair === CRLF) {
      this.buf = this.buf.subarray(2);
      this.state = "headers";
      return true;
    }
    throw malformed("multipart 边界分隔符格式错误。");
  }

  async readHeaders() {
    const end = this.buf.indexOf(`${CRLF}${CRLF}`);
    if (end < 0) {
      if (this.buf.length > HEADER_LIMIT) throw malformed("multipart 分段头部过大。");
      return false;
    }
    if (end > HEADER_LIMIT) throw malformed("multipart 分段头部过大。");
    const raw = this.buf.subarray(0, end).toString("utf8");
    this.buf = this.buf.subarray(end + 4);

    const headers = headerMap(raw);
    const params = dispositionParams(headers["content-disposition"] ?? "");
    const name = params.name ?? "";
    if (!name) throw malformed("multipart 分段缺少字段名。");

    const filename = params.filename;
    if (filename !== undefined && filename !== "") {
      if (this.file) throw malformed("一次只能上传一个文件。");
      const safeName = sanitizeFilename(filename);
      // One directory per upload: the adapter must address the same relative
      // path under its /uploads mount, and concurrent same-name uploads must
      // not collide.
      const dir = join(
        this.uploadDir,
        `${TEMP_PREFIX}${Date.now()}-${randomBytes(6).toString("hex")}`,
      );
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const tempPath = join(dir, safeName);
      this.handle = await open(tempPath, "wx", 0o600);
      this.file = { name: safeName, tempPath, size: 0 };
      this.field = null;
    } else {
      this.field = { name, chunks: [], size: 0 };
    }
    this.state = "body";
    return true;
  }

  findDelimiter(delimiter) {
    let from = 0;
    for (;;) {
      const index = this.buf.indexOf(delimiter, from);
      if (index < 0) return null;
      const after = index + delimiter.length;
      if (this.buf.length < after + 2) return { index, complete: false };
      const first = this.buf[after];
      const second = this.buf[after + 1];
      const closing = first === 0x2d && second === 0x2d;
      const next = first === 0x0d && second === 0x0a;
      if (closing || next) return { index, complete: true };
      from = index + 1;
    }
  }

  async readBody() {
    const delimiter = Buffer.from(`${CRLF}--${this.boundary}`);
    const found = this.findDelimiter(delimiter);
    if (!found) {
      const keep = delimiter.length + 2;
      if (this.buf.length <= keep) return false;
      const data = this.buf.subarray(0, this.buf.length - keep);
      this.buf = this.buf.subarray(this.buf.length - keep);
      await this.write(data);
      return true;
    }
    if (found.index > 0) {
      await this.write(this.buf.subarray(0, found.index));
      this.buf = this.buf.subarray(found.index);
    }
    if (!found.complete) return found.index > 0;
    this.buf = this.buf.subarray(delimiter.length);
    await this.finishPart();
    this.state = "boundaryEnd";
    return true;
  }

  async write(data) {
    if (!data.length) return;
    if (this.file) {
      await this.handle.write(data);
      this.file.size += data.length;
      return;
    }
    if (this.field) {
      this.field.size += data.length;
      this.fieldsTotal += data.length;
      if (this.field.size > this.fieldsLimit || this.fieldsTotal > this.fieldsTotalLimit) {
        throw new HubError("FIELD_TOO_LARGE", "表单字段过大。", 413);
      }
      // Copy out of the shared buffer so the accumulated field stays small.
      this.field.chunks.push(Buffer.from(data));
    }
  }

  async finishPart() {
    if (this.file) {
      if (this.handle) {
        await this.handle.close();
        this.handle = null;
      }
      return;
    }
    if (this.field) {
      this.fields.set(this.field.name, Buffer.concat(this.field.chunks).toString("utf8"));
      this.field = null;
    }
  }

  async finish() {
    if (this.state !== "done") throw malformed("multipart 请求体不完整。");
    if (this.handle) {
      await this.handle.close();
      this.handle = null;
    }
    if (!this.file) throw new HubError("FILE_REQUIRED", "请选择要上传的文件。", 422);
    return {
      fields: Object.fromEntries(this.fields),
      file: { name: this.file.name, tempPath: this.file.tempPath, size: this.file.size },
    };
  }

  async cleanup() {
    if (this.handle) {
      try { await this.handle.close(); } catch { /* already closed */ }
      this.handle = null;
    }
    if (this.file?.tempPath) {
      try { await unlink(this.file.tempPath); } catch { /* already gone */ }
      // Remove the per-upload directory so aborted/failed uploads do not
      // leave empty folders behind.
      try { await rm(dirname(this.file.tempPath), { recursive: true, force: true }); } catch { /* gone */ }
    }
  }
}

export async function parseMultipart(req, options = {}) {
  const boundary = options.boundary ?? multipartBoundary(req?.headers?.["content-type"]);
  if (typeof boundary !== "string" || !boundary || boundary.length > BOUNDARY_LIMIT
    || /[\u0000-\u001f\u007f]/.test(boundary)) {
    throw malformed("缺少有效的 multipart 边界。");
  }
  if (!options.uploadDir) throw new HubError("CONFIG_ERROR", "uploadDir is required", 500);
  const maxBytes = Number.isFinite(options.maxBytes) && options.maxBytes > 0
    ? options.maxBytes
    : Number.POSITIVE_INFINITY;

  const parser = new MultipartParser({
    boundary,
    uploadDir: options.uploadDir,
    fieldsLimit: options.fieldsLimit ?? DEFAULT_FIELDS_LIMIT,
    fieldsTotalLimit: options.fieldsTotalLimit,
  });
  try {
    await readChunks(req, maxBytes, (chunk) => parser.push(chunk));
    return await parser.finish();
  } catch (error) {
    await parser.cleanup();
    throw error;
  }
}

// Startup hygiene: an upload whose page was never polled would otherwise leave
// its temp file behind forever. Best effort; a failure never blocks boot.
export async function sweepUploads(uploadDir, { maxAgeMs = 24 * 60 * 60 * 1000, now = Date.now() } = {}) {
  let names;
  try {
    names = await readdir(uploadDir);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    if (!name.startsWith(TEMP_PREFIX)) continue;
    try {
      const target = join(uploadDir, name);
      const info = await stat(target);
      if (!info.isFile() && !info.isDirectory()) continue;
      if (now - info.mtimeMs > maxAgeMs) {
        // Newer uploads live in a per-upload directory; older ones were files.
        if (info.isDirectory()) await rm(target, { recursive: true, force: true });
        else await unlink(target);
        removed += 1;
      }
    } catch {
      // A file removed by a concurrent request is fine.
    }
  }
  return removed;
}
