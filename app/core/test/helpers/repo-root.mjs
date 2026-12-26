// The repository root, found rather than counted.
//
// The tests live in app/core/test/, the compose file and deploy/ live at the
// root, so `../..` no longer reaches them. Walking up to the directory that
// holds docker-compose.yaml keeps these tests working wherever the unit sits.
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export function findRepoRoot(start = import.meta.url, marker = "docker-compose.yaml") {
  let dir = dirname(fileURLToPath(start));
  for (let i = 0; i < 8; i += 1) {
    if (existsSync(join(dir, marker))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(`no ${marker} above ${dirname(fileURLToPath(start))}`);
}

export const repoRoot = findRepoRoot();
