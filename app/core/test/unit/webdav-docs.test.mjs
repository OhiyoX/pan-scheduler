// The WebDAV user doc and the smoke script are what an operator reaches for
// right after the deploy. A doc that omits the HTTPS rule, the Depth rule or a
// provider limit sends them into a 403 they cannot explain; a smoke script that
// leaks the password, needs a package, or silently passes a refused delete is
// worse than no script. These assertions pin the facts that make both usable.

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { repoRoot } from "../helpers/repo-root.mjs";

const ROOT = repoRoot;
const read = (relative) => readFileSync(join(ROOT, relative), "utf8");

const doc = read("docs/webdav.md");
const readme = read("README.md");
const scriptPath = join(ROOT, "app/core/scripts/webdav-smoke.mjs");
const script = readFileSync(scriptPath, "utf8");

// Both of these exit before the first request, so no network is involved.
function runScript(env) {
  const clean = { ...process.env };
  for (const key of ["WEBDAV_URL", "WEBDAV_USER", "WEBDAV_PASS", "WEBDAV_ALLOW_HTTP"]) delete clean[key];
  try {
    const stdout = execFileSync(process.execPath, [scriptPath], {
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000,
      env: { ...clean, ...env },
    });
    return { status: 0, stdout, stderr: "" };
  } catch (error) {
    return { status: error.status, stdout: String(error.stdout ?? ""), stderr: String(error.stderr ?? "") };
  }
}

