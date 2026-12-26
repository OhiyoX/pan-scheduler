import { escapeHtml } from "./escape.mjs";
import { feedbackBanner } from "../feedback.mjs";
import {
  banner, drawerHead, drawerKv, drawerTemplate, emptyState, formatBytes, formatTime, icon, isTimestamp,
  compactProgress, menuForm, menuLink, menuTemplate, moreButton, page, pageBar,
  subPicker, progressBar, progressText, st, table,
} from "./ui.mjs";

const STAGES = {
  queued: ["排队中", "off"],
  downloading: ["下载中", "ok"],
  downloaded: ["已下载", "ok"],
  uploading: ["上传中", "acc"],
  uploaded: ["完成", "ok"],
  failed: ["失败", "danger"],
  canceled: ["已取消", "off"],
};

const RETRYABLE = new Set(["queued", "downloading", "downloaded", "uploading", "failed", "canceled"]);
const CANCELABLE = new Set(["queued", "downloading", "downloaded", "uploading", "failed"]);

const FILTERS = [
  ["", "全部"],
  ["queued", "排队中"],
  ["downloading", "下载中"],
  ["uploading", "上传中"],
  ["failed", "失败"],
  ["uploaded", "完成"],
];


function stageSt(state) {
  const [label, variant] = STAGES[state] ?? [state, "off"];
  return st(label, variant);
}

function rowMenu(row, csrf) {
  const items = [menuLink(`#rl-${row.id}`, "查看详情", "eye")];
  if (RETRYABLE.has(row.state)) {
    items.push(menuForm({ action: `/relays/${row.id}/retry`, csrf, label: "重新排队", glyph: "refresh" }));
  }
  if (CANCELABLE.has(row.state)) {
    items.push("<hr>", menuForm({
      action: `/relays/${row.id}/cancel`,
      csrf,
      label: "取消任务…",
      glyph: "ban",
      danger: true,
      confirm: String(row.id),
      confirmTitle: "取消这个中转任务？",
      confirmBody: "已下载的暂存文件会在下一轮清理时移除。",
      confirmHint: "任务编号",
    }));
  }
  return menuTemplate(`menu-rl-${row.id}`, items.join(""));
}

