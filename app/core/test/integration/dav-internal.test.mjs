import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { openDb } from "../../src/db/index.mjs";
import * as providersRepo from "../../src/db/repositories/providers.mjs";
import * as accountsRepo from "../../src/db/repositories/accounts.mjs";
import { createServer } from "../../src/web/server.mjs";
import {
  IO_IDLE_MS, LIST_CACHE_MAX, LIST_TTL_MS, MAX_BODY, MOVE_WAIT_MS, POLL_MS, STALE_TEMP_MS,
  TRANSFER_HARD_CAP_MS, TRANSFER_HARD_CAP_RANGE,
  createDavInternalHandler, statusFor, sweepStaleTemp, transferHardCapMs,
} from "../../src/web/routes/dav-internal.mjs";
import { HubError } from "../../src/util/errors.mjs";
import { listenFetchable } from "../helpers/listen.mjs";

const TOKEN = `dav-${"t".repeat(40)}`;
const SECRET = "s".repeat(40);
const OLD = Math.floor(Date.parse("2020-01-01T00:00:00Z") / 1000);
const ALL_CAPABILITIES = [
  "account.quota", "own.list", "own.meta", "own.mkdir", "own.rename", "own.copy",
  "own.remove", "own.upload", "own.download",
];
const DOWNLOAD_BODY = "hello world";
const CRED = { username: "alice", provider: "baidu", accountId: 1, root: "/" };

const decrypt = (blob) => (blob === "enc-baidu" ? "cred-baidu" : "cred-quark");

// ---- a small in-memory drive -------------------------------------------------
// Paths, not rows: the fake adapter has to react to a rename/remove the way a
// real drive does, or the MOVE poll and the cache invalidation prove nothing.
function makeDrive() {
  const files = new Map();
  const pending = new Map();

  function peek(path) {
    const entry = files.get(path);
    if (!entry) return null;
    const wait = pending.get(path);
    if (wait == null) return entry;
    if (wait > 0) {
      pending.set(path, wait - 1);
      return null;
    }
    pending.delete(path);
    return entry;
  }

  function put(path, info = {}) {
    files.set(path, {
      path,
      name: path.split("/").pop() ?? "",
      isDir: false,
      size: 0,
      mtime: 1_700_000_000_000,
      md5: null,
      ...info,
    });
  }

  const drive = {
    files,
    peek,
    put,
    has: (path) => Boolean(files.get(path)),
    children(path) {
      const prefix = path === "/" ? "/" : `${path}/`;
      return [...files.keys()]
        .filter((key) => key !== path && key.startsWith(prefix)
          && !key.slice(prefix.length).includes("/"))
        .map(peek)
        .filter(Boolean)
        .sort((a, b) => a.path.localeCompare(b.path));
    },
    remove(path) {
      const prefix = path === "/" ? "/" : `${path}/`;
      for (const key of [...files.keys()]) {
        if (key === path || key.startsWith(prefix)) {
          files.delete(key);
          pending.delete(key);
        }
      }
    },
    rename(from, to, { hideFor = 0 } = {}) {
      const entry = files.get(from);
      if (!entry) return false;
      files.delete(from);
      files.set(to, { ...entry, path: to, name: to.split("/").pop() ?? "" });
      if (hideFor > 0) pending.set(to, hideFor);
      return true;
    },
    copy(from, to) {
      const entry = files.get(from);
      if (!entry) return false;
      files.set(to, { ...entry, path: to, name: to.split("/").pop() ?? "" });
      return true;
    },
  };

  drive.put("/TV", { isDir: true });
  drive.put("/TV/e01.mkv", { size: 10 });
  drive.put("/a.mkv", { size: 2048, md5: "AABBCC", mtime: 1_700_000_000_000 });
  return drive;
}

function row(entry) {
  return {
    name: entry.name,
    path: entry.path,
    is_dir: entry.isDir,
    size: entry.size,
    modified_at: entry.mtime,
    md5: entry.md5,
    remote_key: `key:${entry.path}`,
    fs_id: `fs:${entry.path}`,
  };
}

