<script>
"use strict";
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const ic = (n, cls = "") => `<svg class="i ${cls}"><use href="#i-${n}"/></svg>`;
const pad = (n) => String(n).padStart(2, "0");
function rel(iso) {
  if (!iso) return "—";
  const d = NOW - new Date(iso);
  if (d < 0) {
    const f = -d;
    if (f < H) return Math.round(f / M) + " 分钟后";
    if (f < D) return Math.round(f / H) + " 小时后";
    return Math.round(f / D) + " 天后";
  }
  if (d < 60e3) return "刚刚";
  if (d < H) return Math.round(d / M) + " 分钟前";
  if (d < D) return Math.round(d / H) + " 小时前";
  if (d < 30 * D) return Math.round(d / D) + " 天前";
  return fmtDate(iso);
}
const sh = (iso) => new Date(new Date(iso).getTime() + 8 * H);
function fmtDate(iso) { const t = sh(iso); return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`; }
function fmt(iso) { if (!iso) return "—"; const t = sh(iso); return `${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())} ${pad(t.getUTCHours())}:${pad(t.getUTCMinutes())}`; }
function fmtFull(iso) { if (!iso) return "—"; const t = sh(iso); return `${fmtDate(iso)} ${pad(t.getUTCHours())}:${pad(t.getUTCMinutes())}:${pad(t.getUTCSeconds())}`; }
const short = (id) => (id && id.length > 14 ? id.slice(0, 10) + "…" : id || "");
const idc = (id, label) => `<button class="idc" data-copy="${esc(id)}" title="${esc(id)} · 点击复制">${esc(label ?? short(id))}${ic("copy")}</button>`;

function bytes(n) {
  if (n == null || n === 0) return "0 B";
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0, v = n;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return (i === 0 ? v : v.toFixed(v >= 10 ? 1 : 2)) + " " + u[i];
}
function speed(n) { return n ? bytes(n) + "/s" : "—"; }
function eta(sec) {
  if (sec == null) return "—";
  if (sec < 60) return sec + " 秒";
  if (sec < 3600) return Math.round(sec / 60) + " 分钟";
  return (sec / 3600).toFixed(1) + " 小时";
}
const provider = (id) => PROVIDERS.find((p) => p.id === id);
const account = (id) => ACCOUNTS.find((a) => a.id === id);
const subOf = (id) => SUBSCRIPTIONS.find((s) => s.id === id);
const pPill = (id) => { const p = provider(id); return p ? `<span class="provider-pill ${p.color}">${esc(p.short)}</span>` : ""; };
const stSpan = (map, k) => { const [l, c] = map[k] || [k, "off"]; return `<span class="st ${c}"><span class="dot"></span>${l}</span>`; };
const modeTag = (m) => `<span class="tag mode-tag" title="${esc(m)}">${esc(MODE_LABEL[m] || m)}</span>`;
const progBar = (pct, cls = "") => `<div class="prog ${cls}" title="${Math.round(pct * 100)}%"><i style="width:${Math.max(0, Math.min(100, pct * 100))}%"></i></div>`;
const quotaBar = (a) => {
  const pct = a.totalBytes ? a.usedBytes / a.totalBytes : 0;
  return `<div class="quota"><div class="bar"><i style="width:${Math.round(pct * 100)}%;background:${pct > 0.9 ? "var(--danger)" : pct > 0.75 ? "var(--amber)" : "var(--accent)"}"></i></div><span class="muted num">${bytes(a.usedBytes)} / ${bytes(a.totalBytes)}</span></div>`;
};

const pageBar = (title, extra = "", cnt = "") => `<header class="bar"><h1>${title}${cnt !== "" ? `<span class="cnt">${cnt}</span>` : ""}</h1><span class="grow"></span>${extra}</header>`;
const searchBox = (ph, val, key) => `<label class="search">${ic("search")}<input data-search="${key}" placeholder="${esc(ph)}" value="${esc(val || "")}"><kbd>/</kbd></label>`;
const moreBtn = (kind, id) => `<button class="ibtn" data-menu="${kind}" data-id="${esc(id)}" aria-label="更多操作" title="更多操作">${ic("more")}</button>`;
const emptyState = (icn, title, desc, action = "") => `<div class="empty"><div class="ic">${ic(icn)}</div><b>${title}</b><span>${desc}</span>${action}</div>`;
function table(cols, rows, empty) {
  if (!rows.length) return `<div class="tw">${empty}</div>`;
  return `<div class="tw hide-m"><table class="tbl"><colgroup>${cols.map((c) => `<col${c[1] ? ` style="width:${c[1]}"` : ""}>`).join("")}</colgroup><thead><tr>${cols.map((c) => `<th class="${c[2] || ""}">${c[0]}</th>`).join("")}</tr></thead><tbody>${rows.join("")}</tbody></table></div>`;
}
const mcards = (cards) => (cards.length ? `<div class="mcards">${cards.join("")}</div>` : "");

function ctxSwitcher() {
  const cur = S.ctxAccount ? account(S.ctxAccount) : null;
  const label = cur ? `${provider(cur.provider)?.short || ""} · ${cur.label}` : "全部账号";
  return `<button class="ctx-switch" data-act="ctx-menu" title="切换账号上下文">${ic("cloud", "xs")}<span class="ell">${esc(label)}</span>${ic("chev", "xs")}</button>`;
}

// ---------------------------------------------------------------- login
function renderLogin() {
  return `<div class="login"><form class="box" data-form="login">
  <h1><svg class="logo" style="width:28px;height:28px"><use href="#logo"/></svg>网盘调度器</h1>
  <p class="lede" style="margin:0">管理密码登录。原型任意非空密码即可进入。</p>
  ${S.loginErr ? `<div class="banner danger">${ic("alert")}<div>密码不正确或会话已失效</div></div>` : ""}
  ${S.loginLocked ? `<div class="banner amber">${ic("lock")}<div>登录已锁定（dev=lock）。稍后重试或清除参数。</div></div>` : ""}
  <div class="fld"><label>管理密码</label><div class="pw"><input class="inp" type="password" name="password" autocomplete="current-password" placeholder="输入管理密码" ${S.loginLocked ? "disabled" : ""} autofocus><button type="button" class="ibtn" data-act="pwtoggle">${ic("eye")}</button></div></div>
  <button class="btn primary" type="submit" ${S.loginLocked ? "disabled" : ""}>登录</button>
  <div class="foot"><span>v${VERSION}</span><button type="button" class="btn ghost sm" data-act="theme">${ic(document.documentElement.dataset.theme === "dark" ? "sun" : "moon")}主题</button></div>
  </form></div>`;
}

// ---------------------------------------------------------------- overview
function renderOverview() {
  const okAcc = ACCOUNTS.filter((a) => a.status === "ok").length;
  const actSub = SUBSCRIPTIONS.filter((s) => s.status === "active").length;
  const runDl = DOWNLOADS.filter((d) => d.status === "running" || d.status === "queued").length;
  const runRl = RELAYS.filter((r) => r.status === "running").length;
  const recent = RUNS.slice(0, 6);
  const health = PROVIDERS.map((p) => {
    const st = p.health === "ok" ? "ok" : p.health === "amber" ? "amber" : "danger";
    return `<a class="li" href="#/providers"><span class="dot ${st}"></span><div class="grow"><b>${esc(p.name)}</b><div class="muted">${esc(p.api)} · ${p.latencyMs} ms${p.healthNote ? " · " + esc(p.healthNote) : ""}</div></div><span class="r">${rel(p.lastCheck)}</span></a>`;
  }).join("");
  const rows = recent.map((r) => `<tr class="click ${r.status === "error" ? "fail" : ""}" data-open="run" data-id="${r.id}">
    <td><div class="nm"><b>${esc(r.refName)}</b><span class="sub2"><span class="kind">${KIND_LABEL[r.kind]}</span>${modeTag(r.mode)}</span></div></td>
    <td>${stSpan(RUN_ST, r.status)}</td>
    <td class="cellt">${r.added ? `+${r.added}` : "—"}${r.skipped ? ` <span class="muted">跳过 ${r.skipped}</span>` : ""}${r.error ? ` <span class="muted">${esc(r.error)}</span>` : ""}</td>
    <td class="cellt num">${fmt(r.startedAt)}</td>
    <td class="act" data-stop>${moreBtn("run", r.id)}</td></tr>`);
  const cards = recent.map((r) => `<div class="mc ${r.status === "error" ? "fail" : ""}" data-open="run" data-id="${r.id}"><div class="b"><b>${esc(r.refName)}</b><div class="meta">${stSpan(RUN_ST, r.status)}<span>${KIND_LABEL[r.kind]}</span><span>${fmt(r.startedAt)}</span></div></div>${moreBtn("run", r.id)}</div>`);
  return pageBar("概览", `${ctxSwitcher()}<button class="btn sm" data-act="refresh-overview">${ic("refresh")}刷新</button>`) + `<div class="content scroll"><div class="page">
  <div class="stats">
    <a class="stat" href="#/accounts"><div class="t">${ic("user")}账号</div><div class="n">${okAcc}<span class="muted" style="font-size:14px;font-weight:400"> / ${ACCOUNTS.length}</span></div><div class="d">${ACCOUNTS.some((a) => !a.cookiesFresh) ? `<span class="w">有 Cookie 待刷新</span>` : "全部可用"}</div></a>
    <a class="stat" href="#/subscriptions"><div class="t">${ic("rss")}订阅</div><div class="n">${actSub}</div><div class="d">${SUBSCRIPTIONS.filter((s) => s.status === "error").length ? `<span class="w">${SUBSCRIPTIONS.filter((s) => s.status === "error").length} 个异常</span>` : "运行正常"}</div></a>
    <a class="stat" href="#/downloads"><div class="t">${ic("download")}下载</div><div class="n">${runDl}</div><div class="d">队列中 / 进行中</div></a>
    <a class="stat" href="#/relays"><div class="t">${ic("swap")}中转</div><div class="n">${runRl}</div><div class="d">${RELAYS.length} 条路由</div></a>
  </div>
  <div class="ov2">
    <div class="sect" style="margin:0"><div class="sect-h"><h2>最近运行</h2><span class="grow"></span><a href="#/runs" class="btn ghost sm">全部</a></div>
      ${table([["任务"], ["状态", "100px"], ["结果", "180px"], ["开始", "110px"], ["", "48px", "act"]], rows, emptyState("activity", "暂无运行记录", "订阅或中转触发后会出现在这里"))}
      ${mcards(cards)}
    </div>
    <div class="sect" style="margin:0"><div class="sect-h"><h2>服务商健康</h2></div><div class="list">${health}</div>
      <div class="sect-h" style="margin-top:16px"><h2>快捷操作</h2></div>
      <div style="display:flex;flex-wrap:wrap;gap:8px">
        <a class="btn" href="#/subscriptions/new">${ic("plus")}新建订阅</a>
        <a class="btn" href="#/accounts">${ic("user")}管理账号</a>
        <a class="btn" href="#/downloads">${ic("download")}下载队列</a>
      </div>
    </div>
  </div>
  </div></div>`;
}

// ---------------------------------------------------------------- subscriptions
function renderSubscriptions() {
  if (S.sub === "new") return renderSubEditor(null);
  const q = (S.q.sub || "").toLowerCase();
  const filter = S.subFilter || "all";
  let list = SUBSCRIPTIONS.filter((s) => {
    if (filter === "active" && s.status !== "active") return false;
    if (filter === "paused" && s.status !== "paused") return false;
    if (filter === "error" && s.status !== "error") return false;
    if (q && !(s.name + s.source.title + s.target.path).toLowerCase().includes(q)) return false;
    return true;
  });
  const rows = list.map((s) => `<tr class="click ${s.status === "error" ? "fail" : ""} ${S.cur === s.id ? "cur" : ""} ${s.status === "paused" ? "dim" : ""}" data-open="subscription" data-id="${s.id}">
    <td><div class="nm"><b>${esc(s.name)}</b><span class="sub2">${pPill(s.source.provider)} → ${pPill(s.target.provider)} · <span class="path-mono">${esc(s.target.path)}</span></span></div></td>
    <td>${stSpan(SUB_ST, s.status)}</td>
    <td>${modeTag(s.mode)}</td>
    <td class="cellt"><span title="${esc(s.cron)}">${esc(s.cronLabel)}</span><div class="muted">上次 ${rel(s.lastRun)}</div></td>
    <td class="act" data-stop>${moreBtn("subscription", s.id)}</td></tr>`);
  const cards = list.map((s) => `<div class="mc ${s.status === "error" ? "fail" : ""}" data-open="subscription" data-id="${s.id}"><div class="b"><b>${esc(s.name)}</b><div class="meta">${stSpan(SUB_ST, s.status)}${modeTag(s.mode)}<span>${esc(s.cronLabel)}</span></div></div>${moreBtn("subscription", s.id)}</div>`);
  const seg = (k, l) => `<button class="${filter === k ? "on" : ""}" data-act="sub-filter" data-v="${k}">${l}${k !== "all" ? `<span class="n">${SUBSCRIPTIONS.filter((s) => s.status === k).length}</span>` : ""}</button>`;
  return pageBar("订阅", `<a class="btn primary sm" href="#/subscriptions/new">${ic("plus")}新建</a>`, list.length) + `<div class="content scroll"><div class="page">
  <div class="toolbar">${searchBox("搜索名称、分享或路径", S.q.sub, "sub")}<div class="seg">${seg("all", "全部")}${seg("active", "运行中")}${seg("paused", "已暂停")}${seg("error", "异常")}</div></div>
  ${table([["订阅"], ["状态", "100px"], ["模式", "110px"], ["计划", "140px"], ["", "48px", "act"]], rows, emptyState("rss", "还没有订阅", "添加分享链接，按计划增量转存", `<a class="btn primary sm" href="#/subscriptions/new" style="margin-top:8px">新建订阅</a>`))}
  ${mcards(cards)}
  </div></div>`;
}

function renderSubEditor(existing) {
  const s = existing || { name: "", cron: "0 */6 * * *", cronLabel: "", mode: "auto", status: "active",
    source: { provider: "baidu", kind: "share", url: "", pwd: "", title: "" },
    target: { provider: "baidu", accountId: ACCOUNTS[0]?.id || "", path: "/转存" } };
  const isNew = !existing;
  return pageBar(`<a class="crumbp" href="#/subscriptions">订阅</a><span class="crumbp">/</span>${isNew ? "新建" : "编辑"}`) + `<div class="content scroll"><div class="page" style="max-width:720px">
  <form data-form="sub-edit" onsubmit="return false">
    <div class="sect"><div class="sect-h"><h2>基本信息</h2></div>
      <div class="fld"><label>名称</label><input class="inp" name="name" value="${esc(s.name)}" placeholder="例如：示例纪录片合集" required></div>
      <div class="grid2" style="margin-top:12px"><div class="fld"><label>Cron <small>cron</small></label><input class="inp mono" name="cron" value="${esc(s.cron)}" placeholder="0 */6 * * *"><span class="help">服务器时区 Asia/Shanghai</span></div>
      <div class="fld"><label>传输模式</label><select class="sel" name="mode">${["native", "relay", "auto"].map((m) => `<option value="${m}" ${s.mode === m ? "selected" : ""}>${MODE_LABEL[m]}</option>`).join("")}</select>
        <span class="help">原生 = 同盘转存；中转 = 跨盘；自动 = 能原生则原生</span></div></div>
    </div>
    <div class="sect"><div class="sect-h"><h2>来源分享</h2></div>
      <div class="grid2"><div class="fld"><label>服务商</label><select class="sel" name="srcProvider">${PROVIDERS.map((p) => `<option value="${p.id}" ${s.source.provider === p.id ? "selected" : ""}>${esc(p.name)}</option>`).join("")}</select></div>
      <div class="fld"><label>提取码 <span class="muted">可选</span></label><input class="inp mono" name="pwd" value="${esc(s.source.pwd || "")}" placeholder="无则留空"></div></div>
      <div class="fld" style="margin-top:12px"><label>分享链接</label><input class="inp" name="url" value="${esc(s.source.url)}" placeholder="https://pan.baidu.com/s/…" required></div>
    </div>
    <div class="sect"><div class="sect-h"><h2>目标</h2></div>
      <div class="grid2"><div class="fld"><label>账号</label><select class="sel" name="accountId">${ACCOUNTS.map((a) => `<option value="${a.id}" ${s.target.accountId === a.id ? "selected" : ""}>${esc(provider(a.provider)?.short + " · " + a.label)}</option>`).join("")}</select></div>
      <div class="fld"><label>目标路径</label><input class="inp mono" name="path" value="${esc(s.target.path)}" placeholder="/转存/…"></div></div>
    </div>
    <div style="display:flex;gap:8px;margin-top:24px">
      <button class="btn primary" data-act="save-sub">${isNew ? "创建订阅" : "保存"}</button>
      <a class="btn ghost" href="#/subscriptions">取消</a>
    </div>
  </form>
  </div></div>`;
}

// ---------------------------------------------------------------- files
function renderFiles() {
  const accId = S.fileAccount || ACCOUNTS[0]?.id;
  const a = account(accId);
  const path = S.filePath || "/";
  const key = a ? `${a.provider}:${a.id}:${path === "/" ? "/" : path}` : "";
  const entries = FILES[key] || (path === "/" ? [] : null);
  const crumbs = (() => {
    const parts = path === "/" ? [] : path.split("/").filter(Boolean);
    let acc = "";
    let html = `<a href="#" data-act="file-crumb" data-path="/">根目录</a>`;
    for (const p of parts) {
      acc += "/" + p;
      html += `<span class="sep">/</span><a href="#" data-act="file-crumb" data-path="${esc(acc)}">${esc(p)}</a>`;
    }
    return html;
  })();
  const provCap = a && provider(a.provider);
  const disabled = provCap && !provCap.caps.files;
  const rows = (entries || []).map((f) => `<tr class="click" data-open="file" data-id="${f.id}" data-ftype="${f.type}" data-fname="${esc(f.name)}">
    <td><div class="nm" style="flex-direction:row;align-items:center;gap:8px">${ic(f.type === "dir" ? "folder" : "file")}<div><b>${esc(f.name)}</b>${f.type === "dir" && f.count != null ? `<span class="sub2">${f.count} 项</span>` : ""}</div></div></td>
    <td class="cellt num">${f.type === "dir" ? "—" : bytes(f.size)}</td>
    <td class="cellt">${fmt(f.mtime)}</td>
    <td class="act" data-stop>${moreBtn("file", f.id)}</td></tr>`);
  const cards = (entries || []).map((f) => `<div class="mc" data-open="file" data-id="${f.id}" data-ftype="${f.type}" data-fname="${esc(f.name)}"><div class="b" style="flex-direction:row;gap:8px;align-items:center">${ic(f.type === "dir" ? "folder" : "file")}<div><b>${esc(f.name)}</b><div class="meta"><span>${f.type === "dir" ? (f.count || 0) + " 项" : bytes(f.size)}</span><span>${fmt(f.mtime)}</span></div></div></div>${moreBtn("file", f.id)}</div>`);
  return pageBar("文件", `${ctxSwitcher()}`) + `<div class="content scroll"><div class="page">
  <div class="toolbar">
    <select class="sel sm" data-act="file-account" style="min-width:180px">${ACCOUNTS.map((x) => `<option value="${x.id}" ${x.id === accId ? "selected" : ""}>${esc(provider(x.provider)?.short + " · " + x.label)}</option>`).join("")}</select>
    <button class="btn sm" data-act="file-up" ${path === "/" ? "disabled" : ""}>${ic("chev", "xs")}上级</button>
    <button class="btn sm" data-act="refresh-files">${ic("refresh")}刷新</button>
  </div>
  <div class="crumbs">${crumbs}</div>
  ${disabled ? `<div class="banner amber">${ic("alert")}<div>${esc(provCap.name)} 当前未开放文件浏览能力（capability-disabled）。</div></div>` : ""}
  ${entries === null ? emptyState("folder", "此路径无 mock 数据", "原型仅覆盖部分目录树；可返回根目录") :
    table([["名称"], ["大小", "100px"], ["修改", "120px"], ["", "48px", "act"]], rows, emptyState("folder", "空文件夹", "此目录下没有文件"))}
  ${entries ? mcards(cards) : ""}
  </div></div>`;
}

// ---------------------------------------------------------------- accounts
function renderAccounts() {
  const rows = ACCOUNTS.map((a) => {
    const p = provider(a.provider);
    return `<tr class="click ${a.status === "amber" ? "" : ""} ${S.cur === a.id ? "cur" : ""}" data-open="account" data-id="${a.id}">
      <td><div class="nm"><b>${esc(a.label)}</b><span class="sub2">${pPill(a.provider)}<span class="mono">${esc(a.username)}</span>${a.vip ? `<span class="kind">${esc(a.vip)}</span>` : ""}</span></div></td>
      <td>${stSpan({ ok: ["正常", "ok"], amber: ["需关注", "amber"], danger: ["异常", "danger"] }, a.status)}</td>
      <td>${quotaBar(a)}</td>
      <td class="cellt">${rel(a.lastCheck)}${!a.cookiesFresh ? `<div class="muted" style="color:var(--amber)">Cookie 将过期</div>` : ""}</td>
      <td class="act" data-stop>${moreBtn("account", a.id)}</td></tr>`;
  });
  const cards = ACCOUNTS.map((a) => `<div class="mc" data-open="account" data-id="${a.id}"><div class="b"><b>${esc(a.label)}</b><div class="meta">${pPill(a.provider)}${stSpan({ ok: ["正常", "ok"], amber: ["需关注", "amber"], danger: ["异常", "danger"] }, a.status)}<span>${bytes(a.usedBytes)} / ${bytes(a.totalBytes)}</span></div></div>${moreBtn("account", a.id)}</div>`);
  return pageBar("账号", `<button class="btn primary sm" data-act="new-account">${ic("plus")}添加账号</button>`, ACCOUNTS.length) + `<div class="content scroll"><div class="page">
  ${table([["账号"], ["状态", "100px"], ["配额", "160px"], ["检查", "120px"], ["", "48px", "act"]], rows, emptyState("user", "还没有账号", "添加百度或夸克账号以开始调度"))}
  ${mcards(cards)}
  </div></div>`;
}

// ---------------------------------------------------------------- downloads
function renderDownloads() {
  const filter = S.dlFilter || "all";
  let list = DOWNLOADS.filter((d) => filter === "all" || d.status === filter);
  const rows = list.map((d) => `<tr class="click ${d.status === "error" ? "fail" : ""} ${S.cur === d.id ? "cur" : ""}" data-open="download" data-id="${d.id}">
    <td><div class="nm"><b>${esc(d.name)}</b><span class="sub2">${pPill(d.provider)}<span class="path-mono ell">${esc(d.dest)}</span></span></div></td>
    <td>${stSpan(DL_ST, d.status)}</td>
    <td>${d.status === "running" || d.status === "done" || d.status === "error" ? progBar(d.progress, d.status === "error" ? "danger" : d.status === "done" ? "ok" : "") + `<div class="muted num" style="margin-top:4px">${Math.round(d.progress * 100)}% · ${bytes(d.size)}</div>` : `<span class="muted">${bytes(d.size)}</span>`}</td>
    <td class="cellt num">${d.status === "running" ? speed(d.speed) + `<div class="muted">ETA ${eta(d.etaSec)}</div>` : d.status === "done" ? rel(d.finishedAt) : "—"}</td>
    <td class="act" data-stop>${moreBtn("download", d.id)}</td></tr>`);
  const cards = list.map((d) => `<div class="mc ${d.status === "error" ? "fail" : ""}" data-open="download" data-id="${d.id}"><div class="b"><b>${esc(d.name)}</b><div class="meta">${stSpan(DL_ST, d.status)}<span>${Math.round(d.progress * 100)}%</span>${d.status === "running" ? `<span>${speed(d.speed)}</span>` : ""}</div>${d.status === "running" || d.status === "done" ? progBar(d.progress) : ""}</div>${moreBtn("download", d.id)}</div>`);
  const seg = (k, l) => `<button class="${filter === k ? "on" : ""}" data-act="dl-filter" data-v="${k}">${l}</button>`;
  return pageBar("下载", `<button class="btn sm" data-act="poll-dl">${ic("refresh")}刷新进度</button>`, list.length) + `<div class="content scroll"><div class="page">
  <div class="toolbar"><div class="seg">${seg("all", "全部")}${seg("running", "下载中")}${seg("queued", "排队")}${seg("done", "完成")}${seg("error", "失败")}</div></div>
  ${table([["任务"], ["状态", "100px"], ["进度", "160px"], ["速度 / 完成", "120px"], ["", "48px", "act"]], rows, emptyState("download", "下载队列为空", "从文件页或订阅触发下载后出现在这里"))}
  ${mcards(cards)}
  </div></div>`;
}

// ---------------------------------------------------------------- runs
function renderRuns() {
  const rows = RUNS.map((r) => `<tr class="click ${r.status === "error" ? "fail" : ""}" data-open="run" data-id="${r.id}">
    <td><div class="nm"><b>${esc(r.refName)}</b><span class="sub2"><span class="kind">${KIND_LABEL[r.kind]}</span>${modeTag(r.mode)}${idc(r.id, short(r.id))}</span></div></td>
    <td>${stSpan(RUN_ST, r.status)}</td>
    <td class="cellt">${r.error ? esc(r.error) : `新增 ${r.added} · 跳过 ${r.skipped}`}</td>
    <td class="cellt num">${fmt(r.startedAt)}<div class="muted">${r.finishedAt ? rel(r.finishedAt) : ""}</div></td>
    <td class="act" data-stop>${moreBtn("run", r.id)}</td></tr>`);
  const cards = RUNS.map((r) => `<div class="mc ${r.status === "error" ? "fail" : ""}" data-open="run" data-id="${r.id}"><div class="b"><b>${esc(r.refName)}</b><div class="meta">${stSpan(RUN_ST, r.status)}<span>${KIND_LABEL[r.kind]}</span><span>${fmt(r.startedAt)}</span></div></div></div>`);
  return pageBar("运行", "", RUNS.length) + `<div class="content scroll"><div class="page">
  <p class="lede">订阅、中转、下载与健康检查的历史记录。</p>
  ${table([["任务"], ["状态", "100px"], ["结果"], ["时间", "130px"], ["", "48px", "act"]], rows, emptyState("activity", "暂无运行记录", ""))}
  ${mcards(cards)}
  </div></div>`;
}

// ---------------------------------------------------------------- stubs
function renderShares() {
  const p = provider(S.ctxProvider);
  const disabled = p && !p.caps.shares;
  const rows = SHARES.map((s) => `<tr class="click" data-open="share" data-id="${s.id}">
    <td><div class="nm"><b>${esc(s.title)}</b><span class="sub2">${pPill(s.provider)}<span class="mono ell">${esc(s.url)}</span></span></div></td>
    <td class="cellt num">${s.files}</td>
    <td class="cellt">${s.expires ? (new Date(s.expires) < NOW ? `<span class="st danger"><span class="dot"></span>已过期</span>` : rel(s.expires)) : `<span class="muted">永久</span>`}</td>
    <td class="cellt">${fmt(s.createdAt)}</td>
    <td class="act" data-stop>${moreBtn("share", s.id)}</td></tr>`);
  return pageBar("分享", `<button class="btn primary sm" data-act="stub-new">${ic("plus")}创建分享</button>`, SHARES.length) + `<div class="content scroll"><div class="page">
  ${disabled ? `<div class="banner amber">${ic("alert")}<div>当前服务商未开放分享能力。</div></div>` : ""}
  ${table([["分享"], ["文件", "70px"], ["过期", "100px"], ["创建", "110px"], ["", "48px", "act"]], rows, emptyState("share", "还没有分享", "创建或导入分享链接"))}
  </div></div>`;
}

function renderRecycle() {
  const quarkOff = PROVIDERS.find((p) => p.id === "quark" && !p.caps.recycle);
  const rows = RECYCLE.map((r) => `<tr>
    <td><div class="nm"><b>${esc(r.name)}</b><span class="sub2">${pPill(r.provider)}${r.type === "dir" ? `<span class="kind">文件夹</span>` : bytes(r.size)}</span></div></td>
    <td class="cellt">${fmt(r.deletedAt)}</td>
    <td class="cellt">${r.remainDays} 天</td>
    <td class="act"><button class="btn sm" data-act="recycle-restore" data-id="${r.id}">恢复</button></td></tr>`);
  return pageBar("回收站", "", RECYCLE.length) + `<div class="content scroll"><div class="page">
  ${quarkOff ? `<div class="banner">${ic("info")}<div><b>夸克</b> 未提供回收站能力（capability-disabled），列表仅显示百度回收站条目。</div></div>` : ""}
  ${table([["项目"], ["删除于", "120px"], ["剩余", "80px"], ["", "80px", "act"]], rows, emptyState("trash", "回收站为空", ""))}
  </div></div>`;
}

function renderRelays() {
  const rows = RELAYS.map((r) => `<tr class="click" data-open="relay" data-id="${r.id}">
    <td><div class="nm"><b>${esc(r.name)}</b><span class="sub2">${pPill(r.from.provider)} → ${pPill(r.to.provider)}</span></div></td>
    <td>${stSpan({ idle: ["空闲", "off"], running: ["进行中", "acc"], error: ["异常", "danger"] }, r.status)}</td>
    <td>${r.progress != null ? progBar(r.progress) : `<span class="muted">上次 ${rel(r.lastRun)}</span>`}</td>
    <td class="cellt num">${r.transferred} 项 · ${bytes(r.bytes)}</td>
    <td class="act" data-stop>${moreBtn("relay", r.id)}</td></tr>`);
  return pageBar("中转", `<button class="btn primary sm" data-act="stub-new">${ic("plus")}新建中转</button>`, RELAYS.length) + `<div class="content scroll"><div class="page">
  <p class="lede">跨盘接力：先落到源盘 / 中转盘，再推到目标盘或 NAS。</p>
  ${table([["路由"], ["状态", "100px"], ["进度"], ["累计", "130px"], ["", "48px", "act"]], rows, emptyState("swap", "还没有中转路由", ""))}
  </div></div>`;
}

function renderProviders() {
  return pageBar("服务商", "", PROVIDERS.length) + `<div class="content scroll"><div class="page">
  <div class="vgrid">${PROVIDERS.map((p) => {
    const caps = Object.entries(p.caps).map(([k, on]) => `<span class="cap ${on ? "" : "off"}"><span class="dot ${on ? "ok" : ""}"></span>${({ files: "文件", shares: "分享", recycle: "回收站", download: "下载", relay: "中转", subscribe: "订阅" })[k]}</span>`).join("");
    return `<div class="vcard">
      <div class="vh">${pPill(p.id)}<b>${esc(p.name)}</b><span class="grow"></span>${stSpan({ ok: ["正常", "ok"], amber: ["降级", "amber"], danger: ["不可用", "danger"] }, p.health)}</div>
      <div class="kv" style="border:0;grid-template-columns:88px 1fr">
        <div class="k" style="border:0;padding:4px 0">API</div><div class="mono" style="border:0;padding:4px 0">${esc(p.api)}</div>
        <div class="k" style="border:0;padding:4px 0">延迟</div><div style="border:0;padding:4px 0">${p.latencyMs} ms · ${rel(p.lastCheck)}</div>
        ${p.healthNote ? `<div class="k" style="border:0;padding:4px 0">备注</div><div style="border:0;padding:4px 0">${esc(p.healthNote)}</div>` : ""}
      </div>
      <div class="caps">${caps}</div>
      <div><button class="btn sm" data-act="check-provider" data-id="${p.id}">${ic("refresh")}检查</button></div>
    </div>`;
  }).join("")}</div>
  </div></div>`;
}

function renderTokens() {
  const rows = TOKENS.map((t) => `<tr class="click ${t.status === "revoked" ? "dim" : ""}" data-open="token" data-id="${t.id}">
    <td><div class="nm"><b>${esc(t.label)}</b><span class="sub2"><span class="mono">${esc(t.prefix)}…</span>${idc(t.id, short(t.id))}</span></div></td>
    <td><div class="tags">${t.scopes.map((s) => `<span class="tag">${esc(s)}</span>`).join("")}</div></td>
    <td>${stSpan({ active: ["有效", "ok"], revoked: ["已撤销", "danger"] }, t.status)}</td>
    <td class="cellt">${t.lastUsed ? rel(t.lastUsed) : `<span class="muted">从未</span>`}</td>
    <td class="act" data-stop>${moreBtn("token", t.id)}</td></tr>`);
  return pageBar("令牌", `<button class="btn primary sm" data-act="new-token">${ic("plus")}新建令牌</button>`, TOKENS.length) + `<div class="content scroll"><div class="page">
  <p class="lede">MCP / API 访问令牌。明文只在创建时显示一次。</p>
  ${table([["令牌"], ["权限"], ["状态", "90px"], ["最近使用", "110px"], ["", "48px", "act"]], rows, emptyState("key", "还没有令牌", ""))}
  </div></div>`;
}

function renderSettings() {
  return pageBar("设置") + `<div class="content scroll"><div class="page" style="max-width:640px">
  <div class="banner">${ic("info")}<div>设置页为占位 stub，正式版将覆盖监听目录、NAS 目标、并发与通知等。</div></div>
  <div class="sect"><div class="sect-h"><h2>外观</h2></div>
    <div class="li" style="border:1px solid var(--line);border-radius:var(--r2)"><div class="grow"><b>主题</b><div class="help">快捷键 <kbd>t</kbd></div></div>
    <button class="btn sm" data-act="theme">${ic(document.documentElement.dataset.theme === "dark" ? "sun" : "moon")}切换为${document.documentElement.dataset.theme === "dark" ? "浅色" : "深色"}</button></div>
  </div>
  <div class="sect"><div class="sect-h"><h2>关于</h2></div>
    <div class="kv"><div class="k">产品</div><div>网盘调度器</div><div class="k">原型版本</div><div class="mono">${VERSION}</div><div class="k">设计体系</div><div>项目设计规范</div></div>
  </div>
  </div></div>`;
}
</script>
