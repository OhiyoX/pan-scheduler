import { AUDIT_RESULTS, verifyChain } from "../../db/repositories/audit.mjs";
import { layout } from "../views/layout.mjs";
import {
  banner, drawerHead, drawerKv, drawerTemplate, emptyState, formatTime, icon, mcards, page,
  pageBar, st, table,
} from "../views/ui.mjs";
import { escapeHtml } from "../views/escape.mjs";
import { csrfForm, forbiddenPage, sendHtml, sendJson } from "./common.mjs";

// 审计页：一行一次写库（谁、做了什么、结果、时间）。MCP 的放行/拒绝、令牌授权、
// 订阅与账号变更都在这里汇合，所以这一页就是「这个系统最近被谁动过」。
const PAGE_SIZE = 100;

// 审计是记录，不是状态：结果用词保持「通过 / 拒绝 / 异常」，颜色只帮助扫读。
const RESULTS = [
  ["", "全部"],
  ["ok", "通过"],
  ["denied", "拒绝"],
  ["error", "异常"],
  ["accepted", "已受理"],
];
const RESULT_CHIP = {
  ok: ["通过", "ok"],
  denied: ["拒绝", "danger"],
  error: ["异常", "danger"],
  accepted: ["已受理", "ok"],
};
// The page and the writer share one vocabulary: a chip exists for every value the
// audit layer accepts, and AUDIT_RESULTS is what keeps them in step.
if (Object.keys(RESULT_CHIP).length !== AUDIT_RESULTS.size) {
  throw new Error("audit: RESULT_CHIP and AUDIT_RESULTS disagree");
}

// A result outside the vocabulary is shown as 其他 with the raw value kept in the
// tooltip and the drawer: renaming it would be a lie, hiding it would be worse.
function resultChip(result) {
  const value = result == null ? "" : String(result);
  const known = RESULT_CHIP[value];
  if (known) return st(known[0], known[1]);
  if (!value) return st("未记录", "off");
  return `<span class="st off" title="${escapeHtml(value)}">其他</span>`;
}

function filters(url) {
  return {
    action: (url.searchParams.get("action") ?? "").trim(),
    actor: (url.searchParams.get("actor") ?? "").trim(),
    result: (url.searchParams.get("result") ?? "").trim(),
    page: Math.max(1, Number.parseInt(url.searchParams.get("page") ?? "1", 10) || 1),
  };
}

function whereClause({ action = "", actor = "", result = "" } = {}) {
  const where = [];
  const params = [];
  if (action) {
    // A prefix is what an operator actually types ("mcp.", "subscription."); a
    // full name still matches because the pattern ends with %.
    where.push("action LIKE ?");
    params.push(`${action}%`);
  }
  if (actor) { where.push("actor = ?"); params.push(actor); }
  if (result) { where.push("result = ?"); params.push(result); }
  return { clause: where.length ? `WHERE ${where.join(" AND ")}` : "", params };
}

export function auditRows(db, { action = "", actor = "", result = "", page = 1 } = {}) {
  const { clause, params } = whereClause({ action, actor, result });
  const total = db.prepare(`SELECT COUNT(*) n FROM audit_log ${clause}`).get(...params).n;
  const rows = db.prepare(
    `SELECT * FROM audit_log ${clause} ORDER BY id DESC LIMIT ? OFFSET ?`,
  ).all(...params, PAGE_SIZE, (page - 1) * PAGE_SIZE);
  return { rows, total };
}

// Counts for the result tabs: they answer "how many would I see if I picked this"
// given the current action/actor, so the numbers never contradict the list.
export function auditCounts(db, { action = "", actor = "" } = {}) {
  const { clause, params } = whereClause({ action, actor });
  const rows = db.prepare(`SELECT result, COUNT(*) n FROM audit_log ${clause} GROUP BY result`).all(...params);
  const counts = { "": 0 };
  for (const row of rows) {
    counts[row.result] = row.n;
    counts[""] += row.n;
  }
  return counts;
}

