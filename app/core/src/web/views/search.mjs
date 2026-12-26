import { escapeHtml } from "./escape.mjs";
import { feedbackBanner } from "../feedback.mjs";
// A row on this page is a *candidate*, not a file we own: "we already have this"
// is a column, and the coverage of the question is stated above the table. So it
// renders its own tables instead of the file-manager component.
import {
  banner, emptyState, formatBytes, formatTime, icon, moreButton, page as pageShell, pageBar, st,
} from "./ui.mjs";
import {
  fileDrawer, fileOpsDialogs, fileOpsToolbar, fileRow, fileRowMenu, fileTable, modifiedText,
  posixDirname,
} from "./file-table.mjs";
import { ASYNC_MARKER, asyncSkeleton } from "./files.mjs";

function scopeQuery({ provider, accountId, q, only, tab, page }) {
  const params = new URLSearchParams();
  if (tab === "index") params.set("tab", "index");
  if (page && page > 1) params.set("page", String(page));
  if (provider) params.set("provider", provider);
  if (accountId) params.set("account", String(accountId));
  if (q) params.set("q", q);
  if (only) params.set("only", "unrecorded");
  const query = params.toString();
  return query ? `?${query}` : "";
}

function recordCell(hit) {
  if (!hit.recorded) return `${st("仅搜索发现", "amber")}<div class="muted">不在我们的转存记录里</div>`;
  const dirCount = String(hit.recordedWhy ?? "").startsWith("dir:") ? Number(String(hit.recordedWhy).slice(4)) : 0;
  if (dirCount > 0) {
    return `${st("目录里有我们的东西", "ok")}<div class="muted">${dirCount} 个文件在转存记录里</div>`;
  }
  const why = hit.recordedWhy === "md5" ? "内容相同（md5）" : hit.recordedWhy === "path" ? "路径相同" : "同名同大小";
  return `${st("我们记录过", "ok")}<div class="muted">${escapeHtml(why)}</div>`;
}

// 50 rows a page; the count and the two links say exactly where you are.
function hitsPager({ q, provider, accountId, only, page, pageCount, hitsTotal }) {
  if (pageCount <= 1) return "";
  const href = (target) => `/search${scopeQuery({ provider, accountId, q, only, page: target })}`;
  return `<div class="pager"><span>第 ${page} / ${pageCount} 页 · 共 ${hitsTotal} 条</span><span class="pg">
${page > 1 ? `<a class="btn sm" rel="prev" href="${escapeHtml(href(page - 1))}">上一页</a>` : ""}
${page < pageCount ? `<a class="btn sm" rel="next" href="${escapeHtml(href(page + 1))}">下一页</a>` : ""}
</span></div>`;
}

function filesHref(provider, accountId, path) {
  return `/files?provider=${encodeURIComponent(provider ?? "")}&account=${encodeURIComponent(String(accountId ?? ""))}&path=${encodeURIComponent(path)}`;
}

// A one-line statement of what the toolbar can do here, because 「按它现在的权限」
// is invisible otherwise.
function opsHint(caps, accountName) {
  const missing = Object.entries({ rename: "重命名/移动", copy: "复制", share: "分享", download: "下载", remove: "删除" })
    .filter(([key]) => !caps[key])
    .map(([, label]) => label);
  return missing.length
    ? `<p class="help">${escapeHtml(accountName || "该账号")} 的服务商不提供：${escapeHtml(missing.join("、"))}（按钮会说明原因）。</p>`
    : "";
}

// ≤720px 用卡片替代表格：名称、目录、大小、时间与来源都保留，点卡片开同一个抽屉。
function fileCards(entries, sourceOf = null) {
  const cards = entries.map((entry) => {
    const path = String(entry.path ?? "");
    const name = String(entry.name ?? path.split("/").pop() ?? "");
    const isDir = Boolean(entry.isDir ?? entry.is_dir);
    const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) || "/" : "/";
    const meta = [
      `<span class="path ell">${escapeHtml(dir)}</span>`,
      `<span>${escapeHtml(isDir ? "文件夹" : formatBytes(entry.size))}</span>`,
      `<span>${escapeHtml(modifiedText(entry))}</span>`,
      sourceOf ? sourceOf(entry) : "",
    ].filter(Boolean).join("");
    return `<div class="mc file-row click" data-open-drawer="file-${escapeHtml(path)}" data-path="${escapeHtml(path)}" data-name="${escapeHtml(name)}" data-isdir="${isDir ? "1" : "0"}">
<label class="select-cell checkbox-hit"><input type="checkbox" class="row-select" aria-label="选择 ${escapeHtml(name)}"></label>
<div class="b"><b>${escapeHtml(name)}</b><div class="meta">${meta}</div></div>
${moreButton(`menu-file-${path}`, "文件操作")}</div>`;
  });
  return cards.length ? `<div class="mcards" data-file-table>${cards.join("")}</div>` : "";
}

