#!/usr/bin/env node
// WebDAV 方法矩阵烟测：对一个真实凭据把协议面跑一遍，并自己清场。
//
//   WEBDAV_URL=https://pan.example.com/dav/alice/ \
//   WEBDAV_USER=alice WEBDAV_PASS='…' node scripts/webdav-smoke.mjs
//
// 在凭据根路径下建一个唯一目录 smoke-<ts>-<rand>/，依次跑 OPTIONS / PROPFIND
// (Depth 0、1、缺省) / MKCOL / PUT 1 MiB / HEAD / GET / Range / COPY / MOVE /
// PROPPATCH（死属性）/ LOCK / UNLOCK / DELETE，最后在 finally 里把目录删掉（中途
// 失败也删）。密码只用来拼 Basic 头：不打印、不落文件，Authorization / Lock-Token
// 也从不输出。网盘自己拒绝的操作（例如百度删除要求短信校验）按失败逐行报出来，
// 不当作通过。零依赖，Node 24 ESM。
//
// 退出码：0 全部符合预期；1 有步骤不符合预期；2 环境变量或端点不对。

import { createHash, randomBytes } from "node:crypto";

const USAGE = [
  "用法: WEBDAV_URL=https://<域名>/dav/<用户名>/ WEBDAV_USER=<用户名> WEBDAV_PASS=<密码> \\",
  "        node scripts/webdav-smoke.mjs [--keep]",
  "  WEBDAV_URL          凭据端点（/webdav 页面上复制的那一行），必须 https",
  "  WEBDAV_USER         凭据用户名",
  "  WEBDAV_PASS         凭据密码（只读环境变量，不打印）",
  "  WEBDAV_TIMEOUT_MS   单个请求的上限，默认 300000",
  "  WEBDAV_ALLOW_HTTP=1 允许对局域网纯 http 端点跑（对应容器的同名开关）",
  "  --keep              保留测试目录，默认删除",
].join("\n");

function die(message) {
  process.stderr.write(`${message}\n`);
  process.exit(2);
}

function env(name) {
  return String(process.env[name] ?? "").trim();
}

function plainHttpAllowed() {
  return ["1", "true", "yes", "on"].includes(env("WEBDAV_ALLOW_HTTP").toLowerCase());
}

const RAW_URL = env("WEBDAV_URL");
const USER = env("WEBDAV_USER");
const PASS = String(process.env.WEBDAV_PASS ?? "");

const missing = [
  ["WEBDAV_URL", RAW_URL],
  ["WEBDAV_USER", USER],
  ["WEBDAV_PASS", PASS],
].filter(([, value]) => !value).map(([name]) => name);
if (missing.length) die(`缺少 ${missing.join("、")}\n${USAGE}`);

let base;
try {
  base = new URL(RAW_URL);
} catch {
  die(`WEBDAV_URL 不是合法 URL\n${USAGE}`);
}
if (base.username || base.password) {
  die("WEBDAV_URL 不要内嵌凭据：用户名/密码请用 WEBDAV_USER / WEBDAV_PASS");
}
if (base.protocol === "http:" && !plainHttpAllowed()) {
  die([
    "WEBDAV_URL 是纯 http：网关只在 https 下接受 Basic Auth。",
    "公网请用 https；仅在局域网调试时才同时设 WEBDAV_ALLOW_HTTP=1 并在容器侧打开同名开关。",
  ].join("\n"));
}
if (base.protocol !== "https:" && base.protocol !== "http:") {
  die(`WEBDAV_URL 必须是 http(s) 端点，收到 ${base.protocol}`);
}
if (!base.pathname.endsWith("/")) base.pathname += "/";
base.search = "";
base.hash = "";

