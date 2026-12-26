import { escapeHtml } from "./escape.mjs";
import { feedbackBanner } from "../feedback.mjs";
import { fileDrawer, fileRow, fileTable } from "./file-table.mjs";
import { ASYNC_MARKER, asyncSkeleton } from "./files.mjs";
import {
  banner, describeCron, drawerHead, drawerKv, drawerTemplate, emptyState, fieldError,
  formatBytes, formatShortTime, formatTime, icon, menuForm, menuLink, menuTemplate,
  moreButton, page, pageBar, providerPill, st, table, tag,
} from "./ui.mjs";

const MODES = [
  ["auto", "自动判断"],
  ["native", "原生转存"],
  ["relay", "中转（经本地暂存）"],
];

const STATUS_DOTS = new Set(["ok", "amber", "danger", "off", "acc"]);

// 库里是 JSON 数组，表格与抽屉里都写成 "a, b"；坏数据当没有标签。
function tagsText(tagsJson) {
  try {
    const parsed = JSON.parse(tagsJson || "[]");
    return Array.isArray(parsed) ? parsed.map((tag) => String(tag).trim()).filter(Boolean).join(", ") : "";
  } catch {
    return "";
  }
}

function dotVariant(variant) {
  return STATUS_DOTS.has(variant) ? variant : "off";
}

function selected(value, candidate) {
  return String(value ?? "") === String(candidate) ? " selected" : "";
}

function checked(value) {
  return value ? " checked" : "";
}

function providerOptions(providers, value) {
  const items = providers.map((provider) =>
    `<option value="${escapeHtml(provider.provider)}"${selected(value, provider.provider)}>${escapeHtml(provider.displayName)}</option>`);
  return `<option value="">选择服务商</option>${items.join("")}`;
}

function accountOptions(accounts, providersById, value) {
  const items = accounts.map((account) => {
    const provider = providersById.get(account.provider);
    const label = `${provider?.displayName ?? account.provider} · ${account.name}`;
    return `<option value="${account.id}" data-provider="${escapeHtml(account.provider)}"${selected(value, account.id)}>${escapeHtml(label)}</option>`;
  });
  return `<option value="">选择账号</option>${items.join("")}`;
}

function subscriptionFields({ values, errors, accounts, providers, csrf, isEdit = false, dirs = [] }) {
  const dirOptions = escapeHtml(JSON.stringify(dirs));
  const providersById = new Map(providers.map((row) => [row.provider, row]));
  const sourceSaveHidden = values.transfer_mode === "native" && !errors.source_save_dir ? " hidden" : "";
  return `<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
<div class="sect">
<div class="sect-h"><h2>基本信息</h2></div>
<div class="grid2">
<div class="fld">
<label for="sub-name">名称</label>
<input class="inp" id="sub-name" name="name" value="${escapeHtml(values.name ?? "")}" autocomplete="off" required>
${fieldError(errors.name)}
</div>
<div class="fld">
<label for="sub-cron">Cron <small>cron</small></label>
<input class="inp mono" id="sub-cron" name="cron" value="${escapeHtml(values.cron ?? "0 3 * * *")}" autocomplete="off" spellcheck="false" required>
<span class="help">5 段表达式，按 Asia/Shanghai 计算。</span>
${fieldError(errors.cron)}
</div>
<div class="fld">
<label for="sub-transfer-mode">转存方式</label>
<select class="sel" id="sub-transfer-mode" name="transfer_mode" data-transfer-mode>
${MODES.map(([value, label]) => `<option value="${value}"${selected(values.transfer_mode ?? "auto", value)}>${label}</option>`).join("")}
</select>
<span class="help">原生 = 同盘转存；中转 = 跨盘；自动 = 能原生则原生</span>
${fieldError(errors.transfer_mode)}
</div>
</div>
</div>
<div class="sect">
<div class="sect-h"><h2>来源分享</h2></div>
<div class="grid2">
<div class="fld">
<label for="sub-source-provider">源服务商</label>
<select class="sel" id="sub-source-provider" name="source_provider" data-provider-select="source" required>
${providerOptions(providers, values.source_provider)}
</select>
${fieldError(errors.source_provider)}
</div>
<div class="fld">
<label for="sub-source-account">源账号</label>
<select class="sel" id="sub-source-account" name="source_account_id" data-account-select="source" required>
${accountOptions(accounts, providersById, values.source_account_id)}
</select>
${fieldError(errors.source_account_id)}
</div>
<div class="fld field-wide">
<div class="row">
<label for="sub-share-url">分享链接</label>
<span class="grow"></span>
<button class="btn ghost sm" type="button" data-share-import>${icon("share")}从网盘分享选择</button>
</div>
<input class="inp" id="sub-share-url" name="share_url" value="${escapeHtml(values.share_url ?? "")}" autocomplete="off" spellcheck="false" required>
${fieldError(errors.share_url)}
</div>
<div class="fld">
<label for="sub-pwd">提取码 <span class="muted">可选</span></label>
<input class="inp mono" id="sub-pwd" name="pwd" value="" autocomplete="off" spellcheck="false" placeholder="无则留空">
<span class="help">${isEdit ? "留空时保持原提取码不变；已保存的提取码不会回显。" : "没有提取码时留空；提交失败后需要重新输入。"}</span>
${fieldError(errors.pwd)}
</div>
</div>
</div>
<div class="sect">
<div class="sect-h"><h2>目标</h2></div>
<div class="grid2">
<div class="fld">
<label for="sub-target-provider">目标服务商</label>
<select class="sel" id="sub-target-provider" name="target_provider" data-provider-select="target" required>
${providerOptions(providers, values.target_provider)}
</select>
${fieldError(errors.target_provider)}
</div>
<div class="fld">
<label for="sub-target-account">目标账号</label>
<select class="sel" id="sub-target-account" name="target_account_id" data-account-select="target" required>
${accountOptions(accounts, providersById, values.target_account_id)}
</select>
${fieldError(errors.target_account_id)}
</div>
<div class="fld">
<label for="sub-target-dir">保存目录</label>
<input class="inp mono" id="sub-target-dir" name="target_dir" value="${escapeHtml(values.target_dir ?? "/")}" data-dir-options="${dirOptions}" autocomplete="off" spellcheck="false" required>
<button class="btn ghost sm" type="button" data-dir-browse="target">${icon("folder")}浏览网盘目录</button>
<span class="help">目标网盘中的绝对路径，以 / 开头；点开后按订阅名称推荐最合适的目录，也可浏览网盘。</span>
${fieldError(errors.target_dir)}
</div>
<div class="fld" data-source-save-field${sourceSaveHidden}>
<label for="sub-source-save-dir">暂存目录</label>
<input class="inp mono" id="sub-source-save-dir" name="source_save_dir" value="${escapeHtml(values.source_save_dir ?? "")}" data-dir-options="${dirOptions}" autocomplete="off" spellcheck="false">
<button class="btn ghost sm" type="button" data-dir-browse="source">${icon("folder")}浏览网盘目录</button>
<span class="help">中转时先把文件保存到源网盘的该目录，再上传到目标；自动跨盘时同样需要。</span>
${fieldError(errors.source_save_dir)}
</div>
${isEdit ? `<div class="fld">
<label for="sub-download-subdir">本地子目录</label>
<input class="inp mono" id="sub-download-subdir" name="download_subdir" value="${escapeHtml(values.download_subdir ?? "")}" autocomplete="off" spellcheck="false">
<span class="help">留空时使用订阅名称；下载统一落在 DOWNLOAD_ROOT 之下，可填已有子目录名。</span>
${fieldError(errors.download_subdir)}
</div>` : ""}
<div class="fld">
<label for="sub-tags">标签</label>
<input class="inp" id="sub-tags" name="tags" value="${escapeHtml(values.tags ?? "")}" autocomplete="off" placeholder="杂志, 时尚, 4K">
<span class="help">逗号分隔，数量不限。标签只用于页面筛选和唤醒作用域，不影响转存与落点。</span>
${fieldError(errors.tags)}
</div>
<div class="fld field-wide">
<label class="chk" for="sub-keep-source"><input id="sub-keep-source" name="keep_source_copy" type="checkbox"${checked(values.keep_source_copy)}><span>中转完成后保留源文件</span></label>
</div>
<div class="fld field-wide">
<label class="chk" for="sub-download-enabled"><input id="sub-download-enabled" name="download_enabled" type="checkbox"${checked(values.download_enabled)}><span>成功后同时下载到本地</span></label>
</div>
<div class="fld field-wide">
<label class="chk" for="sub-dedupe-md5"><input id="sub-dedupe-md5" name="dedupe_by_md5" type="checkbox"${checked(values.dedupe_by_md5)}><span>同一份文件只存一份（按 md5 去重）</span></label>
<span class="help">分享里同时有「平铺目录」和「合集」时，同一份内容不再重复转存；跳过的条目仍记进运行统计。</span>
</div>
</div>
</div>
<dialog id="share-import" class="dialog" aria-labelledby="share-import-title">
<div class="dialog-head">
<h2 id="share-import-title">选择网盘分享</h2>
<button class="btn ghost sm" type="button" data-close-dialog>关闭</button>
</div>
<p class="help" data-share-note>读取源账号的原生分享列表。</p>
<div class="share-list" data-share-list></div>
</dialog>`;
}