function fakeRegistry(drive, options = {}) {
  const calls = [];
  const counters = { upload: 0, download: 0, uploadPolls: 0, downloadPolls: 0 };
  const manifests = new Map([
    ["baidu", new Set(ALL_CAPABILITIES)],
    ["quark", new Set(ALL_CAPABILITIES)],
  ]);
  for (const [provider, denied] of Object.entries(options.deny ?? {})) {
    for (const capability of denied) manifests.get(provider)?.delete(capability);
  }

  function paged(rows, body) {
    if (options.endlessPages) return { entries: rows.slice(0, 1), has_more: true };
    const size = Number(options.pageSize ?? body.page_size ?? 200);
    const page = Number(body.page ?? 1);
    const start = (page - 1) * size;
    const slice = rows.slice(start, start + size);
    return { entries: slice, has_more: start + slice.length < rows.length, page };
  }

  function makeCall(provider) {
    return async (method, path, body = {}) => {
      calls.push({ provider, method, path, body });
      const failure = options.fail?.[path];
      if (failure) {
        const error = new HubError(failure.code, failure.message ?? "adapter failed", failure.status ?? 502);
        if (failure.detail) error.detail = failure.detail;
        throw error;
      }
      if (path === "/v1/account/quota") return { ok: true, total: 100, used: 40 };
      if (path === "/v1/own/list") {
        if (options.listDelayMs) await new Promise((resolve) => { setTimeout(resolve, options.listDelayMs); });
        return { ok: true, ...paged(drive.children(body.path).map(row), body) };
      }
      if (path === "/v1/own/meta") {
        if (options.metaMissing) throw new HubError("NOT_FOUND", "meta unsupported here", 404);
        const entries = (body.paths ?? []).map((p) => drive.peek(p)).filter(Boolean).map(row);
        return { ok: true, entries };
      }
      if (path === "/v1/own/mkdir") {
        drive.put(body.path, { isDir: true });
        return { ok: true };
      }
      if (path === "/v1/own/rename") {
        const moved = drive.rename(body.from, body.to, { hideFor: options.renameHideFor ?? 0 });
        if (!moved) throw new HubError("NOT_FOUND", "source missing", 404);
        return { ok: true };
      }
      if (path === "/v1/own/copy") {
        const copied = drive.copy(body.from, body.to);
        if (!copied) throw new HubError("NOT_FOUND", "source missing", 404);
        return { ok: true };
      }
      if (path === "/v1/own/remove") {
        if (options.securityVerification) {
          const error = new HubError("SECURITY_VERIFICATION", "该操作需要百度人工安全校验（短信验证码）", 403);
          error.detail = { verify_url: "https://pan.baidu.com/disk/appeal?x=1" };
          throw error;
        }
        for (const target of body.paths ?? []) drive.remove(target);
        return { ok: true };
      }
      if (path === "/v1/own/download") {
        counters.download += 1;
        const handle = `dl-${counters.download}`;
        if (!options.downloadNoFile) {
          mkdirSync(dirname(body.dest_path), { recursive: true });
          writeFileSync(body.dest_path, DOWNLOAD_BODY);
        }
        return { ok: true, handle };
      }
      if (path === "/v1/own/upload") {
        counters.upload += 1;
        return { ok: true, handle: `up-${counters.upload}` };
      }
      if (method === "GET" && path.startsWith("/v1/own/download/")) {
        counters.downloadPolls += 1;
        if (options.downloadFails) return { ok: true, state: "failed", error: "adapter raw failure text" };
        // `pollDelayMs` + `downloadSteps` make a transfer whose duration and
        // progress the test controls one poll at a time.
        if (options.pollDelayMs) await new Promise((resolve) => { setTimeout(resolve, options.pollDelayMs); });
        if (options.downloadSteps) {
          const index = counters.downloadPolls - 1;
          if (index >= options.downloadSteps.length) return { ok: true, state: "done", bytes_total: DOWNLOAD_BODY.length };
          return { ok: true, state: "running", bytes_done: options.downloadSteps[index], bytes_total: 100 };
        }
        if (counters.downloadPolls < 2) return { ok: true, state: "running", bytes_done: 3, bytes_total: DOWNLOAD_BODY.length };
        return { ok: true, state: "done", bytes_total: DOWNLOAD_BODY.length };
      }
      if (method === "GET" && path.startsWith("/v1/own/upload/")) {
        counters.uploadPolls += 1;
        if (options.uploadFails) return { ok: true, state: "failed", error: "adapter raw failure text" };
        if (options.pollDelayMs) await new Promise((resolve) => { setTimeout(resolve, options.pollDelayMs); });
        if (options.uploadSteps) {
          const index = counters.uploadPolls - 1;
          if (index >= options.uploadSteps.length) return { ok: true, state: "done" };
          return { ok: true, state: "running", bytes_done: options.uploadSteps[index], bytes_total: 100 };
        }
        if (counters.uploadPolls < 2) return { ok: true, state: "running", bytes_done: 1, bytes_total: 8 };
        return { ok: true, state: "done" };
      }
      return { ok: true };
    };
  }

  const clients = new Map([...manifests.keys()].map((provider) => [provider, {
    provider,
    call: makeCall(provider),
  }]));

  return {
    calls,
    counters,
    can: (provider, capability) => Boolean(manifests.get(provider)?.has(capability)),
    get: (provider) => clients.get(provider) ?? null,
    list: () => [],
    manifest: () => null,
    count: (path) => calls.filter((call) => call.path === path).length,
    find: (path) => calls.find((call) => call.path === path) ?? null,
  };
}

function seedAccounts(db) {
  providersRepo.upsert(db, {
    provider: "baidu",
    displayName: "百度网盘",
    manifest: { capabilities: ALL_CAPABILITIES },
    status: "ok",
    lastSeenAt: 1_700_000_000_000,
  });
  providersRepo.upsert(db, {
    provider: "quark",
    displayName: "夸克网盘",
    manifest: { capabilities: ALL_CAPABILITIES },
    status: "ok",
    lastSeenAt: 1_700_000_000_000,
  });
  return {
    main: accountsRepo.create(db, { provider: "baidu", name: "main", credentialEnc: "enc-baidu" }),
    backup: accountsRepo.create(db, { provider: "quark", name: "backup", credentialEnc: "enc-quark" }),
  };
}

async function harness(t, {
  handlerOptions = {}, registryOptions = {}, configOverrides = {}, drive = makeDrive(),
  beforeHandler = null,
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "dav-core-"));
  const dataDir = join(dir, "data");
  const downloadRoot = join(dir, "downloads");
  const spoolDir = join(dataDir, "tmp", "webdav");
  const fetchDir = join(downloadRoot, ".webdav");
  mkdirSync(spoolDir, { recursive: true });
  mkdirSync(fetchDir, { recursive: true });
  if (beforeHandler) await beforeHandler({ dataDir, downloadRoot, spoolDir, fetchDir });

  const opened = openDb({ path: join(dir, "hub.db") });
  const accounts = seedAccounts(opened.db);
  const registry = fakeRegistry(drive, registryOptions);
  const config = {
    appSecret: SECRET,
    sessionTtlMs: 3600_000,
    port: 0,
    dataDir,
    downloadRoot,
    adapterUploadRoot: "/uploads",
    webdavInternalToken: TOKEN,
    ...configOverrides,
  };
  const logs = [];
  const internalDav = createDavInternalHandler({
    db: opened.db, config, registry, decryptCredential: decrypt,
    // Every warn this handler would print is recorded instead, so a test can
    // check what a failure left behind without reading stdout.
    logger: (event, fields) => { logs.push({ event, fields }); },
    ...handlerOptions,
  });
  const app = createServer({ config, db: opened.db, services: { internalDav } });
  const server = await listenFetchable(app);
  const base = `http://127.0.0.1:${server.address().port}/internal/dav`;

  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    opened.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function post(body, { token = TOKEN, raw = null, method = "POST" } = {}) {
    const headers = { "content-type": "application/json" };
    if (token !== null) headers["x-dav-token"] = token;
    const response = await fetch(base, {
      method,
      headers,
      body: method === "POST" ? (raw ?? JSON.stringify(body)) : undefined,
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }

  return {
    dir, dataDir, downloadRoot, spoolDir, fetchDir, db: opened.db, accounts,
    drive, registry, config, base, post, logs,
  };
}

function auditRows(db, action = null) {
  if (action) return db.prepare("SELECT * FROM audit_log WHERE action=? ORDER BY id").all(action);
  return db.prepare("SELECT * FROM audit_log ORDER BY id").all();
}

function cred(overrides = {}) {
  return { ...CRED, ...overrides };
}

function spoolName() {
  return randomBytes(16).toString("hex");
}

// ---- token and method -------------------------------------------------------

test("the shared token is required and an unset token disables the endpoint", async (t) => {
  const h = await harness(t);

  assert.equal((await h.post({ op: "list", credential: cred() }, { token: null })).status, 401);
  assert.equal((await h.post({ op: "list", credential: cred() }, { token: "wrong" })).status, 401);
  assert.equal((await h.post({ op: "list", credential: cred() }, { token: TOKEN.slice(0, -1) })).status, 401);
  assert.equal(h.registry.calls.length, 0, "no adapter call happens before the token matches");

  const get = await h.post(null, { method: "GET" });
  assert.equal(get.status, 405);
  assert.equal(get.body.error, "METHOD_NOT_ALLOWED");

  h.config.webdavInternalToken = "";
  const disabled = await h.post({ op: "list", credential: cred() });
  assert.equal(disabled.status, 503);
  assert.equal(disabled.body.error, "WEBDAV_DISABLED");
});

// ---- list ------------------------------------------------------------------

test("list returns entries in milliseconds, caches one directory for the TTL, and reports truncation", async (t) => {
  const h = await harness(t);

  const first = await h.post({ op: "list", credential: cred(), path: "/" });
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.entries.map((entry) => entry.name).sort(), ["TV", "a.mkv"]);
  assert.equal(first.body.truncated, false);
  const file = first.body.entries.find((entry) => entry.name === "a.mkv");
  assert.equal(file.isDir, false);
  assert.equal(file.path, "/a.mkv");
  assert.equal(file.size, 2048);
  assert.equal(file.md5, "aabbcc", "md5 is normalised to lower case");
  assert.equal(file.mtime, 1_700_000_000_000, "timestamps stay in milliseconds");
  assert.equal(file.remoteKey, "key:/a.mkv");
  assert.equal(file.fsId, "fs:/a.mkv");
  assert.equal(h.registry.count("/v1/own/list"), 1);

  const again = await h.post({ op: "list", credential: cred(), path: "/" });
  assert.deepEqual(again.body.entries, first.body.entries);
  assert.equal(h.registry.count("/v1/own/list"), 1, "the same directory inside the TTL is one adapter call");

  const sub = await h.post({ op: "list", credential: cred(), path: "/TV" });
  assert.deepEqual(sub.body.entries.map((entry) => entry.name), ["e01.mkv"]);
  assert.equal(h.registry.count("/v1/own/list"), 2);
});

