import * as runsRepo from "../../db/repositories/runs.mjs";
import * as subsRepo from "../../db/repositories/subscriptions.mjs";
import { NotFound } from "../../util/errors.mjs";
import { loadRunDetail } from "../run-detail.mjs";
import { layout } from "../views/layout.mjs";
import { matchesEvent, runDetailPage, runsPage } from "../views/runs.mjs";
import { sendHtml, sendJson } from "./common.mjs";

function parseStats(raw) {
  try {
    const parsed = JSON.parse(raw || "{}");
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function withStats(row) {
  return { ...row, stats: parseStats(row.stats_json) };
}

export function createRunRoutes() {
  return [
    {
      method: "GET",
      match: (path) => path === "/runs",
      handler: ({ res, db, csrf, url }) => {
        const subs = subsRepo.list(db).map((row) => ({ id: Number(row.id), name: row.name }));
        const names = new Map(subs.map((row) => [row.id, row.name]));
        const all = runsRepo.list(db).map((row) => ({
          ...withStats(row),
          subscription_name: names.get(Number(row.subscription_id)) ?? null,
        }));
        const status = url.searchParams.get("status") ?? "";
        const sub = Number(url.searchParams.get("sub") ?? 0) || 0;
        const event = url.searchParams.get("event") ?? "";
        // ?sub=, ?status= and ?event= are real URL state: the subscription axis
        // is unbounded, so it cannot live in a client-side chip strip.
        const facetRows = sub ? all.filter((row) => Number(row.subscription_id) === sub) : all;
        const subRows = new Map(subsRepo.list(db).map((row) => [Number(row.id), row]));
        // The event axis includes 「有下载」, which only the detail knows, so the
        // detail is loaded before the filter rather than only for the survivors.
        for (const row of facetRows) {
          row.detail = loadRunDetail(db, row, subRows.get(Number(row.subscription_id)));
        }
        const rows = facetRows.filter((row) =>
          (!status || row.status === status) && matchesEvent(row, event));
        const body = layout({
          title: "运行",
          csrf,
          current: "/runs",
          body: runsPage({ rows, facetRows, csrf, subs, status, sub, event }),
          db,
        });
        sendHtml(res, 200, body);
      },
    },
    {
      method: "GET",
      match: (path) => /^\/runs\/\d+$/.test(path),
      handler: ({ res, db, csrf, url }) => {
        const id = Number(url.pathname.split("/")[2]);
        const run = runsRepo.get(db, id);
        if (!run) throw new NotFound("运行记录不存在");
        const subscription = run.subscription_id
          ? subsRepo.get(db, Number(run.subscription_id))
          : null;
        const row = withStats(run);
        const detail = loadRunDetail(db, row, subscription);
        const body = layout({
          title: `运行 #${id}`,
          csrf,
          current: "/runs",
          body: runDetailPage({
            run: row,
            detail,
            name: subscription?.name ?? `#${row.subscription_id ?? "—"}`,
            subscriptionId: subscription?.id ?? null,
          }),
          db,
        });
        sendHtml(res, 200, body);
      },
    },
    {
      method: "GET",
      match: (path) => path === "/api/v1/runs",
      handler: ({ res, db, url }) => {
        const sub = Number(url.searchParams.get("sub")) || null;
        const status = (url.searchParams.get("status") ?? "").trim() || null;
        let rows = runsRepo.list(db);
        if (sub) rows = rows.filter((row) => Number(row.subscription_id) === sub);
        if (status) rows = rows.filter((row) => row.status === status);
        sendJson(res, 200, { runs: rows });
      },
    },
  ];
}