export function newSubscriptionPage({
  accounts, providers, csrf, values = {}, errors = {}, dirs = [],
}) {
  return page({
    narrow: true,
    bar: pageBar({
      title: "新建",
      crumb: { label: "订阅", href: "/subscriptions" },
      actions: `<a class="btn ghost" href="/subscriptions">取消</a>`,
    }),
    body: `<p class="lede">源账号负责读取分享并转存；目标账号接收文件。原生要求源与目标是同一账号。</p>
<form method="post" action="/subscriptions">
${subscriptionFields({ values, errors, accounts, providers, csrf, dirs })}
<div class="row mt-6">
<button class="btn primary" type="submit">创建订阅</button>
<a class="btn ghost" href="/subscriptions">取消</a>
</div>
</form>`,
  });
}

// 分享链接 with its extraction code: the full URL (so a paste into a browser or a
// chat works) and the code on its own line (so it can be copied alone). The code
// is not a hub credential -- it is the share's own password, and the person
// looking at this page is the one who typed it in.
function shareCell(url, pwd) {
  const full = pwd ? `${url}?pwd=${encodeURIComponent(pwd)}` : url;
  const code = pwd
    ? `<div class="row mt-2"><span class="mono" data-copy-text="${escapeHtml(pwd)}">${escapeHtml(pwd)}</span><button class="ibtn" type="button" data-copy-text="${escapeHtml(pwd)}" aria-label="复制提取码" title="复制提取码">${icon("copy")}</button></div>`
    : `<div class="muted small mt-2">无提取码</div>`;
  return `<div class="row"><span class="path">${escapeHtml(full)}</span>${icon("copy") ? `<button class="ibtn" type="button" data-copy-text="${escapeHtml(full)}" aria-label="复制分享链接" title="复制分享链接（含提取码）">${icon("copy")}</button>` : ""}</div>${code}`;
}

function subscriptionMenu(row, csrf) {
  const toggleLabel = row.enabled ? "暂停" : "启用";
  return menuTemplate(`menu-sub-${row.id}`, [
    menuLink(`/subscriptions/${row.id}`, "查看与编辑", "edit"),
    menuForm({
      action: `/subscriptions/${row.id}/run`,
      csrf,
      label: "立即运行",
      glyph: "play",
    }),
    menuForm({
      action: `/subscriptions/${row.id}/toggle`,
      csrf,
      label: toggleLabel,
      glyph: row.enabled ? "pause" : "play",
      // §7.4: pausing changes the plan, so it asks once; resuming is the way
      // back and stays one click.
      ...(row.enabled
        ? {
          confirm: "true",
          plain: true,
          confirmTitle: `暂停「${row.name}」？`,
          confirmBody: "会停止后续计划运行；已转存的文件和已排队的任务不受影响，随时可以启用。",
          confirmOk: "暂停",
        }
        : {}),
    }),
    "<hr>",
    menuForm({
      action: `/subscriptions/${row.id}/delete`,
      csrf,
      fields: '<input type="hidden" name="confirm" value="1">',
      label: "删除订阅…",
      glyph: "trash",
      danger: true,
      confirm: row.name,
      confirmTitle: `删除订阅「${row.name}」？`,
      confirmBody: "将停止计划任务并删除配置；已转存的文件不受影响。此操作不能撤销。",
      confirmHint: "订阅名称",
    }),
  ].join(""));
}