test("list concatenates pages the adapter reports as has_more", async (t) => {
  const drive = makeDrive();
  for (const name of ["b.bin", "c.bin", "d.bin", "e.bin"]) drive.put(`/${name}`, { size: 1 });
  const h = await harness(t, { drive, registryOptions: { pageSize: 2 } });

  const listed = await h.post({ op: "list", credential: cred(), path: "/" });
  assert.equal(listed.status, 200);
  assert.equal(listed.body.entries.length, 6);
  assert.equal(listed.body.truncated, false);
  // 6 rows at 2 per page -> three pages, and the last one stops the loop.
  assert.equal(h.registry.count("/v1/own/list"), 3);
});

test("a directory past the page ceiling is refused with 507 instead of a cut-off 200", async (t) => {
  // 30 pages x 200 rows is the ceiling. A shorter answer would look to a sync
  // client like "the missing children were deleted", and it would propagate
  // those deletions, so the core refuses the listing instead.
  const h = await harness(t, { registryOptions: { endlessPages: true } });
  const listed = await h.post({ op: "list", credential: cred(), path: "/" });
  assert.equal(listed.status, 507);
  assert.equal(listed.body.error, "LIST_TOO_LARGE");
  assert.equal(listed.body.entries, undefined, "no partial member list is returned");
  assert.match(listed.body.message, /拆分/);
  assert.equal(h.registry.count("/v1/own/list"), 30, "the walk stops at the ceiling, it does not run on");
});

test("a directory that ends inside the page ceiling is still a plain 200", async (t) => {
  const drive = makeDrive();
  for (let index = 0; index < 40; index += 1) drive.put(`/bulk/${index}.bin`, { size: 1 });
  const h = await harness(t, { drive, registryOptions: { pageSize: 20 } });
  const listed = await h.post({ op: "list", credential: cred(), path: "/bulk" });
  assert.equal(listed.status, 200);
  assert.equal(listed.body.entries.length, 40);
  assert.equal(listed.body.truncated, false);
});

// ---- stat and quota --------------------------------------------------------

test("stat reads one entry, falls back to the parent listing, and 404s a missing path", async (t) => {
  const h = await harness(t);

  const direct = await h.post({ op: "stat", credential: cred(), path: "/a.mkv" });
  assert.equal(direct.status, 200);
  assert.equal(direct.body.entry.size, 2048);
  assert.equal(h.registry.count("/v1/own/list"), 0, "meta answers without listing anything");

  const root = await h.post({ op: "stat", credential: cred(), path: "/" });
  assert.equal(root.status, 200);
  assert.equal(root.body.entry.isDir, true);
  assert.equal(root.body.entry.mtime, null);

  const missing = await h.post({ op: "stat", credential: cred(), path: "/nope.mkv" });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error, "NOT_FOUND");

  const fallback = await harness(t, { registryOptions: { metaMissing: true } });
  const viaList = await fallback.post({ op: "stat", credential: cred(), path: "/TV/e01.mkv" });
  assert.equal(viaList.status, 200);
  assert.equal(viaList.body.entry.path, "/TV/e01.mkv");
  assert.equal(fallback.registry.count("/v1/own/list"), 1, "meta answered NOT_FOUND, so the parent list decides");
});

test("two overlapping requests for one directory share a single adapter call", async (t) => {
  const h = await harness(t, { registryOptions: { listDelayMs: 60 } });
  const [a, b] = await Promise.all([
    h.post({ op: "list", credential: cred(), path: "/" }),
    h.post({ op: "list", credential: cred(), path: "/" }),
  ]);
  assert.equal(a.status, 200);
  assert.deepEqual(a.body.entries, b.body.entries);
  assert.equal(h.registry.count("/v1/own/list"), 1, "the second request joined the one already running");
});

test("quota returns total and used", async (t) => {
  const h = await harness(t);
  const quota = await h.post({ op: "quota", credential: cred() });
  assert.equal(quota.status, 200);
  assert.deepEqual(quota.body, { ok: true, total: 100, used: 40 });
});

// ---- fetch -----------------------------------------------------------------

