import {
  drawerHead, drawerKv, drawerTemplate, emptyState, escapeHtml, formatShortTime,
  formatTime, icon,
  page, pageBar, st, table,
} from "./ui.mjs";
import { layout } from "./layout.mjs";
import { loadRunDetail } from "../run-detail.mjs";
import { resultText, runDetailSection } from "./runs.mjs";

function parseStats(raw) {
  try {
    const parsed = JSON.parse(raw || "{}");
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

// The dashboard owns its SQL so server.mjs stays a transport layer. main.mjs
// passes this function as `services.dashboard`.
export function dashboardData(db) {
  const one = (sql) => Number(db.prepare(sql).get().n) || 0;
  const providers = db.prepare(
    "SELECT provider, display_name, status, last_seen_at, error FROM providers ORDER BY provider",
  ).all();
  const runs = db.prepare(`SELECT r.id, r.subscription_id, r.trigger, r.status, r.started_at,
      r.finished_at, r.stats_json, r.error, r.detail_version, s.name AS subscription_name,
      s.target_dir, s.source_save_dir
    FROM runs r LEFT JOIN subscriptions s ON s.id = r.subscription_id
    ORDER BY r.id DESC LIMIT 5`).all();

  return {
    counts: {
      accounts: one("SELECT COUNT(*) AS n FROM accounts"),
      subscriptions: one("SELECT COUNT(*) AS n FROM subscriptions"),
      downloadsInFlight: one("SELECT COUNT(*) AS n FROM downloads WHERE state IN ('queued','running','downloading')"),
      relaysInFlight: one("SELECT COUNT(*) AS n FROM relay_jobs WHERE state IN ('queued','downloading','downloaded','uploading')"),
      accountsBroken: one("SELECT COUNT(*) AS n FROM accounts WHERE status IN ('auth_error','expired')"),
      subscriptionsBroken: one("SELECT COUNT(*) AS n FROM subscriptions WHERE status IN ('error','invalid','auth_error')"),
    },
    providers: providers.map((row) => ({
      provider: row.provider,
      displayName: row.display_name,
      status: row.status,
      lastSeenAt: row.last_seen_at,
      error: row.error,
    })),
    runs: runs.map((row) => ({
      ...row,
      stats: parseStats(row.stats_json),
    })),
  };
}

const TRIGGERS = { cron: "定时", manual: "手动" };
const RUN_STATUSES = {
  running: ["运行中", "acc"],
  ok: ["成功", "ok"],
  partial: ["部分成功", "amber"],
  failed: ["失败", "danger"],
};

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

function runName(row) {
  return row.subscription_name ?? `#${row.subscription_id ?? "—"}`;
}

function runStatus(row) {
  const [label, variant] = RUN_STATUSES[row.status] ?? [row.status, "off"];
  return st(label, variant);
}

function statCard({ href, glyph, label, value, detail }) {
  return `<a class="stat" href="${href}"><div class="t">${icon(glyph)}${label}</div><div class="n">${escapeHtml(String(value))}</div><div class="d">${detail}</div></a>`;
}

function providerHealth(providers) {
  if (!providers.length) {
    return emptyState({
      message: "还没有服务商",
      hint: "启动一个 adapter 容器后，注册表会在 60 秒内发现它。",
      icon: "server",
    });
  }
  return `<div class="list">${providers.map((row) => {
    const online = row.status === "ok";
    return `<a class="li" href="/providers"><span class="dot ${online ? "ok" : "danger"}"></span>
<div class="grow"><b>${escapeHtml(row.displayName)}</b>
<div class="muted">${escapeHtml(row.error || (online ? "adapter 在线" : "adapter 无响应"))} · 心跳 ${escapeHtml(formatTime(row.lastSeenAt))}</div></div>
<span class="r">${online ? "在线" : "离线"}</span></a>`;
  }).join("")}</div>`;
}

// 概览上的「最近运行」必须能直接回答「存了什么、存到哪、为什么失败」。
// 明细由同一个 loader 生成，和 /runs 页看到的是同一份记录。
export function dashboardPage({ data, csrf, db = null }) {
  const { counts, providers, runs } = data;
  if (db) {
    for (const row of runs) {
      row.detail = loadRunDetail(db, row, row.subscription_id ? {
        id: row.subscription_id,
        target_dir: row.target_dir,
        source_save_dir: row.source_save_dir,
      } : null);
    }
  }
  const accountsDetail = counts.accountsBroken
    ? `<span class="w">${counts.accountsBroken} 个账号认证失败</span>`
    : "全部可用";
  const subsDetail = counts.subscriptionsBroken
    ? `<span class="w">${counts.subscriptionsBroken} 条需处理</span>`
    : "运行正常";

  const rows = runs.map((row) => {
    const failed = row.status === "failed";
    return `<tr class="click${failed ? " fail" : ""}" data-open-drawer="run-${row.id}">
<td><div class="nm"><b>${escapeHtml(runName(row))}</b><span class="sub2"><span class="kind">#${row.id}</span>${escapeHtml(TRIGGERS[row.trigger] ?? row.trigger)}</span></div></td>
<td>${runStatus(row)}</td>
<td class="cellt cellwrap">${row.error ? escapeHtml(row.error) : escapeHtml(statsText(row.stats))}${!row.error && row.target_dir && Number(row.stats?.saved) > 0 ? `<div class="muted path ell">${escapeHtml(row.target_dir)}</div>` : ""}</td>
<td class="cellt num">${escapeHtml(formatShortTime(row.started_at))}</td>
</tr>`;
  });

  const runDrawers = runs.map((row) => drawerTemplate(`run-${row.id}`, `${drawerHead({ title: runName(row), statusHtml: runStatus(row) })}<div class="dbody scroll">
<div class="dsec">${drawerKv([
    ["编号", `<span class="mono">#${row.id}</span>`],
    ["订阅", escapeHtml(runName(row))],
    ["触发", escapeHtml(TRIGGERS[row.trigger] ?? row.trigger)],
    ["状态", runStatus(row)],
    ["统计", escapeHtml(statsText(row.stats))],
    ["开始", escapeHtml(formatTime(row.started_at))],
    ["结束", escapeHtml(formatTime(row.finished_at))],
    ["错误", row.error ? `<span class="st danger">${escapeHtml(row.error)}</span>` : "—"],
  ])}</div>
${runDetailSection(row.detail)}
<div class="dsec"><a class="btn ghost" href="/runs">${icon("activity")}全部运行</a></div>
</div>`)).join("");

  const runCards = runs.map((row) => `<div class="mc click${row.status === "failed" ? " fail" : ""}" data-open-drawer="run-${row.id}"><div class="b"><b>${escapeHtml(runName(row))}</b><div class="meta">${runStatus(row)}<span>${escapeHtml(TRIGGERS[row.trigger] ?? row.trigger)}</span><span>${escapeHtml(formatShortTime(row.started_at))}</span></div><div class="sub2 ell" title="${escapeHtml(row.error || resultText(row))}">${escapeHtml(row.error || resultText(row))}</div></div></div>`);

  const body = `<div class="stats">
${statCard({ href: "/accounts", glyph: "user", label: "账号", value: counts.accounts, detail: accountsDetail })}
${statCard({ href: "/subscriptions", glyph: "rss", label: "订阅", value: counts.subscriptions, detail: subsDetail })}
${statCard({ href: "/downloads", glyph: "download", label: "下载", value: counts.downloadsInFlight, detail: "队列中 / 进行中" })}
${statCard({ href: "/relays", glyph: "swap", label: "中转", value: counts.relaysInFlight, detail: "进行中的中转" })}
</div>
<div class="sect">
<div class="sect-h"><h2>最近运行</h2><span class="grow"></span><a class="btn ghost sm" href="/runs">全部</a></div>
${table({
    cols: [{ label: "任务" }, { label: "状态", width: 100 }, { label: "结果" }, { label: "开始", width: 150 }],
    rows,
    empty: emptyState({ message: "暂无运行记录", hint: "订阅或中转触发后会出现在这里", icon: "activity" }),
  })}
${runCards.length ? `<div class="mcards">${runCards.join("")}</div>` : ""}
</div>
<div class="ovrail">
<div class="sect">
<div class="sect-h"><h2>服务商健康</h2></div>
${providerHealth(providers)}
</div>
<div class="sect">
<div class="sect-h"><h2>快捷操作</h2></div>
<div class="row">
<a class="btn" href="/subscriptions/new">${icon("plus")}新建订阅</a>
<a class="btn" href="/accounts">${icon("user")}管理账号</a>
<a class="btn" href="/downloads">${icon("download")}下载队列</a>
</div>
</div>
</div>${runDrawers}`;

  return layout({
    title: "概览",
    csrf,
    db,
    current: "/",
    counts: {
      "/accounts": counts.accounts,
      "/subscriptions": counts.subscriptions,
      "/downloads": counts.downloadsInFlight,
      "/relays": counts.relaysInFlight,
    },
    body: page({
      bar: pageBar({
        title: "概览",
        actions: `<a class="btn primary sm" href="/subscriptions/new">${icon("plus")}新建订阅</a>`,
      }),
      body,
    }),
  });
}