function subscriptionDrawer(row, csrf) {
  const status = st(row.statusLabel, dotVariant(row.statusVariant));
  const toggleLabel = row.enabled ? "暂停" : "启用";
  return drawerTemplate(`sub-${row.id}`, `${drawerHead({ title: row.name, statusHtml: status })}<div class="dbody scroll">
<div class="dsec">${drawerKv([
    ["状态", `${row.enabled ? status : `${st("已暂停", "off")}${["danger"].includes(row.statusVariant) ? st(row.statusLabel, "danger") : ""}`}${row.status_reason ? `<div class="muted">${escapeHtml(row.status_reason)}</div>` : ""}`],
    ["模式", tag(row.modeLabel)],
    ...(tagsText(row.tags_json) ? [["标签", tagsText(row.tags_json).split(", ").map((t) => tag(t)).join(" ")]] : []),
    ["计划", `${escapeHtml(describeCron(row.cron))}<div class="mono muted">${escapeHtml(row.cron)}</div><div class="muted">上次 ${escapeHtml(row.lastRunText)} · 下次 ${escapeHtml(row.nextRunText)}</div>`],
    ["来源", `${escapeHtml(row.sourceText)}`],
    ["目标", `${escapeHtml(row.targetText)}<div class="path">${escapeHtml(row.target_dir)}</div>`],
    ["分享", shareCell(row.share_url, row.pwd)],
    ["ID", `<span class="mono">#${row.id}</span>`],
  ])}</div>
<div class="dsec"><h3>操作</h3><div class="row">
<form method="post" action="/subscriptions/${row.id}/run"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><button class="btn" type="submit">${icon("play")}立即运行</button></form>
<a class="btn" href="/subscriptions/${row.id}">${icon("edit")}打开编辑页</a>
<form method="post" action="/subscriptions/${row.id}/toggle"${row.enabled ? ` data-confirm="true" data-confirm-mode="plain" data-confirm-ok="暂停" data-confirm-title="${escapeHtml(`暂停「${row.name}」？`)}" data-confirm-body="会停止后续计划运行；已转存的文件和已排队的任务不受影响，随时可以启用。"` : ""}><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><button class="btn" type="submit">${icon(row.enabled ? "pause" : "play")}${toggleLabel}</button></form>
</div></div>
<div class="dsec"><h3>危险操作</h3><div class="danger-zone"><div class="dz"><div class="t"><b>删除订阅</b>停止计划并删除配置</div>
<form method="post" action="/subscriptions/${row.id}/delete" data-confirm="${escapeHtml(row.name)}" data-confirm-title="${escapeHtml(`删除订阅「${row.name}」？`)}" data-confirm-body="将停止计划任务并删除配置；已转存的文件不受影响。">
<input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><input type="hidden" name="confirm" value="1">
<button class="btn danger-o" type="submit">删除…</button></form>
</div></div></div>
</div>`);
}

const FILTERS = [
  ["all", "全部"],
  ["active", "运行中"],
  ["paused", "已暂停"],
  ["attention", "异常"],
];

export function subscriptionsPage({ rows, csrf, state = "all", counts = {}, params = null }) {
  // A paused row is paused, whatever its stored status says: the scheduler skips
  // it, so showing 「正常」 next to a paused subscription is a lie. But the reason
  // it got parked matters too -- a dead share link parked by the runner must not
  // look like something the operator paused on purpose -- so the underlying
  // health rides along as a second chip instead of being swallowed.
  const feedback = params ? feedbackBanner(params) : "";
  const statusOf = (row) => {
    const unhealthy = ["danger"].includes(row.statusVariant);
    if (row.enabled) return st(row.statusLabel, dotVariant(row.statusVariant));
    const paused = st("已暂停", "off");
    return unhealthy ? `${paused}${st(row.statusLabel, "danger")}` : paused;
  };
  // The bucket a tab filters on, and the raw timestamp the sorter compares.
  const bucketOf = (row) => {
    if (!row.enabled) return "paused";
    if (["danger"].includes(row.statusVariant)) return "attention";
    return "active";
  };
  const rowsHtml = rows.map((row) => {
    const failed = row.enabled && ["danger"].includes(row.statusVariant);
    return `<tr class="click${failed ? " fail" : ""}${row.enabled ? "" : " dim"}" data-open-drawer="sub-${row.id}" data-filter-row data-ctx-accounts="${row.source_account_id},${row.target_account_id}" data-tab-row="sub-state" data-tab-flags="${bucketOf(row)}">
<td><div class="nm"><b><a href="/subscriptions/${row.id}">${escapeHtml(row.name)}</a></b><span class="sub2">${providerPill(row.source_provider)} ${escapeHtml(row.sourceAccountName ?? "")} → ${providerPill(row.target_provider)} <span class="path">${escapeHtml(row.target_dir)}</span></span>${tagsText(row.tags_json) ? `<span class="sub2">${tagsText(row.tags_json).split(", ").map((t) => `<a href="/subscriptions?tag=${encodeURIComponent(t)}">${tag(t)}</a>`).join(" ")}</span>` : ""}</div></td>
<td>${statusOf(row)}</td>
<td>${tag(row.modeLabel)}</td>
<td class="cellt" title="${escapeHtml(row.cron)}">${escapeHtml(describeCron(row.cron))}</td>
<td class="cellt num" data-sort="${Number(row.updated_at) || 0}">${escapeHtml(formatShortTime(row.updated_at))}</td>
<td class="cellt num" data-sort="${Number(row.checked_at) || 0}">${escapeHtml(formatShortTime(row.checked_at))}</td>
<td class="cellt num" data-sort="${Number(row.next_run_at) || 0}">${escapeHtml(formatShortTime(row.next_run_at))}</td>
<td class="act">${moreButton(`menu-sub-${row.id}`)}</td>
</tr>`;
  });

  const cards = rows.map((row) => `<div class="mc click${["danger"].includes(row.statusVariant) ? " fail" : ""}" data-open-drawer="sub-${row.id}" data-filter-row data-ctx-accounts="${row.source_account_id},${row.target_account_id}" data-tab-row="sub-state" data-tab-flags="${bucketOf(row)}">
