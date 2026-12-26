import { escapeHtml } from "./escape.mjs";
import { feedbackBanner } from "../feedback.mjs";
import {
  banner, compactProgress, drawerHead, drawerKv, drawerTemplate, emptyState, formatBytes,
  formatShortTime, formatTime, icon, isTimestamp, menuForm, menuLink, menuTemplate, moreButton, page,
  subPicker, pageBar, progressBar, progressText, providerPill, st, table,
} from "./ui.mjs";

// Keep these labels identical to DOWNLOAD_STATES in app.js: the poller rewrites
// the chip in place, and two wordings made it change after five seconds.
const STATES = {
  queued: ["排队", "off"],
  running: ["下载中", "ok"],
  downloading: ["下载中", "ok"],
  done: ["已完成", "ok"],
  failed: ["失败", "danger"],
  canceled: ["已取消", "off"],
};

const RETRYABLE = new Set(["queued", "running", "downloading", "failed", "canceled"]);
const CANCELABLE = new Set(["queued", "running", "downloading", "failed"]);

// §9.1 download filters, in the frozen order.
const FILTERS = [
  ["", "全部"],
  ["running", "下载中"],
  ["queued", "排队"],
  ["done", "完成"],
  ["failed", "失败"],
];


function stateSt(state) {
  const [label, variant] = STATES[state] ?? [state, "off"];
  return `<span class="st ${variant}" data-field="state"><span class="dot"></span>${escapeHtml(label)}</span>`;
}

function rowMenu(row, csrf) {
  const items = [menuLink(`#dl-${row.id}`, "查看详情", "eye")];
  if (RETRYABLE.has(row.state)) {
    items.push(menuForm({ action: `/downloads/${row.id}/retry`, csrf, label: "重新排队", glyph: "refresh" }));
  }
  if (CANCELABLE.has(row.state)) {
    items.push("<hr>", menuForm({ action: `/downloads/${row.id}/cancel`, csrf, label: "取消任务…", glyph: "ban", danger: true, confirm: "true", plain: true, confirmTitle: "取消这个下载任务？", confirmBody: "已下载到本地的文件不受影响。" }));
  }
  return menuTemplate(`menu-dl-${row.id}`, items.join(""));
}

// The downloader reports a total only once it has one; before that the honest
// answer is "the server has not said", not a dash that reads as "empty file".
function sizeKv(bytesTotal) {
  const total = Number(bytesTotal);
  return total > 0 ? [["大小", escapeHtml(formatBytes(total))]] : [["大小", '<span class="muted">服务端尚未报告</span>']];
}

function rateText(row) {
  const speed = Number(row.speed_bps);
  if (speed > 0) return `<span class="num">${escapeHtml(formatBytes(speed))}/s</span>`;
  return row.state === "running" || row.state === "downloading"
    ? '<span class="muted">计算中…</span>'
    : '<span class="muted">未在传输</span>';
}

