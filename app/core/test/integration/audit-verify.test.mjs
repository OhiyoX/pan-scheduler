import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../../src/db/index.mjs";
import * as settings from "../../src/db/repositories/settings.mjs";
import * as users from "../../src/db/repositories/users.mjs";
import * as audit from "../../src/db/repositories/audit.mjs";
import { createSession } from "../../src/auth/session.mjs";
import { hashPassword } from "../../src/auth/crypto.mjs";
import { createServer } from "../../src/web/server.mjs";
import { createAuditRoutes } from "../../src/web/routes/audit.mjs";
import { listenFetchable } from "../helpers/listen.mjs";

const PASSWORD = "pw-audit";
const config = { appSecret: "x".repeat(40), sessionTtlMs: 3600_000, port: 0 };

async function start(t) {
  const dir = mkdtempSync(join(tmpdir(), "audit-verify-"));
  let opened = null;
  let server = null;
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
  const app = createServer({
    config,
    db: opened.db,
    services: { routes: createAuditRoutes() },
  });
  server = await listenFetchable(app);
  return { base: `http://127.0.0.1:${server.address().port}`, db: opened.db };
}

async function signIn(base) {
  const res = await fetch(`${base}/login`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ username: "admin", password: PASSWORD }),
  });
  assert.equal(res.status, 302);
  return res.headers.get("set-cookie").split(";")[0];
}

function csrfFrom(html) {
  return html.match(/name="csrf" value="([^"]*)"/)?.[1];
}

test("the audit page offers a chain check and renders its result", async (t) => {
  const { base, db } = await start(t);
  audit.write(db, { actor: "admin", action: "mcp.call", payload: { tool: "list_files" } });
  const cookie = await signIn(base);

  const page = await fetch(`${base}/audit`, { headers: { cookie } });
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /action="\/audit\/verify"/);
  assert.match(html, /校验链/);
  const csrf = csrfFrom(html);
  assert.ok(csrf);

  const ok = await fetch(`${base}/audit/verify`, {
    method: "POST",
    redirect: "manual",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ csrf, action: "mcp.", actor: "", result: "", page: "1" }),
  });
  assert.equal(ok.status, 200);
  const okHtml = await ok.text();
  assert.match(okHtml, /链完整：已校验 1 行。/);
  // The filter survives verification instead of silently widening the view.
  assert.match(okHtml, /name="action" value="mcp\."/);

  db.prepare("UPDATE audit_log SET payload_json='{}' WHERE id=1").run();
  const bad = await fetch(`${base}/audit/verify`, {
    method: "POST",
    redirect: "manual",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ csrf, action: "", actor: "", result: "", page: "1" }),
  });
  assert.equal(bad.status, 200);
  assert.match(await bad.text(), /第 1 行内容与哈希不一致/);
});

test("a missing chain head renders as a fail-closed result", async (t) => {
  const { base, db } = await start(t);
  audit.write(db, { actor: "admin", action: "mcp.call", payload: {} });
  settings.remove(db, "audit_chain_head");
  const cookie = await signIn(base);

  const page = await fetch(`${base}/audit`, { headers: { cookie } });
  const csrf = csrfFrom(await page.text());
  const res = await fetch(`${base}/audit/verify`, {
    method: "POST",
    redirect: "manual",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ csrf }),
  });
  assert.equal(res.status, 200);
  assert.match(await res.text(), /链头缺失/);
});

test("the chain check requires a valid CSRF token", async (t) => {
  const { base } = await start(t);
  const cookie = await signIn(base);
  const res = await fetch(`${base}/audit/verify`, {
    method: "POST",
    redirect: "manual",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ csrf: "wrong" }),
  });
  assert.equal(res.status, 403);
});

test("a normal user cannot reach the audit page or its check", async (t) => {
  const { base, db } = await start(t);
  const id = users.create(db, {
    username: "alice",
    displayName: "Alice",
    passwordHash: hashPassword("alice-password-1"),
  });
  const { cookieValue } = createSession(db, config, `user:${id}`, { revision: 1 });
  const cookie = `bp_session=${cookieValue}`;

  for (const [path, method] of [["/audit", "GET"], ["/audit/verify", "POST"]]) {
    const res = await fetch(`${base}${path}`, {
      method,
      redirect: "manual",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: method === "POST" ? new URLSearchParams({ csrf: "" }) : undefined,
    });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get("location"), "/account");
  }
});