<div class="b"><b>${escapeHtml(row.name)}</b><div class="meta">${statusOf(row)}${tag(row.modeLabel)}<span>${escapeHtml(describeCron(row.cron))}</span></div></div>
${moreButton(`menu-sub-${row.id}`)}</div>`);

  const filtersHtml = FILTERS.map(([value, label]) => {
    const count = counts[value] ?? 0;
    const on = state === value;
    return `<button type="button" class="${on ? "on" : ""}" role="tab" aria-selected="${on}" data-tab-value="${value}">${label}<span class="n" data-tab-count="sub-state:${value}">${count}</span></button>`;
  }).join("");

  const empty = emptyState({
    message: "还没有订阅",
    hint: "添加分享链接，按计划增量转存；也可以从网盘已有订阅导入。",
    icon: "rss",
    action: `<a class="btn primary sm" href="/subscriptions/new">新建订阅</a> <a class="btn ghost sm" href="/subscriptions/import">从原生订阅导入</a>`,
  });

  const tableHtml = table({
    cols: [
      { label: "订阅" }, { label: "状态", width: 100 }, { label: "模式", width: 90 },
      { label: "计划", width: 150 }, { label: "最近更新", width: 120 },
      { label: "最近检查", width: 120 }, { label: "下次运行", width: 120 },
      { label: "", width: 48, cls: "act" },
    ],
    rows: rowsHtml,
    empty,
    // 最近更新 desc: what changed most recently is what an operator opens first.
    sortDefault: { col: 4, dir: "desc" },
  });

  return page({
    bar: pageBar({
      title: "订阅",
      count: rows.length,
      ctx: true,
      actions: `<a class="btn sm" href="/subscriptions/import" aria-label="从原生订阅导入">${icon("rss")}<span class="hide-m">从原生订阅</span>导入</a><a class="btn primary sm" href="/subscriptions/new">${icon("plus")}新建</a>`,
    }),
    body: `<div data-filter-scope>
${feedback}<div class="toolbar">
<label class="search">${icon("search")}<input data-filter placeholder="搜索名称、分享或路径" aria-label="搜索订阅"><kbd>/</kbd></label>
<div class="seg" role="tablist" data-tab-group="sub-state">${filtersHtml}</div>
</div>
${tableHtml}
${cards.length ? `<div class="mcards">${cards.join("")}</div>` : ""}
</div>
${rows.map((row) => subscriptionDrawer(row, csrf)).join("")}
${rows.map((row) => subscriptionMenu(row, csrf)).join("")}`,
  });
}

// The native-subscription card only renders for providers that declare the
// capability (Baidu today). It intentionally shows the raw reason when the
// share cannot be resolved instead of hiding the panel -- a silent gap would
// look like the hub had checked and found nothing.
function nativePanelHtml({ row, native, csrf }) {
  if (native.error) {
    return `${banner("amber", `暂时无法查询原生订阅：${native.error}`)}`;
  }
  if (native.skipped) {
    return `${banner("info", `这条分享无法解析为原生订阅：${native.skipped.reason || "原因未知"}`)}`;
  }
  const item = native.item;
  if (!item) return "";
  const subscribed = Boolean(item.subscribed);
  const action = subscribed ? "cancel" : "add";
  const label = subscribed ? "取消原生订阅" : "同步为原生订阅";
  return `<div class="sect">
<div class="sect-h"><h2>百度原生订阅</h2></div>
<div class="kv">
<div class="k">状态</div><div>${subscribed ? st("已订阅", "ok") : st("未订阅", "off")}</div>
<div class="k">分享者</div><div><span class="mono">${escapeHtml(item.uk ?? "")}</span> · share_id <span class="mono">${escapeHtml(item.share_id ?? "")}</span></div>
<div class="k">上次更新</div><div>${escapeHtml(item.updated_at ? formatTime(item.updated_at) : "—")}</div>
<div class="k">订阅时间</div><div>${escapeHtml(item.subscribed_at ? formatTime(item.subscribed_at) : "—")}</div>
</div>
<form method="post" action="/subscriptions/${row.id}/native" class="mt-3">
<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
<input type="hidden" name="action" value="${action}">
<button class="btn${subscribed ? " danger-o" : ""}" type="submit">${label}</button>
</form>
<p class="help mt-3">原生订阅让百度自己跟踪这条链接的更新；分享者需要允许订阅（知识库分享或开启「自动转存」）才能生效。订阅后仍建议保留本订阅，用它做转存与下载。</p>
</div>`;
}

// Native-subscription import: Baidu can enumerate the share links an account
// already follows (/share/subscribe?method=list), so the hub offers to turn
// those into real subscriptions instead of asking for the links again. The
// rows keep Baidu's own change signal (has_update / last_update_time) visible
// so the list is useful even before anything is imported.
export function subscriptionsImportPage({
  accounts = [], csrf, sourceAccountId = null, targetAccountId = null, targetDir = null,
  rows = null, error = "", canToggle = false, done = null,
  async = false, asyncShell = false, asyncBanner = "",
}) {
  const accountOptions = accounts.map((row) =>
    `<option value="${row.id}"${selected(row.id, sourceAccountId)}>${escapeHtml(row.label)}</option>`).join("");
  const targetOptions = accounts.map((row) =>
    `<option value="${row.id}"${selected(row.id, targetAccountId)}>${escapeHtml(row.label)}</option>`).join("");

  const fallbackDir = targetDir || "/我的转存";
  const bannerHtml = done
    ? banner("ok", `已导入 ${done.imported} 条，跳过 ${done.skipped} 条（已存在或无法读取）。`)
    : "";
  const errorHtml = error ? banner("danger", error) : "";

  const listHtml = rows === null
    ? emptyState({ message: "选择源账号后读取它的原生订阅", icon: "rss" })
    : rows.length === 0
      ? emptyState({ message: "该账号没有原生订阅", hint: "在该网盘里订阅分享后，这里就会出现。", icon: "rss" })
      : table({
        cols: [{ label: "选择", width: 48 }, { label: "名称" }, { label: "单独目录", width: 240 }, { label: "分享" }, { label: "原生状态", width: 110 }, { label: "上次更新", width: 130 }, { label: "已导入", width: 90 }],
        rows: rows.map((row) => `<tr class="file-row" data-filter-row>