function resultsTable(hits) {
  if (!hits.length) {
    return emptyState({
      message: "这个关键词没有查到东西",
      hint: "没查到不等于不存在：百度只回一个最多 500 条的模糊窗口，也可能这个词就是没命中。换个更具体的词（文件名的一部分、目录名）再试。",
      icon: "search",
    });
  }
  // 与文件管理同一套行与表：同样的名称/目录/大小/时间、同样的抽屉、同样的排序；
  // 这张表只多一列「来源」（是不是我们记录过的）。命中项不属于某条订阅，所以没有勾选。
  const rows = hits.map((hit) => fileRow(
    { path: hit.path, name: hit.name, size: hit.size, is_dir: hit.isDir, mtime: hit.mtime },
    {
      attrs: `data-open-drawer="file-${escapeHtml(hit.path)}"`,
      menuId: `menu-file-${hit.path}`,
      extraCells: [{ label: "来源", cls: "c180", html: recordCell(hit) }],
    },
  )).join("");
  const cards = fileCards(hits, (hit) => recordCell(hit));
  return `${fileTable({
    attrs: "data-file-table",
    leadLabel: "全选本页结果",
    sortDefault: "3:desc",
    columns: [
      { label: "名称", sort: 1, cls: "c220" },
      { label: "目录", sort: 2, cls: "c140" },
      { label: "大小", sort: 3, cls: "c100" },
      { label: "时间", sort: 4, cls: "c160" },
      { label: "来源", cls: "c180" },
      // fileRow appends the row-menu cell; without a header cell the table's
      // header row stops one column short.
      { label: "", cls: "act" },
    ],
    rows,
  }).replace('class="tw"', 'class="tw hide-m"')}${cards}`;
}

// The window size belongs next to the answer it limits, not in a standing banner:
// one line above the table, and an amber banner only when the window really was
// filled (that is the case where a complete-looking table would be a lie).
function coverageLine(result) {
  // Nothing came back: the empty state already says why, and a「查到 0 条」line
  // above it would only repeat the same sentence twice.
  if (!result || !(result.hits?.length)) return "";
  const cut = result.truncated
    ? "窗口被打满，服务端还有更多没回来 —— 这个结果不完整"
    : `服务端报告共 ${result.total} 条`;
  return `<p class="help">「${escapeHtml(result.keyword)}」查到 ${result.hits.length} 条 · ${escapeHtml(cut)}</p>`;
}

function indexTable(rows) {
  if (!rows.length) {
    return emptyState({
      message: "索引还是空的",
      hint: "索引只记录查过的关键词命中的东西 —— 它不是全盘扫描。先搜几个词，或者点「跑一轮扫描」用订阅名与目标目录做一轮。",
      icon: "search",
    });
  }
  const body = rows.map((row) => fileRow(
    { path: row.path, name: row.name, size: row.size, is_dir: row.is_dir, mtime: row.mtime },
    {
      attrs: `data-open-drawer="file-${escapeHtml(row.path)}"`,
      menuId: `menu-file-${row.path}`,
      extraCells: [
        { label: "发现于", cls: "c140", html: `<span class="mono">${escapeHtml(row.keyword)}</span>` },
        { label: "最近命中", cls: "c160 cellt num", sort: row.last_seen_at, html: escapeHtml(formatTime(row.last_seen_at)) },
      ],
    },
  )).join("");
  const cards = fileCards(rows, (row) => `<span class="mono">${escapeHtml(row.keyword)}</span>`);
  return `${fileTable({
    attrs: "data-file-table",
    leadLabel: "全选本页索引",
    // 第 6 列是「最近命中」；按它倒序才是最新命中在前（5 是「发现于」关键词）。
    sortDefault: "6:desc",
    columns: [
      { label: "名称", sort: 1, cls: "c220" },
      { label: "目录", sort: 2, cls: "c140" },
      { label: "大小", sort: 3, cls: "c100" },
      { label: "时间", sort: 4, cls: "c160" },
      { label: "发现于", sort: 5, cls: "c140" },
      { label: "最近命中", sort: 6, cls: "c160" },
      { label: "", cls: "act" },
    ],
    rows: body,
  }).replace('class="tw"', 'class="tw hide-m"')}${cards}`;
}

