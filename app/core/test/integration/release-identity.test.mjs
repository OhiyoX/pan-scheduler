import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { openDb } from "../../src/db/index.mjs";
import { createServer } from "../../src/web/server.mjs";
import { build, assetVersion } from "../../src/build-info.mjs";
import { listenFetchable } from "../helpers/listen.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

async function harness(t) {
  const dir = mkdtempSync(join(tmpdir(), "release-identity-"));
  const { db, close } = openDb({ path: join(dir, "hub.db") });
  const app = createServer({
    config: { appSecret: "z".repeat(40), sessionTtlMs: 3600_000, port: 0 },
    db,
    services: { routes: [] },
  });
  const server = await listenFetchable(app);
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    close();
    rmSync(dir, { recursive: true, force: true });
  });
  return `http://127.0.0.1:${server.address().port}`;
}

const digest = (file) => createHash("sha256")
  .update(readFileSync(join(root, "src/web", file)))
  .digest("hex").slice(0, 10);

test("/version answers which build is running, without a login", async (t) => {
  const base = await harness(t);
  const res = await fetch(`${base}/version`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("cache-control") ?? "", /no-store/);
  const body = await res.json();

  assert.equal(body.version, pkg.version, "the semver in package.json");
  assert.match(body.commit, /^(?:[0-9a-f]{40}|unknown)$/, "a full commit hash, or an honest unknown");
  assert.ok(Number(body.deployedAt) > 1_600_000_000_000, "部署时间 is this process start");
  assert.equal(body.assetCss, digest("assets/app.css"), "the CSS version is a hash of the served bytes");
  assert.equal(body.assetJs, digest("assets/app.js"), "the JS version is a hash of the served bytes");
  // BUILD_TIME_MS is passed at image build; absent locally it must say so
  // rather than print a plausible-looking date.
  assert.ok(body.buildTime === null || Number(body.buildTime) > 0, "构建时间 is a real timestamp or null");
});

test("pages load assets from a hash URL, and that URL is cacheable forever", async (t) => {
  const base = await harness(t);
  const html = await (await fetch(`${base}/login`)).text();

  const cssHref = html.match(/<link rel="stylesheet" href="(\/assets\/app\.css[^"]*)"/)?.[1];
  const jsSrc = html.match(/<script src="(\/assets\/app\.js[^"]*)"/)?.[1];
  assert.ok(cssHref, "the stylesheet link is rendered");
  assert.ok(jsSrc, "the script tag is rendered");

  // A build is a new URL: the hash comes from the bytes, so a stale file cannot
  // be served even if the browser never revalidates.
  assert.equal(cssHref, `/assets/app.css?v=${assetVersion("assets/app.css")}`);
  assert.equal(jsSrc, `/assets/app.js?v=${assetVersion("assets/app.js")}`);

  const versioned = await fetch(`${base}${cssHref}`);
  assert.equal(versioned.status, 200);
  assert.match(versioned.headers.get("cache-control") ?? "", /immutable/);

  // A hand-typed bare asset URL keeps revalidating: only a hashed one is
  // promised to be immutable.
  const bare = await fetch(`${base}/assets/app.css`);
  assert.equal(bare.status, 200);
  assert.match(bare.headers.get("cache-control") ?? "", /no-cache/);
});

test("the footer and the settings page both name the build", async (t) => {
  const base = await harness(t);
  const html = await (await fetch(`${base}/login`)).text();
  assert.match(html, new RegExp(`v${pkg.version.replace(/\./g, "\\.")}`), "the login footer carries the version");
  assert.ok(
    html.includes(build.shortCommit),
    "the login footer carries the short commit (or 'unknown' when the image did not record one)",
  );
});

test("the settings page answers 「上线了吗」 from the UI itself", async () => {
  const { settingsPage } = await import("../../src/web/views/settings.mjs");
  const html = settingsPage();

  // The release line is copyable as one string, commit included.
  assert.ok(html.includes(`data-copy-text="v${build.version} · ${build.shortCommit}"`), "版本可一键复制");
  // Full commit, build time, deploy time: the rule's four facts, in the page.
  assert.ok(html.includes(build.commit), "全 commit hash 在页面上");
  assert.match(html, /构建时间<\/div>/, "构建时间有独立一行");
  assert.match(html, /部署时间<\/div>/, "部署时间有独立一行");
  // The hashes the server is serving, so an operator can compare.
  assert.ok(
    html.includes(`css ${assetVersion("assets/app.css")} · js ${assetVersion("assets/app.js")}`),
    "资源版本与服务端一致",
  );
  // And the client-side comparison against /version has a place to land.
  assert.match(html, /data-build-check/, "当前页面 有一个比对结果的位置");
});