<td class="select-cell">${row.imported ? "" : `<input type="checkbox" name="picks" value="${escapeHtml(row.surl || row.share_url)}" form="import-form" aria-label="选择 ${escapeHtml(row.title || "未命名分享")}">`}</td>
<td><div class="nm"><b>${escapeHtml(row.title || "（未命名）")}</b>${row.duplicates > 1 ? `<span class="sub2">该网盘侧有 ${row.duplicates} 条同链接记录</span>` : ""}</div></td>
<td>${row.imported ? `<span class="muted">—</span>` : `<div class="actions"><input class="inp mono sm" name="d:${escapeHtml(row.key)}" value="" data-rec="${escapeHtml(row.rec || "")}" form="import-form" placeholder="${escapeHtml(fallbackDir)}" aria-label="${escapeHtml(row.title || "未命名分享")} 的保存目录" spellcheck="false"><button class="btn ghost sm" type="button" data-fill-rec>识别</button></div>`}</td>
<td><span class="path">${escapeHtml(row.share_url)}</span>${row.pwd ? `<div class="muted">提取码 <span class="mono">${escapeHtml(row.pwd)}</span></div>` : ""}</td>
<td>${row.statusVariant ? st(row.statusLabel, dotVariant(row.statusVariant)) : escapeHtml(row.statusLabel)}</td>
<td class="cellt num">${escapeHtml(row.updatedText)}</td>
<td>${row.imported ? st("已导入", "ok") : st("未导入", "off")}</td>
</tr>`),
        empty: "",
      });

  const listRegion = async
    ? `<div class="async-region" data-async-region>${asyncShell ? asyncSkeleton() : ""}${ASYNC_MARKER}${asyncShell ? "" : `<div class="async-data">${asyncBanner}${listHtml}</div>`}</div>`
    : listHtml;

  return page({
    bar: pageBar({
      title: "从原生订阅导入",
      crumb: { label: "订阅", href: "/subscriptions" },
      actions: `<a class="btn ghost" href="/subscriptions">返回列表</a>`,
    }),
    body: `<p class="lede">读取该账号在原网盘里已经订阅的分享链接，勾选后建成调度器的订阅。</p>
${bannerHtml}${async ? "" : errorHtml}
<div class="card panel">
<form method="get" action="/subscriptions/import">
<div class="fld">
<label for="import-source">源账号（读取它的原生订阅）</label>
<select class="sel" id="import-source" name="account" data-autosubmit>${accountOptions}</select>
<span class="help">选择后自动读取；也可以按右侧按钮刷新。</span>
</div>
<button class="btn sm mt-3" type="submit">${icon("refresh")}读取</button>
</form>
</div>
<div class="sect"><div class="sect-h"><h2>原生订阅</h2><button class="btn ghost sm" type="button" data-fill-recs>识别勾选行的目录</button></div>${listRegion}</div>
<div class="sect"><div class="sect-h"><h2>导入设置</h2></div>
<form id="import-form" method="post" action="/subscriptions/import">
<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
<input type="hidden" name="source_account" value="${escapeHtml(sourceAccountId ?? "")}">
<div class="grid2">
<div class="fld">
<label for="import-target">目标账号</label>
<select class="sel" id="import-target" name="target_account_id">${targetOptions}</select>
</div>
<div class="fld">
<label for="import-dir">保存目录</label>
<input class="inp mono" id="import-dir" name="target_dir" value="/我的转存" autocomplete="off" spellcheck="false" required>
<span class="help">所有勾选行都存到这里；某一行的「单独目录」填了，就以那一行为准。</span>
</div>
<div class="fld">
<label for="import-cron">Cron</label>
<input class="inp mono" id="import-cron" name="cron" value="0 3 * * *" autocomplete="off" spellcheck="false" required>
</div>
</div>
<label class="chk mt-3"><input id="import-enabled" name="enabled" type="checkbox"${canToggle ? " checked" : ""}><span>导入后立即启用<br><span class="help">默认关闭；开启后会按 Cron 开始转存。</span></span></label>
<label class="chk"><input id="import-download" name="download_enabled" type="checkbox"><span>成功后同时下载到本地</span></label>
<label class="chk"><input id="import-dedupe" name="dedupe_by_md5" type="checkbox"><span>同一份文件只存一份（按 md5 去重）</span></label>
<p class="help">只导入勾选项；已经导入过的链接会自动跳过。源与目标必须是同一账号时才能走原生转存。</p>
<div class="row mt-4"><button class="btn primary" type="submit">导入勾选的订阅</button></div>
</form>
</div>`,
  });
}

// Contents of one subscription: a browser over the share's tree. Rows use the
// same file component as the file manager (import { fileRow }); directories are
// rows too, and entering one is a link to ?dir=<path>.
const CONTENT_FILTERS = [
  ["all", "全部"],
  ["new", "本次新增"],
  ["downloaded", "已下载"],
  ["failed", "失败"],
];

const SAVE_LABELS = {
  pending: ["待转存", "off"],
  saving: ["转存中", "acc"],
  saved: ["已转存", "ok"],
  skipped: ["已跳过", "off"],
  failed: ["转存失败", "danger"],
};

const DOWNLOAD_LABELS = {
  disabled: ["未下载", "off"],
  queued: ["排队中", "off"],
  running: ["下载中", "acc"],
  done: ["已下载", "ok"],
  failed: ["下载失败", "danger"],
  canceled: ["已取消", "off"],
};

function contentsHref(row, { dir, tab }) {
  const params = new URLSearchParams();
  if (dir && dir !== "/") params.set("dir", dir);
  if (tab && tab !== "all") params.set("items", tab);
  const query = params.toString();
  return `/subscriptions/${row.id}${query ? `?${query}` : ""}`;
}

// 目录行用同一套行组件：勾选列保留（目录不可选，所以只是占位）、名称带链接、
// 「条目」是本页额外的一列。这样目录和文件在同一张表里对齐。
function dirRow(row, entry, { dir, tab }) {
  // 文件夹也能勾：勾一个目录 = 「这个目录下的条目」这个范围，两个批量动作都会按
  // 路径前缀把它展开（服务端展开，客户端不认识文件树的全貌）。它们是范围而不是
  // 一个 remote_key，所以行上用 data-dir-scope 标明。
  return fileRow(
    { path: entry.path, name: entry.name, is_dir: true },
    {
      selectable: true,
      hrefFor: (path) => contentsHref(row, { dir: path, tab }),
      attrs: `data-filter-row data-tab-row="items" data-tab-flags="all" data-dir-scope="${escapeHtml(entry.path)}"`,
      extraCells: [
        { label: "条目", cls: "cellt num", sort: entry.count, html: `${entry.count} 个` },
        { label: "转存", cls: "cellt" },
        { label: "下载", cls: "cellt" },
        // Same column count as a file row (the last column stays blank).
        { label: "将存入", cls: "cellt" },
      ],
    },
  );
}

// 选定条目的两个动作。§7.4：一次对话框就是上限，所以这里是**一键** —— 不需要
// 确认勾选；服务端会自己说「已经转存过」或「还没转存不能下载」。按钮默认 disabled，
// 由 app.js 的共用选区引擎按选区开关。
function itemsActions(row, { files, dirs = [], csrf }) {
  if ((!files.length && !dirs.length) || !csrf) return "";
  const action = (kind, label, glyph) => `<form method="post" action="/subscriptions/${row.id}/items/${kind}" data-items-form>