// payload_json is written by the audit layer with credentials already stripped;
// this only shapes it for reading (keys,展开, 复制), never re-filters it.
function payloadObject(raw) {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function payloadSummary(raw) {
  const value = payloadObject(raw);
  if (!value) {
    const text = String(raw ?? "").replace(/\s+/g, " ").trim();
    return text ? `<span class="mono cellt">${escapeHtml(text.slice(0, 120))}</span>` : `<span class="muted">—</span>`;
  }
  const entries = Object.entries(value);
  if (!entries.length) return `<span class="muted">—</span>`;
  // Two or three keys read fine inline; a long object gets a count instead of a
  // truncated JSON that no one can parse by eye.
  const parts = entries.slice(0, 3).map(([key, item]) => {
    const text = Array.isArray(item)
      ? `[${item.length}]`
      : item && typeof item === "object" ? "{…}" : String(item);
    return `<span class="muted">${escapeHtml(key)}</span> <span class="mono">${escapeHtml(text.slice(0, 28))}</span>`;
  });
  const extra = entries.length > 3 ? ` <span class="muted">+${entries.length - 3}</span>` : "";
  return `<span class="cellt">${parts.join(" · ")}${extra}</span>`;
}

function payloadDetail(raw) {
  const value = payloadObject(raw);
  const pretty = value ? JSON.stringify(value, null, 1) : String(raw ?? "");
  if (!pretty.trim() || pretty === "{}") return `<p class="muted">这次写入没有附带明细。</p>`;
  if (!value) {
    // Not JSON: show it as text rather than pretending it is structured.
    return `<pre class="pre-token">${escapeHtml(pretty.slice(0, 4000))}</pre>`;
  }
  const rows = Object.entries(value).map(([key, item]) => {
    const text = typeof item === "string" ? item : JSON.stringify(item);
    const long = text.length > 80 || text.includes("\n");
    return `<div class="k mono">${escapeHtml(key)}</div><div>${long
      ? `<pre class="pre-token">${escapeHtml(text.slice(0, 4000))}</pre>`
      : `<span class="mono">${escapeHtml(text)}</span>`}</div>`;
  }).join("");
  return `<div class="kv">${rows}</div>
<div class="row mt-2"><button class="btn sm" type="button" data-copy-text="${escapeHtml(pretty.slice(0, 4000))}">${icon("copy")}复制 JSON</button></div>`;
}

function drawerFor(row) {
  return drawerTemplate(`audit-${row.id}`, `${drawerHead({ title: row.action, statusHtml: resultChip(row.result) })}<div class="dbody scroll">
<div class="dsec">${drawerKv([
    ["时间", escapeHtml(formatTime(row.created_at))],
    ["主体", `<span class="mono">${escapeHtml(row.actor)}</span>`],
    ["动作", `<span class="mono">${escapeHtml(row.action)}</span>`],
    ["结果", `${resultChip(row.result)}${row.result && !RESULT_CHIP[row.result] ? ` <span class="mono muted">${escapeHtml(String(row.result))}</span>` : ""}`],
    ["记录", `<span class="mono">#${row.id}</span>`],
  ])}</div>
<div class="dsec"><h3>明细</h3>${payloadDetail(row.payload_json)}</div>
</div>`);
}

function pagerHtml(query, total) {
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const page = Math.min(query.page, pages);
  const link = (n, label = String(n), cls = "") => {
    const params = new URLSearchParams();
    if (query.action) params.set("action", query.action);
    if (query.actor) params.set("actor", query.actor);
    if (query.result) params.set("result", query.result);
    params.set("page", String(n));
    return `<a class="btn ghost sm${cls ? ` ${cls}` : ""}" href="/audit?${params.toString()}">${escapeHtml(label)}</a>`;
  };
  // A window around the current page instead of 1..20: the ends are one click
  // away through 上一页/下一页, and the middle is noise.
  const from = Math.max(1, Math.min(page - 2, pages - 4));
  const to = Math.min(pages, from + 4);
  const numbers = [];
  for (let n = from; n <= to; n += 1) {
    numbers.push(n === page
      ? `<span class="btn sm" aria-current="page">${n}</span>`
      : link(n));
  }
  if (pages <= 1) return `<div class="pager"><span class="muted">共 ${total} 条</span></div>`;
  return `<div class="pager"><span class="muted">共 ${total} 条 · 第 ${page} / ${pages} 页</span>
