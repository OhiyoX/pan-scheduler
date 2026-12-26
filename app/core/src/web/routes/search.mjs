import * as accountsRepo from "../../db/repositories/accounts.mjs";
import * as auditRepo from "../../db/repositories/audit.mjs";
import * as driveIndex from "../../db/repositories/drive-index.mjs";
import * as itemsRepo from "../../db/repositories/items.mjs";
import { keywordPlan, searchAndIndex, annotate } from "../../domain/drive-search.mjs";
import { createFileAccess } from "../../pan/file-access.mjs";
import { layout } from "../views/layout.mjs";
import { searchPage } from "../views/search.mjs";
import { banner } from "../views/ui.mjs";
import {
  csrfForm, finishHtmlStream, formValue, redirect, sendHtml, startHtmlStream,
} from "./common.mjs";
import { ASYNC_MARKER } from "../views/files.mjs";
import { withDone } from "../feedback.mjs";
import { providerRows } from "./providers.mjs";
import { capsOf, reasonsFor } from "./files.mjs";
import { error as logError } from "../../util/log.mjs";

// A sweep is a handful of queries; Baidu has no rate limit worth fearing at this
// size, but a pause keeps us from looking like a scraper.
const HITS_PER_PAGE = 50;
const SWEEP_PAUSE_MS = 400;

function defaultProvider(providers, accounts) {
  const healthyWithAccount = providers.find(
    (row) => row.status === "ok" && accounts.some((account) => account.provider === row.provider),
  );
  const healthy = providers.find((row) => row.status === "ok");
  return (healthyWithAccount ?? healthy ?? providers[0])?.provider ?? "";
}

// Search never mutates the drive, so the scope resolution is simpler than the
// file manager's: pick the requested account, else the first healthy one.
function resolveScope(db, { provider, accountId }) {
  const providers = providerRows(db);
  const accounts = accountsRepo.list(db);
  let chosen = String(provider ?? "").trim() || defaultProvider(providers, accounts);
  let problem = "";
  if (chosen && !providers.some((row) => row.provider === chosen)) {
    problem = "所选服务商不存在。";
    chosen = defaultProvider(providers, accounts);
  }
  let account = null;
  if (Number(accountId) > 0) {
    account = accounts.find((row) => Number(row.id) === Number(accountId)) ?? null;
    if (!account) problem = "所选账号不存在。";
    else if (account.provider !== chosen) {
      problem = "所选账号不属于该服务商。";
      account = null;
    }
  } else {
    account = accounts.find((row) => row.provider === chosen && row.status === "ok") ?? null;
  }
  if (!account && !problem) problem = "该服务商还没有可用账号。";
  return { providers, accounts, provider: chosen, account, problem };
}

function scopeParams(ctx, scope) {
  return {
    provider: scope.provider,
    accountId: scope.account ? scope.account.id : "",
    csrf: ctx.csrf,
  };
}