const WINDOW_HELP = "百度 /api/search 只回一个最多 500 条的模糊窗口、不能翻页，所以「没查到」只能读作「不知道」。";

export function searchPage({
  tab = "search", q = "", provider = "", accountId = "", only = false,
  page = 1, pageCount = 1, hitsTotal = 0,
  caps = {}, reasons = {}, accountName = "",
  providers = [], accounts = [], result = null, recent = [], index = null,
  stats = {}, csrf = "", done = "", error = "", errorCode = "", problem = "",
  async = false, asyncShell = false, asyncBanner = "",
}) {
  const accountOptions = accounts
    .filter((account) => account.provider === provider)
    .map((account) => `<option value="${Number(account.id)}"${Number(accountId) === Number(account.id) ? " selected" : ""}>${escapeHtml(account.name)}</option>`)
    .join("");
  const providerOptions = providers
    .map((row) => `<option value="${escapeHtml(row.provider)}"${row.provider === provider ? " selected" : ""}>${escapeHtml(row.displayName ?? row.provider)}</option>`)
    .join("");

  const tabs = [["search", "搜索"], ["index", "索引"]].map(([value, label]) => {
    const on = value === tab;
    const href = `/search${scopeQuery({ provider, accountId, q: value === "search" ? q : "", tab: value })}`;
    const count = value === "index" && stats.rows ? `<span class="n">${stats.rows}</span>` : "";
    return `<a class="${on ? "on" : ""}" href="${escapeHtml(href)}"${on ? ' aria-current="page"' : ""}>${escapeHtml(label)}${count}</a>`;
  }).join("");

  // Labels above the controls (§6.5): a placeholder is not a label.
  const form = `<form class="row end wrap" method="get" action="/search">
<div class="fld scope"><label for="search-provider">服务商</label><select class="sel" id="search-provider" name="provider">${providerOptions}</select></div>
<div class="fld scope"><label for="search-account">账号</label><select class="sel" id="search-account" name="account">${accountOptions}</select></div>
<div class="fld wide"><label for="search-q">关键词 <span class="muted">文件名、目录名的一部分都行</span></label><input class="inp" id="search-q" type="search" name="q" value="${escapeHtml(q)}" placeholder="例如 sample、示例资料" aria-label="搜索关键词" required></div>
<label class="chk"><input type="checkbox" name="only" value="unrecorded"${only ? " checked" : ""}>只看未记录的</label>
<button class="btn primary" type="submit">${icon("search")}搜索</button>
</form>`;

  const sweep = csrf
    ? `<form method="post" action="/search/sweep" class="row">
<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
<input type="hidden" name="provider" value="${escapeHtml(provider)}">
<input type="hidden" name="account" value="${escapeHtml(String(accountId))}">
<button class="btn sm" type="submit" title="跑一轮扫描（订阅名 + 目标目录）" aria-label="跑一轮扫描">${icon("refresh")}<span class="hide-m">跑一轮扫描</span></button>
</form>`
    : "";

  const recentStatus = (row) => row.error ? st("失败", "danger") : row.truncated ? st("打满", "amber") : st("完整", "off");
  const recentHref = (row) => `/search${scopeQuery({ provider, accountId, q: row.keyword })}`;
  const recentBlock = recent.length
    ? `<div class="sect"><div class="sect-h"><h2>最近的查询</h2><span class="muted">覆盖率 = 这些词查过的并集</span></div>
<div class="tw hide-m"><table class="tbl" data-search-table><thead><tr><th>关键词</th><th class="c160">时间</th><th class="c90">返回</th><th class="c90">服务端总数</th><th class="c120">窗口</th></tr></thead><tbody>
${recent.map((row) => `<tr><td><a href="${escapeHtml(recentHref(row))}">${escapeHtml(row.keyword)}</a></td>
<td class="cellt num">${escapeHtml(formatTime(row.asked_at))}</td>
<td class="cellt num">${row.returned}</td>
<td class="cellt num">${row.total}</td>
<td class="cellt">${recentStatus(row)}${row.source === "sweep" ? ' <span class="muted">扫描</span>' : ""}</td></tr>`).join("")}
</tbody></table></div>
<div class="mcards recent-cards">${recent.map((row) => `<a class="mc click" href="${escapeHtml(recentHref(row))}"><div class="b"><b>${escapeHtml(row.keyword)}</b><div class="meta">${recentStatus(row)}<span>返回 ${Number(row.returned) || 0}</span><span>服务端总数 ${row.total === null || row.total === undefined ? "—" : Number(row.total)}</span><span>${escapeHtml(formatTime(row.asked_at))}</span>${row.source === "sweep" ? "<span>扫描</span>" : ""}</div></div></a>`).join("")}</div></div>`
    : "";

  // Before the first query there is nothing to report. Saying 「没有查到东西」
  // while the input is still empty is a false statement about a search nobody ran.
  // 行与文件管理同一套：点一下开同一个抽屉（事实 + 复制路径；搜索结果不属于某条
  // 订阅，所以不摆转存/下载按钮）。
  const drawers = [...(result?.hits ?? []), ...(index?.rows ?? [])]
    .map((entry) => fileDrawer(entry, { provider, accountId, csrf, caps, reasons }))
    .join("");

  // 行菜单与工具栏：与 /files 同一套端点、同一套能力判断。搜索结果不是「建议」，
  // 是账号里真实存在的文件，所以它们能做的事和文件页一样多。
  const visible = [...(result?.hits ?? []), ...(index?.rows ?? [])];
  const opKeys = ["rename", "copy", "share", "download", "remove"];
  const opsToolbar = visible.length
    ? fileOpsToolbar({ caps, reasons, only: opKeys, filter: false })
    : "";
  const opsDialogs = visible.length
    ? fileOpsDialogs({
      csrf, provider, accountId, dir: null, caps, reasons, only: opKeys,
    })
    : "";
  const menus = visible
    .map((entry) => fileRowMenu(
      { ...entry, is_dir: entry.is_dir ?? entry.isDir },
      {
        provider,
        accountId,
        dir: posixDirname(entry.path),
        csrf,
        caps,
        reasons,
        hrefFor: (target) => filesHref(provider, accountId, target),
        openParent: true,
      },
    ))
    .join("");

  const idleState = emptyState({
    message: "还没有搜索",
    hint: "输入关键词回车即可；结果会带上它是不是已经在我们记录里。",
    icon: "search",
  });

  const truncatedBanner = result?.truncated
    ? banner("amber", "这个关键词的窗口被打满了：服务端还有更多没回来，下面只是其中一部分，不能当作全部。")
    : "";

  // Everything that needs the adapter's answer: coverage, toolbar, rows, pager,
  // drawers and menus. The form and tabs above it are already on screen.
  const searchData = result
    ? `${truncatedBanner}${coverageLine(result)}${result.hits?.length ? opsToolbar + opsHint(caps, accountName) : ""}${resultsTable(result.hits ?? [])}${hitsPager({ q, provider, accountId, only, page, pageCount, hitsTotal })}${drawers}${opsDialogs}${menus}`
    : (async ? "" : idleState);

  const searchRegion = async
    ? `<div class="async-region" data-async-region>${asyncShell ? asyncSkeleton() : ""}${ASYNC_MARKER}${asyncShell ? "" : `<div class="async-data">${asyncBanner}${searchData}</div>`}</div>`
    : searchData;

  // Server-rendered tabs: 搜索 runs a query against the drive, 索引 reads what past
  // queries already found. Different data, different table -- one pane at a time,
  // and the tab you are on is a real URL.
  const body = tab === "index"
    ? `<div class="sect"><div class="sect-h"><h2>索引</h2><span class="muted">${stats.rows ?? 0} 行 · ${stats.dirs ?? 0} 个目录 · ${stats.queries ?? 0} 次查询${stats.truncated ? ` · ${stats.truncated} 次窗口打满` : ""}${stats.lastAskedAt ? ` · 最近 ${escapeHtml(formatTime(stats.lastAskedAt))}` : ""}${index?.total > (index?.rows?.length ?? 0) ? ` · 只列最近 ${index.rows.length} 条（共 ${index.total}）` : ""}</span></div>
${opsToolbar}
${opsHint(caps, accountName)}
${indexTable(index?.rows ?? [])}</div>`
    : `<div class="sect"><div class="sect-h"><h2>搜索网盘</h2><span class="muted">按关键词查到的并集，不是全盘索引</span></div>
${form}
<p class="help">${WINDOW_HELP}</p>
${searchRegion}</div>
${recentBlock}`;

  return pageShell({
    bar: pageBar({ title: "搜索", actions: sweep }),
    body: `<div class="toolbar"><div class="seg" role="tablist">${tabs}</div></div>
${feedbackBanner({ done })}
${problem ? banner("amber", problem) : ""}
${error ? banner("danger", error) : ""}
${body}
${tab === "index" ? `${drawers}${opsDialogs}${menus}` : ""}`,
  });
}