<div class="pg">${page > 1 ? link(page - 1, "上一页") : ""}${numbers.join("")}${page < pages ? link(page + 1, "下一页") : ""}</div></div>`;
}

export function auditPage({ rows, total, query, counts, csrf = "", verify = null }) {
  const rowHtml = rows.map((row) => `<tr class="click" data-open-drawer="audit-${row.id}">
<td class="cellt num">${escapeHtml(formatTime(row.created_at))}</td>
<td class="cellt"><span class="mono ell">${escapeHtml(row.actor)}</span></td>
<td class="cellt"><span class="mono ell">${escapeHtml(row.action)}</span></td>
<td>${resultChip(row.result)}</td>
<td>${payloadSummary(row.payload_json)}</td>
</tr>`);

  const cards = rows.map((row) => `<div class="mc click" data-open-drawer="audit-${row.id}">
<div class="b"><b>${escapeHtml(row.action)}</b><div class="meta">${resultChip(row.result)}<span class="mono">${escapeHtml(row.actor)}</span><span>${escapeHtml(formatTime(row.created_at))}</span></div></div></div>`);

  const tableHtml = table({
    cols: [
      { label: "时间", width: 160 },
      { label: "主体", width: 160 },
      { label: "动作" },
      { label: "结果", width: 90 },
      { label: "明细" },
    ],
    rows: rowHtml,
    empty: emptyState({
      message: "没有匹配的审计记录",
      hint: "换一个动作前缀、主体或结果试试；系统每写一次变更都会落一行。",
      icon: "activity",
      action: query.action || query.actor || query.result
        ? `<a class="btn sm" href="/audit">清除筛选</a>`
        : "",
    }),
  });

  const facet = RESULTS.map(([value, label]) => {
    const on = query.result === value;
    const params = new URLSearchParams();
    if (query.action) params.set("action", query.action);
    if (query.actor) params.set("actor", query.actor);
    if (value) params.set("result", value);
    const href = `/audit?${params.toString()}`;
    const key = value || "all";
    return `<a class="${on ? "on" : ""}" href="${href}" role="tab" aria-selected="${on}" data-tab-value="${key}">${escapeHtml(label)}<span class="n" data-tab-count="audit-result:${key}">${counts[value] ?? 0}</span></a>`;
  }).join("");

  const exportParams = new URLSearchParams({
    ...(query.action ? { action: query.action } : {}),
    ...(query.actor ? { actor: query.actor } : {}),
    ...(query.result ? { result: query.result } : {}),
  }).toString();
  const exportHref = `/api/v1/audit${exportParams ? `?${exportParams}` : ""}`;

  // The verification form submits with the current filters, so checking the
  // chain never silently drops a narrowed view.
  const verifyForm = `<form class="inline-form" method="post" action="/audit/verify">
<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
<input type="hidden" name="action" value="${escapeHtml(query.action)}">
<input type="hidden" name="actor" value="${escapeHtml(query.actor)}">
<input type="hidden" name="result" value="${escapeHtml(query.result)}">
<input type="hidden" name="page" value="${escapeHtml(String(query.page))}">
<button class="btn sm" type="submit">${icon("list")}校验链</button>
</form>`;

  const verifyHtml = verify ? verifyBanner(verify) : "";

  const body = page({
    bar: pageBar({
      title: "审计",
      count: total,
      actions: `${verifyForm}<a class="btn sm" href="${escapeHtml(exportHref)}">${icon("download")}导出本页 JSON</a>`,
    }),
    body: `<p class="lede">每次变更写一行：MCP 调用与拒绝、令牌授权、订阅 / 账号 / 文件操作。明细只读，凭据与提取码在写入时已剥离。超过 AUDIT_RETENTION_DAYS（默认 90 天）的行自动清理，清理前写入 audit.prune 锚点，链仍可校验。</p>
