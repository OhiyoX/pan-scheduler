import * as accountsRepo from "../../db/repositories/accounts.mjs";
import * as subsRepo from "../../db/repositories/subscriptions.mjs";
import * as downloadsRepo from "../../db/repositories/downloads.mjs";
import * as itemsRepo from "../../db/repositories/items.mjs";
import { assertDownloadCancelable, assertDownloadRetryable } from "../../domain/job-state.mjs";
import { NotFound } from "../../util/errors.mjs";
import { warn } from "../../util/log.mjs";
import { layout } from "../views/layout.mjs";
import { downloadsPage } from "../views/downloads.mjs";
import { csrfForm, pathId, redirect, sendHtml, sendJson } from "./common.mjs";
import { providerRows } from "./providers.mjs";

// Rows the worker may still be transferring. A retry wrote while one of these
// is live would start a second adapter transfer into the same destination, so
// the old handle is canceled first.
const ACTIVE_STATES = new Set(["running", "downloading"]);

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

// A download belongs to a subscription through its item; manual downloads have
// no item, so they simply carry no subscription (and only show under 全部).
function subscriptionsByItem(db, rows) {
  const ids = [...new Set(rows.map((row) => Number(row.item_id)).filter(Boolean))];
  const out = new Map();
  if (!ids.length) return out;
  const marks = ids.map(() => "?").join(",");
  for (const row of db.prepare(`SELECT id, subscription_id FROM items WHERE id IN (${marks})`).all(...ids)) {
    out.set(Number(row.id), Number(row.subscription_id));
  }
  return out;
}

function decorate(rows, db) {
  const accounts = new Map(accountsRepo.list(db).map((row) => [Number(row.id), row]));
  const providers = new Map(providerRows(db).map((row) => [row.provider, row]));
  const subs = new Map(subsRepo.list(db).map((row) => [Number(row.id), row.name]));
  const byItem = subscriptionsByItem(db, rows);
  return rows.map((row) => {
    const subscriptionId = byItem.get(Number(row.item_id)) ?? null;
    return {
      ...row,
      providerText: providers.get(row.provider)?.displayName ?? row.provider,
      accountText: accounts.get(Number(row.account_id))?.name ?? `#${row.account_id}`,
      subscription_id: subscriptionId,
      subscriptionName: subscriptionId ? (subs.get(subscriptionId) ?? `#${subscriptionId}`) : null,
    };
  });
}

// The retry state is written only after the old adapter handle is stopped.
// Cancel failures are best-effort: the operator asked for a retry and must not
// be blocked by an unreachable adapter, but the loss is logged.
async function cancelActiveTransfer(db, row, { registry, decryptCredential, logger = warn } = {}) {
  if (!row.handle || !ACTIVE_STATES.has(row.state)) return false;
  const account = accountsRepo.get(db, Number(row.account_id));
  const client = registry?.get?.(row.provider);
  if (!account || !client || typeof decryptCredential !== "function") {
    logger("download.retry_cancel_skipped", {
      downloadId: row.id, reason: "adapter or credential unavailable",
    });
    return false;
  }
  try {
    await client.call("POST", `/v1/own/download/${row.handle}/cancel`, {
      credential: decryptCredential(account.credential_enc),
    });
    logger("download.retry_canceled", { downloadId: row.id, handle: row.handle });
    return true;
  } catch (error) {
    logger("download.retry_cancel_failed", {
      downloadId: row.id, handle: row.handle, error: errorMessage(error),
    });
    return false;
  }
}

// One transition shared by the HTML forms and the JSON API so the two can
// never drift. Returns null when the row does not exist.
export async function applyDownloadAction(db, id, action, options = {}) {
  const row = id ? downloadsRepo.get(db, id) : null;
  if (!row) return null;
  // `done` already wrote the file; a canceled row may be retried explicitly
  // but never re-cancelled.
  if (action === "retry") {
    assertDownloadRetryable(row);
  } else {
    assertDownloadCancelable(row);
  }
  if (action === "retry") {
    await cancelActiveTransfer(db, row, options);
    downloadsRepo.update(db, id, {
      state: "queued", handle: null, attempts: 0, next_retry_at: null, error: null,
    });
    if (row.item_id) itemsRepo.setDownload(db, row.item_id, "queued");
  } else {
    downloadsRepo.update(db, id, { state: "canceled", handle: null });
    if (row.item_id) itemsRepo.setDownload(db, row.item_id, "canceled");
  }
  return row;
}

export function createDownloadRoutes() {
  return [
    {
      method: "GET",
      match: (path) => path === "/downloads",
      handler: ({ res, db, csrf, url }) => {
        const state = url.searchParams.get("state") ?? "";
        const sub = url.searchParams.get("sub") ?? "";
        const provider = url.searchParams.get("provider") || null;
        const accountId = Number(url.searchParams.get("account")) || null;
        const done = url.searchParams.get("done") ?? "";
        // Every row is rendered: the state tabs filter in place, so switching
        // must not cost a round trip (and must not reset scroll or drawers).
        const subId = Number(sub) || 0;
        const all = decorate(downloadsRepo.list(db, {
          limit: 200, provider, accountId, subscriptionId: subId || null,
        }), db);
        const subs = subsRepo.list(db).map((row) => ({ id: Number(row.id), name: row.name }));
        const rows = all;
        const counts = { "": rows.length };
        for (const row of rows) counts[row.state] = (counts[row.state] ?? 0) + 1;
        const body = layout({
          title: "下载",
          csrf,
          current: "/downloads",
          body: downloadsPage({ rows, csrf, subs, state, sub: subId, done, counts }),
          db,
        });
        sendHtml(res, 200, body);
      },
    },
    {
      method: "GET",
      match: (path) => path === "/api/v1/downloads",
      handler: ({ res, db, url }) => {
        const state = url.searchParams.get("state");
        const provider = url.searchParams.get("provider") || null;
        const accountId = Number(url.searchParams.get("account")) || null;
        const subscriptionId = Number(url.searchParams.get("sub")) || null;
        sendJson(res, 200, {
          downloads: downloadsRepo.list(db, {
            state: state || null, provider, accountId, subscriptionId,
          }),
        });
      },
    },
    {
      method: "POST",
      match: (path) => /^\/downloads\/\d+\/(retry|cancel)$/.test(path),
      handler: async (ctx) => {
        const form = await csrfForm(ctx);
        if (!form) return;
        const id = pathId(ctx.url.pathname);
        const action = ctx.url.pathname.split("/").pop();
        const applied = await applyDownloadAction(ctx.db, id, action, {
          registry: ctx.services.registry,
          decryptCredential: ctx.services.decryptCredential,
        });
        if (!applied) throw new NotFound("下载任务不存在");
        // 303 turns the post into a fresh GET so the console page (not JSON)
        // stays in the browser.
        redirect(ctx.res, `/downloads?done=${action}`, 303);
      },
    },
    {
      method: "POST",
      match: (path) => /^\/api\/v1\/downloads\/\d+\/(retry|cancel)$/.test(path),
      handler: async (ctx) => {
        const form = await csrfForm(ctx, { asHtml: false });
        if (!form) return;
        const id = pathId(ctx.url.pathname, 4);
        const action = ctx.url.pathname.split("/").pop();
        const applied = await applyDownloadAction(ctx.db, id, action, {
          registry: ctx.services.registry,
          decryptCredential: ctx.services.decryptCredential,
        });
        if (!applied) {
          sendJson(ctx.res, 404, { error: "NOT_FOUND" });
          return;
        }
        sendJson(ctx.res, 200, { ok: true });
      },
    },
  ];
}
