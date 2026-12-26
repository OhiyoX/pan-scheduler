import { escapeHtml } from "./escape.mjs";
import {
  banner, drawerHead, drawerKv, drawerTemplate, emptyState, formatClock, formatDate,
  formatShortTime, formatTime, icon,
  page, pageBar, st, subPicker,
  table,
} from "./ui.mjs";

const TRIGGERS = { cron: "定时", manual: "手动" };
const STATUSES = {
  running: ["运行中", "acc"],
  ok: ["成功", "ok"],
  partial: ["部分成功", "amber"],
  failed: ["失败", "danger"],
};

function statusOf(row) {
  const [label, variant] = STATUSES[row.status] ?? [row.status, "off"];
  return st(label, variant);
}

function statsText(stats = {}) {
  return [
    `发现 ${Number(stats.discovered) || 0}`,
    `新增 ${Number(stats.newItems) || 0}`,
    `保存 ${Number(stats.saved) || 0}`,
    `中转 ${Number(stats.relayed) || 0}`,
    `跳过 ${Number(stats.skipped) || 0}`,
    `失败 ${Number(stats.failed) || 0}`,
  ].join(" · ");
}

// 手机上这行只能留最重要的：存了几个、存到哪；失败就是原因。
// 完整统计仍在抽屉与详情页，不在卡片里挤成一串省略号。
export function resultText(row) {
  const stats = row.stats ?? {};
  const saved = Number(stats.saved) || 0;
  const relayed = Number(stats.relayed) || 0;
  const failed = Number(stats.failed) || 0;
  const downloads = Number(row.detail?.counts?.downloads) || 0;
  const dir = row.detail?.targetDir;
  if (saved > 0) {
    return `新增 ${Number(stats.newItems) || 0} · 保存 ${saved}${relayed ? ` · 中转 ${relayed}` : ""}${downloads ? ` · 下载 ${downloads}` : ""}${dir ? ` → ${dir}` : ""}${failed ? ` · 失败 ${failed}` : ""}`;
  }
  if (relayed > 0) {
    return `新增 ${Number(stats.newItems) || 0} · 中转 ${relayed}${dir ? ` → ${dir}` : ""}${failed ? ` · 失败 ${failed}` : ""}`;
  }
  const discovered = Number(stats.discovered) || 0;
  return `发现 ${discovered} · 没有新增${Number(stats.skipped) ? ` · 跳过 ${Number(stats.skipped)}` : ""}${failed ? ` · 失败 ${failed}` : ""}`;
}

// The end of a run is a clock, not a second date: on the same day only "17:39"
// is new information, and an unfinished run says so instead of showing 1970.
function finishText(row) {
  const finished = Number(row.finished_at);
  if (!Number.isFinite(finished) || finished <= 0) return "进行中";
  const startDay = formatDate(row.started_at);
  // Same day: only the clock is new. Another day: the date it finished matters.
  return startDay === formatDate(finished) ? `→ ${formatClock(finished)}` : `→ ${formatShortTime(finished)}`;
}

function runName(row) {
  return row.subscription_name ?? `#${row.subscription_id ?? "—"}`;
}

// Filters are URL state, not a chip per subscription. A strip of subscription
// names grows one tab per task -- and those names are content titles, not
// categories: "[示例字幕组]国日双语中字demo_title_93_1080p.m+k+v" is a real
// one. So the strip carries only the four statuses (bounded forever) and the
// subscription picker keeps one fixed width however many subscriptions exist.
const STATUS_TABS = [
  ["failed", "失败"],
  ["partial", "部分成功"],
  ["ok", "成功"],
  ["running", "运行中"],
];

// The event axis answers 「这次到底做了什么」, which the status cannot: a run can
// end ok after saving nothing, and a failed run may still have saved 20 files.
// Values match the stats blob, plus download, which lives in the run's detail.
export const EVENT_TABS = [
  ["new", "有新增"],
  ["saved", "有转存"],
  ["relay", "有中转"],
  ["download", "有下载"],
];