<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
<input type="hidden" name="remote_keys" value="[]" data-items-keys>
<input type="hidden" name="dir_scopes" value="[]" data-items-scopes>
<button class="btn sm" type="submit" data-items-action disabled>${icon(glyph)}${label}</button></form>`;
  return `<span class="grow"></span>${action("transfer", "转存选中", "cloud")}${action("download", "下载选中", "download")}<span class="selection-status" data-selection-status>未选择</span>`;
}

// 归位建议是**中性的**：只给目录、分数与信号，不给「推荐/最佳」这类评语。算法名在分区标题里常显，
// 所以看到这一列的人能知道这个顺序是怎么来的。
function placementCell(item) {
  const dir = String(item.placement_dir ?? "");
  let reason = {};
  try {
    reason = item.placement_reason ? JSON.parse(item.placement_reason) : {};
  } catch {
    reason = {};
  }
  const coverage = Number(reason?.coverage?.dirs ?? 0);
  if (!dir) {
    return `<span class="muted">无候选${coverage ? `（参与排序 ${coverage} 个目录）` : ""}</span>`;
  }
  const signals = reason?.signals ?? {};
  const parts = [];
  if (signals.lex === "tail") parts.push("接尾");
  else if (signals.lex === "inside") parts.push("区间内");
  if (signals.year) parts.push(signals.year === "leaf" ? "年号命中" : "上级年号");
  if (signals.issue) parts.push("期号相邻");
  if (Number(signals.series) > 0) parts.push(`同系列 ${Number(signals.series).toFixed(2)}`);
  if (Number(signals.siblings) > 0) parts.push(`邻居 ${signals.siblings}`);
  const decided = item.save_target
    ? `<div class="muted">已采纳（${escapeHtml(String(item.save_target_by ?? ""))}）</div>`
    : "";
  return `<span class="path" title="${escapeHtml(dir)}">${escapeHtml(dir)}</span><div class="muted">${escapeHtml(parts.join(" · ") || `分数 ${item.placement_score ?? 0}`)}</div>${decided}`;
}

export function contentsBlock(row, contents) {
  if (!contents) return "";
  const {
    filter = "all", summary = {}, lastRunAt = null, dir = "/", crumbs = [],
    dirs = [], files = [], counts = {},
  } = contents;

  // Tabs filter the rows already on screen (no reload); only entering a
  // directory navigates, because that is a different listing.
  const tabs = CONTENT_FILTERS.map(([value, label]) => {
    const on = value === filter;
    return `<button type="button" class="${on ? "on" : ""}" role="tab" aria-selected="${on}" data-tab-value="${value}">${escapeHtml(label)}<span class="n" data-tab-count="items:${value}">${counts[value] ?? 0}</span></button>`;
  }).join("");

  const crumbHtml = crumbs.map((crumb, index) => {
    const last = index === crumbs.length - 1;
    const label = escapeHtml(crumb.label);
    const link = last
      ? `<span aria-current="page">${label}</span>`
      : `<a href="${escapeHtml(contentsHref(row, { dir: crumb.dir, tab: filter }))}">${label}</a>`;
    return index === 0 ? link : `<span class="sep" aria-hidden="true">/</span>${link}`;
  }).join("");

  const fileRows = files.map((item) => {
    const [saveLabel, saveVariant] = SAVE_LABELS[item.save_status] ?? [item.save_status, "off"];
    const [dlLabel, dlVariant] = DOWNLOAD_LABELS[item.download_status] ?? [item.download_status, "off"];
    const flags = contents.flagsOf ? contents.flagsOf(item) : "";
    // Same row component as the file browser and search: one file looks the same
    // everywhere. This page adds its own trailing cells (条目/转存/下载) and the
    // remote key the two bulk actions post back.
    return fileRow(
      // 时间 is the file's own date; first_seen_at stays the fallback for rows
      // stored before the provider timestamp was kept.
      { path: item.path, name: item.name, size: item.size, mtime: Number(item.mtime) || item.first_seen_at },
      {
        selectable: true,
        remoteKey: item.remote_key,
        attrs: `data-filter-row data-tab-row="items" data-tab-flags="all ${flags}" data-open-drawer="file-${escapeHtml(item.path)}"`,
        extraCells: [
          { label: "条目", cls: "cellt num" },
          { label: "转存", html: st(saveLabel, saveVariant) + (item.save_error ? `<div class="muted">${escapeHtml(item.save_error)}</div>` : "") },
          { label: "下载", html: st(dlLabel, dlVariant) },
          { label: "将存入", html: placementCell(item) },
        ],
      },
    );
  }).join("");

  // The drawer is the same one the file browser opens;这里只多一个「只转存这一条」，
  // 走的是与多选相同的接口（remote_keys 只放一个）。
  // 转存路径 / 下载路径：已存、已下载的条目要能点进去。转存路径指向目标网盘里
  // 这个文件所在的目录（/files 的文件浏览器），下载路径指向下载队列里这条订阅的记录
  // （本地路径由 NAS 持有，浏览器打不开文件系统）。
  const targetScope = `provider=${encodeURIComponent(row.target_provider ?? "")}&account=${encodeURIComponent(String(row.target_account_id ?? ""))}`;
  const dirnameOf = (value) => {
    const path = String(value ?? "");
    const cut = path.lastIndexOf("/");
    return cut > 0 ? path.slice(0, cut) : "/";
  };
  const saveRow = (item) => {
    if (item.saved_path) {
      // highlight 让 /files 把这一行点名高亮，并靠 #hl 让浏览器滚到它。
      const href = `/files?${targetScope}&path=${encodeURIComponent(dirnameOf(item.saved_path))}&highlight=${encodeURIComponent(item.name ?? "")}#hl`;
      return ["转存路径", `<a class="path" href="${escapeHtml(href)}">${escapeHtml(item.saved_path)}</a>`];
    }
    const label = item.save_status === "failed"
      ? `转存失败${item.save_error ? `：${item.save_error}` : ""}`
      : item.save_status === "skipped" ? "未转存（重复副本已清理）" : "尚未转存";
    return ["转存路径", `<span class="muted">${escapeHtml(label)}</span>`];
  };
  const downloadRow = (item) => {
    if (item.local_path) {
      const href = `/downloads?sub=${row.id}`;
      return ["下载路径", `<a class="path" href="${escapeHtml(href)}">${escapeHtml(item.local_path)}</a>`];
    }
    const label = item.download_status === "failed"
      ? `下载失败${item.error ? `：${item.error}` : ""}`
      : item.download_status === "done" ? "已下载（本地路径未记录）"
        : ["queued", "running"].includes(item.download_status) ? "下载中" : "未下载";
    return ["下载路径", `<span class="muted">${escapeHtml(label)}</span>`];
  };
  const fileDrawers = files.map((item) => fileDrawer(item, {
    csrf: contents.csrf,
    extraRows: [saveRow(item), downloadRow(item)],
    // data-items-keys-locked: this form always posts its own single key; the
    // shared selection engine must not replace it with the checked rows.
    extraActions: `<form method="post" action="/subscriptions/${row.id}/items/transfer" data-items-form data-items-keys-locked="1">
<input type="hidden" name="csrf" value="${escapeHtml(contents.csrf ?? "")}">
<input type="hidden" name="remote_keys" value="${escapeHtml(JSON.stringify([String(item.remote_key ?? "")]))}" data-items-keys>
<button class="btn" type="submit"${item.save_status === "saved" ? ' disabled title="这一条已经转存过"' : ""}>${icon("cloud")}只转存这一条</button></form>`,
  })).join("");

  // ≤720px 不再横着挤这张表：目录与文件都改用卡片，名称和状态整行可读。
  // 表格仍留在 DOM 里（桌面用），卡片是同一份行数据的另一种排法。
  const dirCards = dirs.map((entry) => `<div class="mc file-row" data-filter-row data-tab-row="items" data-tab-flags="all" data-dir-scope="${escapeHtml(entry.path)}" data-path="${escapeHtml(entry.path)}" data-name="${escapeHtml(entry.name ?? "")}" data-isdir="1">
<label class="select-cell checkbox-hit"><input type="checkbox" class="row-select" aria-label="选择 ${escapeHtml(entry.name ?? "")}"></label>
<div class="b"><b><a href="${escapeHtml(contentsHref(row, { dir: entry.path, tab: filter }))}">${escapeHtml(entry.name ?? entry.path)}</a></b><div class="meta"><span>文件夹</span><span>${Number(entry.count) || 0} 个</span></div></div></div>`);
  const fileCards = files.map((item) => {
    const [saveLabel, saveVariant] = SAVE_LABELS[item.save_status] ?? [item.save_status, "off"];
    const [dlLabel, dlVariant] = DOWNLOAD_LABELS[item.download_status] ?? [item.download_status, "off"];
    const failed = item.save_status === "failed" || item.download_status === "failed";
    const flags = contents.flagsOf ? contents.flagsOf(item) : "";
    const name = String(item.name ?? item.path ?? "");
    return `<div class="mc file-row click${failed ? " fail" : ""}" data-filter-row data-tab-row="items" data-tab-flags="all ${flags}" data-open-drawer="file-${escapeHtml(item.path)}" data-remote-key="${escapeHtml(String(item.remote_key ?? ""))}" data-path="${escapeHtml(item.path)}" data-name="${escapeHtml(name)}" data-isdir="0">
<label class="select-cell checkbox-hit"><input type="checkbox" class="row-select" aria-label="选择 ${escapeHtml(name)}"></label>
<div class="b"><b>${escapeHtml(name)}</b><div class="meta"><span>${escapeHtml(formatBytes(item.size))}</span><span>${escapeHtml(formatShortTime(Number(item.mtime) || Number(item.first_seen_at)))}</span>${st(saveLabel, saveVariant)}${st(dlLabel, dlVariant)}</div>${item.save_error ? `<div class="sub2 ell">${escapeHtml(item.save_error)}</div>` : ""}</div></div>`;
  }).join("");
  const cards = [...dirCards, ...(fileCards ? [fileCards] : [])].join("");

  const body = (dirs.length || files.length)
    ? `${fileTable({
      attrs: 'data-items-table data-select="keys"',
      sortDefault: "4:desc",
      columns: [
        { label: "名称", sort: 1, cls: "c200" },
        { label: "目录", sort: 2, cls: "c90" },
        { label: "大小", sort: 3, cls: "c90" },
        { label: "时间", sort: 4, cls: "c160" },
        { label: "条目", sort: 5, cls: "c80" },
        { label: "转存", sort: 6, cls: "c90" },
        { label: "下载", sort: 7, cls: "c90" },
        { label: "将存入", sort: 8, cls: "c150" },
      ],
      // 目录行仍由本页渲染：它们不可勾选，也没有 remote_key。
      rows: dirs.map((entry) => dirRow(row, entry, { dir, tab: filter })).join("") + fileRows,
    }).replace('class="tw"', 'class="tw hide-m"')}${cards ? `<div class="mcards" data-items-table data-select="keys">${cards}</div>` : ""}`
    : emptyState({
      message: filter === "all" ? "这个目录里还没有条目" : "这个筛选下没有条目",
      hint: filter === "all"
        ? "订阅可能还没扫描过。点「预览内容」只读取分享目录（不转存），马上就能看到文件树；点「立即运行」才会真正转存。"
        : "换个筛选看看。",
      icon: "folder",
      action: filter === "all" && contents.csrf
        ? `<form method="post" action="/subscriptions/${row.id}/preview"><input type="hidden" name="csrf" value="${escapeHtml(contents.csrf)}"><button class="btn" type="submit">${icon("refresh")}预览内容</button></form>`
        : "",
    });

  const here = files.length;
  const subdirs = dirs.length;
  const scope = dir === "/"
    ? `本目录 ${here} 个文件${subdirs ? ` · ${subdirs} 个文件夹` : ""}`
    : `本目录 ${here} 个文件${subdirs ? ` · ${subdirs} 个子目录` : ""}`;
  const stats = `${scope} · 共 ${summary.total ?? 0} 项 · 已转存 ${summary.saved ?? 0} · 已下载 ${summary.downloaded ?? 0} · 失败 ${summary.failed ?? 0}`;

  return `<div class="sect" data-subs-contents>
<div class="sect-h"><h2>内容</h2><span class="muted">${escapeHtml(stats)}</span></div>
<div class="toolbar"><div class="seg" role="tablist" data-tab-group="items">${tabs}</div>${itemsActions(row, { files, dirs, csrf: contents.csrf })}</div>
<nav class="crumbs" aria-label="目录">${crumbHtml}</nav>
${lastRunAt ? `<p class="help">「新增」= 最近一次检查（${escapeHtml(formatShortTime(lastRunAt))}）之后首次出现的条目。</p>` : ""}
${contents.placementAlgorithm ? `<p class="help">归位排序：${escapeHtml(contents.placementAlgorithm)}（同系列重叠 + 词典序接尾/区间 + 年号 + 期号 + 证据量 − 深度）。候选只是排序，采纳前不改变文件的落点。</p>` : ""}
${body}
${fileDrawers}
</div>`;
}

