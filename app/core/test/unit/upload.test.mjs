import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { parseMultipart, sanitizeFilename, sweepUploads } from "../../src/util/upload.mjs";

const BOUNDARY = "test-boundary-7";

function multipart(parts, boundary = BOUNDARY) {
  const chunks = [];
  for (const part of parts) {
    chunks.push(Buffer.from(`--${boundary}\r\n`));
    if (part.filename !== undefined) {
      chunks.push(Buffer.from(
        `Content-Disposition: form-data; name="${part.name}"; filename="${part.filename}"\r\n`,
      ));
      chunks.push(Buffer.from("Content-Type: application/octet-stream\r\n\r\n"));
    } else {
      chunks.push(Buffer.from(`Content-Disposition: form-data; name="${part.name}"\r\n\r\n`));
    }
    chunks.push(Buffer.isBuffer(part.value) ? part.value : Buffer.from(String(part.value)));
    chunks.push(Buffer.from("\r\n"));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return Buffer.concat(chunks);
}

function requestFor(body, contentType = `multipart/form-data; boundary=${BOUNDARY}`) {
  const stream = Readable.from([body]);
  if (contentType !== null) stream.headers = { "content-type": contentType };
  return stream;
}

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), "upload-unit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function options(uploadDir, extra = {}) {
  return { boundary: BOUNDARY, maxBytes: 1024 * 1024, uploadDir, fieldsLimit: 16 * 1024, ...extra };
}

test("parses text fields and streams the file to a temp path", async (t) => {
  const uploadDir = workspace(t);
  const body = multipart([
    { name: "csrf", value: "token-1" },
    { name: "provider", value: "baidu" },
    { name: "file", filename: "a.mkv", value: Buffer.from("hello") },
  ]);

  const parsed = await parseMultipart(requestFor(body), options(uploadDir));
  assert.deepEqual(parsed.fields, { csrf: "token-1", provider: "baidu" });
  assert.equal(parsed.file.name, "a.mkv");
  assert.equal(parsed.file.size, 5);
  assert.equal(readFileSync(parsed.file.tempPath, "utf8"), "hello");
  assert.equal(readdirSync(uploadDir).length, 1);
  assert.match(readdirSync(uploadDir)[0], /^upload-/);
});

test("finds boundaries split across single-byte chunks", async (t) => {
  const uploadDir = workspace(t);
  const body = multipart([
    { name: "confirm", value: "true" },
    { name: "file", filename: "chunk.bin", value: Buffer.from("0123456789abcdef") },
  ]);
  const chunks = [];
  for (const byte of body) chunks.push(Buffer.from([byte]));

  const parsed = await parseMultipart(Readable.from(chunks), options(uploadDir));
  assert.equal(parsed.fields.confirm, "true");
  assert.equal(parsed.file.size, 16);
  assert.equal(readFileSync(parsed.file.tempPath, "utf8"), "0123456789abcdef");
});

test("rejects a request without a multipart boundary", async (t) => {
  const uploadDir = workspace(t);
  await assert.rejects(
    () => parseMultipart(requestFor(Buffer.from("x"), null), options(uploadDir)),
    (error) => error.code === "MULTIPART_INVALID" && error.status === 400,
  );
  await assert.rejects(
    () => parseMultipart(requestFor(Buffer.from("x"), "multipart/form-data"), options(uploadDir)),
    (error) => error.code === "MULTIPART_INVALID",
  );
  assert.equal(readdirSync(uploadDir).length, 0);
});

test("rejects more than one file part", async (t) => {
  const uploadDir = workspace(t);
  const body = multipart([
    { name: "file", filename: "a.bin", value: "a" },
    { name: "file", filename: "b.bin", value: "b" },
  ]);
  await assert.rejects(
    () => parseMultipart(requestFor(body), options(uploadDir)),
    (error) => error.code === "MULTIPART_INVALID",
  );
  assert.equal(readdirSync(uploadDir).length, 0, "the first temp file is cleaned up");
});

test("requires a file part", async (t) => {
  const uploadDir = workspace(t);
  const body = multipart([{ name: "csrf", value: "x" }]);
  await assert.rejects(
    () => parseMultipart(requestFor(body), options(uploadDir)),
    (error) => error.code === "FILE_REQUIRED" && error.status === 422,
  );
});

test("caps a text field at fieldsLimit", async (t) => {
  const uploadDir = workspace(t);
  const body = multipart([
    { name: "big", value: "0123456789" },
    { name: "file", filename: "a.bin", value: "a" },
  ]);
  await assert.rejects(
    () => parseMultipart(requestFor(body), options(uploadDir, { fieldsLimit: 8 })),
    (error) => error.code === "FIELD_TOO_LARGE",
  );
  assert.equal(readdirSync(uploadDir).length, 0);
});

