<script>
"use strict";
const storageKey = (n) => "pan-scheduler." + n;
const params = new URLSearchParams(location.search);
const DEV = params.get("dev") === "1";
const devp = (k) => (DEV ? params.get(k) : null);
const S = {
  route: "overview", sub: null, q: {}, cur: null,
  authed: true, loginErr: false, loginLocked: false,
  subFilter: "all", dlFilter: "all",
  fileAccount: null, filePath: "/",
  ctxAccount: null, ctxProvider: null,
};
const NAV = [
  null, "工作台",
  ["overview", "概览", "home", "o"],
  ["runs", "运行", "activity", "r"],
  ["downloads", "下载", "download", "d"],
  ["relays", "中转", "swap", "y"],
  null, "网盘",
  ["files", "文件", "folder", "f"],
  ["shares", "分享", "share", "h"],
  ["recycle", "回收站", "trash", "e"],
  null, "订阅与账号",
  ["subscriptions", "订阅", "rss", "s"],
  ["accounts", "账号", "user", "a"],
  ["providers", "服务商", "server", "p"],
  null, "系统",
  ["tokens", "令牌", "key", "k"],
  ["settings", "设置", "settings", "g"],
];
const DRAWER_ROUTES = { subscriptions: "subscription", accounts: "account", downloads: "download", runs: "run", shares: "share", relays: "relay", tokens: "token" };
const isMobile = () => matchMedia("(max-width:720px)").matches;

function setTheme(t) {
  document.documentElement.dataset.theme = t;
  const meta = $('meta[name="theme-color"]');
  if (meta) meta.content = t === "light" ? "#f7f7f8" : "#101318";
  try { localStorage.setItem(storageKey("theme"), t); } catch {}
}

function parseHash() {
  const h = location.hash.replace(/^#\/?/, "");
  const [path] = h.split("?");
  const parts = path.split("/").filter(Boolean);
  S.route = parts[0] || "overview";
  S.sub = parts[1] || null;
}
function go(hash, replace) {
  if (replace) history.replaceState(null, "", hash);
  else history.pushState(null, "", hash);
  onRoute();
}
function onRoute() {
  parseHash();
  closeMenu();
  if (S.route === "login") S.authed = false;
  else S.authed = true;
  render();
  if (S.route === "subscriptions" && S.sub === "new") { closeDrawer(true); return; }
  const kind = DRAWER_ROUTES[S.route];
  if (S.sub && kind) openDrawer(kind, S.sub, true);
  else closeDrawer(true);
}

function navCount(k) {
  return {
    accounts: ACCOUNTS.length,
    subscriptions: SUBSCRIPTIONS.filter((s) => s.status === "active").length,
    downloads: DOWNLOADS.filter((d) => d.status === "running" || d.status === "queued").length,
    relays: RELAYS.length,
    runs: RUNS.length,
    tokens: TOKENS.filter((t) => t.status === "active").length,
    shares: SHARES.length,
    recycle: RECYCLE.length,
  }[k];
}

function sidebar() {
  let html = "";
  for (const n of NAV) {
    if (n === null) continue;
    if (typeof n === "string") { html += `<div class="sec-h">${n}</div>`; continue; }
    const [k, l, icn] = n;
    const cnt = navCount(k);
    html += `<a class="ni ${S.route === k ? "on" : ""}" href="#/${k}">${ic(icn)}<span class="lbl">${l}</span><span class="cnt">${cnt ?? ""}</span></a>`;
  }
  return `<aside class="side"><div class="bar brand"><svg class="logo"><use href="#logo"/></svg><b>网盘调度器</b><span>pan</span></div>
  <nav class="side-body scroll">${html}</nav>
  <div class="side-foot">
    <span class="ver grow">v${VERSION}</span>
    <button class="ibtn" data-act="theme" title="切换主题 (t)">${ic(document.documentElement.dataset.theme === "dark" ? "sun" : "moon")}</button>
    <button class="ibtn" data-act="kbd" title="快捷键 (?)">${ic("kbd")}</button>
    <button class="ibtn" data-act="logout" title="退出登录">${ic("out")}</button>
  </div></aside>`;
}
function mnav() {
  const items = [["overview", "概览", "home"], ["subscriptions", "订阅", "rss"], ["downloads", "下载", "download"], ["files", "文件", "folder"], ["more", "更多", "menu"]];
  const prim = items.slice(0, 4).map((i) => i[0]);
  return `<nav class="mnav">${items.map(([k, l, icn]) => `<a href="${k === "more" ? "#" : "#/" + k}" ${k === "more" ? 'data-act="mmore"' : ""} class="${S.route === k || (k === "more" && !prim.includes(S.route)) ? "on" : ""}">${ic(icn)}${l}</a>`).join("")}</nav>`;
}

function render() {
  const root = $("#root");
  if (!S.authed) { root.innerHTML = renderLogin(); return; }
  const map = {
    overview: renderOverview, subscriptions: renderSubscriptions, files: renderFiles,
    accounts: renderAccounts, downloads: renderDownloads, runs: renderRuns,
    shares: renderShares, recycle: renderRecycle, relays: renderRelays,
    providers: renderProviders, tokens: renderTokens, settings: renderSettings,
  };
  let main = (map[S.route] || renderOverview)();
  if (devp("empty") === S.route) {
    const title = NAV.find((n) => n && n[0] === S.route)?.[1] || "";
    main = pageBar(title) + `<div class="content"><div class="page">${emptyState("info", "这里还没有内容", "空状态示例（?dev=1&empty=" + S.route + "）")}</div></div>`;
  }
  const st = $(".content")?.scrollTop;
  root.innerHTML = `<div class="app">${sidebar()}<main class="main">${main}</main></div>${mnav()}`;
  if (st && $(".content")) $(".content").scrollTop = st;
}

// ---------------------------------------------------------------- toast / modal / menu
let toastT;
function toast(msg, opts = {}) {
  const t = $("#toast");
  t.className = "toast on" + (opts.err ? " err" : "");
  t.innerHTML = `${ic(opts.err ? "alert" : "checkc")}<span>${msg}</span>${opts.undo ? `<button data-act="undo">撤销</button>` : ""}`;
  clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove("on"), opts.ms || 3200);
}
let modalOk = null;
function confirmBox({ title, body, list, ok = "确认", danger = true, type, onOk, extra = "" }) {
  const m = $("#modal");
  m.innerHTML = `<h3>${title}</h3>${body ? `<p>${body}</p>` : ""}${list ? `<ul>${list.map((x) => `<li>${x}</li>`).join("")}</ul>` : ""}${extra}${type ? `<div class="tc">输入 <code>${esc(type)}</code> 以确认</div><input class="inp" data-typeconf autocomplete="off">` : ""}<div class="acts"><button class="btn ghost" data-act="mcancel">取消</button><button class="btn ${danger ? "danger" : "primary"}" data-act="mok" ${type ? "disabled" : ""}>${ok}</button></div>`;
  m.classList.add("on"); $("#mscrim").classList.add("on");
  modalOk = onOk; m.dataset.type = type || "";
  setTimeout(() => (type ? $("[data-typeconf]", m) : $("[data-act=mok]", m))?.focus(), 30);
}
function closeModal() { $("#modal").classList.remove("on"); $("#mscrim").classList.remove("on"); modalOk = null; $("#modal").classList.remove("kbdp"); }