export function subscriptionDetailPage({
  row, accounts, providers, csrf, values, errors = {}, ran = false, error = "",
  native = null, nativeDone = "", contents = null, tab = "files", params = null, dirs = [],
  pwd = null, asyncNative = false,
}) {
  const tabs = [
    ["files", "文件"],
    ["settings", "设置"],
    ...(native ? [["native", "原生订阅"]] : []),
  ];
  // One section at a time: a subscription is a file browser first, its schedule
  // and sharing second, so the default tab is the contents.
  const activeTab = tabs.some(([value]) => value === tab) ? tab : "files";
  const tabBar = `<div class="seg tabs" role="tablist" data-tab-group="sub-detail" data-tab-kind="panes">${tabs
    .map(([value, label]) => `<button type="button" role="tab" class="${value === activeTab ? "on" : ""}" aria-selected="${value === activeTab}" data-tab-value="${value}">${label}</button>`)
    .join("")}</div>`;
  const pane = (value, html) => `<div data-pane="${value}"${value === activeTab ? "" : " hidden"}>${html}</div>`;
  const editValues = values ?? {
    source_provider: row.source_provider,
    source_account_id: row.source_account_id,
    target_provider: row.target_provider,
    target_account_id: row.target_account_id,
    name: row.name,
    share_url: row.share_url,
    pwd: "",
    target_dir: row.target_dir,
    source_save_dir: row.source_save_dir ?? "",
    transfer_mode: row.transfer_mode,
    keep_source_copy: Boolean(row.keep_source_copy),
    download_enabled: Boolean(row.download_enabled),
    download_subdir: row.download_subdir ?? "",
    dedupe_by_md5: Boolean(row.dedupe_by_md5),
    tags: tagsText(row.tags_json),
    cron: row.cron,
  };

  const bannerHtml = `${params ? feedbackBanner(params) : ""}${ran ? banner("ok", "已触发运行。结果会写入运行记录。") : ""}`;
  const nativeBanner = nativeDone
    ? banner("ok", nativeDone === "add" ? "已向百度发起原生订阅。" : "已取消百度原生订阅。")
    : "";
  const errorHtml = error ? banner("danger", error) : "";
  const nativePanel = native
    ? (asyncNative
      ? `<div class="async-region" data-async-region>${native.pending ? asyncSkeleton() : ""}${ASYNC_MARKER}${native.pending ? "" : `<div class="async-data">${nativePanelHtml({ row, native, csrf })}</div>`}</div>`
      : nativePanelHtml({ row, native, csrf }))
    : "";

  return page({
    bar: pageBar({
      title: row.name,
      crumb: { label: "订阅", href: "/subscriptions" },
      actions: `<a class="btn ghost" href="/subscriptions">返回列表</a>
<form method="post" action="/subscriptions/${row.id}/run"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><button class="btn" type="submit">${icon("play")}立即运行</button></form>`,
    }),
    body: `${bannerHtml}${nativeBanner}${errorHtml}
${tabBar}
${pane("files", contentsBlock(row, contents))}
${pane("settings", `<div class="kv">
<div class="k">状态</div><div>${st(row.statusLabel, dotVariant(row.statusVariant))}${row.status_reason ? `<div class="muted">${escapeHtml(row.status_reason)}</div>` : ""}</div>
<div class="k">启用</div><div>${row.enabled ? st("已启用", "ok") : st("已暂停", "off")}</div>
<div class="k">内容去重</div><div>${row.dedupe_by_md5 ? "按 md5 去重" : `<span class="muted">关闭</span>`}</div>
<div class="k">源</div><div>${escapeHtml(row.sourceText)}</div>
<div class="k">目标</div><div>${escapeHtml(row.targetText)}</div>
<div class="k">方式</div><div>${tag(row.modeLabel)}</div>
<div class="k">计划</div><div><span class="mono">${escapeHtml(row.cron)}</span></div>
<div class="k">下次运行</div><div>${escapeHtml(row.nextRunText)}</div>
<div class="k">上次运行</div><div>${escapeHtml(row.lastRunText)}</div>
<div class="k">分享</div><div>${shareCell(row.share_url, pwd)}</div>
</div>
<div class="sect">
<div class="sect-h"><h2>编辑订阅</h2></div>
<form method="post" action="/subscriptions/${row.id}">
${subscriptionFields({ values: editValues, errors, accounts, providers, csrf, isEdit: true, dirs })}
<div class="row mt-6">
<button class="btn primary" type="submit">保存更改</button>
<a class="btn ghost" href="/subscriptions">取消</a>
</div>
</form>
</div>
<div class="sect">
<div class="sect-h"><h2>危险操作</h2></div>
<div class="danger-zone"><div class="dz"><div class="t"><b>删除订阅</b>删除后订阅记录、条目索引与已排队的任务会一并移除，无法撤销。</div>
<form method="post" action="/subscriptions/${row.id}/delete" data-confirm="${escapeHtml(row.name)}" data-confirm-title="${escapeHtml(`删除订阅「${row.name}」？`)}" data-confirm-body="订阅记录、条目索引与已排队的任务会一并移除，无法撤销。">
<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
<input type="hidden" name="confirm" value="1">
<button class="btn danger-o" type="submit">删除…</button>
</form>
</div></div>
${fieldError(errors.confirm)}
</div>`)}
${native ? pane("native", nativePanel) : ""}`,
  });
}
