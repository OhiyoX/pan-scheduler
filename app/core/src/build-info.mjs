// What this build is, and what is in it.
//
// A release has to be identifiable without asking anyone: the footer, `/version`
// and the asset URLs all carry the same facts -- semver, commit, when it was
// built, when it was deployed (this process started). The commit comes from the
// image (`GIT_COMMIT`), falls back to the checkout, and says "unknown" instead of
// pretending when neither exists.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

function gitCommit() {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

const declared = String(process.env.GIT_COMMIT ?? "").trim();
const commit = declared || gitCommit() || "unknown";
const buildTime = Number(process.env.BUILD_TIME_MS) > 0 ? Number(process.env.BUILD_TIME_MS) : null;
// 部署时间 = when this process came up. `uptime` is monotonic and survives the
// module being imported after boot, so the number does not drift per request.
const deployedAt = Math.round(Date.now() - process.uptime() * 1000);

export const build = {
  version: pkg.version,
  commit,
  shortCommit: commit === "unknown" ? "unknown" : commit.slice(0, 7),
  buildTime,
  deployedAt,
};

// Cache busting that cannot go stale: the URL carries a hash of the bytes that
// are actually being served, so a new build is a new URL and browsers need no
// revalidation at all.
//
// The hash is memoised per (mtime, size) instead of per process: production only
// changes assets on deploy, but in a dev preview an edit must change the URL too
// -- otherwise the page keeps the old, immutably-cached copy and the edit looks
// like it did nothing.
const hashes = new Map();

export function assetVersion(file) {
  const path = join(root, "src/web", file);
  let stamp = "missing";
  try {
    const stat = statSync(path);
    stamp = `${stat.mtimeMs}:${stat.size}`;
  } catch { /* keep the missing marker */ }
  const seen = hashes.get(file);
  if (seen && seen.stamp === stamp) return seen.hash;

  let hash = "unknown";
  try {
    hash = createHash("sha256").update(readFileSync(path)).digest("hex").slice(0, 10);
  } catch { /* fall through: an unreadable asset still renders a URL */ }
  hashes.set(file, { stamp, hash });
  return hash;
}

export function assetUrl(url) {
  const file = String(url).replace(/^\/+/, "");
  return `${url}?v=${assetVersion(file)}`;
}