function showKbd() {
  const row = (k, l) => `<div class="row"><span>${l}</span><span>${k.split(" ").map((x) => `<kbd>${x}</kbd>`).join(" ")}</span></div>`;
  const m = $("#modal"); m.classList.add("kbdp");
  m.innerHTML = `<h3>键盘快捷键</h3><div class="cols"><h4>导航</h4>${NAV.filter(Array.isArray).map((n) => row("g " + n[3], n[1])).join("")}<h4>通用</h4>${row("/", "搜索")}${row("n", "新建（当前页）")}${row("Esc", "关闭抽屉 / 弹窗")}${row("t", "切换主题")}${row("?", "本面板")}</div><div class="acts"><button class="btn" data-act="mcancel">关闭</button></div>`;
  m.classList.add("on"); $("#mscrim").classList.add("on");
}

let menuCtx = null;
function openMenu(btn, kind, id, extra) {
  const items = menuItems(kind, id);
  const m = $("#menu");
  m.style.width = ""; m.style.right = ""; m.style.bottom = "";
  m.innerHTML = items.map((it) => (it === "-" ? "<hr>" : `<button data-mi="${it[0]}" class="${it[3] ? "dz2" : ""}" ${it[4] ? "disabled" : ""}>${ic(it[2])}<span class="grow">${it[1]}</span></button>`)).join("");
  m.classList.add("on");
  const r = btn.getBoundingClientRect(), mw = 200;
  m.style.minWidth = mw + "px";
  m.style.left = Math.max(8, Math.min(innerWidth - mw - 8, r.right - mw)) + "px";
  const h = m.offsetHeight;
  m.style.top = (r.bottom + 4 + h > innerHeight ? r.top - h - 4 : r.bottom + 4) + "px";
  menuCtx = { kind, id, ...(extra || {}) };
}
function closeMenu() { $("#menu")?.classList.remove("on"); menuCtx = null; }

function menuItems(kind, id) {
  if (kind === "subscription") {
    const s = subOf(id);
    return [["open", "查看与编辑", "edit"], ["run", "立即运行", "play"], ["toggle", s?.status === "paused" ? "启用" : "暂停", s?.status === "paused" ? "play" : "pause"], "-", ["del", "删除订阅…", "trash", 1]];
  }
  if (kind === "account") return [["open", "查看详情", "eye"], ["check", "检查 Cookie / 配额", "refresh"], "-", ["del", "删除账号…", "trash", 1]];
  if (kind === "download") {
    const d = DOWNLOADS.find((x) => x.id === id);
    return [["open", "查看详情", "eye"], d?.status === "running" ? ["pause", "暂停", "pause"] : d?.status === "queued" || d?.status === "paused" ? ["resume", "继续", "play"] : null, d?.status === "error" ? ["retry", "重试", "refresh"] : null, "-", ["del", "移除任务…", "trash", 1]].filter(Boolean);
  }
  if (kind === "run") return [["open", "查看详情", "eye"], ["copyid", "复制运行 ID", "copy"]];
  if (kind === "share") return [["open", "查看", "eye"], ["copy", "复制链接", "link"], "-", ["del", "取消分享…", "trash", 1]];
  if (kind === "relay") return [["open", "查看", "eye"], ["run", "立即执行", "play"], "-", ["del", "删除路由…", "trash", 1]];
  if (kind === "token") return [["open", "查看", "eye"], ["copyid", "复制令牌 ID", "copy"], "-", ["revoke", "撤销…", "ban", 1]];
  if (kind === "file") return [["download", "加入下载队列", "download"], ["copyname", "复制名称", "copy"]];
  if (kind === "ctx") {
    return [["ctx-all", "全部账号", "cloud"], "-", ...ACCOUNTS.map((a) => ["ctx-" + a.id, `${provider(a.provider)?.short} · ${a.label}`, "user"])];
  }
  return [];
}