test("fetch hands a completed file over, and removes it on every failure path", async (t) => {
  const h = await harness(t);
  const ok = await h.post({ op: "fetch", credential: cred(), path: "/a.mkv" });
  assert.equal(ok.status, 200);
  assert.ok(ok.body.file.startsWith(h.fetchDir), `unexpected temp path ${ok.body.file}`);
  assert.equal(existsSync(ok.body.file), true, "the container reads this file");
  assert.equal(ok.body.size, DOWNLOAD_BODY.length);
  assert.equal(ok.body.mtime, 1_700_000_000_000);
  assert.match(ok.body.etag, /^aabbcc-11-1700000000000$/);
  const download = h.registry.find("/v1/own/download");
  assert.equal(download.body.remote_path, "/a.mkv");
  assert.equal(download.body.dest_path, ok.body.file);

  const failed = await harness(t, { registryOptions: { downloadFails: true } });
  const bad = await failed.post({ op: "fetch", credential: cred(), path: "/a.mkv" });
  assert.equal(bad.status, 502);
  assert.deepEqual(readdirSync(failed.fetchDir), [], "a failed download leaves no partial file");

  const missing = await harness(t, { registryOptions: { downloadNoFile: true } });
  const nothing = await missing.post({ op: "fetch", credential: cred(), path: "/a.mkv" });
  assert.equal(nothing.status, 502);
  assert.deepEqual(readdirSync(missing.fetchDir), [], "a download that wrote nothing leaves no file");
});

// ---- upload ----------------------------------------------------------------

test("upload takes the spool file, audits its size, and removes it", async (t) => {
  const h = await harness(t);
  const name = spoolName();
  writeFileSync(join(h.spoolDir, name), "12345678");

  const result = await h.post({ op: "upload", credential: cred(), path: "/up.bin", spool: name });
  assert.equal(result.status, 200);
  assert.equal(result.body.size, 8);
  assert.equal(existsSync(join(h.spoolDir, name)), false, "the spool file is gone once the upload finished");

  const call = h.registry.find("/v1/own/upload");
  assert.equal(call.body.local_path, `/uploads/webdav/${name}`, "the adapter sees the path inside its own mount");
  assert.equal(call.body.target_path, "/up.bin");

  const rows = auditRows(h.db, "webdav.put");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].actor, "webdav:alice");
  assert.deepEqual(JSON.parse(rows[0].payload_json), {
    provider: "baidu", accountId: 1, path: "/up.bin", size: 8,
  });
});

test("upload rejects a temp name outside the spool pattern", async (t) => {
  const h = await harness(t);
  for (const name of ["../escape", "short", "a".repeat(81), "sub/dir", "with space", ""]) {
    const result = await h.post({ op: "upload", credential: cred(), path: "/x.bin", spool: name });
    assert.equal(result.status, 400, `name ${JSON.stringify(name)} must be refused`);
    assert.equal(result.body.error, "VALIDATION_ERROR");
  }
  assert.equal(h.registry.count("/v1/own/upload"), 0);
});

test("upload cleans the spool file when the adapter fails", async (t) => {
  const h = await harness(t, { registryOptions: { uploadFails: true } });
  const name = spoolName();
  writeFileSync(join(h.spoolDir, name), "12345678");

  const result = await h.post({ op: "upload", credential: cred(), path: "/up.bin", spool: name });
  assert.equal(result.status, 502);
  assert.equal(existsSync(join(h.spoolDir, name)), false, "a failed upload leaves no temp file");

  const rows = auditRows(h.db, "webdav.put");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].result, "error");
  assert.equal(JSON.parse(rows[0].payload_json).error, "UPSTREAM_ERROR");
  assert.equal(JSON.parse(rows[0].payload_json).size, 8);
});

test("upload reports a missing spool file and an oversized one", async (t) => {
  const h = await harness(t);
  const missing = await h.post({ op: "upload", credential: cred(), path: "/up.bin", spool: spoolName() });
  assert.equal(missing.status, 502);
  assert.equal(missing.body.error, "UPSTREAM_ERROR");
  assert.equal(h.registry.count("/v1/own/upload"), 0);

  const limited = await harness(t, { handlerOptions: { maxUploadBytes: 4 } });
  const name = spoolName();
  writeFileSync(join(limited.spoolDir, name), "12345678");
  const tooBig = await limited.post({ op: "upload", credential: cred(), path: "/up.bin", spool: name });
  assert.equal(tooBig.status, 413);
  assert.equal(limited.registry.count("/v1/own/upload"), 0, "the size gate runs before the adapter");
  assert.equal(existsSync(join(limited.spoolDir, name)), false);
});

test("upload removes its spool file even when the request is rejected before the upload", async (t) => {
  const h = await harness(t);
  const name = spoolName();
  const file = join(h.spoolDir, name);
  writeFileSync(file, "12345678");

  // A path outside the credential root: refused at pathOf, i.e. before the
  // upload block ever ran. The container has already handed the file over.
  const escaped = await h.post({
    op: "upload", credential: cred({ root: "/TV" }), path: "/etc/x", spool: name,
  });
  assert.equal(escaped.status, 403);
  assert.equal(escaped.body.error, "PATH_ESCAPE");
  assert.equal(existsSync(file), false, "a rejected upload must not leak the spool file");
  assert.equal(h.registry.count("/v1/own/upload"), 0);

  // Same defect, a different early rejection: the account is unusable.
  const second = spoolName();
  writeFileSync(join(h.spoolDir, second), "12345678");
  const mismatched = await h.post({
    op: "upload", credential: cred({ provider: "quark" }), path: "/x.bin", spool: second,
  });
  assert.equal(mismatched.status, 409);
  assert.equal(existsSync(join(h.spoolDir, second)), false);

  const third = spoolName();
  writeFileSync(join(h.spoolDir, third), "12345678");
  const noCredential = await h.post({ op: "upload", path: "/x.bin", spool: third });
  assert.equal(noCredential.status, 400);
  assert.equal(existsSync(join(h.spoolDir, third)), false);

  assert.deepEqual(readdirSync(h.spoolDir), [], "nothing is left in the spool directory");
});

// ---- transfer progress and deadlines ---------------------------------------

// One entry per poll, always increasing: an adapter that keeps working.
const STEPS = Array.from({ length: 400 }, (_value, index) => (index + 1) * 1024);

test("a download that keeps reporting progress outlives the idle window", async (t) => {
  // Every poll moves the byte counter, so the idle window restarts. The whole
  // transfer then lives several times longer than that window — with a fixed
  // deadline it would have been cut off (and its file deleted).
  const h = await harness(t, {
    registryOptions: { downloadSteps: STEPS.slice(0, 6), pollDelayMs: 20 },
    handlerOptions: { ioIdleMs: 40, transferTimeoutMs: 60_000, pollMs: 1 },
  });

  const started = Date.now();
  const result = await h.post({ op: "fetch", credential: cred(), path: "/a.mkv" });
  assert.equal(result.status, 200);
  assert.equal(result.body.size, DOWNLOAD_BODY.length);
  assert.ok(Date.now() - started >= 100, "the transfer took longer than the idle window");
  assert.equal(existsSync(result.body.file), true, "the container reads this file");
  assert.ok(h.registry.counters.downloadPolls >= 6, "one status call per poll, none skipped");
});

