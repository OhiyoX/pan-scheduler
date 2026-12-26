import * as accountsRepo from "../../db/repositories/accounts.mjs";
import * as itemsRepo from "../../db/repositories/items.mjs";
import * as relaysRepo from "../../db/repositories/relays.mjs";
import * as subsRepo from "../../db/repositories/subscriptions.mjs";
import { assertRelayCancelable, assertRelayRetryable } from "../../domain/job-state.mjs";
import { NotFound } from "../../util/errors.mjs";
import { warn } from "../../util/log.mjs";
import { layout } from "../views/layout.mjs";
import { relaysPage } from "../views/relays.mjs";
import { csrfForm, pathId, redirect, sendHtml, sendJson } from "./common.mjs";
import { providerRows } from "./providers.mjs";

// Which adapter handle owns the row while it is in flight: the source drives
// the download phase, the target drives the upload phase.
const ACTIVE_PHASES = {
  downloading: (row) => ({
    phase: "download", provider: row.source_provider, accountId: row.source_account_id,
  }),
  uploading: (row) => ({
    phase: "upload", provider: row.target_provider, accountId: row.target_account_id,
  }),
};

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function decorate(rows, db) {
  const accounts = new Map(accountsRepo.list(db).map((row) => [Number(row.id), row]));
  const providers = new Map(providerRows(db).map((row) => [row.provider, row]));
  const subs = new Map(subsRepo.list(db).map((row) => [Number(row.id), row.name]));
  return rows.map((row) => ({
    ...row,
    subscriptionName: subs.get(Number(row.subscription_id)) ?? `#${row.subscription_id}`,
    sourceText: `${providers.get(row.source_provider)?.displayName ?? row.source_provider} · ${accounts.get(Number(row.source_account_id))?.name ?? `#${row.source_account_id}`}`,
    targetText: `${providers.get(row.target_provider)?.displayName ?? row.target_provider} · ${accounts.get(Number(row.target_account_id))?.name ?? `#${row.target_account_id}`}`,
  }));
}

// Stop the live adapter transfer before a retry replaces its row state. A
// download-phase retry cancels on the source, an upload-phase retry on the
// target; failures are logged and never block the retry itself.
async function cancelActiveTransfer(db, row, { registry, decryptCredential, logger = warn } = {}) {
  const active = ACTIVE_PHASES[row.state];
  if (!row.handle || !active) return false;
  const { phase, provider, accountId } = active(row);
  const account = accountsRepo.get(db, Number(accountId));
  const client = registry?.get?.(provider);
  if (!account || !client || typeof decryptCredential !== "function") {
    logger("relay.retry_cancel_skipped", {
      relayId: row.id, reason: "adapter or credential unavailable",
    });
    return false;
  }
  try {
    await client.call("POST", `/v1/own/${phase}/${row.handle}/cancel`, {
      credential: decryptCredential(account.credential_enc),
    });
    logger("relay.retry_canceled", { relayId: row.id, phase, handle: row.handle });
    return true;
  } catch (error) {
    logger("relay.retry_cancel_failed", {
      relayId: row.id, phase, handle: row.handle, error: errorMessage(error),
    });
    return false;
  }
}

// One transition shared by the HTML forms and the JSON API so the two can
// never drift. Returns null when the row does not exist.
export async function applyRelayAction(db, id, action, options = {}) {
  const row = id ? relaysRepo.get(db, id) : null;
  if (!row) return null;
  // An uploaded job already saved the item; a canceled one may be retried
  // explicitly but never re-cancelled.
  if (action === "retry") {
    assertRelayRetryable(row);
  } else {
    assertRelayCancelable(row);
  }
  if (action === "retry") {
    await cancelActiveTransfer(db, row, options);
    // A failed or operator-canceled row's item may still be parked; the
    // explicit retry makes it eligible for work again before the job queues.
    if (row.item_id) {
      itemsRepo.updateSave(db, row.item_id, { status: "pending" });
      itemsRepo.updateRelay(db, row.item_id, "queued");
    }
    relaysRepo.update(db, id, {
      state: "queued", handle: null, attempts: 0, next_retry_at: null, error: null,
    });
  } else {
    relaysRepo.update(db, id, { state: "canceled", handle: null });
    // A `saved` item is never flipped to canceled/skipped: the file already
    // exists on the target, and only an unfinished item is marked skipped.
    const item = row.item_id ? itemsRepo.get(db, row.item_id) : null;
    if (row.item_id && item?.save_status !== "saved") {
      // 'skipped' is terminal for the runner: without it, the next scheduled
      // run sees a pending item and copies/re-queues the transfer again.
      itemsRepo.updateSave(db, row.item_id, { status: "skipped", error: "relay canceled" });
      itemsRepo.updateRelay(db, row.item_id, "canceled");
    }
  }
  return row;
}

export function createRelayRoutes() {
  return [
    {
      method: "GET",
      match: (path) => path === "/relays",
      handler: ({ res, db, csrf, url }) => {
        const state = url.searchParams.get("state") ?? "";
        const sub = url.searchParams.get("sub") ?? "";
        const done = url.searchParams.get("done") ?? "";
        // Every row is rendered: the state tabs filter in place, so switching
        // must not cost a round trip (and must not reset scroll or drawers).
        const all = decorate(relaysRepo.list(db, { limit: 200 }), db);
        const subs = subsRepo.list(db).map((row) => ({ id: Number(row.id), name: row.name }));
        // ?sub= is a server-side filter (the picker's value), so the state tabs
        // only ever count rows that are already inside the chosen subscription.
        const subId = Number(sub) || 0;
        const rows = subId ? all.filter((row) => Number(row.subscription_id) === subId) : all;
        const counts = { "": rows.length };
        for (const row of rows) counts[row.state] = (counts[row.state] ?? 0) + 1;
        const body = layout({
          title: "中转",
          csrf,
          current: "/relays",
          body: relaysPage({ rows, csrf, subs, state, sub: subId, done, counts }),
          db,
        });
        sendHtml(res, 200, body);
      },
    },
    {
      method: "GET",
      match: (path) => path === "/api/v1/relays",
      handler: ({ res, db, url }) => {
        const state = url.searchParams.get("state");
        sendJson(res, 200, { relays: relaysRepo.list(db, { state: state || null }) });
      },
    },
    {
      method: "POST",
      match: (path) => /^\/relays\/\d+\/(retry|cancel)$/.test(path),
      handler: async (ctx) => {
        const form = await csrfForm(ctx);
        if (!form) return;
        const id = pathId(ctx.url.pathname);
        const action = ctx.url.pathname.split("/").pop();
        const applied = await applyRelayAction(ctx.db, id, action, {
          registry: ctx.services.registry,
          decryptCredential: ctx.services.decryptCredential,
        });
        if (!applied) throw new NotFound("中转任务不存在");
        redirect(ctx.res, `/relays?done=${action}`, 303);
      },
    },
    {
      method: "POST",
      match: (path) => /^\/api\/v1\/relays\/\d+\/(retry|cancel)$/.test(path),
      handler: async (ctx) => {
        const form = await csrfForm(ctx, { asHtml: false });
        if (!form) return;
        const id = pathId(ctx.url.pathname, 4);
        const action = ctx.url.pathname.split("/").pop();
        const applied = await applyRelayAction(ctx.db, id, action, {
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