function onMenu(act) {
  const { kind, id } = menuCtx || {}; closeMenu();
  if (kind === "ctx") {
    if (act === "ctx-all") { S.ctxAccount = null; S.ctxProvider = null; }
    else if (act.startsWith("ctx-")) { S.ctxAccount = act.slice(4); S.ctxProvider = account(S.ctxAccount)?.provider || null; }
    render(); return toast("已切换上下文");
  }
  if (act === "open") {
    const route = { subscription: "subscriptions", account: "accounts", download: "downloads", run: "runs", share: "shares", relay: "relays", token: "tokens" }[kind];
    if (route) return go(`#/${route}/${id}`);
  }
  if (kind === "subscription") {
    const s = subOf(id);
    if (act === "run") { RUNS.unshift({ id: "run_" + Date.now().toString(36), kind: "subscription", refId: s.id, refName: s.name, status: "ok", startedAt: NOW.toISOString(), finishedAt: NOW.toISOString(), added: 0, skipped: 1, error: null, mode: s.mode }); s.lastRun = NOW.toISOString(); s.lastResult = "ok"; render(); return toast(`已触发「${esc(s.name)}」`); }
    if (act === "toggle") {
      if (s.status === "paused") { s.status = "active"; render(); return toast("订阅已启用"); }
      return confirmBox({ title: `暂停「${esc(s.name)}」？`, body: "暂停后不再按计划执行，可随时恢复。", ok: "暂停", danger: false, onOk: () => { s.status = "paused"; render(); toast("订阅已暂停"); } });
    }
    if (act === "del") return confirmBox({ title: `删除订阅「${esc(s.name)}」？`, body: "将停止计划任务并删除配置；已转存的文件不受影响。", type: s.name, ok: "删除订阅", onOk: () => { SUBSCRIPTIONS.splice(SUBSCRIPTIONS.indexOf(s), 1); go("#/subscriptions", true); toast("订阅已删除"); } });
  }
  if (kind === "account") {
    const a = account(id);
    if (act === "check") { a.lastCheck = NOW.toISOString(); a.status = a.cookiesFresh ? "ok" : "amber"; render(); refreshDrawer(); return toast(`已检查 ${esc(a.label)}：${a.cookiesFresh ? "正常" : "Cookie 将过期"}`); }
    if (act === "del") return confirmBox({ title: `删除账号「${esc(a.label)}」？`, body: "引用此账号的订阅与下载任务将失效。此操作不能撤销。", type: a.label, ok: "删除账号", onOk: () => { ACCOUNTS.splice(ACCOUNTS.indexOf(a), 1); go("#/accounts", true); toast("账号已删除"); } });
  }
  if (kind === "download") {
    const d = DOWNLOADS.find((x) => x.id === id);
    if (act === "pause") { d.status = "paused"; render(); return toast("已暂停"); }
    if (act === "resume") { d.status = d.progress > 0 ? "running" : "queued"; render(); return toast("已继续"); }
    if (act === "retry") { d.status = "queued"; d.progress = 0; d.error = null; render(); return toast("已重新排队"); }
    if (act === "del") return confirmBox({ title: "移除下载任务？", body: `<b>${esc(d.name)}</b> 将从队列移除；已下载的本地文件不受影响。`, ok: "移除", onOk: () => { DOWNLOADS.splice(DOWNLOADS.indexOf(d), 1); go("#/downloads", true); toast("任务已移除"); } });
  }
  if (kind === "run" && act === "copyid") return copy(id);
  if (kind === "share") {
    const s = SHARES.find((x) => x.id === id);
    if (act === "copy") return copy(s.url + (s.pwd ? " 提取码: " + s.pwd : ""));
    if (act === "del") return confirmBox({ title: `取消分享「${esc(s.title)}」？`, body: "公开链接将立即失效。", ok: "取消分享", onOk: () => { SHARES.splice(SHARES.indexOf(s), 1); render(); toast("分享已取消"); } });
  }
  if (kind === "relay") {
    const r = RELAYS.find((x) => x.id === id);
    if (act === "run") { r.status = "running"; r.progress = 0.1; render(); toast("中转已开始"); return startRelaySim(r.id); }
    if (act === "del") return confirmBox({ title: `删除中转「${esc(r.name)}」？`, body: "路由配置将删除；进行中的传输会被取消。", type: r.name, ok: "删除", onOk: () => { RELAYS.splice(RELAYS.indexOf(r), 1); go("#/relays", true); toast("中转已删除"); } });
  }
  if (kind === "token") {
    const t = TOKENS.find((x) => x.id === id);
    if (act === "copyid") return copy(t.id);
    if (act === "revoke") return confirmBox({ title: `撤销令牌「${esc(t.label)}」？`, body: "使用此令牌的 MCP / API 客户端将立即无法访问。", type: t.label, ok: "撤销", onOk: () => { t.status = "revoked"; render(); toast("令牌已撤销"); } });
  }
  if (kind === "file") {
    const name = menuCtx?._fname || id;
    if (act === "download") {
      DOWNLOADS.unshift({ id: "dl_" + Date.now().toString(36), name, provider: account(S.fileAccount)?.provider || "baidu", accountId: S.fileAccount, path: (S.filePath || "/") + "/" + name, dest: "NAS://inbox", status: "queued", progress: 0, size: 0, speed: 0, etaSec: null, startedAt: null });
      return toast("已加入下载队列");
    }
    if (act === "copyname") return copy(name);
  }
}