${verifyHtml}
<div data-filter-scope>
<div class="toolbar">
<form class="inline-form" method="get" action="/audit">
<label class="search">${icon("search")}<input name="action" value="${escapeHtml(query.action)}" placeholder="动作前缀，如 mcp. 或 subscription." aria-label="动作前缀" data-filter></label>
${query.actor ? `<input type="hidden" name="actor" value="${escapeHtml(query.actor)}">` : ""}
<button class="btn sm" type="submit">筛选</button>
</form>
<div class="seg" role="tablist" aria-label="按结果筛选" data-tab-group="audit-result">${facet}</div>
</div>
${tableHtml}
${cards.length ? mcards(cards) : ""}
${pagerHtml(query, total)}
</div>
${rows.map((row) => drawerFor(row)).join("")}`,
  });
  return body;
}

function verifyBanner(result) {
  if (result.ok) return banner("ok", `链完整：已校验 ${result.checked} 行。`);
  // badId points at a row only when the disagreement is on that row; head,
  // head_missing and anchor are failures of the trust boundary itself.
  switch (result.reason) {
    case "head_missing":
      return banner("danger", "链头缺失：无法校验，也不允许写入新的审计行。请从备份恢复链头。");
    case "head":
      return banner("danger", `链头不一致：链尾可能被截断，或链头被改动（已校验 ${result.checked} 行）。`);
    case "anchor":
      return banner("danger", "锚点缺失或损坏：无法从保留边界继续校验。");
    case "prev":
      return banner("danger", `第 ${result.badId} 行与前一行的哈希断开（已校验 ${result.checked} 行）。`);
    case "hash":
      return banner("danger", `第 ${result.badId} 行内容与哈希不一致（已校验 ${result.checked} 行）。`);
    default:
      return banner("danger", `链校验失败（已校验 ${result.checked} 行）。`);
  }
}

export function createAuditRoutes() {
  return [
    {
      method: "GET",
      match: (path) => path === "/audit",
      handler: ({ res, db, csrf, url }) => {
        const query = filters(url);
        const { rows, total } = auditRows(db, query);
        const counts = auditCounts(db, query);
        const body = layout({
          title: "审计", csrf, current: "/audit", db,
          body: auditPage({ rows, total, query, counts, csrf }),
        });
        sendHtml(res, 200, body);
      },
    },
    {
      method: "POST",
      match: (path) => path === "/audit/verify",
      handler: async (ctx) => {
        if (ctx.session?.subject !== "admin") {
          sendHtml(ctx.res, 403, forbiddenPage({ csrf: ctx.csrf }));
          return;
        }
        const form = await csrfForm(ctx);
        if (!form) return;
        const query = {
          action: String(form.get("action") ?? "").trim(),
          actor: String(form.get("actor") ?? "").trim(),
          result: String(form.get("result") ?? "").trim(),
          page: Math.max(1, Number.parseInt(form.get("page") ?? "1", 10) || 1),
        };
        const { rows, total } = auditRows(ctx.db, query);
        const counts = auditCounts(ctx.db, query);
        const verify = verifyChain(ctx.db);
        const body = layout({
          title: "审计", csrf: ctx.csrf, current: "/audit", db: ctx.db,
          body: auditPage({ rows, total, query, counts, csrf: ctx.csrf, verify }),
        });
        sendHtml(ctx.res, 200, body);
      },
    },
    {
      method: "GET",
      match: (path) => path === "/api/v1/audit",
      handler: ({ res, db, url }) => {
        const { rows, total } = auditRows(db, filters(url));
        sendJson(res, 200, { total, rows });
      },
    },
  ];
}