function rowDrawer(row, csrf) {
  return drawerTemplate(`dl-${row.id}`, `${drawerHead({ title: `下载 #${row.id}`, statusHtml: stateSt(row.state) })}<div class="dbody scroll">
<div class="dsec">${progressBar(row.bytes_done, row.bytes_total, row.state === "failed" ? "danger" : row.state === "done" ? "ok" : "")}
<div class="muted num mt-2">${escapeHtml(progressText(row.bytes_done, row.bytes_total))}</div></div>
<div class="dsec">${drawerKv([
    ["状态", stateSt(row.state)],
    ["服务商", providerPill(row.provider, row.providerText)],
    ["账号", escapeHtml(row.accountText)],
    ["远端路径", `<span class="path">${escapeHtml(row.remote_path)}</span>`],
    ["本地路径", `<span class="path" data-field="local_path">${escapeHtml(row.local_path ?? "—")}</span>`],
    // Size, progress, rate and the retry clock are all in the row already; the
    // drawer used to show only paths, so "why is this slow, will it retry" had
    // no answer on screen.
    ...sizeKv(row.bytes_total),
    ["已下载", `<span class="num" data-field="bytes_done">${escapeHtml(formatBytes(row.bytes_done))}</span>`],
    ["速率", rateText(row)],
    ["尝试", `${Number(row.attempts) || 0} 次`],
    ...(isTimestamp(row.next_retry_at) ? [["下次重试", escapeHtml(formatTime(row.next_retry_at))]] : []),
    ...(isTimestamp(row.updated_at) ? [["更新", escapeHtml(formatTime(row.updated_at))]] : []),
    // 创建 is deliberately absent: the downloads table never stored one, and a
    // dash for a column that does not exist is exactly what the「—」rule forbids.
    // 更新 is the row's own last change, which is what it can honestly say.
    ["错误", `<span data-field="error"${row.error ? ' class="st danger"' : ' class="muted"'}>${escapeHtml(row.error ?? "—")}</span>`],
  ])}</div>
<div class="dsec"><h3>操作</h3><div class="row">
${RETRYABLE.has(row.state) ? `<form method="post" action="/downloads/${row.id}/retry"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><button class="btn" type="submit">${icon("refresh")}重新排队</button></form>` : ""}
${CANCELABLE.has(row.state) ? `<form method="post" action="/downloads/${row.id}/cancel"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><button class="btn danger-o" type="submit">${icon("ban")}取消</button></form>` : ""}
<a class="btn ghost" href="/downloads">返回队列</a>
</div></div>
</div>`);
}

// A row answers the state facet (下载中 also covers downloading, which used to
// fall through that tab) and the account facet. The subscription is not a flag:
// it is a server-side filter, so repeating it on every row would be a key no
// group ever reads.
function rowFlags(row) {
  const states = row.state === "running" || row.state === "downloading" ? "running downloading" : row.state;
  return escapeHtml(`${states} acct-${Number(row.account_id) || 0}`);
}

// The subscription is a server-side filter now, so a row only carries the
// state flags: one dimension fewer to keep in sync per row.
const ROW_GROUPS = "dl-state";

export function downloadsPage({
  rows, csrf, subs = [], state = "", sub = "", done = "", counts = {},
}) {
  const body = rows.map((row) => `<tr data-id="${row.id}" class="click${row.state === "failed" ? " fail" : ""}" data-open-drawer="dl-${row.id}" data-filter-row data-ctx-accounts="${row.account_id}" data-tab-row="${ROW_GROUPS}" data-tab-flags="${rowFlags(row)}">
<td><div class="nm"><b>#${row.id} · ${escapeHtml(row.accountText)}</b><span class="sub2">${providerPill(row.provider, row.providerText)}<span class="path ell">${escapeHtml(row.remote_path)}</span></span>${row.local_path ? `<span class="sub2 path ell">→ ${escapeHtml(row.local_path)}</span>` : ""}</div></td>
<td>${stateSt(row.state)}</td>
<td>${progressBar(row.bytes_done, row.bytes_total, row.state === "failed" ? "danger" : row.state === "done" ? "ok" : "")}<div class="muted num mt-2"><span data-field="progress">${escapeHtml(compactProgress(row.bytes_done, row.bytes_total))}</span></div></td>
<td class="cellt num">${row.state === "done"
  ? `${escapeHtml(formatShortTime(row.updated_at))} 完成${row.local_path ? `<div class="muted path ell" title="${escapeHtml(row.local_path)}">${escapeHtml(row.local_path)}</div>` : ""}`
  : `<span data-field="speed">${rateText(row)}</span>`}${row.error ? `<div class="st danger">${escapeHtml(row.error)}</div>` : ""}</td>
<td class="act">${moreButton(`menu-dl-${row.id}`)}</td>
</tr>`);

  const cards = rows.map((row) => `<div class="mc click${row.state === "failed" ? " fail" : ""}" data-open-drawer="dl-${row.id}" data-filter-row data-ctx-accounts="${row.account_id}" data-tab-row="${ROW_GROUPS}" data-tab-flags="${rowFlags(row)}">
<div class="b"><b>#${row.id} · ${escapeHtml(row.accountText)}</b><div class="meta">${stateSt(row.state)}<span>${escapeHtml(compactProgress(row.bytes_done, row.bytes_total))}</span>${Number(row.speed_bps) > 0 && (row.state === "running" || row.state === "downloading") ? `<span>${escapeHtml(formatBytes(row.speed_bps))}/s</span>` : ""}</div><div class="sub2 path ell">${escapeHtml(row.remote_path)}</div>${row.local_path ? `<div class="sub2 path ell">→ ${escapeHtml(row.local_path)}</div>` : ""}${progressBar(row.bytes_done, row.bytes_total)}${row.error ? `<div class="st danger">${escapeHtml(row.error)}</div>` : ""}</div>
${moreButton(`menu-dl-${row.id}`)}</div>`);

  const tableHtml = rows.length
    ? table({
      cols: [{ label: "任务" }, { label: "状态", width: 100 }, { label: "进度", width: 160 }, { label: "速度 / 完成", width: 150 }, { label: "", width: 48, cls: "act" }],
      rows: body,
      empty: "",
      tbodyAttrs: "data-downloads",
    })
    : `<div class="tw" data-downloads>${emptyState({
      message: "下载队列为空",
      hint: "原生转存会直接入队；中转任务在源文件下载完成后也会出现在这里。",
      icon: "download",
    })}</div>`;

  const picker = subPicker({ subs, active: sub, action: "/downloads", keep: { state } });
  // 刷新 is a real GET link: the server renders, partial navigation swaps the
  // body, and the active filter survives the click.
  const query = new URLSearchParams();
  if (state) query.set("state", state);
  if (sub) query.set("sub", String(sub));
  const refreshHref = `/downloads${query.toString() ? `?${query}` : ""}`;
  const filters = FILTERS.map(([value, label]) => {
    const on = state === value;
    const key = value || "all";
    return `<button type="button" class="${on ? "on" : ""}" role="tab" aria-selected="${on}" data-tab-value="${key}">${label}<span class="n" data-tab-count="dl-state:${key}">${counts[value] ?? 0}</span></button>`;
  }).join("");

  return page({
    bar: pageBar({
      title: "下载",
      count: rows.length,
      ctx: true,
      actions: `<a class="btn sm" href="${escapeHtml(refreshHref)}">${icon("refresh")}刷新</a>`,
    }),
    body: `${done ? feedbackBanner(new URLSearchParams({ done })) : ""}
<div data-filter-scope>
<div class="toolbar"><div class="seg" role="tablist" data-tab-group="dl-state">${filters}</div><span class="grow"></span>${picker}<span class="small muted" data-count-label>最近 ${rows.length} 条</span></div>
${tableHtml}
${cards.length ? `<div class="mcards">${cards.join("")}</div>` : ""}
</div>
${rows.map((row) => rowDrawer(row, csrf)).join("")}
${rows.map((row) => rowMenu(row, csrf)).join("")}`,
  });
}
