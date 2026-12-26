// The background half of the drive index: a handful of queries every few hours,
// built from names we already know. Deliberately *not* a crawl — Baidu cannot be
// enumerated, and a script that hammered /api/search would be a scraper.
import * as accountsRepo from "../db/repositories/accounts.mjs";
import * as settings from "../db/repositories/settings.mjs";
import { createFileAccess } from "../pan/file-access.mjs";
import { keywordPlan, searchAndIndex } from "../domain/drive-search.mjs";

const LAST_RUN_KEY = "drive_index.last_sweep_at";
const PAUSE_MS = 600;

export function createIndexSweeper({
  db, registry, decryptCredential, log = () => {},
  hours = Number(process.env.INDEX_SWEEP_HOURS ?? 6),
  tickMs = 10 * 60_000,
  access = null,
}) {
  const call = access ?? createFileAccess({ db, registry, decryptCredential });
  let timer = null;
  let running = false;

  const due = () => {
    const last = Number(settings.get(db, LAST_RUN_KEY) ?? 0);
    return !last || Date.now() - last >= Math.max(1, hours) * 3_600_000;
  };

  // The first healthy account is not necessarily one that can search (quark has
  // no /api/search at all), and picking it made every sweep a silent no-op.
  const searchableAccount = () => {
    const accounts = accountsRepo.list(db);
    return accounts.find((row) => row.status === "ok" && registry.can(row.provider, "own.search"))
      ?? null;
  };

  async function sweep({ source = "sweep" } = {}) {
    if (running) return null;
    const account = searchableAccount();
    if (!account) {
      log("warn", "index_sweep.no_searchable_account", { accounts: accountsRepo.list(db).length });
      return null;
    }
    const keywords = keywordPlan(db, { limit: 24 });
    if (!keywords.length) return null;
    running = true;
    let asked = 0;
    let failed = 0;
    try {
      for (const keyword of keywords) {
        try {
          await searchAndIndex(call, db, {
            provider: account.provider, accountId: account.id, keyword, source,
          });
          asked += 1;
        } catch (error) {
          failed += 1;
          log("warn", "index_sweep.query_failed", { keyword, error: error.message });
        }
        await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
      }
      settings.set(db, LAST_RUN_KEY, Date.now());
      log("info", "index_sweep.done", { account: account.id, keywords: keywords.length, asked, failed });
      return { keywords: keywords.length, asked, failed };
    } finally {
      running = false;
    }
  }

  async function tick() {
    if (!due()) return;
    try {
      await sweep();
    } catch (error) {
      // A sweep is cheap to retry; never let it take the process down.
      log("error", "index_sweep.failed", { error: error.message });
    }
  }

  return {
    sweep,
    tick,
    due,
    start() {
      if (timer) return;
      timer = setInterval(() => { tick().catch(() => {}); }, tickMs);
      // First run waits a minute: the adapters may still be starting, and a
      // freshly deployed service should answer requests before it does chores.
      setTimeout(() => { tick().catch(() => {}); }, 60_000).unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