export function matchesEvent(row, event) {
  const stats = row.stats ?? {};
  switch (event) {
    case "new": return (Number(stats.newItems) || 0) > 0;
    case "saved": return (Number(stats.saved) || 0) > 0;
    case "relay": return (Number(stats.relayed) || 0) > 0;
    case "download": return (Number(row.detail?.counts?.downloads) || 0) > 0;
    default: return true;
  }
}

function runsHref({ status, sub, event }) {
  const params = new URLSearchParams();
  if (sub) params.set("sub", String(sub));
  if (status) params.set("status", status);
  if (event) params.set("event", event);
  const query = params.toString();
  return query ? `/runs?${query}` : "/runs";
}

function eventTabs({ facetRows, event, status, sub }) {
  const current = event || "";
  const count = (value) => facetRows.filter((row) => matchesEvent(row, value)).length;
  const present = EVENT_TABS.filter(([value]) => value === current || count(value) > 0);
  if (!present.length) return "";
  const chip = ([value, label]) => `<a class="${value === current ? "on" : ""}" role="tab" aria-selected="${value === current}" href="${escapeHtml(runsHref({ status, sub, event: value }))}">${label}<span class="n">${count(value)}</span></a>`;
  return `<div class="seg" role="tablist" aria-label="按事件筛选">${[["", "任何事"], ...present].map(chip).join("")}</div>`;
}

function statusTabs({ facetRows, status, sub, event }) {
  const current = status || "";
  const count = (value) => (value ? facetRows.filter((row) => row.status === value).length : facetRows.length);
  // Only statuses that actually occur, so nothing shows a pointless "0" -- but
  // an active ?status= stays as the way back to 全部 even once it emptied out.
  const present = STATUS_TABS.filter(([value]) => value === current || facetRows.some((row) => row.status === value));
  if (!present.length) return "";
  const chip = ([value, label]) => `<a class="${value === current ? "on" : ""}" role="tab" aria-selected="${value === current}" href="${escapeHtml(runsHref({ status: value, sub, event }))}">${label}<span class="n">${count(value)}</span></a>`;
  return `<div class="seg" role="tablist" aria-label="按状态筛选">${[["", "全部"], ...present].map(chip).join("")}</div>`;
}

// 「会存到哪」是运行结果的一部分，但它不依赖逐条明细：订阅的保存目录
// 和源端留存在每次运行里都一样，单独一行说清楚。
function destinationRows(detail) {
  const dest = [
    ["转存目标", detail.targetDir],
    ["源端留存", detail.sourceSaveDir],
  ].filter(([, value]) => value);
  return dest.length
    ? drawerKv(dest.map(([key, value]) => [key, `<span class="mono">${escapeHtml(value)}</span>`]))
    : "";
}

const OUTCOMES = {
  saved: ["已保存", "ok"],
  relayed: ["中转中", "acc"],
  skipped: ["已跳过", "off"],
  failed: ["失败", "danger"],
  pending: ["待转存", "off"],
};

const DOWNLOAD_STATES = {
  queued: ["排队中", "off"],
  running: ["下载中", "acc"],
  downloading: ["下载中", "acc"],
  done: ["已下载", "ok"],
  failed: ["下载失败", "danger"],
  canceled: ["已取消", "off"],
};

const RELAY_STATES = {
  queued: ["排队中", "off"],
  downloading: ["下载副本", "acc"],
  downloaded: ["待上传", "acc"],
  uploading: ["上传中", "acc"],
  uploaded: ["已上传", "ok"],
  failed: ["中转失败", "danger"],
  canceled: ["已取消", "off"],
};

function outcomeSt(outcome) {
  const [label, variant] = OUTCOMES[outcome] ?? [outcome, "off"];
  return st(label, variant);
}

function stateLine(label, state, map, path, extra = "") {
  const [text, variant] = map[state] ?? [state ?? "—", "off"];
  const where = path ? ` · <span class="mono">${escapeHtml(path)}</span>` : "";
  return `<div class="muted">${label}：<span class="st ${variant}">${escapeHtml(text)}</span>${where}${extra}</div>`;
}