function rowDrawer(row, csrf) {
  return drawerTemplate(`rl-${row.id}`, `${drawerHead({ title: `中转 #${row.id}`, statusHtml: stageSt(row.state) })}<div class="dbody scroll">
<div class="dsec">${progressBar(row.bytes_done, row.bytes_total, row.state === "failed" ? "danger" : row.state === "uploaded" ? "ok" : "")}
<div class="muted num mt-2">${escapeHtml(progressText(row.bytes_done, row.bytes_total))}</div></div>
<div class="dsec">${drawerKv([
    ["阶段", stageSt(row.state)],
    ["源 → 目标", `${escapeHtml(row.sourceText)} → ${escapeHtml(row.targetText)}`],
    ["源路径", `<span class="path">${escapeHtml(row.source_path)}</span>`],
    ["目标路径", `<span class="path">${escapeHtml(row.target_path)}</span>`],
    ...(Number(row.bytes_total) > 0 ? [["大小", escapeHtml(formatBytes(row.bytes_total))]] : []),
    ...(Number(row.bytes_done) > 0
      ? [["已传输", `${escapeHtml(formatBytes(row.bytes_done))} · ${escapeHtml(progressText(row.bytes_done, row.bytes_total))}`]]
      : []),
    ["尝试", `${Number(row.attempts) || 0} 次`],
    ...(isTimestamp(row.next_retry_at) ? [["下次重试", escapeHtml(formatTime(row.next_retry_at))]] : []),
    ...(isTimestamp(row.updated_at) ? [["更新", escapeHtml(formatTime(row.updated_at))]] : []),
    ["错误", row.error ? `<span class="st danger">${escapeHtml(row.error)}</span>` : "—"],
  ])}</div>
<div class="dsec"><h3>操作</h3><div class="row">
${RETRYABLE.has(row.state) ? `<form method="post" action="/relays/${row.id}/retry"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><button class="btn" type="submit">${icon("refresh")}重新排队</button></form>` : ""}
${CANCELABLE.has(row.state) ? `<form method="post" action="/relays/${row.id}/cancel"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><button class="btn danger-o" type="submit">${icon("ban")}取消</button></form>` : ""}
<a class="btn ghost" href="/relays">返回列表</a>
</div></div>
</div>`);
}

// State plus both accounts: a relay touches a source and a target, and either is
// a legitimate filter later. The subscription is a server-side filter, not a flag.
function rowFlags(row) {
  return escapeHtml(`${row.state} acct-${Number(row.source_account_id) || 0} acct-${Number(row.target_account_id) || 0}`);
}

// The subscription is a server-side filter now, so a row only carries the
// state flags: one dimension fewer to keep in sync per row.
const ROW_GROUPS = "relay-state";

export function relaysPage({
  rows, csrf, subs = [], state = "", sub = "", done = "", counts = {},
}) {
  const body = rows.map((row) => `<tr class="click${row.state === "failed" ? " fail" : ""}" data-open-drawer="rl-${row.id}" data-filter-row data-ctx-accounts="${row.source_account_id},${row.target_account_id}" data-tab-row="${ROW_GROUPS}" data-tab-flags="${rowFlags(row)}">
<td><div class="nm"><b>#${row.id} ${escapeHtml(row.sourceText)}</b><span class="sub2">→ ${escapeHtml(row.targetText)}</span></div></td>
<td>${stageSt(row.state)}</td>
<td>${progressBar(row.bytes_done, row.bytes_total, row.state === "failed" ? "danger" : row.state === "uploaded" ? "ok" : "")}<div class="muted num mt-2">${escapeHtml(compactProgress(row.bytes_done, row.bytes_total))}</div></td>
<td class="cellt"><span class="path ell">${escapeHtml(row.target_path)}</span><div class="muted">${escapeHtml(row.error ?? "")}</div></td>
<td class="act">${moreButton(`menu-rl-${row.id}`)}</td>
</tr>`);

  const cards = rows.map((row) => `<div class="mc click${row.state === "failed" ? " fail" : ""}" data-open-drawer="rl-${row.id}" data-filter-row data-ctx-accounts="${row.source_account_id},${row.target_account_id}" data-tab-row="${ROW_GROUPS}" data-tab-flags="${rowFlags(row)}">
<div class="b"><b>#${row.id} ${escapeHtml(row.sourceText)}</b><span class="sub2">→ ${escapeHtml(row.targetText)}</span><div class="meta">${stageSt(row.state)}<span>${escapeHtml(compactProgress(row.bytes_done, row.bytes_total))}</span></div>${progressBar(row.bytes_done, row.bytes_total)}<span class="path ell">${escapeHtml(row.target_path)}</span>${row.error ? `<div class="muted">${escapeHtml(row.error)}</div>` : ""}</div>
${moreButton(`menu-rl-${row.id}`)}</div>`);

  const tableHtml = rows.length
    ? table({
      cols: [{ label: "路由" }, { label: "阶段", width: 100 }, { label: "进度", width: 180 }, { label: "目标路径" }, { label: "", width: 48, cls: "act" }],
      rows: body,
      empty: "",
    })
    : `<div class="tw">${emptyState({ message: "当前没有中转任务", hint: "中转订阅完成一次源端转存后，任务会出现在这里。", icon: "swap" })}</div>`;

  const picker = subPicker({ subs, active: sub, action: "/relays", keep: { state } });
  const filters = FILTERS.map(([value, label]) => {
    const on = state === value;
    const key = value || "all";
    return `<button type="button" class="${on ? "on" : ""}" role="tab" aria-selected="${on}" data-tab-value="${key}">${label}<span class="n" data-tab-count="relay-state:${key}">${counts[value] ?? 0}</span></button>`;
  }).join("");

  return page({
    bar: pageBar({ title: "中转", count: rows.length, ctx: true }),
    body: `<p class="lede">中转任务逐个执行：先下载到暂存目录，再上传到目标网盘，最后按需清理源文件。</p>
${done ? feedbackBanner(new URLSearchParams({ done })) : ""}
<div data-filter-scope>
<div class="toolbar"><div class="seg" role="tablist" data-tab-group="relay-state">${filters}</div><span class="grow"></span>${picker}<span class="small muted" data-count-label>最近 ${rows.length} 条</span></div>
${tableHtml}
${cards.length ? `<div class="mcards">${cards.join("")}</div>` : ""}
</div>
${rows.map((row) => rowDrawer(row, csrf)).join("")}
${rows.map((row) => rowMenu(row, csrf)).join("")}`,
  });
}