test("the doc states the endpoint form and how a credential is created", () => {
  assert.match(doc, /\/dav\/<用户名>\//, "the endpoint format is the first thing a client needs");
  assert.match(doc, /\/webdav/, "the doc must say where a credential is created");
  assert.match(doc, /查看密码/, "the password remains viewable from the credential list");
  assert.match(doc, /只读/, "read-only is a per-credential switch");
  assert.match(doc, /根路径/, "each credential is bound to a root path");
  assert.match(doc, /scrypt/, "users.json holds a hash, not a password");
});

test("the doc keeps the two refusals an operator will hit", () => {
  assert.match(doc, /WEBDAV_ALLOW_HTTP=1/, "the LAN-only plain-HTTP exception must be documented");
  assert.match(doc, /基本|Basic/, "the doc must say Basic Auth is the auth scheme");
  assert.match(doc, /X-Forwarded-Proto/, "the scheme is judged from the proxy header");
  assert.match(doc, /Depth: 0/);
  assert.match(doc, /Depth: 1/);
  assert.match(doc, /infinity/);
  assert.match(doc, /propfind-finite-depth/, "a missing Depth is the same refusal, with this error body");
  assert.match(doc, /403/);
});

test("the doc names the temp directories and their lifetime", () => {
  assert.match(doc, /\/data\/tmp\/webdav/, "uploads spool to the shared temp directory");
  assert.match(doc, /\.webdav/, "downloads stage under /downloads/.webdav");
  assert.match(doc, /3600|1 小时/, "staged downloads are removed after about one hour");
});

test("the doc reports the provider limits instead of promising success", () => {
  assert.match(doc, /SECURITY_VERIFICATION/, "Baidu's errno 132 surfaces as this code");
  assert.match(doc, /短信/, "the SMS check is the reason a delete can fail");
  assert.match(doc, /回收站/, "a Baidu delete goes to the recycle bin");
  assert.match(doc, /删除先确认/, "provider delete behaviour is stated instead of promising undo");
});

test("the doc states the caching and the missing stream optimisation", () => {
  assert.match(doc, /10 秒/, "the directory list cache is ten seconds");
  assert.match(doc, /直链|流式/, "direct links and streaming are not implemented yet");
  assert.match(doc, /首字节/, "the first byte waits for the adapter download to finish");
  assert.match(doc, /lastUsed|last_used_at/, "the deferred column must be named, not left a mystery");
  assert.match(doc, /enabled/, "the deferred flag must be named too");
  assert.match(doc, /deferred|延后/, "the doc must say this is a ruling, not an omission");
});

test("the doc names the audit actions and the secrets it never logs", () => {
  for (const action of ["webdav.credential.create", "webdav.credential.reveal", "webdav.put", "webdav.mkdir", "webdav.delete", "webdav.move", "webdav.copy"]) {
    assert.ok(doc.includes(action), `the audit action ${action} is missing`);
  }
  assert.match(doc, /不记录/, "the doc must list what is never logged");
  assert.match(doc, /Authorization/, "the Authorization header is never logged");
});

test("the doc links the files that actually exist", () => {
  for (const file of ["deploy/nginx-webdav.conf", "deploy/nginx-webdav-http.conf", "deploy/install-nas.sh", "app/core/scripts/webdav-smoke.mjs"]) {
    assert.ok(doc.includes(file), `the doc does not mention ${file}`);
    assert.ok(existsSync(join(ROOT, file)), `${file} is referenced but missing`);
  }
  assert.match(doc, /node app\/core\/scripts\/webdav-smoke\.mjs/, "the smoke script needs a runnable example");
});

test("the README links the WebDAV doc and says what it mounts", () => {
  assert.match(readme, /docs\/webdav\.md/);
  assert.match(readme, /\/dav\/<用户名>\//);
  assert.match(readme, /scripts\/webdav-smoke\.mjs/);
  assert.match(readme, /WEBDAV_ALLOW_HTTP=1/, "the README must not imply plain HTTP works");
});

test("the smoke script parses and covers the whole method matrix", () => {
  execFileSync(process.execPath, ["--check", scriptPath], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  for (const method of ["OPTIONS", "PROPFIND", "MKCOL", "PUT", "HEAD", "GET", "COPY", "MOVE", "PROPPATCH", "LOCK", "UNLOCK", "DELETE"]) {
    assert.ok(script.includes(`"${method}"`), `the matrix is missing ${method}`);
  }
  assert.match(script, /bytes=0-1023/, "a Range request is part of the matrix");
  assert.match(script, /lock-token/i, "the LOCK step must read the Lock-Token header");
  assert.match(script, /redirect: "manual"/, "a redirect must stay visible instead of replaying the password");
  assert.match(script, /finally/, "cleanup must run even when a step fails");
  assert.match(script, /SECURITY_VERIFICATION/, "a provider refusal must be explained, not passed");
});

// A copy-pasteable example that rclone rejects is worse than none: the backend
// type is `webdav`, and `other` only exists as the value of its `vendor` option.
test("the rclone example names the webdav backend", () => {
  assert.match(doc, /rclone config create pan webdav/, "the backend type must be `webdav`");
  assert.doesNotMatch(doc, /rclone config create \S+ other/, "`other` is a vendor value, not a backend");
  assert.match(doc, /vendor=other/, "generic servers need vendor=other");
  assert.match(doc, /rclone obscure/, "rclone stores an obscured password, not the plain one");
});

// The 403 an operator hits on a Baidu delete is an HTML page with one Chinese
// sentence in it. Neither the error code nor the one-shot verify link survives
// the container (CoreError keeps status/code/message only), so a doc that says
// "follow verify_url" sends them looking for a string that is not there.
test("the delete 403 does not promise a code or a link the client never sees", () => {
  assert.doesNotMatch(doc, /按返回的 `verify_url`/, "the DAV response carries no verify_url");
  assert.match(doc, /该操作需要百度人工安全校验（短信验证码）/, "the doc must quote the message the client really gets");
  assert.match(doc, /没有 `verify_url`|没有 `SECURITY_VERIFICATION`/, "the doc must say what is missing");
  assert.match(doc, /\/files/, "the link is only visible in the admin file browser");
  assert.match(doc, /去验证/, "the doc must name the button that carries the link");
  assert.match(doc, /CoreError/, "the doc must point at the place that drops the detail");
});

test("the smoke hint matches the message the gateway really sends", () => {
  assert.ok(
    script.includes("SECURITY_VERIFICATION|authwidget|errno.?132|人工安全校验|短信"),
    "the hint regex must include the Chinese security-check text, not only adapter codes",
  );
  assert.match(script, /\/files/, "the hint must send the operator to the page that has the link");
});

test("the README and the WebDAV doc agree about Baidu delete", () => {
  assert.doesNotMatch(readme, /暂不可用/, "Baidu delete is declared and works, not unavailable");
  assert.doesNotMatch(readme, /不声明 `own\.remove`/, "the adapter declares own.remove");
  assert.match(readme, /own\.remove/, "the README must state that own.remove is declared");
  assert.match(readme, /人工安全校验/, "the README must name the SMS check");
  assert.match(readme, /回收站/, "a Baidu delete goes to the recycle bin");
  assert.match(readme, /docs\/webdav\.md/, "the README must point at the doc for the detail");
});

// Task 4 measured the real stack: WsgiDAV 4.4 answers a provider-handled COPY
// and MOVE with 204, not the 201 RFC 4918 asks for. A smoke script that only
// accepted 201 would report two false failures on every run, and one that
// accepted anything would hide a real refusal.
test("COPY and MOVE accept both 201 and the 204 WsgiDAV really sends", () => {
  const accepted = script.match(/check\(res, \[201, 204\]/g) ?? [];
  assert.equal(accepted.length, 2, "the COPY and the MOVE step must each accept 201 and 204");
  assert.match(doc, /204/, "the doc must state the 204 deviation");
  assert.match(doc, /COPY/, "the doc must name the affected methods");
  assert.match(doc, /201/, "the doc must say which status RFC 4918 expects");
  assert.match(doc, /WsgiDAV 4\.4/, "the doc must name the source of the deviation");
});

test("the smoke script refuses to run without its variables and never echoes the password", () => {
  const bare = runScript({});
  assert.equal(bare.status, 2, "missing variables exit 2");
  assert.match(`${bare.stdout}${bare.stderr}`, /WEBDAV_URL/, "the usage line names the variables");

  const sentinel = "SMOKE-PASSWORD-SENTINEL-9f2c";
  const partial = runScript({ WEBDAV_USER: "alice", WEBDAV_PASS: sentinel });
  assert.equal(partial.status, 2);
  assert.ok(!partial.stdout.includes(sentinel) && !partial.stderr.includes(sentinel), "the password reached the output");

  const plain = runScript({ WEBDAV_URL: "http://127.0.0.1:9/dav/alice/", WEBDAV_USER: "alice", WEBDAV_PASS: sentinel });
  assert.equal(plain.status, 2, "plain HTTP without the LAN switch is refused before any request");
  assert.match(`${plain.stdout}${plain.stderr}`, /https/);
  assert.ok(!plain.stdout.includes(sentinel) && !plain.stderr.includes(sentinel), "the password reached the output");
});

test("the guide explains the all-accounts scope and its limits", () => {
  const doc = readFileSync(join(ROOT, "docs/webdav.md"), "utf8");
  assert.match(doc, /所有网盘/);
  assert.match(doc, /账号文件夹/);
  assert.match(doc, /跨账号/);
  assert.match(doc, /scope/);
});