function copy(text) {
  navigator.clipboard?.writeText(String(text)).catch(() => {});
  toast("已复制 " + `<span class="mono">${esc(String(text).length > 40 ? String(text).slice(0, 40) + "…" : text)}</span>`);
}

// ---------------------------------------------------------------- drawers
let drawerCtx = null;
function openDrawer(kind, id, fromRoute) {
  drawerCtx = { kind, id };
  S.cur = id;
  $("#drawer").innerHTML = drawerHtml();
  $("#drawer").classList.add("on"); $("#dscrim").classList.add("on");
  $$(".tbl tr.cur").forEach((r) => r.classList.remove("cur"));
  $$(`[data-open][data-id="${CSS.escape(id || "")}"]`).forEach((r) => r.closest("tr")?.classList.add("cur") || r.classList.add("cur"));
}
function refreshDrawer() { if (drawerCtx && $("#drawer").classList.contains("on")) $("#drawer").innerHTML = drawerHtml(); }
function closeDrawer(silent) {
  if (!$("#drawer").classList.contains("on")) return;
  $("#drawer").classList.remove("on"); $("#dscrim").classList.remove("on");
  drawerCtx = null; S.cur = null;
  $$(".tbl tr.cur, .mc.cur").forEach((r) => r.classList.remove("cur"));
  if (!silent && S.sub && DRAWER_ROUTES[S.route]) {
    history.pushState(null, "", "#/" + S.route);
    S.sub = null;
  }
}
const dhead = (title, sub) => `<header class="bar"><h1 class="ell">${title}</h1>${sub || ""}<span class="grow"></span><button class="ibtn" data-act="dclose" aria-label="关闭 (Esc)">${ic("x")}</button></header>`;