// 一条文件在运行页上的完整答案：结果、保存/中转位置、下载位置、错误。
function itemLines(item) {
  const lines = [`<div>${outcomeSt(item.outcome)} <b>${escapeHtml(item.name)}</b></div>`];
  if (item.savedPath) {
    const label = item.outcome === "relayed" ? "中转副本" : "保存到";
    lines.push(`<div class="muted">${label}：<span class="mono">${escapeHtml(item.savedPath)}</span></div>`);
  }
  if (item.targetPath) {
    lines.push(`<div class="muted">目标盘：<span class="mono">${escapeHtml(item.targetPath)}</span></div>`);
  }
  if (item.relay) {
    const percent = item.relay.bytesTotal > 0
      ? ` · ${Math.min(100, Math.round((item.relay.bytesDone / item.relay.bytesTotal) * 100))}%`
      : "";
    lines.push(stateLine("中转", item.relay.state, RELAY_STATES, item.relay.targetPath, percent));
  }
  if (item.download) {
    const percent = item.download.bytesTotal > 0
      ? ` · ${Math.min(100, Math.round((item.download.bytesDone / item.download.bytesTotal) * 100))}%`
      : "";
    lines.push(stateLine("下载", item.download.state, DOWNLOAD_STATES, item.download.localPath, percent));
    if (item.download.error) lines.push(`<div class="st danger">下载失败：${escapeHtml(item.download.error)}</div>`);
  }
  if (item.error) lines.push(`<div class="st danger">原因：${escapeHtml(item.error)}</div>`);
  if (!item.savedPath && !item.targetPath && item.sourcePath) {
    lines.push(`<div class="muted">源文件：<span class="mono">${escapeHtml(item.sourcePath)}</span></div>`);
  }
  return lines.join("");
}

function detailCountsText(detail) {
  const counts = detail.counts ?? {};
  const items = detail.items ?? [];
  if (detail.fallback) {
    const total = detail.fallbackTotal ?? items.length;
    return `旧运行没有逐条记录；以下是订阅当前已保存/跳过的内容（共 ${total} 项），不是本次运行的快照。`;
  }
  if (detail.inferred && !items.length) {
    return "这次运行早于逐条明细，无法还原；点下面的按钮去看订阅当前内容。";
  }
  if (detail.inferred) {
    return `旧记录（按首次发现时间推断）：${items.length} 项 · 已保存 ${counts.saved ?? 0} · 跳过 ${counts.skipped ?? 0} · 失败 ${counts.failed ?? 0}`;
  }
  if (!items.length) {
    if (detail.error) return `运行在产生逐条结果前失败：${detail.error}`;
    const discovered = Number(detail.stats?.discovered ?? 0);
    return discovered > 0
      ? `本次发现 ${discovered} 项，没有新增条目（内容都已在库或被规则跳过）。`
      : "本次没有发现新条目。";
  }
  return `本次处理 ${counts.total ?? items.length} 项 · 已保存 ${counts.saved ?? 0}${counts.relayed ? ` · 中转 ${counts.relayed}` : ""}${counts.skipped ? ` · 跳过 ${counts.skipped}` : ""}${counts.failed ? ` · 失败 ${counts.failed}` : ""}${counts.downloads ? ` · 下载 ${counts.downloads}` : ""}`;
}

// 抽屉里先给 12 条；完整清单在 /runs/:id，避免一次渲染几百行。
export function runDetailSection(detail, { limit = 12 } = {}) {
  if (!detail) return "";
  const items = detail.items ?? [];
  const shown = items.slice(0, limit);
  const rowsHtml = shown.length
    ? `<div class="ditems">${shown.map((item) => `<div class="ditem">${itemLines(item)}</div>`).join("")}</div>`
    : "";
  const more = items.length > shown.length || detail.truncated
    ? `<p class="help">还有 ${Math.max(0, items.length - shown.length)} 项 · <a href="/runs/${detail.runId}">查看全部明细</a></p>`
    : "";
  const actions = [];
  if (detail.exact && items.length <= shown.length && !detail.truncated) {
    actions.push(`<a class="btn ghost sm" href="/runs/${detail.runId}">运行详细页</a>`);
  }
  if (detail.subscriptionId) {
    actions.push(`<a class="btn sm" href="/subscriptions/${detail.subscriptionId}?items=all">查看订阅内容</a>`);
  }
  const actionRow = actions.length ? `<div class="row mt-3">${actions.join("")}</div>` : "";
  return `<div class="dsec"><div class="sect-h"><h2>明细</h2></div>
<p class="help">${escapeHtml(detailCountsText(detail))}</p>
${destinationRows(detail)}${rowsHtml}${more}${actionRow}</div>`;
}

