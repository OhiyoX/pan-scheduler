// Deployment wiring for the WebDAV gateway (Task 6).
//
// Docker is not available where this suite runs, so `docker compose config` is
// out of reach: the compose file is asserted as text. Each assertion names the
// failure it prevents, because a wrong mount or a missing timeout only shows up
// on the NAS after a deploy.

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { repoRoot } from "../helpers/repo-root.mjs";

const ROOT = repoRoot;
const read = (relative) => readFileSync(join(ROOT, relative), "utf8");

// Top-level service keys sit at two spaces; anything deeper belongs to them.
function serviceBlock(compose, name) {
  const lines = compose.split("\n");
  const start = lines.findIndex((line) => line === `  ${name}:`);
  assert.notEqual(start, -1, `docker-compose.yaml has no ${name} service`);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^ {2}[A-Za-z0-9_-]+:$/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join("\n");
}

const compose = read("docker-compose.yaml");
const webdav = serviceBlock(compose, "webdav");
const nginx = read("deploy/nginx-webdav.conf");
const nginxHttp = read("deploy/nginx-webdav-http.conf");
const install = read("deploy/install-nas.sh");
const envExample = read(".env.example");
const dockerignore = read("app/webdav/.dockerignore");
const coreIgnore = read("app/core/.dockerignore");

// The installer is one long script. These helpers lift individual shell
// functions out of it verbatim, so the parsing and the append can be exercised
// for real instead of only matched as text.
function bashFunction(name) {
  const marker = `${name}() {\n`;
  const at = install.indexOf(marker);
  assert.notEqual(at, -1, `${name}() is missing from deploy/install-nas.sh`);
  const end = install.indexOf("\n}\n", at);
  assert.notEqual(end, -1, `${name}() is not closed at column 0`);
  return install.slice(at, end + 3);
}

function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), "ps-webdav-deploy-"));
  mkdirSync(join(dir, "remote"));
  mkdirSync(join(dir, "tmp"));
  return dir;
}

function runBash(script, env, dir) {
  const file = join(dir, "harness.sh");
  writeFileSync(file, script);
  return execFileSync("bash", [file], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, TMPDIR: join(dir, "tmp"), ...env },
  });
}

const DOWNLOADS = "${DOWNLOADS_HOST_PATH:-/srv/pan-scheduler/downloads}";

test("compose runs four services, the webdav gateway among them", () => {
  for (const name of ["app", "webdav", "baidu-adapter", "quark-adapter"]) {
    assert.match(compose, new RegExp(`^ {2}${name}:$`, "m"), `${name} service is missing`);
  }
  assert.match(webdav, /dockerfile: \.\.\/\.\.\/deploy\/Dockerfile\.webdav/);
  assert.match(webdav, /image: pan-scheduler-webdav:v1/);
});