test("an upload that keeps reporting progress outlives the idle window", async (t) => {
  const h = await harness(t, {
    registryOptions: { uploadSteps: STEPS.slice(0, 5), pollDelayMs: 20 },
    handlerOptions: { ioIdleMs: 40, transferTimeoutMs: 60_000, pollMs: 1 },
  });
  const name = spoolName();
  writeFileSync(join(h.spoolDir, name), "12345678");

  const result = await h.post({ op: "upload", credential: cred(), path: "/up.bin", spool: name });
  assert.equal(result.status, 200);
  assert.equal(existsSync(join(h.spoolDir, name)), false, "a finished upload still removes its spool file");
  assert.ok(h.registry.counters.uploadPolls >= 5);
});

test("the hard cap ends a moving download and keeps the file the adapter still writes", async (t) => {
  const h = await harness(t, {
    registryOptions: { downloadSteps: STEPS, pollDelayMs: 5 },
    handlerOptions: { ioIdleMs: 60_000, transferTimeoutMs: 60, pollMs: 1 },
  });

  const result = await h.post({ op: "fetch", credential: cred(), path: "/a.mkv" });
  assert.equal(result.status, 504);
  assert.equal(result.body.error, "TRANSFER_TIMEOUT");
  const kept = readdirSync(h.fetchDir);
  assert.equal(kept.length, 1, "the partial file survives: the adapter is still writing into it");
  assert.equal(existsSync(join(h.fetchDir, kept[0])), true);

  const warned = h.logs.filter((entry) => entry.event === "webdav.op_failed");
  assert.equal(warned.length, 1);
  assert.equal(warned[0].fields.op, "fetch");
  assert.equal(warned[0].fields.keepPartial, true, "the log says the file was left in place");
});

test("a stalled download times out on the idle limit and its partial file is removed", async (t) => {
  const h = await harness(t, {
    registryOptions: { downloadSteps: new Array(200).fill(7), pollDelayMs: 5 },
    handlerOptions: { ioIdleMs: 40, transferTimeoutMs: 60_000, pollMs: 1 },
  });

  const result = await h.post({ op: "fetch", credential: cred(), path: "/a.mkv" });
  assert.equal(result.status, 504);
  assert.deepEqual(readdirSync(h.fetchDir), [], "a stalled adapter no longer writes, so nothing is left behind");
  const warned = h.logs.filter((entry) => entry.event === "webdav.op_failed");
  assert.equal(warned[0].fields.keepPartial, false);
});

test("an upload the adapter still reports progress on keeps its spool file", async (t) => {
  const h = await harness(t, {
    registryOptions: { uploadSteps: STEPS, pollDelayMs: 5 },
    handlerOptions: { ioIdleMs: 60_000, transferTimeoutMs: 60, pollMs: 1 },
  });
  const name = spoolName();
  writeFileSync(join(h.spoolDir, name), "12345678");

  const result = await h.post({ op: "upload", credential: cred(), path: "/up.bin", spool: name });
  assert.equal(result.status, 504);
  assert.equal(existsSync(join(h.spoolDir, name)), true, "the adapter still reads this spool file");
  assert.equal(h.logs.filter((entry) => entry.event === "webdav.spool_kept").length, 1);
});

test("a stalled upload gives up and still removes its spool file", async (t) => {
  const h = await harness(t, {
    registryOptions: { uploadSteps: new Array(200).fill(4), pollDelayMs: 5 },
    handlerOptions: { ioIdleMs: 40, transferTimeoutMs: 60_000, pollMs: 1 },
  });
  const name = spoolName();
  writeFileSync(join(h.spoolDir, name), "12345678");

  const result = await h.post({ op: "upload", credential: cred(), path: "/up.bin", spool: name });
  assert.equal(result.status, 504);
  assert.equal(existsSync(join(h.spoolDir, name)), false);
});

test("the hard cap is long, and a bad value cannot disable it", () => {
  assert.equal(TRANSFER_HARD_CAP_MS, 6 * 60 * 60_000);
  assert.ok(IO_IDLE_MS > 0 && IO_IDLE_MS <= 30 * 60_000, `a stall must be noticed within half an hour, got ${IO_IDLE_MS}`);
  assert.ok(IO_IDLE_MS < TRANSFER_HARD_CAP_MS);

  assert.equal(transferHardCapMs(undefined), TRANSFER_HARD_CAP_MS);
  assert.equal(transferHardCapMs("nonsense"), TRANSFER_HARD_CAP_MS);
  assert.equal(transferHardCapMs(""), TRANSFER_HARD_CAP_MS);
  assert.equal(transferHardCapMs("0"), TRANSFER_HARD_CAP_MS);
  assert.equal(transferHardCapMs("-5"), TRANSFER_HARD_CAP_MS);
  assert.equal(transferHardCapMs("7200000"), 7_200_000, "a sane value is used as given");
  assert.equal(transferHardCapMs("1"), TRANSFER_HARD_CAP_RANGE.min, "a tiny value is raised to the floor");
  assert.equal(transferHardCapMs(String(30 * 24 * 60 * 60_000)), TRANSFER_HARD_CAP_RANGE.max);
});

// ---- mkdir / delete / move / copy -----------------------------------------

test("mkdir and delete reach the adapter, invalidate the listing, and audit", async (t) => {
  const h = await harness(t);

  assert.equal((await h.post({ op: "list", credential: cred(), path: "/" })).status, 200);
  assert.equal(h.registry.count("/v1/own/list"), 1);

  const made = await h.post({ op: "mkdir", credential: cred(), path: "/new" });
  assert.equal(made.status, 200);
  assert.deepEqual(made.body, { ok: true });
  assert.equal(h.drive.has("/new"), true);
  assert.equal(h.registry.find("/v1/own/mkdir").body.path, "/new");

  const listed = await h.post({ op: "list", credential: cred(), path: "/" });
  assert.deepEqual(listed.body.entries.map((entry) => entry.name).sort(), ["TV", "a.mkv", "new"]);
  assert.equal(h.registry.count("/v1/own/list"), 2, "a write drops the cached parent listing");

  // A write two levels down must also drop the listing of "/": the ancestor
  // chain of /TV/e02.bin is the path a WebDAV client is most likely to re-read.
  const name = spoolName();
  writeFileSync(join(h.spoolDir, name), "1234");
  assert.equal((await h.post({ op: "upload", credential: cred(), path: "/TV/e02.bin", spool: name })).status, 200);
  const top = await h.post({ op: "list", credential: cred(), path: "/" });
  assert.equal(h.registry.count("/v1/own/list"), 3, "the cached root listing does not survive a nested write");
  assert.equal(top.body.entries.length, 3, "TV, a.mkv and the new directory are all still there");

  const removed = await h.post({ op: "delete", credential: cred(), path: "/a.mkv" });
  assert.equal(removed.status, 200);
  assert.equal(h.drive.has("/a.mkv"), false);
  assert.deepEqual(h.registry.find("/v1/own/remove").body.paths, ["/a.mkv"]);

  assert.equal(auditRows(h.db, "webdav.mkdir").length, 1);
  assert.equal(auditRows(h.db, "webdav.delete").length, 1);
});