function drawerHtml() {
  const { kind, id } = drawerCtx;
  if (kind === "subscription") {
    const s = subOf(id); if (!s) return dhead("订阅不存在") + `<div class="dbody">${emptyState("rss", "订阅不存在或已删除", "")}</div>`;
    const tgt = account(s.target.accountId);
    return dhead(esc(s.name), stSpan(SUB_ST, s.status)) + `<div class="dbody scroll">
      <div class="dsec"><div class="kv">
        <div class="k">状态</div><div>${stSpan(SUB_ST, s.status)}${s.lastError ? `<div class="muted" style="color:var(--danger)">${esc(s.lastError)}</div>` : ""}</div>
        <div class="k">模式</div><div>${modeTag(s.mode)}</div>
        <div class="k">计划</div><div><span class="mono">${esc(s.cron)}</span><div class="muted">${esc(s.cronLabel)} · 下次 ${s.nextRun ? rel(s.nextRun) : "—"}</div></div>
        <div class="k">来源</div><div>${pPill(s.source.provider)} <span class="ell">${esc(s.source.title || s.source.url)}</span><div class="mono muted" style="word-break:break-all">${esc(s.source.url)}${s.source.pwd ? " · 码 " + esc(s.source.pwd) : ""}</div></div>
        <div class="k">目标</div><div>${pPill(s.target.provider)} ${esc(tgt?.label || "")}<div class="mono muted">${esc(s.target.path)}</div></div>
        <div class="k">上次运行</div><div>${rel(s.lastRun)} · ${s.lastResult === "ok" ? `新增 ${s.lastAdded}` : esc(s.lastResult)}</div>
        <div class="k">创建</div><div>${fmtFull(s.createdAt)}</div>
        <div class="k">ID</div><div>${idc(s.id, s.id)}</div>
      </div></div>
      <div class="dsec"><h3>操作</h3><div style="display:flex;flex-wrap:wrap;gap:8px">
        <button class="btn" data-act="sub-run" data-id="${s.id}">${ic("play")}立即运行</button>
        <a class="btn" href="#/subscriptions">${ic("edit")}返回列表编辑</a>
        <button class="btn" data-act="sub-toggle" data-id="${s.id}">${ic(s.status === "paused" ? "play" : "pause")}${s.status === "paused" ? "启用" : "暂停"}</button>
      </div></div>
      <div class="dsec"><h3>危险操作</h3><div class="danger-zone"><div class="dz"><div class="t"><b>删除订阅</b>停止计划并删除配置</div><button class="btn danger-o" data-dz="del-sub">删除…</button></div></div></div>
    </div>`;
  }
  if (kind === "account") {
    const a = account(id); if (!a) return dhead("账号不存在") + `<div class="dbody">${emptyState("user", "账号不存在", "")}</div>`;
    return dhead(esc(a.label), pPill(a.provider)) + `<div class="dbody scroll">
      <div class="dsec"><div class="kv">
        <div class="k">用户名</div><div class="mono">${esc(a.username)}</div>
        <div class="k">会员</div><div>${esc(a.vip || "—")}</div>
        <div class="k">状态</div><div>${stSpan({ ok: ["正常", "ok"], amber: ["需关注", "amber"], danger: ["异常", "danger"] }, a.status)}${!a.cookiesFresh ? `<div class="muted" style="color:var(--amber)">Cookie 将过期，请重新登录</div>` : ""}</div>
        <div class="k">配额</div><div>${quotaBar(a)}</div>
        <div class="k">上次检查</div><div>${fmtFull(a.lastCheck)}</div>
        <div class="k">添加于</div><div>${fmtFull(a.createdAt)}</div>
        <div class="k">备注</div><div>${esc(a.note || "—")}</div>
        <div class="k">ID</div><div>${idc(a.id, a.id)}</div>
      </div></div>
      <div class="dsec"><h3>操作</h3><div style="display:flex;gap:8px;flex-wrap:wrap">
        <button class="btn" data-act="acc-check" data-id="${a.id}">${ic("refresh")}检查</button>
        <button class="btn" data-act="acc-relogin" data-id="${a.id}">${ic("lock")}重新登录…</button>
      </div></div>
      <div class="dsec"><h3>危险操作</h3><div class="danger-zone"><div class="dz"><div class="t"><b>删除账号</b>相关订阅将失效</div><button class="btn danger-o" data-dz="del-acc">删除…</button></div></div></div>
    </div>`;
  }
  if (kind === "download") {
    const d = DOWNLOADS.find((x) => x.id === id); if (!d) return dhead("任务不存在") + "";
    return dhead(esc(d.name), stSpan(DL_ST, d.status)) + `<div class="dbody scroll">
      <div class="dsec">${progBar(d.progress, d.status === "error" ? "danger" : d.status === "done" ? "ok" : "")}<div class="muted num" style="margin-top:8px">${Math.round(d.progress * 100)}% · ${bytes(d.size)}${d.status === "running" ? " · " + speed(d.speed) + " · ETA " + eta(d.etaSec) : ""}</div></div>
      <div class="dsec"><div class="kv">
        <div class="k">状态</div><div>${stSpan(DL_ST, d.status)}${d.error ? `<div style="color:var(--danger)">${esc(d.error)}</div>` : ""}</div>
        <div class="k">来源</div><div>${pPill(d.provider)}<div class="mono muted" style="word-break:break-all">${esc(d.path)}</div></div>
        <div class="k">目标</div><div class="mono">${esc(d.dest)}</div>
        <div class="k">开始</div><div>${d.startedAt ? fmtFull(d.startedAt) : "—"}</div>
        <div class="k">完成</div><div>${d.finishedAt ? fmtFull(d.finishedAt) : "—"}</div>
      </div></div>
    </div><footer class="dfoot"><span class="help"></span><button class="btn ghost" data-act="dclose">关闭</button>
      ${d.status === "running" ? `<button class="btn" data-act="dl-pause" data-id="${d.id}">暂停</button>` : ""}
      ${d.status === "error" || d.status === "paused" || d.status === "queued" ? `<button class="btn primary" data-act="dl-resume" data-id="${d.id}">${d.status === "error" ? "重试" : "继续"}</button>` : ""}
    </footer>`;
  }
  if (kind === "run") {
    const r = RUNS.find((x) => x.id === id); if (!r) return dhead("记录不存在") + "";
    return dhead(esc(r.refName), stSpan(RUN_ST, r.status)) + `<div class="dbody scroll"><div class="kv">
      <div class="k">类型</div><div>${KIND_LABEL[r.kind]} · ${modeTag(r.mode)}</div>
      <div class="k">状态</div><div>${stSpan(RUN_ST, r.status)}</div>
      <div class="k">结果</div><div>${r.error ? `<span style="color:var(--danger)">${esc(r.error)}</span>` : `新增 ${r.added} · 跳过 ${r.skipped}`}</div>
      <div class="k">开始</div><div>${fmtFull(r.startedAt)}</div>
      <div class="k">结束</div><div>${fmtFull(r.finishedAt)}</div>
      <div class="k">ID</div><div>${idc(r.id, r.id)}</div>
    </div></div>`;
  }
  if (kind === "share") {
    const s = SHARES.find((x) => x.id === id); if (!s) return dhead("分享不存在") + "";
    return dhead(esc(s.title)) + `<div class="dbody scroll"><div class="kv">
      <div class="k">链接</div><div class="mono" style="word-break:break-all">${esc(s.url)}</div>
      <div class="k">提取码</div><div class="mono">${esc(s.pwd || "无")}</div>
      <div class="k">文件数</div><div>${s.files}</div>
      <div class="k">浏览</div><div>${s.views}</div>
    </div></div><footer class="dfoot"><button class="btn" data-copy="${esc(s.url)}">${ic("copy")}复制链接</button><span class="grow"></span><button class="btn ghost" data-act="dclose">关闭</button></footer>`;
  }
  if (kind === "relay") {
    const r = RELAYS.find((x) => x.id === id); if (!r) return dhead("中转不存在") + "";
    return dhead(esc(r.name), stSpan({ idle: ["空闲", "off"], running: ["进行中", "acc"] }, r.status)) + `<div class="dbody scroll"><div class="kv">
      <div class="k">从</div><div>${pPill(r.from.provider)} <span class="mono">${esc(r.from.path)}</span></div>
      <div class="k">到</div><div>${pPill(r.to.provider)} <span class="mono">${esc(r.to.path)}</span></div>
      <div class="k">累计</div><div>${r.transferred} 项 · ${bytes(r.bytes)}</div>
      <div class="k">上次</div><div>${rel(r.lastRun)}</div>
    </div></div>`;
  }
  if (kind === "token") {
    const t = TOKENS.find((x) => x.id === id); if (!t) return dhead("令牌不存在") + "";
    return dhead(esc(t.label), stSpan({ active: ["有效", "ok"], revoked: ["已撤销", "danger"] }, t.status)) + `<div class="dbody scroll"><div class="kv">
      <div class="k">前缀</div><div class="mono">${esc(t.prefix)}…</div>
      <div class="k">权限</div><div class="tags">${t.scopes.map((s) => `<span class="tag">${esc(s)}</span>`).join("")}</div>
      <div class="k">创建</div><div>${fmtFull(t.createdAt)}</div>
      <div class="k">最近使用</div><div>${t.lastUsed ? fmtFull(t.lastUsed) : "从未"}</div>
      <div class="k">ID</div><div>${idc(t.id, t.id)}</div>
    </div></div>`;
  }
  if (kind === "new-account") {
    return dhead("添加账号") + `<form class="dbody scroll" data-form="new-account" onsubmit="return false">
      <div class="dsec"><div class="fld"><label>服务商</label><select class="sel" name="provider">${PROVIDERS.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join("")}</select></div>
      <div class="fld" style="margin-top:12px"><label>备注名</label><input class="inp" name="label" placeholder="例如：主号 · 家庭" required></div>
      <div class="fld" style="margin-top:12px"><label>用户名 / 展示名</label><input class="inp" name="username" placeholder="登录名"></div>
      <div class="banner" style="margin-top:16px">${ic("info")}<div>正式版将跳转服务商扫码 / Cookie 导入。原型仅添加一条 mock 账号。</div></div></div>
    </form><footer class="dfoot"><button class="btn ghost" data-act="dclose">取消</button><button class="btn primary" data-act="create-account">添加</button></footer>`;
  }
  if (kind === "new-token") {
    return dhead("新建令牌") + `<form class="dbody scroll" data-form="new-token" onsubmit="return false">
      <div class="fld"><label>备注名</label><input class="inp" name="label" placeholder="例如：MCP · Cursor" required></div>
      <div class="dsec"><h3>权限</h3>
        ${["read", "subscribe", "download", "admin"].map((s) => `<label class="chk"><input type="checkbox" name="scope" value="${s}" ${s === "read" ? "checked" : ""}><span>${s}</span></label>`).join("")}
      </div>
    </form><footer class="dfoot"><span class="help">明文只显示一次</span><button class="btn ghost" data-act="dclose">取消</button><button class="btn primary" data-act="create-token">创建</button></footer>`;
  }
  return "";
}