test("the webdav port is published on loopback by default", () => {
  // 5278 must never answer on 0.0.0.0: nginx is the only public door, and it
  // terminates TLS before Basic Auth happens.
  assert.match(
    webdav,
    /"\$\{WEBDAV_BIND:-127\.0\.0\.1\}:\$\{WEBDAV_PORT:-5278\}:8080"/,
    "the publish address must default to loopback and stay overridable",
  );
  // The default is what an ordinary install gets, so it is checked by value and
  // not only by the pattern above.
  const publish = webdav.split("\n").find((line) => line.includes(":8080\""));
  assert.ok(publish.includes("${WEBDAV_BIND:-127.0.0.1}"), `unexpected publish address: ${publish.trim()}`);
  assert.doesNotMatch(webdav, /^\s*-\s*"\$\{WEBDAV_PORT/m, "a bare port publish would bind 0.0.0.0");
  assert.doesNotMatch(webdav, /"0\.0\.0\.0:/, "the gateway must never be published on every interface");
  assert.doesNotMatch(webdav, /"\$\{WEBDAV_BIND\}/, "an unset WEBDAV_BIND must not become an empty address");
});

test(".env.example keeps WEBDAV_BIND on loopback and says when to change it", () => {
  assert.match(envExample, /^WEBDAV_BIND=127\.0\.0\.1$/m, "the documented default stays loopback");
  assert.match(envExample, /WEBDAV_BIND=10\.0\.0\.2/, "the LAN override needs a concrete example");
  assert.match(envExample, /10\.0\.0\.3/, "the example must name the other host's address");
  assert.match(envExample, /never publish this port to the internet/i);
  assert.doesNotMatch(envExample, /^WEBDAV_BIND=0\.0\.0\.0$/m);
  // The debug switch stays off: a LAN bind is not a licence for cleartext auth.
  assert.match(envExample, /^# WEBDAV_ALLOW_HTTP=1$/m);
  assert.doesNotMatch(envExample, /^WEBDAV_ALLOW_HTTP=1$/m);
});

test("the webdav mounts are the read-only data tree, the spool and .webdav", () => {
  assert.match(webdav, /- \.\/data:\/data:ro/, "the credentials file stays owned by the core");
  assert.match(webdav, /- \.\/data\/tmp:\/spool/, "PUT spool is shared with the core and adapters");
  // GET staging: the core writes <downloads>/.webdav and the gateway reads it.
  assert.ok(
    webdav.includes(`- "${DOWNLOADS}/.webdav:/downloads/.webdav:rw"`),
    "the nested rw mount for fetched files is missing",
  );
  assert.ok(
    webdav.includes(`- "${DOWNLOADS}:/downloads:ro"`),
    "the download root must stay read-only",
  );
  const rwMounts = webdav
    .split("\n")
    .filter((line) => line.includes(":/downloads") && /:rw"?$/.test(line.trim()));
  assert.equal(rwMounts.length, 1, "exactly one writable path under /downloads");
  assert.equal(
    webdav.match(/\.webdav:\/downloads\/\.webdav:rw/g)?.length,
    1,
    "the .webdav mount is declared once, with the exact container path",
  );
});

test("the webdav container stays hardened", () => {
  assert.match(webdav, /^ {4}read_only: true$/m);
  assert.match(webdav, /cap_drop:\n\s+- ALL/);
  assert.match(webdav, /- no-new-privileges:true/);
  assert.match(webdav, /^ {4}healthcheck:$/m);
  assert.match(webdav, /create_connection\(\('127\.0\.0\.1',8080\),3\)/);
  assert.match(webdav, /^ {4}mem_limit: 256m$/m);
});

test("the webdav service receives its token and speaks the core's paths", () => {
  assert.match(webdav, /DAV_INTERNAL_TOKEN: "\$\{WEBDAV_INTERNAL_TOKEN:\?WEBDAV_INTERNAL_TOKEN is required\}"/);
  assert.match(webdav, /DAV_CORE_URL: "http:\/\/app:5277"/);
  assert.match(webdav, /DAV_USERS_FILE: "\/data\/webdav\/users\.json"/);
  assert.match(webdav, /DAV_SPOOL: "\/spool\/webdav"/);
  // The container reads WEBDAV_ALLOW_HTTP straight from the process env, but it
  // has no env_file: .env, so compose has to pass the key through.
  assert.match(webdav, /WEBDAV_ALLOW_HTTP: "\$\{WEBDAV_ALLOW_HTTP:-0\}"/);
});

test("the webdav transfer limits are wired into the service", () => {
  // The core allows a transfer to run for 6 h (WEBDAV_TRANSFER_TIMEOUT_MS). This
  // HTTP client must outwait that, or a legal large transfer fails as 502.
  const coreTimeout = webdav.match(/DAV_CORE_TIMEOUT: "(\d+)"/);
  assert.ok(coreTimeout, "DAV_CORE_TIMEOUT is missing: the container cannot be tuned");
  assert.ok(
    Number(coreTimeout[1]) > 6 * 60 * 60,
    `DAV_CORE_TIMEOUT must exceed the 6 h core cap, got ${coreTimeout[1]}`,
  );
  // One PUT body, 2 GiB by default and overridable, matching UPLOAD_MAX_BYTES.
  assert.match(webdav, /DAV_MAX_UPLOAD_BYTES: "\$\{DAV_MAX_UPLOAD_BYTES:-2147483648\}"/);
  const appUpload = compose.match(/UPLOAD_MAX_BYTES: "\$\{UPLOAD_MAX_BYTES:-2147483648\}"/)
    ?? compose.match(/^UPLOAD_MAX_BYTES=2147483648$/m);
  assert.ok(appUpload || envExample.includes("UPLOAD_MAX_BYTES=2147483648"),
    "the two upload limits must name the same default");
});

test("nginx strips /dav/, forwards the client identity and never buffers a transfer", () => {
  assert.match(nginx, /location \/dav\/ \{/);
  assert.match(nginx, /proxy_pass http:\/\/127\.0\.0\.1:5278\/;/, "the trailing slash strips /dav/");
  for (const directive of [
    "client_max_body_size 0;",
    "proxy_request_buffering off;",
    "proxy_buffering off;",
  ]) {
    assert.ok(nginx.includes(directive), `${directive} is missing`);
  }
  // The proxy must not cut a transfer the core still allows: its read/write
  // timeouts have to cover the whole 6 h core hard cap, not the 1 h it had
  // before that cap existed. The connect timeout stays short.
  for (const [directive, seconds] of [["proxy_read_timeout", 21600], ["proxy_send_timeout", 21600]]) {
    const declared = nginx.match(new RegExp(`${directive} (\\d+)s;`));
    assert.ok(declared, `${directive} is missing`);
    assert.ok(
      Number(declared[1]) >= seconds,
      `${directive} must cover the 6 h core cap (${seconds}s), got ${declared[1]}s`,
    );
  }
  const connect = nginx.match(/proxy_connect_timeout (\d+)s;/);
  assert.ok(connect && Number(connect[1]) <= 60, "the connect timeout must stay short");
  for (const header of [
    "proxy_set_header Host $host;",
    "proxy_set_header X-Forwarded-Proto $scheme;",
    "proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;",
    "proxy_set_header Authorization $http_authorization;",
  ]) {
    assert.ok(nginx.includes(header), `${header} is missing`);
  }
});

test("nginx forces https instead of documenting the requirement only", () => {
  // Design requirement: nginx 强制跳转. The location block redirects a
  // cleartext client, and the plain-HTTP server block redirects before any
  // location is matched.
  assert.match(nginx, /if \(\$scheme = http\) \{\n\s+return 301 https:\/\/\$host\$request_uri;/);
  assert.match(nginxHttp, /^server \{$/m);
  assert.match(nginxHttp, /^ {4}listen 80;$/m);
  assert.match(nginxHttp, /^ {4}return 301 https:\/\/\$host\$request_uri;$/m);
  assert.match(nginxHttp, /server_name pan\.example\.com;/);
  // The plain block redirects only: proxying /dav/ there would serve the
  // gateway without TLS, whatever the redirect above says.
  assert.doesNotMatch(nginxHttp, /proxy_pass/);
  assert.doesNotMatch(nginxHttp, /^\s*location\s/m, "the plain block must not proxy anything");
  assert.doesNotMatch(nginxHttp, /WEBDAV_ALLOW_HTTP=1/);
});

test("nginx notes the Destination rewrite the gateway performs", () => {
  assert.match(nginx, /Destination/);
  assert.match(nginx, /strip/i);
  assert.match(nginx, /client copies the URL/);
});

test("install-nas.sh describes and checks four services", () => {
  assert.match(install, /four pan-scheduler services/);
  assert.doesNotMatch(install, /the three pan-scheduler services/);
  assert.match(install, /for svc in app webdav baidu-adapter quark-adapter; do/);
  assert.match(install, /pan-scheduler-\$\{svc\}-1/);
  assert.doesNotMatch(install, /for svc in app baidu-adapter quark-adapter; do/);
  assert.match(install, /app、webdav、baidu-adapter、quark-adapter 均为 healthy/);
  assert.match(install, /校验四个服务健康状态/);
});

test("install-nas.sh creates the .webdav staging directory before compose up", () => {
  assert.match(install, /WEBDAV_DOWNLOAD_DIR="\$\{DOWNLOADS_HOST_PATH%\/\}\/\.webdav"/);
  assert.match(install, /remote_sudo mkdir -p "\$\{WEBDAV_DOWNLOAD_DIR\}"/);
  assert.match(install, /remote_sudo chown 1002:10 "\$\{WEBDAV_DOWNLOAD_DIR\}"/);
  const mkdirAt = install.indexOf('remote_sudo mkdir -p "${WEBDAV_DOWNLOAD_DIR}"');
  const chownAt = install.indexOf('remote_sudo chown 1002:10 "${WEBDAV_DOWNLOAD_DIR}"');
  const upAt = install.indexOf("up -d --build --wait");
  assert.ok(mkdirAt > -1 && chownAt > mkdirAt, "mkdir and chown happen in that order");
  assert.ok(upAt > chownAt, "the directory must exist before the container mounts it");
});

test("install-nas.sh appends the webdav token before validating a remote .env", () => {
  const guardAt = install.indexOf("remote_sudo grep -q '^WEBDAV_INTERNAL_TOKEN='");
  const appendAt = install.indexOf("append_env_line WEBDAV_INTERNAL_TOKEN");
  const validateAt = install.indexOf('if ! validate_env <<< "$env_text"');
  assert.ok(guardAt > -1, "the token guard is missing");
  assert.ok(appendAt > guardAt, "the append call follows the guard");
  assert.ok(validateAt > appendAt, "the token is appended before the validation pass");
  assert.match(install, /WEBDAV_TOKEN="\$\(openssl rand -hex 32\)"/);
  // The privileged step reads a path, never stdin: sudo only consumes a
  // password line when it prompts, and a valid ticket makes `tee -a` append it.
  assert.match(install, /remote_sudo sh -c "cat '\$\{staging\}' >> '\$\{REMOTE_DIR\}\/\.env'; rm -f '\$\{staging\}'"/);
  assert.match(install, /printf '\\n%s=%s\\n' "\$key" "\$value" \| remote "cat > '\$\{staging\}'"/);
  assert.match(install, /staging="\$\(remote 'umask 077; mktemp/);
  assert.doesNotMatch(install, /cat >>/);
  // No executable line feeds content to `tee`, so no append reads stdin where
  // sudo might have left the password. Comments may name the rejected shape.
  for (const line of install.split("\n")) {
    if (/^\s*#/.test(line)) continue;
    assert.doesNotMatch(line, /\btee\b/, `stdin content is appended under sudo: ${line.trim()}`);
  }
  for (const line of install.split("\n")) {
    if (!line.includes("$WEBDAV_TOKEN")) continue;
    assert.ok(!/\bssh\b|\bsudo\b/.test(line), `the token value may reach argv: ${line.trim()}`);
  }
  // NASCODE is only ever piped to sudo -S inside remote_sudo, never mixed with
  // content that a non-prompting sudo would pass on to the command.
  for (const line of install.split("\n")) {
    if (/^\s*#/.test(line)) continue;
    if (!line.includes("NASCODE")) continue;
    assert.ok(
      !/tee|WEBDAV_INTERNAL_TOKEN|>>|append_env_line/.test(line),
      `NASCODE is mixed with .env content on one stdin: ${line.trim()}`,
    );
  }
});

test("the staged token append never puts the sudo password into .env", () => {
  const dir = sandbox();
  const script = [
    "set -euo pipefail",
    'say() { printf "%s\\n" "$*" >&2; }',
    `REMOTE_DIR=${JSON.stringify(join(dir, "remote"))}`,
    "NAS_HOST=nas",
    "DRY_RUN=0",
    'printf "APP_SECRET=keep-me\\n" > "$REMOTE_DIR/.env"',
    bashFunction("remote"),
    bashFunction("remote_sudo"),
    bashFunction("append_env_line"),
    // Local stand-ins for the remote side. `ssh` runs the command here; `sudo`
    // only drains the password line when SUDO_PROMPTS=1, which models the two
    // real cases: a fresh prompt, and an already valid ticket (or NOPASSWD)
    // where sudo passes the remaining stdin straight to the command.
    'ssh() { local _host="$1"; shift; eval "$*"; }',
    "sudo() {",
    '  local mode="$1"; shift',
    '  case "$mode" in',
    "    -n) ;;",
    "    -S)",
    "      shift",
    "      shift",
    '      if [ "${SUDO_PROMPTS:-1}" = "1" ]; then IFS= read -r _password || true; fi',
    "      ;;",
    "  esac",
    '  "$@"',
    "}",
    'append_env_line WEBDAV_INTERNAL_TOKEN "$TOKEN"',
    'cat "$REMOTE_DIR/.env"',
    `printf 'STAGED_LEFT=%s\\n' "$(find ${JSON.stringify(join(dir, "tmp"))} -maxdepth 1 -name 'pan-scheduler-env.*' | wc -l)"`,
  ].join("\n");
  const token = "a".repeat(64);
  const password = "nas-admin-s3cret";

  for (const [label, env] of [
    ["a prompting sudo", { SUDO_PROMPTS: "1", NASCODE: password }],
    ["a valid ticket (no prompt)", { SUDO_PROMPTS: "0", NASCODE: password }],
    ["passwordless sudo", {}],
  ]) {
    const out = runBash(script, { ...env, TOKEN: token }, dir);
    const lines = out.split("\n");
    assert.equal(
      lines.filter((line) => line === `WEBDAV_INTERNAL_TOKEN=${token}`).length,
      1,
      `${label}: the token line is appended exactly once`,
    );
    assert.ok(!out.includes(password), `${label}: the sudo password reached .env`);
    assert.ok(lines.includes("APP_SECRET=keep-me"), `${label}: the existing file is kept`);
    assert.ok(lines.includes("STAGED_LEFT=0"), `${label}: the staging file is removed`);
  }
});

test("env_value reads the key compose would read", () => {
  const dir = sandbox();
  const script = [
    "set -euo pipefail",
    bashFunction("env_value"),
    'plain="$(cat)"',
    'printf "%s" "$(env_value "$plain" DOWNLOADS_HOST_PATH)"',
  ].join("\n");
  const file = join(dir, "env_value.sh");
  writeFileSync(file, script);
  const valueOf = (text) =>
    execFileSync("bash", [file], { input: text, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
  const cases = [
    ["single quoted", "DOWNLOADS_HOST_PATH='/mnt/other/NAS'", "/mnt/other/NAS"],
    ["double quoted", 'DOWNLOADS_HOST_PATH="/mnt/other/NAS"', "/mnt/other/NAS"],
    ["bare", "DOWNLOADS_HOST_PATH=/mnt/other/NAS", "/mnt/other/NAS"],
    ["with other keys", "APP_SECRET=x\nDOWNLOADS_HOST_PATH=/mnt/a\nTZ=UTC", "/mnt/a"],
    ["commented line ignored", "# DOWNLOADS_HOST_PATH=/nope\nDOWNLOADS_HOST_PATH=/mnt/b", "/mnt/b"],
    ["last occurrence wins", "DOWNLOADS_HOST_PATH=/first\nDOWNLOADS_HOST_PATH=/second", "/second"],
    ["a sparse volume with spaces", "DOWNLOADS_HOST_PATH='/srv/pan scheduler/downloads'", "/srv/pan scheduler/downloads"],
    ["absent", "APP_SECRET=x", ""],
  ];
  for (const [label, text, expected] of cases) {
    assert.equal(valueOf(text), expected, label);
  }
});

test("install-nas.sh creates .webdav under the remote .env's DOWNLOADS_HOST_PATH", () => {
  assert.match(install, /env_value\(\) \{/);
  assert.match(install, /env_downloads="\$\(env_value "\$env_text" DOWNLOADS_HOST_PATH\)"/);
  assert.match(install, /DOWNLOADS_HOST_PATH="\$env_downloads"/);
  const readAt = install.indexOf('env_downloads="$(env_value "$env_text" DOWNLOADS_HOST_PATH)"');
  const applyAt = install.indexOf('DOWNLOADS_HOST_PATH="$env_downloads"');
  const buildAt = install.indexOf('WEBDAV_DOWNLOAD_DIR="${DOWNLOADS_HOST_PATH%/}/.webdav"');
  const mkdirAt = install.indexOf('remote_sudo mkdir -p "${WEBDAV_DOWNLOAD_DIR}"');
  assert.ok(readAt > -1 && applyAt > readAt, "the remote value is read once and applied");
  assert.ok(buildAt > applyAt, "the .webdav path is built after the remote value is applied");
  assert.ok(mkdirAt > buildAt, "mkdir runs after the path is built");
  // The .env is validated before its value is trusted.
  assert.ok(readAt > install.indexOf('if ! validate_env <<< "$env_text"'));
});

test("install-nas.sh rejects a missing, placeholder or short webdav token", () => {
  assert.match(install, /WEBDAV_INTERNAL_TOKEN\) webdav_token="\$value"/);
  assert.match(install, /缺少或为空 WEBDAV_INTERNAL_TOKEN/);
  assert.match(install, /WEBDAV_INTERNAL_TOKEN 不足 32 字节/);
  // A replace- value is refused for every key, WEBDAV_INTERNAL_TOKEN included.
  assert.match(install, /replace-\*/);
  const lenCheckAt = install.indexOf("WEBDAV_INTERNAL_TOKEN 不足 32 字节");
  const publicBaseUrlAt = install.indexOf('if [ -z "$public_base_url" ]; then');
  assert.ok(lenCheckAt > -1 && publicBaseUrlAt > lenCheckAt, "the token checks run inside validate_env");
});

test("install-nas.sh keeps DRY_RUN harmless and mentions the new steps", () => {
  assert.match(install, /\[dry-run\] if \$\{REMOTE_DIR\}\/\.env exists: append WEBDAV_INTERNAL_TOKEN/);
  assert.match(install, /\[dry-run\] docker inspect -f '\{\{\.State\.Health\.Status\}\}' pan-scheduler-\{app,webdav,baidu-adapter,quark-adapter\}-1/);
  // mkdir and chown go through remote_sudo, which prints instead of acting.
  assert.match(install, /if \[ "\$DRY_RUN" = "1" \]; then[\s\S]*?\[dry-run\] ssh \$\{NAS_HOST\} sudo/);
});

test("deploy/install-nas.sh parses", () => {
  assert.doesNotThrow(() => execFileSync("bash", ["-n", join(ROOT, "deploy/install-nas.sh")], { stdio: "pipe" }));
});

test(".env.example documents the webdav keys without a real secret", () => {
  const tokenLine = envExample.split("\n").find((line) => line.startsWith("WEBDAV_INTERNAL_TOKEN="));
  assert.ok(tokenLine, "WEBDAV_INTERNAL_TOKEN is missing from .env.example");
  const value = tokenLine.slice("WEBDAV_INTERNAL_TOKEN=".length).replace(/^'|'$/g, "");
  assert.match(value, /^replace-/, "the example must carry a placeholder, never a token");
  assert.doesNotMatch(value, /^[0-9a-f]{64}$/, "a hex token in the example would be a real secret");
  assert.match(envExample, /openssl rand -hex 32/);
  assert.match(envExample, /32 or more characters|32 bytes/);
  assert.match(envExample, /^WEBDAV_PORT=5278$/m);
  assert.match(envExample, /^# WEBDAV_ALLOW_HTTP=1$/m, "the debug switch must stay commented out");
  assert.doesNotMatch(envExample, /^WEBDAV_ALLOW_HTTP=1$/m, "the debug switch must not be enabled");
});

test("each build context keeps its test suite out of the image", () => {
  // One .dockerignore per unit now: the suites sit beside the code they test.
  const lines = dockerignore.split("\n").map((line) => line.trim());
  assert.ok(lines.includes("tests"), "app/webdav/tests would ship inside the image");
  const coreLines = coreIgnore.split("\n").map((line) => line.trim());
  assert.ok(coreLines.includes("test"), "app/core/test would ship inside the image");
  assert.ok(coreLines.includes("node_modules"));
  for (const unit of ["baidu", "quark"]) {
    const adapter = read(`app/adapters/${unit}/.dockerignore`).split("\n").map((line) => line.trim());
    assert.ok(adapter.includes("tests"), `app/adapters/${unit}/tests would ship inside the image`);
  }
});

test("replacing bind-mounted source directories recreates every service", () => {
  assert.match(install, /docker compose[^\n]+up -d --build --wait --force-recreate --wait-timeout 600/);
});