export function runsPage({ rows, facetRows = rows, csrf, subs = [], status = "", sub = "", event = "" }) {
  const filtered = Boolean(status || sub || event);
  const tabs = statusTabs({ facetRows, status, sub, event });
  const events = eventTabs({ facetRows, event, status, sub });
  const picker = subPicker({ subs, active: sub, action: "/runs", keep: { status, event } });
  const body = rows.map((row) => `<tr class="click${row.status === "failed" ? " fail" : ""}" data-open-drawer="run-${row.id}" data-filter-row>
<td><div class="nm"><b>${escapeHtml(runName(row))}</b><span class="sub2"><span class="kind">#${row.id}</span>${escapeHtml(TRIGGERS[row.trigger] ?? row.trigger)}</span></div></td>
<td>${statusOf(row)}</td>
<td class="cellt">${row.error ? escapeHtml(row.error) : escapeHtml(resultText(row))}</td>
<td class="cellt num">${escapeHtml(formatShortTime(row.started_at))}<div class="muted">${escapeHtml(finishText(row))}</div></td>
</tr>`);

  // 手机上这张卡片就是那一行：结果（尤其是错误原因）不能只活在抽屉里，
  // 否则「失败」两个字后面没有任何可行动的信息。
  const cards = rows.map((row) => `<div class="mc click${row.status === "failed" ? " fail" : ""}" data-open-drawer="run-${row.id}" data-filter-row>
<div class="b"><b>${escapeHtml(runName(row))}</b><div class="meta">${statusOf(row)}<span>${escapeHtml(TRIGGERS[row.trigger] ?? row.trigger)}</span><span>${escapeHtml(formatShortTime(row.started_at))}</span></div>
<div class="sub2 ell" title="${escapeHtml(row.error || resultText(row))}">${escapeHtml(row.error || resultText(row))}</div></div></div>`);

  const drawers = rows.map((row) => drawerTemplate(`run-${row.id}`, `${drawerHead({ title: runName(row), statusHtml: statusOf(row) })}<div class="dbody scroll">
<div class="dsec">${drawerKv([
    ["编号", `<span class="mono">#${row.id}</span>`],
    // 抽屉的主要用途是「顺着这次运行去看那条订阅」，所以订阅是链接不是标签。
    ["订阅", row.detail?.subscriptionId
      ? `<a href="/subscriptions/${row.detail.subscriptionId}">${escapeHtml(runName(row))}</a>`
      : escapeHtml(runName(row))],
    ["触发", escapeHtml(TRIGGERS[row.trigger] ?? row.trigger)],
    ["状态", statusOf(row)],
    ["统计", escapeHtml(statsText(row.stats))],
    ["开始", escapeHtml(formatTime(row.started_at))],
    ["结束", escapeHtml(formatTime(row.finished_at))],
    ["错误", row.error ? `<span class="st danger">${escapeHtml(row.error)}</span>` : "—"],
  ])}</div>
${runDetailSection(row.detail)}
</div>`));

  return page({
    bar: pageBar({ title: "运行", count: rows.length }),
    body: `<p class="lede">订阅、中转、下载与健康检查的历史记录，最近 50 次。</p>
<div data-filter-scope>
<div class="toolbar"><label class="search">${icon("search")}<input data-filter placeholder="搜索订阅或错误" aria-label="搜索运行记录"><kbd>/</kbd></label>${tabs}${events}<span class="grow"></span>${picker}</div>
${table({
      cols: [{ label: "任务" }, { label: "状态", width: 100 }, { label: "结果" }, { label: "时间", width: 180 }],
      rows: body,
      empty: emptyState({
        message: filtered ? "没有符合条件的运行记录" : "还没有运行记录",
        hint: filtered ? "换一个状态或订阅，或者回到全部。" : "订阅首次运行后，这里会显示每次发现的条目与保存结果。",
        icon: "activity",
      }),
    })}