// ---------------------------------------------------------------- download progress simulation
let dlTimer = null;
function tickDownloads() {
  let changed = false;
  for (const d of DOWNLOADS) {
    if (d.status !== "running") continue;
    d.progress = Math.min(1, d.progress + 0.01 + Math.random() * 0.02);
    d.speed = 8e6 + Math.random() * 10e6;
    d.etaSec = d.progress >= 1 ? 0 : Math.round((1 - d.progress) * d.size / d.speed);
    if (d.progress >= 1) { d.status = "done"; d.finishedAt = new Date().toISOString(); d.speed = 0; toast(`下载完成：${esc(d.name)}`); }
    changed = true;
  }
  if (changed && S.route === "downloads") render();
  if (changed && drawerCtx?.kind === "download") refreshDrawer();
}
function ensureDlTimer() {
  if (dlTimer) return;
  dlTimer = setInterval(tickDownloads, 1200);
}
function startRelaySim(id) {
  const r = RELAYS.find((x) => x.id === id); if (!r) return;
  const t = setInterval(() => {
    r.progress = Math.min(1, (r.progress || 0) + 0.08);
    if (S.route === "relays") render();
    if (r.progress >= 1) { r.status = "idle"; r.progress = null; r.lastRun = new Date().toISOString(); clearInterval(t); toast("中转完成"); if (S.route === "relays") render(); }
  }, 800);
}

