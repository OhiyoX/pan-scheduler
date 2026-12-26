import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createHttpServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../../src/db/index.mjs";
import * as settings from "../../src/db/repositories/settings.mjs";
import * as users from "../../src/db/repositories/users.mjs";
import { hashPassword } from "../../src/auth/crypto.mjs";
import { createServer } from "../../src/web/server.mjs";
import { createNotifier } from "../../src/util/notify.mjs";
import { listenFetchable } from "../helpers/listen.mjs";

const config = { appSecret: "x".repeat(40), sessionTtlMs: 3600_000, port: 0 };
const PASSWORD = "pw";

async function start(t, services = {}) {
  const dir = mkdtempSync(join(tmpdir(), "web-"));
  let opened = null;
  let server = null;
  // 无论用例在哪一步失败，都要关服务器、关库、删临时目录。
  t.after(async () => {
    if (server) {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
    opened?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  opened = openDb({ path: join(dir, "hub.db") });
  settings.set(opened.db, "admin_password", hashPassword(PASSWORD));
  const app = createServer({ config, db: opened.db, services });
  server = await listenFetchable(app);
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    port: server.address().port,
    db: opened.db,
  };
}

function submitLogin(base, { username = "admin", password = PASSWORD, body } = {}) {
  return fetch(`${base}/login`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: body ?? new URLSearchParams({ username, password }),
  });
}

async function signIn(base) {
  const res = await submitLogin(base);
  assert.equal(res.status, 302, "login with the bootstrapped password succeeds");
  return res.headers.get("set-cookie").split(";")[0];
}

function csrfFrom(html) {
  return html.match(/name="csrf" value="([^"]*)"/)?.[1];
}

// Raw request so the client cannot normalise `..` away before it reaches us.
function rawGet(port, path) {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method: "GET" }, (res) => {
      res.resume();
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers }));
    });
    req.on("error", reject);
    req.end();
  });
}

// Raw streamed POST with no content-length, so the cap must be enforced on bytes.
function streamPost(port, path, total) {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1", port, path, method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => { body += chunk; });
        res.on("end", () => resolve({ status: res.statusCode, body }));
      },
    );
    req.on("error", (err) => {
      // A reset after the response arrived is not a test failure.
      if (err.code !== "ECONNRESET" && err.code !== "EPIPE") reject(err);
    });
    const chunk = "x".repeat(64 * 1024);
    let sent = 0;
    const pump = () => {
      while (sent < total) {
        sent += chunk.length;
        if (!req.write(chunk)) {
          req.once("drain", pump);
          return;
        }
      }
      req.end();
    };
    pump();
  });
}

test("healthz is public and the dashboard requires a session", async (t) => {
  const { base } = await start(t);

  const health = await fetch(`${base}/healthz`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: "ok" });

  const page = await fetch(`${base}/`, { redirect: "manual" });
  assert.equal(page.status, 302);
  assert.equal(page.headers.get("location"), "/login");
});

test("login page renders a labelled form with a csrf field", async (t) => {
  const { base } = await start(t);

  const res = await fetch(`${base}/login`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /^text\/html/);
  const html = await res.text();
  assert.match(html, /<form[^>]*method="post"[^>]*action="\/login"/);
  assert.match(html, /name="csrf"/);
  assert.match(html, /网盘调度器/);
  assert.match(html, /<label for="username">[\s\S]*?<input[^>]*id="username"/);
  assert.match(html, /<label for="password">[\s\S]*?<input[^>]*id="password"/);
  // No session yet: the brand is plain text, not a link that bounces back here.
  assert.doesNotMatch(html, /<a class="brand"/);
});

test("login rejects a cross-site origin but accepts its own", async (t) => {
  const { base } = await start(t);
  const form = () => new URLSearchParams({ username: "admin", password: PASSWORD });
  const headers = { "content-type": "application/x-www-form-urlencoded" };

  const crossSite = await fetch(`${base}/login`, {
    method: "POST",
    redirect: "manual",
    headers: { ...headers, origin: "http://evil.example" },
    body: form(),
  });
  assert.equal(crossSite.status, 403);

  const sameSite = await fetch(`${base}/login`, {
    method: "POST",
    redirect: "manual",
    headers: { ...headers, origin: base },
    body: form(),
  });
  assert.equal(sameSite.status, 302);
});

test("wrong password is rejected and the correct password sets a session cookie", async (t) => {
  const { base } = await start(t);

  const bad = await submitLogin(base, { password: "wrong" });
  assert.equal(bad.status, 401);
  const errorPage = await bad.text();
  assert.match(errorPage, /用户名或密码错误/);
  assert.match(errorPage, /role="alert"/);

  const ok = await submitLogin(base);
  assert.equal(ok.status, 302);
  assert.equal(ok.headers.get("location"), "/");
  const cookie = ok.headers.get("set-cookie");
  assert.match(cookie, /^bp_session=/);
  assert.match(cookie, /HttpOnly/i);
  assert.match(cookie, /SameSite=Lax/i);
});