test("delete passes a security verification back as 403 with its detail", async (t) => {
  const h = await harness(t, { registryOptions: { securityVerification: true } });
  const result = await h.post({ op: "delete", credential: cred(), path: "/a.mkv" });
  assert.equal(result.status, 403);
  assert.equal(result.body.error, "SECURITY_VERIFICATION");
  assert.deepEqual(result.body.detail, { verify_url: "https://pan.baidu.com/disk/appeal?x=1" });
  const rows = auditRows(h.db, "webdav.delete");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].result, "error");
  assert.equal(JSON.parse(rows[0].payload_json).error, "SECURITY_VERIFICATION");
});

test("move polls until the target appears and audits the destination", async (t) => {
  const h = await harness(t, { registryOptions: { renameHideFor: 2 } });

  const moved = await h.post({ op: "move", credential: cred(), path: "/a.mkv", to: "/b.mkv" });
  assert.equal(moved.status, 200);
  assert.equal(h.drive.has("/a.mkv"), false);
  assert.equal(h.drive.has("/b.mkv"), true);
  assert.equal(h.registry.count("/v1/own/rename"), 1);
  assert.ok(h.registry.count("/v1/own/meta") >= 2, "the poll keeps asking until the target exists");

  const rows = auditRows(h.db, "webdav.move");
  assert.equal(rows.length, 1);
  assert.deepEqual(JSON.parse(rows[0].payload_json), {
    provider: "baidu", accountId: 1, path: "/a.mkv", to: "/b.mkv",
  });
});

test("move does not trust a directory listing cached before the rename", async (t) => {
  // No own.meta, and the target only shows up in the *second* fresh listing of
  // the parent. A poll that read the 10s cache would never see it.
  const h = await harness(t, {
    registryOptions: { metaMissing: true, renameHideFor: 1 },
    handlerOptions: { moveWaitMs: 3000, pollMs: 20 },
  });
  assert.equal((await h.post({ op: "list", credential: cred(), path: "/" })).status, 200);
  assert.equal(h.registry.count("/v1/own/list"), 1);

  const moved = await h.post({ op: "move", credential: cred(), path: "/a.mkv", to: "/b.mkv" });
  assert.equal(moved.status, 200);
  assert.ok(h.registry.count("/v1/own/list") >= 3, "the poll bypassed the cache");
});

test("move and copy refuse a missing, identical or root destination", async (t) => {
  const h = await harness(t, { drive: makeDrive(), registryOptions: {} });

  const noTo = await h.post({ op: "move", credential: cred(), path: "/a.mkv" });
  assert.equal(noTo.status, 400);
  assert.equal(noTo.body.error, "VALIDATION_ERROR");

  const same = await h.post({ op: "move", credential: cred(), path: "/a.mkv", to: "/a.mkv" });
  assert.equal(same.status, 400);

  const scoped = await harness(t, {
    drive: makeDrive(),
  });
  // A credential rooted at /TV must not touch the mount point itself.
  const rootDelete = await scoped.post({
    op: "delete", credential: cred({ root: "/TV" }), path: "/TV",
  });
  assert.equal(rootDelete.status, 403);
  assert.equal(rootDelete.body.error, "ROOT_PROTECTED");
  assert.equal(scoped.registry.count("/v1/own/remove"), 0, "the root is never sent to the adapter");

  const rootMove = await scoped.post({
    op: "move", credential: cred({ root: "/TV" }), path: "/TV", to: "/TV2",
  });
  assert.equal(rootMove.status, 403);
  assert.equal(scoped.registry.count("/v1/own/rename"), 0);
  assert.equal(h.registry.count("/v1/own/rename"), 0);
});

test("copy reports the new path and audits it", async (t) => {
  const h = await harness(t);
  const copied = await h.post({ op: "copy", credential: cred(), path: "/a.mkv", to: "/c.mkv" });
  assert.equal(copied.status, 200);
  assert.equal(h.drive.has("/a.mkv"), true);
  assert.equal(h.drive.has("/c.mkv"), true);
  const rows = auditRows(h.db, "webdav.copy");
  assert.equal(rows.length, 1);
  assert.equal(JSON.parse(rows[0].payload_json).to, "/c.mkv");
});

// ---- path isolation --------------------------------------------------------

test("a path outside the credential root is refused before the adapter is called", async (t) => {
  const h = await harness(t);
  const scoped = (overrides) => cred({ root: "/TV", ...overrides });

  const traversal = await h.post({ op: "list", credential: scoped(), path: "/TV/../etc" });
  assert.equal(traversal.status, 400, "`..` is a malformed path");
  assert.equal(traversal.body.error, "INVALID_PATH");

  const outside = await h.post({ op: "list", credential: scoped(), path: "/etc" });
  assert.equal(outside.status, 403, "a path outside the root is forbidden");
  assert.equal(outside.body.error, "PATH_ESCAPE");

  const backslash = await h.post({ op: "list", credential: scoped(), path: "/TV\\x" });
  assert.equal(backslash.status, 400);
  const nul = await h.post({ op: "list", credential: scoped(), path: "/TV/\u0000x" });
  assert.equal(nul.status, 400);
  const relative = await h.post({ op: "list", credential: scoped(), path: "TV" });
  assert.equal(relative.status, 400);

  const moveOut = await h.post({
    op: "move", credential: scoped(), path: "/TV/e01.mkv", to: "/etc/e01.mkv",
  });
  assert.equal(moveOut.status, 403);
  assert.equal(h.registry.count("/v1/own/rename"), 0);
  assert.equal(h.registry.calls.length, 0, "no refused path ever reached the adapter");
});

test("an omitted path means the credential root, not the drive root", async (t) => {
  const h = await harness(t);
  const listed = await h.post({ op: "list", credential: cred({ root: "/TV" }) });
  assert.equal(listed.status, 200);
  assert.equal(h.registry.find("/v1/own/list").body.path, "/TV");
  assert.deepEqual(listed.body.entries.map((entry) => entry.name), ["e01.mkv"]);
});