export function createSearchRoutes({ db, registry, decryptCredential }) {
  const access = createFileAccess({ db, registry, decryptCredential });

  function canSearch(provider) {
    return Boolean(registry?.can?.(provider, "own.search"));
  }

  function pageHtml(ctx, scope, opts) {
    const url = ctx.url;
    const { tab, q, only, done, result, error, errorCode, problem } = opts;
    const stats = scope.account
      ? driveIndex.stats(ctx.db, { provider: scope.provider, accountId: scope.account.id })
      : { rows: 0, dirs: 0, queries: 0, truncated: 0, lastAskedAt: null };
    const recent = scope.account
      ? driveIndex.recentQueries(ctx.db, { provider: scope.provider, accountId: scope.account.id, limit: 8 })
      : [];
    // 搜索结果与索引行都是这个账号里真实存在的文件，所以可用的操作与文件页
    // 完全一致——同一套能力表，同一批端点。
    const caps = capsOf(registry, scope.provider);
    const reasons = reasonsFor(scope.provider, scope.provider);
    const indexRows = scope.account && tab === "index"
      ? driveIndex.listIndex(ctx.db, { provider: scope.provider, accountId: scope.account.id, limit: 200 })
      : { rows: [], total: 0 };

    const body = searchPage({
      tab,
      q,
      page: result?.page ?? 1,
      pageCount: result?.pageCount ?? 1,
      hitsTotal: result?.hitsTotal ?? 0,
      ...scopeParams(ctx, scope),
      only,
      providers: scope.providers,
      accounts: scope.accounts,
      result,
      recent,
      index: indexRows,
      caps,
      reasons,
      accountName: scope.account ? scope.account.name : "",
      stats,
      done,
      error,
      errorCode,
      problem,
      async: opts.async === true,
      asyncShell: opts.asyncShell === true,
      asyncBanner: opts.asyncBanner ?? "",
    });
    return layout({
      title: "搜索",
      csrf: ctx.csrf,
      current: "/search",
      db: ctx.db,
      body,
    });
  }

  async function render(ctx, status) {
    const url = ctx.url;
    const tab = url.searchParams.get("tab") === "index" ? "index" : "search";
    const q = (url.searchParams.get("q") ?? "").trim();
    const only = url.searchParams.get("only") === "unrecorded";
    const scope = resolveScope(ctx.db, {
      provider: url.searchParams.get("provider"),
      accountId: url.searchParams.get("account"),
    });
    const done = url.searchParams.get("done") ?? "";
    let result = null;
    let error = "";
    let errorCode = "";
    let problem = scope.problem;

    // The page shell (tabs, form, coverage of the last queries) is fast; the
    // adapter call is not. Send the shell first and append the result rows when
    // the search answers, in the same response.
    const canStream = tab === "search" && Boolean(q) && Boolean(scope.account)
      && canSearch(scope.provider) && !problem;
    let streaming = false;
    if (canStream) {
      const shell = pageHtml(ctx, scope, {
        tab, q, only, done, result: null, error: "", errorCode: "", problem: "", async: true, asyncShell: true,
      });
      streaming = startHtmlStream(ctx.res, shell, ASYNC_MARKER);
    }

    if (tab === "search" && q && scope.account) {
      if (!canSearch(scope.provider)) {
        problem = "该服务商没有搜索接口。";
      } else {
        try {
          result = await searchAndIndex(access, ctx.db, {
            provider: scope.provider,
            accountId: scope.account.id,
            keyword: q,
            source: "manual",
          });
        } catch (err) {
          // The adapter's own words are not for the page; the code is.
          error = err?.code === "UPSTREAM_ERROR"
            ? "网盘接口这次没答上来（不是页面故障）。可以隔一会儿再试；反复失败就把关键词和错误码一起报过来。"
            : "搜索失败，请稍后重试。";
          errorCode = err?.code ?? "ERROR";
          logError("search.query_failed", { provider: scope.provider, error: err?.message });
        }
      }
    }

    if (result) {
      // Annotate against what we already have on this target account: md5 first,
      // then path, then name+size — the same ladder the transfer dedupe uses.
      const index = itemsRepo.savedContentIndex(ctx.db, { targetAccountId: scope.account.id });
      const annotated = annotate(result.hits, {
        savedPaths: itemsRepo.savedPaths(ctx.db, { targetAccountId: scope.account.id }),
        byMd5: index.byMd5,
        byNameSize: index.byNameSize,
      });
      result = { ...result, hits: only ? annotated.filter((hit) => !hit.recorded) : annotated };
    }

    // A 500-row fuzzy window rendered in one document is a lot of HTML for a
    // question whose answer nobody reads to the end. 50 rows a page, page number
    // in the URL so a page is shareable and Back works.
    if (result) {
      const all = result.hits;
      const pageCount = Math.max(1, Math.ceil(all.length / HITS_PER_PAGE));
      const current = Math.min(Math.max(1, Number(url.searchParams.get("page")) || 1), pageCount);
      result = {
        ...result,
        hits: all.slice((current - 1) * HITS_PER_PAGE, current * HITS_PER_PAGE),
        hitsTotal: all.length,
        page: current,
        pageCount,
      };
    }

    if (streaming) {
      const asyncBanner = error ? banner("danger", error) : "";
      finishHtmlStream(ctx.res, pageHtml(ctx, scope, {
        tab, q, only, done, result, error: "", errorCode, problem, async: true, asyncShell: false, asyncBanner,
      }), ASYNC_MARKER);
      return;
    }

    sendHtml(ctx.res, status, pageHtml(ctx, scope, {
      tab, q, only, done, result, error, errorCode, problem,
    }));
  }

  return [
    {
      method: "GET",
      match: (path) => path === "/search",
      handler: (ctx) => render(ctx, 200),
    },
    {
      method: "POST",
      match: (path) => path === "/search/sweep",
      handler: async (ctx) => {
        const form = await csrfForm(ctx);
        if (!form) return;
        const scope = resolveScope(ctx.db, {
          provider: formValue(form, "provider"),
          accountId: formValue(form, "account"),
        });
        if (!scope.account || !canSearch(scope.provider)) {
          return redirect(ctx.res, "/search?tab=index");
        }
        const keywords = keywordPlan(ctx.db, { limit: 24 });
        let asked = 0;
        let failed = 0;
        let found = 0;
        for (const keyword of keywords) {
          try {
            const one = await searchAndIndex(access, ctx.db, {
              provider: scope.provider,
              accountId: scope.account.id,
              keyword,
              source: "sweep",
            });
            asked += 1;
            found += one.hits.length;
          } catch (err) {
            failed += 1;
            logError("search.sweep_failed", { keyword, error: err?.message });
          }
          await new Promise((resolve) => setTimeout(resolve, SWEEP_PAUSE_MS));
        }
        auditRepo.write(ctx.db, {
          actor: ctx.session?.username ?? "unknown",
          action: "drive_index.sweep",
          payload: { provider: scope.provider, accountId: scope.account.id, keywords: keywords.length, asked, failed, found },
          result: failed ? "error" : "ok",
        });
        return redirect(ctx.res, withDone(`/search?tab=index&provider=${encodeURIComponent(scope.provider)}&account=${scope.account.id}`, "search.sweep"));
      },
    },
  ];
}