test("authenticated dashboard renders and a tampered session is refused", async (t) => {
  const { base } = await start(t);
  const cookie = await signIn(base);

  const page = await fetch(`${base}/`, { headers: { cookie } });
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /网盘调度器/);
  assert.match(html, /概览/);
  assert.match(html, /aria-current="page"/);
  // Signed in: the brand still links home.
  assert.match(html, /<a class="bar brand" href="\/">/);

  const tampered = `${cookie.slice(0, -4)}${cookie.endsWith("AAAA") ? "BBBB" : "AAAA"}`;
  const res = await fetch(`${base}/`, { headers: { cookie: tampered }, redirect: "manual" });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), "/login");
  assert.match(res.headers.get("set-cookie") ?? "", /^bp_session=;/);
  assert.match(res.headers.get("set-cookie") ?? "", /Max-Age=0/);
});

test("login sets a 4 h cookie for admin and a 12 h cookie for a normal user", async (t) => {
  const { base, db } = await start(t);
  users.create(db, {
    username: "alice", displayName: "Alice", passwordHash: hashPassword("user-pw"),
  });

  const admin = await submitLogin(base);
  assert.equal(admin.status, 302);
  assert.match(admin.headers.get("set-cookie"), /Max-Age=14400(?:;|$)/);

  const user = await submitLogin(base, { username: "alice", password: "user-pw" });
  assert.equal(user.status, 302);
  assert.match(user.headers.get("set-cookie"), /Max-Age=43200(?:;|$)/);
});

test("logout requires the session csrf token and clears the cookie", async (t) => {
  const { base } = await start(t);
  const cookie = await signIn(base);
  const page = await fetch(`${base}/`, { headers: { cookie } });
  const csrf = csrfFrom(await page.text());
  assert.ok(csrf, "dashboard includes a csrf token");

  const wrong = await fetch(`${base}/logout`, {
    method: "POST",
    redirect: "manual",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ csrf: "not-the-token" }),
  });
  assert.equal(wrong.status, 403);

  const missing = await fetch(`${base}/logout`, {
    method: "POST",
    redirect: "manual",
    headers: { cookie },
  });
  assert.equal(missing.status, 403);

  const ok = await fetch(`${base}/logout`, {
    method: "POST",
    redirect: "manual",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ csrf }),
  });
  assert.equal(ok.status, 302);
  assert.equal(ok.headers.get("location"), "/login");
  const cleared = ok.headers.get("set-cookie");
  assert.match(cleared, /^bp_session=;/);
  assert.match(cleared, /Max-Age=0/i);
});

test("assets are served from the whitelist and traversal is refused", async (t) => {
  const { base, port } = await start(t);

  const css = await fetch(`${base}/assets/app.css`);
  assert.equal(css.status, 200);
  assert.match(css.headers.get("content-type"), /^text\/css/);

  const js = await fetch(`${base}/assets/app.js`);
  assert.equal(js.status, 200);
  assert.match(js.headers.get("content-type"), /javascript/);

  assert.equal((await rawGet(port, "/assets/..%2fserver.mjs")).status, 404);
  assert.equal((await rawGet(port, "/assets/../server.mjs")).status, 404);
  assert.equal((await rawGet(port, "/assets/..\\server.mjs")).status, 404);
  assert.equal((await rawGet(port, "/assets/nope.css")).status, 404);

  const cookie = await signIn(base);
  const unknown = await fetch(`${base}/no-such-page`, { headers: { cookie } });
  assert.equal(unknown.status, 404);
  assert.match(unknown.headers.get("content-type"), /text\/html/);
  assert.match(await unknown.text(), /页面不存在/);

  const unknownApi = await fetch(`${base}/api/v1/nope`, { headers: { cookie } });
  assert.equal(unknownApi.status, 404);
  assert.equal((await unknownApi.json()).error, "NOT_FOUND");
});

test("repeated login failures are rate limited per client IP", async (t) => {
  const { base } = await start(t);

  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const res = await submitLogin(base, { password: "wrong" });
    assert.equal(res.status, 401, `attempt ${attempt} is still answered`);
  }

  const limited = await submitLogin(base, { password: "wrong" });
  assert.equal(limited.status, 429);
  assert.match(await limited.text(), /登录失败次数过多/);
  assert.ok(Number(limited.headers.get("retry-after")) > 0);

  // Even the right password has to wait out the window.
  assert.equal((await submitLogin(base)).status, 429);
});

test("a successful login clears the failure counter", async (t) => {
  const { base } = await start(t);

  for (let attempt = 1; attempt <= 4; attempt += 1) {
    assert.equal((await submitLogin(base, { password: "wrong" })).status, 401);
  }
  assert.equal((await submitLogin(base)).status, 302);

  for (let attempt = 1; attempt <= 5; attempt += 1) {
    assert.equal((await submitLogin(base, { password: "wrong" })).status, 401);
  }
  assert.equal((await submitLogin(base, { password: "wrong" })).status, 429);
});

test("oversized form bodies are rejected with 413", async (t) => {
  const { base } = await start(t);

  const res = await submitLogin(base, {
    body: new URLSearchParams({ username: "admin", password: "x".repeat(1024 * 1024) }),
  });
  assert.equal(res.status, 413);
  assert.equal((await res.json()).error, "PAYLOAD_TOO_LARGE");
});