// ---- accounts and capabilities --------------------------------------------

test("a provider mismatch, a disabled account and a missing account are refused", async (t) => {
  const h = await harness(t);

  const mismatch = await h.post({ op: "list", credential: cred({ provider: "quark" }) });
  assert.equal(mismatch.status, 409);
  assert.equal(mismatch.body.error, "PROVIDER_MISMATCH");

  const unknown = await h.post({ op: "list", credential: cred({ accountId: 999 }) });
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.error, "NOT_FOUND");

  accountsRepo.setStatus(h.db, h.accounts.main, "expired");
  const disabled = await h.post({ op: "list", credential: cred() });
  assert.equal(disabled.status, 409);
  assert.equal(disabled.body.error, "ACCOUNT_DISABLED");
  assert.equal(h.registry.calls.length, 0, "no adapter call for an unusable account");
});

test("an undeclared capability answers 501 without touching the adapter", async (t) => {
  const h = await harness(t, { registryOptions: { deny: { baidu: ["own.mkdir"] } } });
  const result = await h.post({ op: "mkdir", credential: cred(), path: "/new" });
  assert.equal(result.status, 501);
  assert.equal(result.body.error, "CAPABILITY_UNSUPPORTED");
  assert.equal(h.registry.calls.length, 0);
});

test("provider failures land on the documented statuses", async (t) => {
  // The table wins over whatever status the error object carries.
  const cases = [
    ["AUTH_EXPIRED", 401], ["RATE_LIMITED", 429], ["SECURITY_VERIFICATION", 403],
    ["NOT_FOUND", 404], ["CAPABILITY_UNSUPPORTED", 501], ["PATH_ESCAPE", 403],
    ["ROOT_PROTECTED", 403], ["INVALID_PATH", 400], ["ACCOUNT_DISABLED", 409],
    ["PROVIDER_MISMATCH", 409], ["PAYLOAD_TOO_LARGE", 413], ["UPSTREAM_ERROR", 502],
    ["LIST_TOO_LARGE", 507], ["TRANSFER_TIMEOUT", 504],
    ["ADAPTER_UNAVAILABLE", 503], ["NETWORK_ERROR", 503], ["SOMETHING_NEW", 502],
  ];
  for (const [code, status] of cases) {
    assert.equal(statusFor(new HubError(code, "boom", 400)), status, `${code} must be ${status}`);
  }

  const h = await harness(t, {
    registryOptions: {
      fail: {
        "/v1/own/list": { code: "AUTH_EXPIRED", status: 401 },
        "/v1/account/quota": { code: "RATE_LIMITED", status: 429 },
      },
    },
  });
  const expired = await h.post({ op: "list", credential: cred() });
  assert.equal(expired.status, 401);
  assert.equal(expired.body.error, "AUTH_EXPIRED");
  const limited = await h.post({ op: "quota", credential: cred() });
  assert.equal(limited.status, 429);
  assert.equal(limited.body.error, "RATE_LIMITED");
});

// ---- malformed requests ----------------------------------------------------

test("an unknown op, bad JSON, an oversized body and a partial credential map to 400/413", async (t) => {
  const h = await harness(t);

  const unknown = await h.post({ op: "bogus", credential: cred() });
  assert.equal(unknown.status, 400);
  assert.equal(unknown.body.error, "VALIDATION_ERROR");

  const noOp = await h.post({ credential: cred() });
  assert.equal(noOp.status, 400);

  const badJson = await h.post(null, { raw: "{not json" });
  assert.equal(badJson.status, 400);
  assert.equal(badJson.body.error, "VALIDATION_ERROR");

  const big = await h.post(null, { raw: JSON.stringify({ op: "list", credential: cred(), pad: "x".repeat(MAX_BODY) }) });
  assert.equal(big.status, 413);
  assert.equal(big.body.error, "PAYLOAD_TOO_LARGE");

  const empty = await h.post(null, { raw: "" });
  assert.equal(empty.status, 400);

  for (const bad of [{}, { provider: "baidu" }, { accountId: 1 }, { provider: "", accountId: 1 }]) {
    const result = await h.post({ op: "list", credential: bad });
    assert.equal(result.status, 400, `credential ${JSON.stringify(bad)} must be refused`);
    assert.equal(result.body.error, "VALIDATION_ERROR");
  }
  const noCredential = await h.post({ op: "list" });
  assert.equal(noCredential.status, 400);
  assert.equal(h.registry.calls.length, 0);
});

// ---- audit hygiene ---------------------------------------------------------

test("audit rows keep the write facts and never the password or file content", async (t) => {
  const h = await harness(t);
  const server = h;

  const name = spoolName();
  writeFileSync(join(h.spoolDir, name), "FILE-CONTENT-MARKER");
  await server.post({
    op: "upload",
    credential: cred(),
    path: "/up.bin",
    spool: name,
    // A misbehaving caller may add anything; none of it may reach the audit log.
    password: "password-marker-1234",
    content: "FILE-CONTENT-MARKER",
    token: TOKEN,
  });
  await server.post({ op: "mkdir", credential: cred(), path: "/dir" });
  await server.post({ op: "move", credential: cred(), path: "/a.mkv", to: "/b.mkv" });
  await server.post({ op: "copy", credential: cred(), path: "/b.mkv", to: "/c.mkv" });
  await server.post({ op: "delete", credential: cred(), path: "/c.mkv" });

  const actions = auditRows(h.db).map((row) => row.action).sort();
  assert.deepEqual(actions, [
    "webdav.copy", "webdav.delete", "webdav.mkdir", "webdav.move", "webdav.put",
  ]);

  const put = auditRows(h.db, "webdav.put")[0];
  assert.deepEqual(JSON.parse(put.payload_json), {
    provider: "baidu", accountId: 1, path: "/up.bin", size: 19,
  });
  for (const row of auditRows(h.db)) {
    const blob = `${row.payload_json} ${row.actor}`;
    assert.doesNotMatch(blob, /password-marker|FILE-CONTENT-MARKER|cred-baidu|enc-baidu/);
    assert.doesNotMatch(blob, new RegExp(TOKEN), "the shared token is never logged");
  }
});

// ---- failure trace ---------------------------------------------------------