${cards.length ? `<div class="mcards">${cards.join("")}</div>` : ""}
</div>
${drawers.join("")}`,
  });
}

// 一次运行的完整明细页。抽屉用它回答「大概发生了什么」，这页回答
// 「这 118 个文件分别是什么、存到哪、下载到哪、哪个失败了」。
export function runDetailPage({ run, detail, name, subscriptionId = null }) {
  const items = detail?.items ?? [];
  const counts = detail?.counts ?? {};
  const rows = items.map((item) => `<tr>
<td><div class="nm"><b>${escapeHtml(item.name)}</b><span class="sub2 path ell">${escapeHtml(item.sourcePath ?? "—")}</span></div></td>
<td>${outcomeSt(item.outcome)}</td>
<td class="cellt"><span class="path">${escapeHtml(item.savedPath ?? item.targetPath ?? "—")}</span>${item.targetPath && item.savedPath ? `<div class="muted path">目标：${escapeHtml(item.targetPath)}</div>` : ""}</td>
<td class="cellt">${item.download
    ? `<span class="st ${(DOWNLOAD_STATES[item.download.state] ?? ["", "off"])[1]}">${escapeHtml((DOWNLOAD_STATES[item.download.state] ?? [item.download.state ?? "—"])[0])}</span><div class="muted path">${escapeHtml(item.download.localPath ?? "本地路径待定")}</div>${item.download.error ? `<div class="muted">${escapeHtml(item.download.error)}</div>` : ""}`
    : item.relay
      ? `<span class="muted">中转 · ${escapeHtml((RELAY_STATES[item.relay.state] ?? [item.relay.state ?? "—"])[0])}</span>`
      : '<span class="muted">未下载</span>'}</td>
<td class="cellt">${item.error ? `<span class="st danger">${escapeHtml(item.error)}</span>` : '<span class="muted">—</span>'}</td>
</tr>`);

  const cards = items.map((item) => `<div class="mc"><div class="b">${itemLines(item)}</div></div>`);

  const summary = detailCountsText(detail ?? { items: [] });
  const body = `<div class="dsec">${drawerKv([
    ["订阅", subscriptionId
      ? `<a href="/subscriptions/${subscriptionId}">${escapeHtml(name)}</a>`
      : escapeHtml(name)],
    ["触发", escapeHtml(TRIGGERS[run.trigger] ?? run.trigger)],
    ["状态", statusOf(run)],
    ["开始", escapeHtml(formatTime(run.started_at))],
    ["结束", escapeHtml(formatTime(run.finished_at))],
    ["错误", run.error ? `<span class="st danger">${escapeHtml(run.error)}</span>` : "—"],
  ])}</div>
${detail?.fallback ? banner("amber", "旧运行没有逐条记录；下表是订阅当前已保存/跳过的内容，不是本次运行的快照。") : ""}
<p class="lede">${escapeHtml(summary)}</p>
${destinationRows(detail ?? {})}
${items.length
    ? table({
      cols: [{ label: "文件" }, { label: "结果", width: 100 }, { label: "保存位置" }, { label: "下载", width: 220 }, { label: "错误", width: 220 }],
      rows,
      empty: "",
    })
    : emptyState({ message: "这次运行没有逐条明细", hint: summary, icon: "activity" })}
${cards.length ? `<div class="mcards">${cards.join("")}</div>` : ""}
<div class="row mt-4"><a class="btn ghost" href="/runs">${icon("activity")}返回运行列表</a>${subscriptionId ? `<a class="btn" href="/subscriptions/${subscriptionId}?items=all">查看订阅内容</a>` : ""}</div>`;

  return page({
    bar: pageBar({ title: `运行 #${run.id}`, count: items.length }),
    body,
  });
}