// ---------------------------------------------------------------- events
document.addEventListener("click", (e) => {
  const t = e.target;
  const cp = t.closest("[data-copy]"); if (cp) { e.preventDefault(); e.stopPropagation(); return copy(cp.dataset.copy); }
  const mb = t.closest("[data-menu]"); if (mb) {
    e.stopPropagation();
    if (menuCtx && menuCtx.id === mb.dataset.id && $("#menu").classList.contains("on")) return closeMenu();
    const extra = mb.dataset.menu === "file" ? { _fname: mb.closest("[data-fname]")?.dataset.fname } : undefined;
    return openMenu(mb, mb.dataset.menu, mb.dataset.id, extra);
  }
  const mi = t.closest("[data-mi]"); if (mi) return onMenu(mi.dataset.mi);
  if (!t.closest("#menu")) closeMenu();
  if (t.closest("[data-stop]")) { /* allow button handlers */ }

  const op = t.closest("[data-open]");
  if (op && !t.closest("button,a,input,select,[data-menu]")) {
    const kind = op.dataset.open, id = op.dataset.id;
    if (kind === "file") {
      if (op.dataset.ftype === "dir") {
        const base = S.filePath === "/" ? "" : S.filePath;
        S.filePath = base + "/" + op.dataset.fname;
        render(); return;
      }
      openMenu(op.querySelector("[data-menu]") || op, "file", id, { _fname: op.dataset.fname });
      return;
    }
    const route = { subscription: "subscriptions", account: "accounts", download: "downloads", run: "runs", share: "shares", relay: "relays", token: "tokens" }[kind];
    if (route) return go(`#/${route}/${id}`);
  }

  const actEl = t.closest("[data-act]");
  if (actEl) {
    const act = actEl.dataset.act;
    if (act === "theme") { setTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark"); render(); refreshDrawer(); return; }
    if (act === "logout") return go("#/login");
    if (act === "kbd") return showKbd();
    if (act === "dclose") return closeDrawer();
    if (act === "mcancel") return closeModal();
    if (act === "mok") { const fn = modalOk; closeModal(); fn && fn(); return; }
    if (act === "pwtoggle") {
      const inp = actEl.parentElement.querySelector("input");
      if (inp) inp.type = inp.type === "password" ? "text" : "password";
      return;
    }
    if (act === "mmore") {
      const m = $("#menu");
      m.innerHTML = NAV.filter(Array.isArray).map(([k, l, icn]) => `<button data-nav="${k}">${ic(icn)}<span class="grow">${l}</span></button>`).join("") + `<hr><button data-act="theme">${ic("sun")}<span class="grow">切换主题</span></button><button data-act="logout">${ic("out")}<span class="grow">退出登录</span></button>`;
      m.classList.add("on");
      m.style.left = "8px"; m.style.right = "8px"; m.style.minWidth = "auto"; m.style.width = "auto";
      m.style.top = "auto"; m.style.bottom = (56 + 8) + "px";
      menuCtx = { kind: "mmore", id: "" };
      return;
    }
    if (act === "ctx-menu") return openMenu(actEl, "ctx", "ctx");
    if (act === "sub-filter") { S.subFilter = actEl.dataset.v; render(); return; }
    if (act === "dl-filter") { S.dlFilter = actEl.dataset.v; render(); return; }
    if (act === "file-account") return;
    if (act === "file-up") {
      if (S.filePath === "/") return;
      const parts = S.filePath.split("/").filter(Boolean); parts.pop();
      S.filePath = parts.length ? "/" + parts.join("/") : "/";
      render(); return;
    }
    if (act === "file-crumb") { e.preventDefault(); S.filePath = actEl.dataset.path; render(); return; }
    if (act === "refresh-overview" || act === "refresh-files") return toast("已刷新（原型）");
    if (act === "poll-dl") { tickDownloads(); toast("已刷新进度"); return; }
    if (act === "new-account") return openDrawer("new-account", "new");
    if (act === "new-token") return openDrawer("new-token", "new");
    if (act === "create-account") {
      const f = $("[data-form=new-account]");
      const label = f.label.value.trim() || "未命名账号";
      const prov = f.provider.value;
      ACCOUNTS.push({ id: "acc_" + Date.now().toString(36), provider: prov, label, username: f.username.value.trim() || "user", status: "ok", vip: "", usedBytes: 0, totalBytes: 2e12, cookiesFresh: true, lastCheck: NOW.toISOString(), createdAt: NOW.toISOString(), note: "原型添加" });
      closeDrawer(); render(); return toast("账号已添加（mock）");
    }
    if (act === "create-token") {
      const f = $("[data-form=new-token]");
      const label = f.label.value.trim() || "未命名令牌";
      const scopes = $$("[name=scope]:checked", f).map((x) => x.value);
      const secret = "psch_" + Math.random().toString(16).slice(2, 10) + "_DUMMY";
      TOKENS.unshift({ id: "tok_" + Date.now().toString(36), label, prefix: secret.slice(0, 9), scopes: scopes.length ? scopes : ["read"], createdAt: NOW.toISOString(), lastUsed: null, status: "active" });
      closeDrawer(); render();
      confirmBox({ title: "令牌已创建", body: `请立即复制明文，关闭后无法再次查看：<div class="secret" style="margin-top:12px">${esc(secret)}</div>`, ok: "已复制并关闭", danger: false, onOk: () => copy(secret) });
      return;
    }
    if (act === "save-sub") {
      const f = $("[data-form=sub-edit]");
      const name = f.name.value.trim(); if (!name) return toast("请填写名称", { err: true });
      const acc = account(f.accountId.value);
      SUBSCRIPTIONS.unshift({
        id: "sub_" + Date.now().toString(36), name, status: "active", cron: f.cron.value, cronLabel: f.cron.value,
        source: { provider: f.srcProvider.value, kind: "share", url: f.url.value, pwd: f.pwd.value, title: name },
        target: { provider: acc?.provider || "baidu", accountId: f.accountId.value, path: f.path.value || "/转存" },
        mode: f.mode.value, lastRun: null, nextRun: ago(-H), lastResult: null, lastAdded: 0, createdAt: NOW.toISOString(),
      });
      go("#/subscriptions"); return toast("订阅已创建");
    }
    if (act === "sub-run") { menuCtx = { kind: "subscription", id: actEl.dataset.id }; return onMenu("run"); }
    if (act === "sub-toggle") { menuCtx = { kind: "subscription", id: actEl.dataset.id }; return onMenu("toggle"); }
    if (act === "acc-check") { menuCtx = { kind: "account", id: actEl.dataset.id }; return onMenu("check"); }
    if (act === "acc-relogin") { const a = account(actEl.dataset.id); a.cookiesFresh = true; a.status = "ok"; a.lastCheck = NOW.toISOString(); refreshDrawer(); render(); return toast("已模拟重新登录"); }
    if (act === "dl-pause") { menuCtx = { kind: "download", id: actEl.dataset.id }; return onMenu("pause"); }
    if (act === "dl-resume") { menuCtx = { kind: "download", id: actEl.dataset.id }; const d = DOWNLOADS.find((x) => x.id === actEl.dataset.id); return onMenu(d?.status === "error" ? "retry" : "resume"); }
    if (act === "check-provider") {
      const p = provider(actEl.dataset.id);
      p.lastCheck = NOW.toISOString(); p.latencyMs = 120 + Math.round(Math.random() * 400);
      render(); return toast(`${esc(p.name)}：${p.latencyMs} ms`);
    }
    if (act === "recycle-restore") {
      const i = RECYCLE.findIndex((x) => x.id === actEl.dataset.id);
      if (i >= 0) { const n = RECYCLE[i].name; RECYCLE.splice(i, 1); render(); toast(`已恢复「${esc(n)}」`); }
      return;
    }
    if (act === "stub-new") return toast("原型占位：正式版在此创建", { ms: 2500 });
  }

  const dz = t.closest("[data-dz]");
  if (dz) {
    const a = dz.dataset.dz;
    if (a === "del-sub" && drawerCtx) { menuCtx = { kind: "subscription", id: drawerCtx.id }; return onMenu("del"); }
    if (a === "del-acc" && drawerCtx) { menuCtx = { kind: "account", id: drawerCtx.id }; return onMenu("del"); }
  }

  const nav = t.closest("[data-nav]");
  if (nav) { closeMenu(); return go("#/" + nav.dataset.nav); }

  if (t === $("#dscrim") || t.id === "dscrim") return closeDrawer();
  if (t === $("#mscrim") || t.id === "mscrim") return closeModal();
});

document.addEventListener("change", (e) => {
  const t = e.target;
  if (t.matches("[data-act=file-account], select[data-act=file-account]")) {
    S.fileAccount = t.value; S.filePath = "/"; render(); return;
  }
  if (t.matches("[data-typeconf]")) {
    const ok = $("[data-act=mok]");
    if (ok) ok.disabled = t.value !== ($("#modal").dataset.type || "");
  }
});

document.addEventListener("input", (e) => {
  const t = e.target;
  if (t.matches("[data-search]")) {
    S.q[t.dataset.search] = t.value;
    clearTimeout(t._st); t._st = setTimeout(() => render(), 180);
  }
  if (t.matches("[data-typeconf]")) {
    const ok = $("[data-act=mok]");
    if (ok) ok.disabled = t.value !== ($("#modal").dataset.type || "");
  }
});

document.addEventListener("submit", (e) => {
  const f = e.target;
  if (f.matches("[data-form=login]")) {
    e.preventDefault();
    if (S.loginLocked) return;
    const pw = f.password?.value || "";
    if (!pw) { S.loginErr = true; render(); return; }
    S.loginErr = false; S.authed = true; go("#/overview"); toast("已登录"); return;
  }
});

// keyboard
let gPending = 0;
document.addEventListener("keydown", (e) => {
  if (e.target.matches("input,textarea,select")) {
    if (e.key === "Escape") { e.target.blur(); return; }
    return;
  }
  if (e.key === "Escape") {
    if ($("#modal").classList.contains("on")) return closeModal();
    if ($("#menu").classList.contains("on")) return closeMenu();
    if ($("#drawer").classList.contains("on")) return closeDrawer();
    return;
  }
  if (e.key === "t" || e.key === "T") { setTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark"); render(); refreshDrawer(); return; }
  if (e.key === "?" || (e.shiftKey && e.key === "/")) { e.preventDefault(); return showKbd(); }
  if (e.key === "/") { e.preventDefault(); $("[data-search]")?.focus(); return; }
  if (e.key === "n") {
    if (S.route === "subscriptions") return go("#/subscriptions/new");
    if (S.route === "accounts") return openDrawer("new-account", "new");
    if (S.route === "tokens") return openDrawer("new-token", "new");
  }
  if (e.key === "g") { gPending = Date.now(); return; }
  if (gPending && Date.now() - gPending < 1200) {
    gPending = 0;
    const n = NAV.filter(Array.isArray).find((x) => x[3] === e.key);
    if (n) { e.preventDefault(); go("#/" + n[0]); }
  }
});

addEventListener("popstate", onRoute);
addEventListener("hashchange", () => { if (location.hash !== lastHash) { lastHash = location.hash; onRoute(); } });
let lastHash = location.hash;

(function boot() {
  let theme = "dark";
  try { theme = localStorage.getItem(storageKey("theme")) || (matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark"); } catch {}
  if (devp("theme")) theme = devp("theme");
  setTheme(theme);
  if (devp("lock") === "1") S.loginLocked = true;
  if (devp("account")) S.fileAccount = devp("account");
  else S.fileAccount = ACCOUNTS[0]?.id || null;
  if (!location.hash) history.replaceState(null, "", location.search + "#/overview");
  lastHash = location.hash;
  onRoute();
  ensureDlTimer();
  if (devp("kbd") === "1") showKbd();
})();
</script>
</body>
</html>