const TIMEOUT_MS = Number(env("WEBDAV_TIMEOUT_MS")) || 300_000;
const KEEP = process.argv.includes("--keep");
const SIZE = 1024 * 1024;
const PAYLOAD = randomBytes(SIZE);
const PAYLOAD_SHA = createHash("sha256").update(PAYLOAD).digest("hex");
const RUN = `${Date.now()}-${randomBytes(3).toString("hex")}`;
const DIR = `smoke-${RUN}`;
const DEAD_NS = "urn:pan-scheduler:smoke";
const DEAD_VALUE = `smoke-${RUN}`;
const PROP = `<?xml version="1.0" encoding="utf-8"?><D:propfind xmlns:D="DAV:"><D:prop><D:resourcetype/><D:getcontentlength/><D:getlastmodified/></D:prop></D:propfind>`;
const PROPPATCH_BODY = `<?xml version="1.0" encoding="utf-8"?><D:propertyupdate xmlns:D="DAV:"><D:set><D:prop><S:tag xmlns:S="${DEAD_NS}">${DEAD_VALUE}</S:tag></D:prop></D:set></D:propertyupdate>`;
const PROP_TAG = `<?xml version="1.0" encoding="utf-8"?><D:propfind xmlns:D="DAV:"><D:prop><S:tag xmlns:S="${DEAD_NS}"/></D:prop></D:propfind>`;
const LOCK_BODY = `<?xml version="1.0" encoding="utf-8"?><D:lockinfo xmlns:D="DAV:"><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype><D:owner><D:href>webdav-smoke</D:href></D:owner></D:lockinfo>`;

// The one secret in this process: it goes into a request header and nowhere else.
const AUTH = `Basic ${Buffer.from(`${USER}:${PASS}`, "utf8").toString("base64")}`;
const at = (name = "") => new URL(name, base.href).href;

const rootUrl = at();
const dirUrl = at(`${DIR}/`);
const fileUrl = at(`${DIR}/payload.bin`);
const copyUrl = at(`${DIR}/copy.bin`);
const movedUrl = at(`${DIR}/moved.bin`);