test("a failed read leaves one warn with op, code and path and never a secret", async (t) => {
  const h = await harness(t, { registryOptions: { downloadFails: true } });
  const result = await h.post({
    op: "fetch",
    credential: cred(),
    path: "/a.mkv",
    // A misbehaving caller may add anything; none of it may reach the log.
    password: "password-marker-1234",
    content: "FILE-CONTENT-MARKER",
  });
  assert.equal(result.status, 502);

  const warned = h.logs.filter((entry) => entry.event === "webdav.op_failed");
  assert.equal(warned.length, 1);
  assert.equal(warned[0].fields.op, "fetch");
  assert.equal(warned[0].fields.code, "UPSTREAM_ERROR");
  assert.equal(warned[0].fields.provider, "baidu");
  assert.equal(warned[0].fields.path, "/a.mkv");

  // A missing path is an ordinary answer (a PROPFIND for something that is
  // gone), not a failure, so it does not add a second warn.
  const missing = await h.post({ op: "stat", credential: cred(), path: "/nope.mkv" });
  assert.equal(missing.status, 404);
  assert.equal(h.logs.filter((entry) => entry.event === "webdav.op_failed").length, 1);

  const blob = JSON.stringify(h.logs);
  assert.doesNotMatch(blob, /password-marker|FILE-CONTENT-MARKER|cred-baidu|enc-baidu/);
  assert.doesNotMatch(blob, new RegExp(TOKEN), "the shared token is never logged");
});

test("a swallowed audit failure is logged and does not fail the write", async (t) => {
  const h = await harness(t);
  h.db.exec("DROP TABLE audit_log");

  const made = await h.post({ op: "mkdir", credential: cred(), path: "/new" });
  assert.equal(made.status, 200, "auditing must not break the transfer");
  assert.equal(h.drive.has("/new"), true);

  const warned = h.logs.filter((entry) => entry.event === "webdav.audit_failed");
  assert.equal(warned.length, 1);
  assert.equal(warned[0].fields.action, "webdav.mkdir");
  assert.equal(warned[0].fields.path, "/new");
  assert.doesNotMatch(JSON.stringify(h.logs), new RegExp(TOKEN));
});

// ---- cache bounds ----------------------------------------------------------

test("the list cache is bounded and evicts the oldest directory", async (t) => {
  const drive = makeDrive();
  for (const name of ["a", "b", "c"]) drive.put(`/${name}`, { isDir: true });
  const h = await harness(t, { drive, handlerOptions: { listCacheMax: 2 } });

  for (const path of ["/TV", "/a", "/b"]) {
    assert.equal((await h.post({ op: "list", credential: cred(), path })).status, 200);
  }
  assert.equal(h.registry.count("/v1/own/list"), 3);

  await h.post({ op: "list", credential: cred(), path: "/TV" });
  assert.equal(h.registry.count("/v1/own/list"), 4, "the oldest entry was evicted");

  await h.post({ op: "list", credential: cred(), path: "/a" });
  assert.equal(h.registry.count("/v1/own/list"), 5, "only two directories fit, so /a was evicted too");

  assert.ok(Number.isInteger(LIST_CACHE_MAX) && LIST_CACHE_MAX > 0 && LIST_CACHE_MAX <= 4096,
    `the default cache cap must stay small, got ${LIST_CACHE_MAX}`);
  assert.ok(LIST_TTL_MS > 0 && LIST_TTL_MS <= 60_000);
  assert.ok(MOVE_WAIT_MS >= 1_000 && MOVE_WAIT_MS <= 60_000);
  assert.ok(POLL_MS > 0 && POLL_MS <= 2_000);
});

// ---- stale temp files ------------------------------------------------------

test("the stale sweep removes old files only, and never a directory or a symlink", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "dav-sweep-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const outside = join(dir, "..", `outside-${randomBytes(4).toString("hex")}`);
  writeFileSync(outside, "keep me");
  t.after(() => rmSync(outside, { force: true }));

  writeFileSync(join(dir, "old"), "x");
  writeFileSync(join(dir, "live"), "x");
  writeFileSync(join(dir, "fresh"), "x");
  mkdirSync(join(dir, "sub"));
  symlinkSync(outside, join(dir, "link"));
  utimesSync(join(dir, "old"), OLD, OLD);
  utimesSync(join(dir, "live"), OLD, OLD);

  const removed = sweepStaleTemp(dir, { staleMs: STALE_TEMP_MS, keep: new Set([join(dir, "live")]) });
  assert.equal(removed, 1);
  assert.deepEqual(readdirSync(dir).sort(), ["fresh", "link", "live", "sub"]);
  assert.equal(existsSync(outside), true, "a symlink is neither followed nor removed");
});

test("handler creation sweeps day-old leftovers in both temp directories", async (t) => {
  const leftovers = [];
  const h = await harness(t, {
    beforeHandler({ spoolDir, fetchDir }) {
      for (const dir of [spoolDir, fetchDir]) {
        writeFileSync(join(dir, "stale-upload"), "x");
        utimesSync(join(dir, "stale-upload"), OLD, OLD);
        writeFileSync(join(dir, "recent-upload"), "x");
        leftovers.push(join(dir, "stale-upload"), join(dir, "recent-upload"));
      }
    },
  });

  assert.equal(existsSync(leftovers[0]), false, "a day-old spool file is removed");
  assert.equal(existsSync(leftovers[1]), true, "a recent one may belong to a live request");
  assert.equal(existsSync(leftovers[2]), false, "a day-old fetch file is removed");
  assert.equal(existsSync(leftovers[3]), true);

  // A fetch of this process is live even when it is old: a second handler over
  // the same directories must not delete it under the first one.
  const fetched = await h.post({ op: "fetch", credential: cred(), path: "/a.mkv" });
  assert.equal(fetched.status, 200);
  utimesSync(fetched.body.file, OLD, OLD);
  createDavInternalHandler({
    db: h.db, config: { ...h.config }, registry: h.registry, decryptCredential: decrypt,
  });
  assert.equal(existsSync(fetched.body.file), true, "a file this process handed out is never swept");
});

test("roots lists every account folder without calling an adapter", async (t) => {
  const h = await harness(t);
  const listed = await h.post({ op: "roots", credential: { username: "all", scope: "all" } });
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.accounts.map((row) => row.folder), ["main", "backup"]);
  assert.deepEqual(listed.body.accounts.map((row) => row.accountId), [h.accounts.main, h.accounts.backup]);
  assert.equal(h.registry.calls.length, 0, "the root is metadata only");

  const normal = await h.post({ op: "roots", credential: cred() });
  assert.equal(normal.status, 400);
  assert.equal(normal.body.error, "VALIDATION_ERROR");

  const fileOp = await h.post({
    op: "list", credential: { username: "all", scope: "all" }, path: "/",
  });
  assert.equal(fileOp.status, 400, "an all credential must name an account for file ops");
});