test("caps aggregate field bytes, not just one field", async (t) => {
  const uploadDir = workspace(t);
  // Every field is under the per-field limit; only the sum is over budget.
  const body = multipart([
    { name: "a", value: "abc" },
    { name: "b", value: "def" },
    { name: "c", value: "ghi" },
    { name: "file", filename: "a.bin", value: "a" },
  ]);
  await assert.rejects(
    () => parseMultipart(requestFor(body), options(uploadDir, { fieldsLimit: 8, fieldsTotalLimit: 8 })),
    (error) => error.code === "FIELD_TOO_LARGE" && error.status === 413,
  );
  assert.equal(readdirSync(uploadDir).length, 0);
});

test("a dropped connection rejects and removes the temp file", async (t) => {
  const uploadDir = workspace(t);
  const req = new EventEmitter();
  req.pause = () => {};
  req.resume = () => {};
  const pending = parseMultipart(req, options(uploadDir));

  req.emit("data", Buffer.from(
    `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="a.bin"\r\n\r\npartial`,
  ));
  for (let i = 0; i < 100 && readdirSync(uploadDir).length === 0; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(readdirSync(uploadDir).length, 1, "the temp file exists before the drop");

  req.emit("close");
  await assert.rejects(
    pending,
    (error) => error.code === "MULTIPART_ABORTED" && error.status === 400,
  );
  assert.equal(readdirSync(uploadDir).length, 0, "the aborted upload leaves no temp file");
});

test("rejects an oversized body with 413 and removes the temp file", async (t) => {
  const uploadDir = workspace(t);
  const body = multipart([{ name: "file", filename: "big.bin", value: "x".repeat(4096) }]);
  await assert.rejects(
    () => parseMultipart(requestFor(body), options(uploadDir, { maxBytes: 512 })),
    (error) => error.code === "PAYLOAD_TOO_LARGE" && error.status === 413,
  );
  assert.equal(readdirSync(uploadDir).length, 0);
});

test("rejects a truncated body", async (t) => {
  const uploadDir = workspace(t);
  const body = Buffer.from(
    `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="a.bin"\r\n\r\npartial`,
  );
  await assert.rejects(
    () => parseMultipart(requestFor(body), options(uploadDir)),
    (error) => error.code === "MULTIPART_INVALID",
  );
  assert.equal(readdirSync(uploadDir).length, 0);
});

test("sanitizes the client filename and never keeps path separators", async (t) => {
  assert.equal(sanitizeFilename("../../x.mkv"), "x.mkv");
  assert.equal(sanitizeFilename("a b\\c?.mkv"), "c_.mkv");
  assert.equal(sanitizeFilename(".."), "upload.bin");
  assert.equal(sanitizeFilename("x".repeat(400)).length, 180);

  // CJK names must survive: the sanitised name is also the remote name.
  assert.equal(sanitizeFilename("春节晚会.mp4"), "春节晚会.mp4");
  assert.equal(sanitizeFilename("第1集 你好.mp4"), "第1集_你好.mp4");
  assert.equal(sanitizeFilename("bad\u0001name.txt"), "bad_name.txt");
  assert.equal(sanitizeFilename(".hidden.txt"), "hidden.txt");

  const capped = sanitizeFilename(`${"y".repeat(400)}.mkv`);
  assert.equal(capped.length, 180);
  assert.ok(capped.endsWith(".mkv"), "the extension survives the length cap");

  const uploadDir = workspace(t);
  const body = multipart([{ name: "file", filename: "../../x.mkv", value: "hi" }]);
  const parsed = await parseMultipart(requestFor(body), options(uploadDir));
  assert.equal(parsed.file.name, "x.mkv");
  assert.ok(parsed.file.tempPath.startsWith(uploadDir));
});

test("sweepUploads removes only stale upload-* files", async (t) => {
  const uploadDir = workspace(t);
  writeFileSync(join(uploadDir, "upload-old.bin"), "x");
  writeFileSync(join(uploadDir, "upload-new.bin"), "x");
  writeFileSync(join(uploadDir, "keep.txt"), "x");
  const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
  utimesSync(join(uploadDir, "upload-old.bin"), old, old);

  const removed = await sweepUploads(uploadDir);
  assert.equal(removed, 1);
  assert.deepEqual(readdirSync(uploadDir).sort(), ["keep.txt", "upload-new.bin"]);
});