async function request(method, url, { headers = {}, body } = {}) {
  return fetch(url, {
    method,
    headers: { authorization: AUTH, ...headers },
    body,
    // 3xx must stay visible: a redirect means the endpoint (or the https
    // rewrite) is wrong, and undici would otherwise re-send the password.
    redirect: "manual",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
}

// Response bodies are only read to explain a failure: one line, no XML dump.
// WsgiDAV renders its errors as an HTML page, and the tags would eat the whole
// budget before the one sentence that matters, so they go first.
function snippet(text, max = 100) {
  const one = String(text ?? "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max)}…` : one;
}

async function why(res) {
  try {
    return snippet(await res.text());
  } catch {
    return "";
  }
}

function hint(status, text) {
  if (status === 401) return "401：用户名或密码不对（或凭据已轮换/吊销）";
  // A DAV client does not get the adapter's error code or verify_url: the
  // container forwards only the message, and WsgiDAV renders it in an HTML
  // page. So the matcher has to include the Chinese sentence, which is what
  // the operator actually sees; the old codes stay for other call paths.
  if (status === 403 && /SECURITY_VERIFICATION|authwidget|errno.?132|人工安全校验|短信/i.test(String(text))) {
    return "403：网盘要求人工校验（短信验证码，provider 限制，仍算失败）——到后台 /files 点「去验证」后再重试";
  }
  if (status === 403) return "403：只读凭据，或网盘拒绝这个操作";
  if (status === 409) return "409：父目录不存在或状态冲突";
  if (status === 423) return "423：资源被锁（LOCK 没释放）";
  if (status === 507) return "507：网盘配额不足";
  if (status === 502 || status === 504) return `${status}：核心/适配器侧失败（看 app 日志）`;
  if (status >= 300 && status < 400) return `${status}：被重定向，端点或 https 配置不对`;
  return "";
}

// 期望状态可以是一个值，也可以是一个集合；不符合时把服务器原话接在后面。
async function check(res, expected, note = "") {
  const ok = Array.isArray(expected) ? expected.includes(res.status) : res.status === expected;
  if (ok) return { status: res.status, ok, note };
  const text = await why(res);
  return {
    status: res.status,
    ok,
    note: [note, hint(res.status, text), text].filter(Boolean).join(" · "),
  };
}

const results = [];
// 只有 OPTIONS 通过（200）才说明认证过了、目录还没建过：用来决定要不要清场。
let authenticated = false;

// 输出被管道提前关掉（`| head`）不该把烟测变成崩溃。
process.stdout.on("error", (error) => {
  if (error?.code !== "EPIPE") process.stderr.write(`stdout 写失败：${error?.message ?? error}\n`);
});

async function run(label, body) {
  let out;
  try {
    out = await body();
  } catch (error) {
    const timeout = error?.name === "TimeoutError" || error?.name === "AbortError";
    out = {
      status: "ERR",
      ok: false,
      note: timeout ? `超时（>${TIMEOUT_MS} ms）` : snippet(error?.cause?.message ?? error?.message ?? error),
    };
  }
  results.push({ label, ...out });
  const head = `${out.ok ? "ok  " : "FAIL"} ${label.padEnd(17)} ${String(out.status).padStart(3)}`;
  process.stdout.write(`${[head, out.note].filter(Boolean).join("  ").trimEnd()}\n`);
  return out.ok;
}

function countResponses(xml) {
  return (String(xml).match(/<(?:[A-Za-z0-9]+:)?response[\s>]/g) ?? []).length;
}

async function main() {
  process.stdout.write(`WebDAV smoke → ${base.href}\n`);
  process.stdout.write(`用户 ${USER} · 测试目录 ${DIR}/ · 载荷 ${SIZE} B\n`);

  await run("OPTIONS root", async () => {
    const res = await request("OPTIONS", rootUrl);
    const dav = res.headers.get("dav") ?? "";
    const out = await check(res, 200, dav ? `DAV: ${dav}` : "缺少 DAV 响应头");
    return { ...out, ok: out.ok && Boolean(dav) };
  });

  // 认证/限流不对时不再往下发请求：容器默认 5 次/5 分钟就限流，一个密码填错的
  // 烟测会把操作者自己的客户端一起锁在门外。
  const first = results.at(-1);
  authenticated = Number(first?.status) === 200;
  if (first && (Number(first.status) === 401 || Number(first.status) === 429)) {
    process.stdout.write("认证未通过，停止矩阵（再试会触发认证限流，先核对 URL/用户名/密码）\n");
    return;
  }

  await run("PROPFIND d0", async () => {
    const res = await request("PROPFIND", rootUrl, { headers: { depth: "0", "content-type": "application/xml; charset=utf-8" }, body: PROP });
    const out = await check(res, 207);
    if (!out.ok) return out;
    const n = countResponses(await res.text());
    return { ...out, ok: n === 1, note: `${n} 个 response（期望 1）` };
  });

  await run("PROPFIND d1", async () => {
    const res = await request("PROPFIND", rootUrl, { headers: { depth: "1", "content-type": "application/xml; charset=utf-8" }, body: PROP });
    const out = await check(res, 207);
    if (!out.ok) return out;
    const n = countResponses(await res.text());
    return { ...out, ok: n >= 1, note: `${n} 个 response（根 + 成员）` };
  });

  await run("PROPFIND nodepth", async () => {
    const res = await request("PROPFIND", rootUrl, { headers: { "content-type": "application/xml; charset=utf-8" }, body: PROP });
    const text = await res.text();
    const ok = res.status === 403 && /propfind-finite-depth/.test(text);
    return {
      status: res.status,
      ok,
      note: ok ? "缺省 Depth（=infinity）被拒" : [hint(res.status, text), snippet(text)].filter(Boolean).join(" · "),
    };
  });

  await run("MKCOL", async () => {
    const res = await request("MKCOL", dirUrl);
    return check(res, 201);
  });

  await run("PUT 1MiB", async () => {
    const res = await request("PUT", fileUrl, { headers: { "content-type": "application/octet-stream" }, body: PAYLOAD });
    return check(res, 201, `${SIZE} B`);
  });

  await run("HEAD", async () => {
    const res = await request("HEAD", fileUrl);
    if (res.status !== 200) return check(res, 200);
    const length = Number(res.headers.get("content-length") ?? -1);
    return { status: res.status, ok: length === SIZE, note: `content-length ${length === -1 ? "缺失" : length}（期望 ${SIZE}）` };
  });

  await run("GET", async () => {
    const res = await request("GET", fileUrl);
    if (res.status !== 200) return check(res, 200);
    const got = Buffer.from(await res.arrayBuffer());
    const sha = createHash("sha256").update(got).digest("hex");
    const same = got.length === SIZE && sha === PAYLOAD_SHA;
    return { status: res.status, ok: same, note: `${got.length} B · sha256 ${same ? "一致" : "不一致"}` };
  });

  await run("GET range 0-1023", async () => {
    const res = await request("GET", fileUrl, { headers: { range: "bytes=0-1023" } });
    if (res.status === 206) {
      const got = Buffer.from(await res.arrayBuffer());
      const ok = got.length === 1024 && got.equals(PAYLOAD.subarray(0, 1024));
      return { status: 206, ok, note: `${got.length} B · content-range ${res.headers.get("content-range") ?? "缺失"}` };
    }
    if (res.status === 200) {
      const got = Buffer.from(await res.arrayBuffer());
      // 明确写出来：服务端忽略了 Range，整份返回。不是静默通过。
      return { status: 200, ok: true, note: `200 fallback：Range 被忽略，收到整份 ${got.length} B` };
    }
    return check(res, [206, 200]);
  });

  // RFC 4918 says a new target answers 201, but WsgiDAV 4.4 hard-codes 204
  // whenever the provider handles the copy or the move itself (`_copy_or_move`
  // computes success_code and then ignores it), and our provider does. Both are
  // success; anything else is a failure with the server's own words attached.
  await run("COPY", async () => {
    const res = await request("COPY", fileUrl, { headers: { destination: copyUrl, depth: "0" } });
    return check(res, [201, 204], "→ copy.bin（201/204 都算成功）");
  });

  await run("MOVE", async () => {
    const res = await request("MOVE", copyUrl, { headers: { destination: movedUrl } });
    return check(res, [201, 204], "copy.bin → moved.bin（201/204 都算成功）");
  });

  await run("PROPPATCH dead", async () => {
    const res = await request("PROPPATCH", movedUrl, {
      headers: { "content-type": "application/xml; charset=utf-8" },
      body: PROPPATCH_BODY,
    });
    const out = await check(res, 207);
    if (!out.ok) return out;
    const read = await request("PROPFIND", movedUrl, { headers: { depth: "0", "content-type": "application/xml; charset=utf-8" }, body: PROP_TAG });
    const xml = await read.text();
    const stored = read.status === 207 && xml.includes(DEAD_VALUE);
    return {
      status: 207,
      ok: stored,
      note: stored ? "PROPPATCH 207 · PROPFIND 读回该属性" : `PROPPATCH 207 但读回失败（PROPFIND ${read.status}）`,
    };
  });

  let token = "";
  await run("LOCK", async () => {
    const res = await request("LOCK", movedUrl, {
      headers: { "content-type": "application/xml; charset=utf-8", depth: "0", timeout: "Second-3600" },
      body: LOCK_BODY,
    });
    const out = await check(res, [200, 201]);
    if (!out.ok) return out;
    const header = res.headers.get("lock-token") ?? "";
    const match = header.match(/^<(?<token>.+)>$/);
    token = match?.groups?.token ?? "";
    return { ...out, ok: Boolean(token), note: token ? "Lock-Token 已解析" : "响应没有 Lock-Token 头" };
  });

  await run("UNLOCK", async () => {
    if (!token) return { status: "-", ok: false, note: "上一行没有 Lock-Token，跳过解锁（文件可能仍被锁）" };
    const res = await request("UNLOCK", movedUrl, { headers: { "lock-token": `<${token}>` } });
    return check(res, 204);
  });

  await run("DELETE moved", async () => {
    const res = await request("DELETE", movedUrl, { headers: { depth: "0" } });
    return check(res, 204);
  });

  await run("DELETE payload", async () => {
    const res = await request("DELETE", fileUrl, { headers: { depth: "0" } });
    return check(res, 204);
  });
}

// 清场：只动本脚本自己建的目录。404 说明已经删掉了，也算干净。
async function cleanup() {
  if (!authenticated) {
    process.stdout.write("cleanup 跳过：认证没通过，没有建过目录\n");
    return true;
  }
  if (KEEP) {
    process.stdout.write(`cleanup 跳过（--keep）：${DIR}/ 留在凭据根路径下\n`);
    return true;
  }
  const res = await request("DELETE", dirUrl, { headers: { depth: "infinity" } });
  if (res.status === 204 || res.status === 404) {
    process.stdout.write(`cleanup ${DIR}/ → ${res.status}（目录已删）\n`);
    return true;
  }
  const text = await why(res);
  process.stdout.write(`cleanup FAIL ${DIR}/ → ${res.status} ${[hint(res.status, text), text].filter(Boolean).join(" · ")}\n`);
  process.stdout.write(`  残留目录需手工删：${dirUrl}\n`);
  return false;
}

let cleaned = false;
try {
  await main();
} finally {
  try {
    cleaned = await cleanup();
  } catch (error) {
    cleaned = false;
    process.stdout.write(`cleanup ERR ${snippet(error?.message ?? error)}\n`);
  }
}

const failed = results.filter((row) => !row.ok);
process.stdout.write(`\n${results.length - failed.length}/${results.length} 步符合预期\n`);
for (const row of failed) process.stdout.write(`  失败：${row.label} → ${row.status}\n`);
if (!cleaned) process.stdout.write("  失败：测试目录没有删掉\n");
process.exitCode = failed.length || !cleaned ? 1 : 0;