test("a streamed body over 1 MiB is rejected with 413 without a content-length", async (t) => {
  const { port } = await start(t);

  const res = await streamPost(port, "/login", 2 * 1024 * 1024);
  assert.equal(res.status, 413);
  assert.deepEqual(JSON.parse(res.body), {
    error: "PAYLOAD_TOO_LARGE",
    message: "请求体超过 1 MiB 限制",
  });
});

test("an unexpected route error is logged but never echoed to the client", async (t) => {
  const routes = [{
    method: "GET",
    match: (path) => path === "/boom",
    handler: async () => {
      throw new Error("SECRET detail /data/hub.db");
    },
  }];
  const { base } = await start(t, { routes });
  const cookie = await signIn(base);

  const res = await fetch(`${base}/boom`, { headers: { cookie } });
  assert.equal(res.status, 500);
  assert.match(res.headers.get("content-type"), /^application\/json/);
  const text = await res.text();
  assert.equal(text, '{"error":"INTERNAL","message":"服务器内部错误"}');
  assert.ok(!text.includes("SECRET"), "no exception message in the body");
  assert.ok(!text.includes("/data"), "no filesystem path in the body");
  assert.ok(!text.includes("Error"), "no exception class in the body");
});

test("authenticated routes receive session, csrf, form, db, config and services", async (t) => {
  let seen = null;
  const routes = [{
    method: "POST",
    match: (path) => path === "/echo",
    handler: async ({ res, form, session, csrf, db, config: cfg, services, url }) => {
      const fields = await form();
      seen = {
        name: fields.get("name"),
        user: session.username,
        csrf,
        hasDb: typeof db.prepare === "function",
        hasConfig: cfg === config,
        hasServices: Boolean(services),
        path: url.pathname,
      };
      res.writeHead(204);
      res.end();
    },
  }];
  const { base } = await start(t, { routes });
  const cookie = await signIn(base);
  const page = await fetch(`${base}/`, { headers: { cookie } });
  const token = csrfFrom(await page.text());

  const res = await fetch(`${base}/echo`, {
    method: "POST",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ csrf: token, name: "hello" }),
  });
  assert.equal(res.status, 204);
  assert.deepEqual(seen, {
    name: "hello",
    user: "admin",
    csrf: token,
    hasDb: true,
    hasConfig: true,
    hasServices: true,
    path: "/echo",
  });
});

test("notifier without a url resolves without network traffic", async () => {
  const logs = [];
  const notifier = createNotifier({ webhookUrl: "", log: (event, fields) => logs.push({ event, fields }) });
  await notifier.send({ event: "run.finished" });
  assert.deepEqual(logs, []);
});

test("notifier redacts the payload before posting", async (t) => {
  const received = [];
  const receiver = createHttpServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      received.push({ headers: req.headers, body });
      res.writeHead(202, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise((resolve) => receiver.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    receiver.closeAllConnections?.();
    await new Promise((resolve) => receiver.close(resolve));
  });

  const logs = [];
  const notifier = createNotifier({
    webhookUrl: `http://127.0.0.1:${receiver.address().port}/hook`,
    log: (event, fields) => logs.push({ event, fields }),
  });
  await notifier.send({ event: "account.check", password: "secret-value", cookie: "BDUSS=raw-cookie" });

  assert.equal(received.length, 1);
  assert.match(received[0].headers["content-type"], /^application\/json/);
  const payload = JSON.parse(received[0].body);
  assert.equal(payload.event, "account.check");
  assert.equal(payload.password, "[REDACTED]");
  assert.equal(payload.cookie, "[REDACTED]");
  assert.ok(!received[0].body.includes("secret-value"));
  assert.ok(!received[0].body.includes("raw-cookie"));
  assert.deepEqual(logs, []);
});

test("notifier logs a warning instead of throwing when delivery fails", async (t) => {
  const failing = createHttpServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(500, { "content-type": "application/json" });
      res.end('{"error":"boom"}');
    });
  });
  await new Promise((resolve) => failing.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    failing.closeAllConnections?.();
    await new Promise((resolve) => failing.close(resolve));
  });

  const logs = [];
  const notifier = createNotifier({
    webhookUrl: `http://127.0.0.1:${failing.address().port}/hook`,
    log: (event, fields) => logs.push({ event, fields }),
  });
  await assert.doesNotReject(() => notifier.send({ event: "run.failed" }));
  assert.equal(logs.length, 1);
  assert.equal(logs[0].event, "notify.failed");
  assert.equal(logs[0].fields.status, 500);

  // A refused connection must not escape either.
  const probe = createHttpServer(() => {});
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const deadPort = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const closed = createNotifier({
    webhookUrl: `http://127.0.0.1:${deadPort}/hook`,
    log: (event, fields) => logs.push({ event, fields }),
  });
  await assert.doesNotReject(() => closed.send({ event: "run.failed" }));
  assert.equal(logs.length, 2);
  assert.equal(logs[1].event, "notify.failed");
});
