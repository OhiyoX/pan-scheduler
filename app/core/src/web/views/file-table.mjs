// One file table for every screen that lists files: the file browser, a
// subscription's 内容 tab, and search results. A file has to look and behave the
// same wherever it is listed -- same row, same sortable header, same drawer,
// same selection -- so this module owns that shape and the pages only say what
// extra columns and actions they add.
import { escapeHtml } from "./escape.mjs";
import {
  drawerHead, drawerKv, drawerTemplate, formatBytes, formatShortTime, icon, menuForm, menuLink,
  menuTemplate, moreButton, tag,
} from "./ui.mjs";

export function modifiedText(entry) {
  const value = entry.modified_at ?? entry.modifiedAt ?? entry.modified ?? entry.mtime ?? null;
  if (value === null || value === undefined || value === "") return "—";
  const number = Number(value);
  if (Number.isFinite(number) && number > 0) return formatShortTime(number);
  return String(value);
}

// The endpoint wants the directory the operator is looking at for its 303
// redirect; derive it from the file path when the row only knows the file.
export function posixDirname(path) {
  const value = String(path ?? "");
  const index = value.lastIndexOf("/");
  return index <= 0 ? "/" : value.slice(0, index);
}

// One file row. Callers add their own trailing cells (state badges, actions),
// row attributes (drawer target, tab flags) and the key that identifies the row
// to a POST endpoint (a subscription's remote_key).
export function fileRow(entry, {
  hrefFor = null, selectable = true, placeholderSelect = false,
  extraCells = [], attrs = "", menuId = null, icon: withIcon = true, remoteKey = null,
  highlight = false,
} = {}) {
  const path = String(entry.path ?? "");
  const isDir = Boolean(entry.is_dir ?? entry.isDir);
  const name = String(entry.name ?? path.split("/").pop() ?? "");
  const nameHtml = isDir && path && hrefFor
    ? `<a href="${escapeHtml(hrefFor(path))}">${escapeHtml(name)}</a>`
    : escapeHtml(name);
  const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) || "/" : "/";
  const cell = (extra) => `<td data-label="${escapeHtml(extra.label ?? "")}"${extra.cls ? ` class="${extra.cls}"` : ""}${extra.sort !== undefined ? ` data-sort="${escapeHtml(String(extra.sort))}"` : ""}>${extra.html ?? ""}</td>`;
  const key = remoteKey === null || remoteKey === undefined ? "" : ` data-remote-key="${escapeHtml(String(remoteKey))}"`;
  // highlight: 从别处跳进来时点名的那一行。靠 data-hit 让 app.js 在渲染后滚过去并闪一下 ——
  // 只有 `#hash` + `:target` 是不够的：局部导航（fetch + 换 body + pushState）不会重算
  // `:target`，用户点了链接却看不见高亮。id 仍保留，方便直接粘贴带 #hl 的 URL。
  return `<tr${highlight ? ' id="hl" data-hit="1"' : ""} class="file-row${attrs.includes("data-open-drawer") ? " click" : ""}" data-path="${escapeHtml(path)}" data-name="${escapeHtml(name)}" data-isdir="${isDir ? "1" : "0"}"${key}${attrs ? ` ${attrs}` : ""}>
${selectable ? `<td class="select-cell" data-label="选择"><label class="checkbox-hit"><input type="checkbox" class="row-select" aria-label="选择 ${escapeHtml(name)}"></label></td>` : placeholderSelect ? '<td class="select-cell" data-label="选择"></td>' : ""}
<td data-label="名称">${withIcon ? `<div class="nmic">${icon(isDir ? "folder" : "file")}<div class="nm"><b>${nameHtml}</b>${isDir ? '<span class="sub2">文件夹</span>' : ""}</div></div>` : `<div class="nm"><b>${nameHtml}</b>${isDir ? '<span class="sub2">文件夹</span>' : ""}</div>`}</td>
<td data-label="目录" class="cellt"><span class="path ell" title="${escapeHtml(path)}">${escapeHtml(dir)}</span></td>
<td data-label="大小" class="cellt num" data-sort="${Number(entry.size) > 0 && !isDir ? Number(entry.size) : ""}">${escapeHtml(isDir ? "—" : formatBytes(entry.size))}</td>
<td data-label="时间" class="cellt num" data-sort="${Number(entry.mtime ?? entry.modified_at) > 0 ? Number(entry.mtime ?? entry.modified_at) : ""}">${escapeHtml(modifiedText(entry))}</td>
${extraCells.map(cell).join("")}
${menuId ? `<td class="act">${moreButton(menuId, "文件操作")}</td>` : ""}
</tr>`;
}

// A folder has no size and an entry with no mtime has no date. Both keys are left
// empty on purpose: app.js sorts a blank last in either direction, whereas "0"
// would file every folder as a zero-byte file at the top of an ascending sort.

const sortTh = (column) => {
  // A column with no sort index (the row-menu column) is not a sorter: no caret,
  // no focus stop, no aria-sort.
  const sortable = column.sort !== undefined && !String(column.cls ?? "").split(/\s+/).includes("act");
  const cls = [sortable ? "sortable" : "", column.cls].filter(Boolean).join(" ");
  const attrs = sortable ? ` data-sort="${column.sort}" aria-sort="none"` : "";
  const label = sortable
    ? `<button class="sorth" type="button">${escapeHtml(column.label)}</button>`
    : escapeHtml(column.label);
  // 名称列永远留得下名字：列宽拖拽可以用本机记住的宽度，但不能把这一列压成
  // 一个图标（手机上尤其明显）。其他列沿用统一的 64px 下限。
  const min = column.min ?? (column.label === "名称" ? 160 : null);
  return `<th class="${cls}"${attrs}${min ? ` data-col-min="${min}"` : ""}>${label}</th>`;
};

// columns: [{ label, sort?, cls? }] -- `sort` is the cell index app.js sorts on.
// The selection column is index 0 and is rendered here so every table agrees.
export function fileTable({
  attrs = "", columns = [], rows = "", sortDefault = "", lead = true, leadLabel = "全选本页", empty = "",
}) {
  if (!rows) return `<div class="tw">${empty}</div>`;
  return `<div class="tw"><table class="tbl"${attrs ? ` ${attrs}` : ""}${sortDefault ? ` data-sort-default="${sortDefault}"` : ""}>
<thead><tr>${lead ? `<th class="select-cell"><label class="checkbox-hit"><input type="checkbox" data-select-all aria-label="${escapeHtml(leadLabel)}"></label></th>` : ""}${columns.map(sortTh).join("")}</tr></thead>
<tbody>${rows}</tbody></table></div>`;
}

// The drawer every file row opens. `caps`/`csrf` are optional: search results are
// not owned via a subscription, so they get the facts and 复制路径 only, while the
// file browser and a subscription's contents add their own actions through
// `extraActions`.
// extraRows：调用方要在这条文件上多说几句时用（订阅内容页要说「转存到哪、下载到哪」）。
// 形状同 drawerKv：`[标签, html]`，由调用方负责转义与链接。
export function fileDrawer(entry, {
  provider = "", accountId = "", csrf = "", caps = null, reasons = {}, hrefFor = null,
  extraActions = "", extraRows = [],
} = {}) {
  const path = String(entry.path ?? "");
  const isDir = Boolean(entry.is_dir ?? entry.isDir);
  const name = String(entry.name ?? path.split("/").pop() ?? "");
  const openFolder = isDir && path && hrefFor
    ? `<a class="btn" href="${escapeHtml(hrefFor(path))}">${icon("folder")}打开文件夹</a>`
    : "";
  const canDownload = caps ? Boolean(caps.download) : false;
  const download = caps && !isDir
    ? `<form method="post" action="/files/download">
<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
<input type="hidden" name="provider" value="${escapeHtml(provider)}">
<input type="hidden" name="account" value="${escapeHtml(String(accountId ?? ""))}">
<input type="hidden" name="path" value="${escapeHtml(posixDirname(path))}">
<input type="hidden" name="paths" value="${escapeHtml(path)}">
<input type="hidden" name="confirm" value="true">
<button class="btn" type="submit"${canDownload ? "" : ` disabled title="${escapeHtml(reasons?.download ?? "")}"`}>${icon("download")}加入下载队列</button>
</form>`
    : "";
  return drawerTemplate(`file-${path}`, `${drawerHead({ title: name, statusHtml: isDir ? tag("文件夹") : tag("文件") })}<div class="dbody scroll">
<div class="dsec">${drawerKv([
    ["名称", escapeHtml(name)],
    ["路径", `<span class="path">${escapeHtml(path || "—")}</span>`],
    ["大小", escapeHtml(isDir ? "—" : formatBytes(entry.size))],
    ["修改", escapeHtml(modifiedText(entry))],
    ...extraRows,
  ])}</div>
<div class="dsec"><h3>操作</h3><div class="row">
${openFolder}${download}${extraActions}
<button class="btn ghost" type="button" data-copy-text="${escapeHtml(path)}">${icon("copy")}复制路径</button>
</div></div>
</div>`);
}

// ---- operations -----------------------------------------------------------------
// 操作栏与对话框也归这里：一个文件在哪一页被列出来，操作就该长一个样。/files 与
// /search 用的是同一批 POST 端点（/files/rename 换目录即移动、/files/copy、
// /files/share、/files/download、/files/remove），所以控件也只能有一份。

export const CAPABILITY_LABELS = {
  upload: "上传", mkdir: "新建目录", rename: "重命名 / 移动", copy: "复制",
  share: "分享", remove: "删除", download: "下载",
};

// 分享/回收站页面也用它拼隐藏字段，所以导出。
export function scopeFields({ csrf, provider, accountId, path = null }) {
  const pathField = path === null
    ? ""
    : `\n<input type="hidden" name="path" value="${escapeHtml(path)}">`;
  return `<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
<input type="hidden" name="provider" value="${escapeHtml(provider ?? "")}">
<input type="hidden" name="account" value="${escapeHtml(String(accountId ?? ""))}">${pathField}`;
}

function opForm({
  key, title, action, csrf, provider, accountId, path, allowed = true, reason = "", inner = "", submit = title,
  danger = false,
}) {
  if (!allowed) return "";
  const enctype = key === "upload" ? ' enctype="multipart/form-data"' : "";
  return `<dialog class="dialog" id="op-${key}" aria-labelledby="op-${key}-title">
<form class="op" method="post" action="${action}"${enctype} data-op="${key}">
<div class="dialog-head">
<h2 id="op-${key}-title">${escapeHtml(title)}</h2>
<button class="btn ghost sm" type="button" data-close-dialog>关闭</button>
</div>
${scopeFields({ csrf, provider, accountId, path })}
${inner}
<div class="row"><button class="btn ${danger ? "danger" : "primary"}" type="submit">${escapeHtml(submit)}</button></div>
</form>
</dialog>`;
}

// `only` keeps the same button vocabulary on every page; a page that cannot offer
// an operation (nothing uploads from a search result) leaves it out instead of
// disabling it for a reason nobody can act on.
const TOOLBAR_ORDER = [
  ["rename", "rename", "single", false],
  ["copy", "copy", "single", false],
  ["share", "share", "any", false],
  ["download", "download", "any", false],
  ["remove", "remove", "any", true],
];

export function fileOpsToolbar({
  caps = {}, reasons = {}, only = null, filter = true, filterLabel = "筛选当前目录", extra = "",
}) {
  const allowed = (key) => (only ? only.includes(key) : true);
  const button = (key, capability, requirement, danger) => {
    const ok = Boolean(caps[capability]);
    const reason = escapeHtml(reasons[capability] ?? "");
    const classes = `btn sm${danger ? " danger-o" : ""}`;
    const needs = requirement ? ` data-requires-selection="${requirement}"` : "";
    const label = escapeHtml(CAPABILITY_LABELS[capability] ?? key);
    return ok
      ? `<button class="${classes}" type="button" data-open-dialog="op-${key}"${needs}>${label}</button>`
      : `<button class="${classes}" type="button" disabled data-capability-disabled="1" title="${reason}">${label}</button>`;
  };
  const lead = [
    allowed("upload") ? button("upload", "upload", "", false) : "",
    allowed("mkdir") ? button("mkdir", "mkdir", "", false) : "",
  ].join("");
  return `<div class="toolbar" role="toolbar" aria-label="文件操作">
${filter ? `<label class="search"><svg class="i" aria-hidden="true"><use href="#i-search"/></svg><input data-filter placeholder="${escapeHtml(filterLabel)}" aria-label="${escapeHtml(filterLabel)}" autocomplete="off"></label>` : ""}
${lead}
<span class="grow"></span>
${TOOLBAR_ORDER.filter(([key]) => allowed(key)).map(([key, capability, requirement, danger]) => button(key, capability, requirement, danger)).join("")}
<span class="selection-status" data-selection-status>未选择</span>
${extra}
</div>`;
}

// The dialogs behind those buttons. `dir` is the directory the operator is
// looking at: /files needs it for mkdir/upload and for the redirect; a search hit
// does not belong to a directory view, so that page passes null.
export function fileOpsDialogs({
  csrf, provider = "", accountId = "", dir = "/", caps = {}, reasons = {}, values = {}, only = null,
}) {
  const path = dir;
  const allowed = (key) => (only ? only.includes(key) : true);
  const v = (form, field) => escapeHtml(values[form]?.[field] ?? "");
  const form = (spec) => {
    if (!allowed(spec.key)) return "";
    return opForm({
      csrf, provider, accountId, path,
      allowed: Boolean(caps[spec.capability]),
      reason: reasons[spec.capability] ?? "",
      ...spec,
    });
  };

  return `${form({
    key: "mkdir",
    capability: "mkdir",
    title: "新建目录",
    action: "/files/mkdir",
    submit: "创建目录",
    inner: `<div class="fld">
<label for="op-mkdir-name">目录名</label>
<input class="inp" id="op-mkdir-name" name="name" value="${v("mkdir", "name")}" autocomplete="off" spellcheck="false" required>
<span class="help">在当前目录 <span class="path">${escapeHtml(path ?? "/")}</span> 下创建。</span>
</div>`,
  })}${form({
    key: "rename",
    capability: "rename",
    title: "重命名 / 移动",
    action: "/files/rename",
    submit: "保存",
    inner: `<div class="grid2">
<div class="fld">
<label for="op-rename-from">原路径</label>
<input class="inp mono" id="op-rename-from" name="from" value="${v("rename", "from")}" placeholder="/旧名称" autocomplete="off" spellcheck="false" required>
</div>
<div class="fld">
<label for="op-rename-to">新路径</label>
<input class="inp mono" id="op-rename-to" name="to" value="${v("rename", "to")}" placeholder="/新名称" autocomplete="off" spellcheck="false" required>
</div>
</div>
<span class="help">只改最后一段是重命名；连目录一起改就是移动。</span>
<input type="hidden" name="confirm" value="true">`,
  })}${form({
    key: "copy",
    capability: "copy",
    title: "复制",
    action: "/files/copy",
    submit: "复制",
    inner: `<div class="grid2">
<div class="fld">
<label for="op-copy-from">原路径</label>
<input class="inp mono" id="op-copy-from" name="from" value="${v("copy", "from")}" placeholder="/旧路径" autocomplete="off" spellcheck="false" required>
</div>
<div class="fld">
<label for="op-copy-to">新路径</label>
<input class="inp mono" id="op-copy-to" name="to" value="${v("copy", "to")}" placeholder="/新路径" autocomplete="off" spellcheck="false" required>
</div>
</div>
<input type="hidden" name="confirm" value="true">`,
  })}${form({
    key: "download",
    capability: "download",
    title: "下载到 NAS",
    action: "/files/download",
    submit: "加入下载队列",
    inner: `<div class="fld">
<label for="op-download-paths">路径</label>
<input class="inp mono" id="op-download-paths" name="paths" value="${v("download", "paths")}" placeholder="/a.mkv" autocomplete="off" spellcheck="false" required>
<span class="help">只接受文件路径（目录请先进入后再选文件）；多个路径用英文逗号分隔。</span>
</div>
<input type="hidden" name="confirm" value="true">`,
  })}${form({
    key: "remove",
    capability: "remove",
    title: "删除",
    action: "/files/remove",
    submit: "删除",
    danger: true,
    inner: `<div class="fld">
<label for="op-remove-paths">路径</label>
<input class="inp mono" id="op-remove-paths" name="paths" value="${v("remove", "paths")}" placeholder="/a.mkv,/b.mkv" autocomplete="off" spellcheck="false" required>
<span class="help">多个路径用英文逗号分隔。</span>
</div>
<input type="hidden" name="confirm" value="true">`,
  })}${form({
    key: "share",
    capability: "share",
    title: "创建分享",
    action: "/files/share",
    submit: "创建分享",
    inner: `<div class="fld">
<label for="op-share-paths">路径</label>
<input class="inp mono" id="op-share-paths" name="paths" value="${v("share", "paths")}" placeholder="/a.mkv,/b.mkv" autocomplete="off" spellcheck="false" required>
</div>
<div class="grid2">
<div class="fld">
<label for="op-share-period">有效期（天）</label>
<input class="inp" id="op-share-period" name="period_days" type="number" min="1" max="365" value="${escapeHtml(values.share?.period_days ?? "7")}" required>
</div>
<div class="fld">
<label for="op-share-password">提取码</label>
<input class="inp mono" id="op-share-password" name="password" maxlength="16" autocomplete="off" spellcheck="false">
</div>
</div>
<span class="help">提取码不会写入审计，也不会在提交失败后回显。</span>
<label class="chk"><input type="checkbox" name="knowledge" value="true"${values.share?.knowledge ? " checked" : ""}><span>以知识库分享<br><span class="help">公开、永久，允许对方订阅并实时同步。</span></span></label>
<label class="chk"><input type="checkbox" name="auto_transfer" value="true"${values.share?.auto_transfer ? " checked" : ""}><span>允许对方订阅并自动转存</span></label>
<span class="help">勾选知识库分享时忽略上面的有效期与提取码（百度侧固定为公开永久）。</span>
<input type="hidden" name="confirm" value="true">`,
  })}${form({
    key: "upload",
    capability: "upload",
    title: "上传",
    action: "/files/upload",
    submit: "上传",
    inner: `<div class="fld">
<label for="op-upload-target">目标目录</label>
<input class="inp mono" id="op-upload-target" name="target_dir" value="${escapeHtml(values.upload?.target_dir ?? path ?? "/")}" autocomplete="off" spellcheck="false" required>
</div>
<label class="drop-zone" id="op-upload-drop">
<input id="op-upload-file" name="file" type="file" required>
<span>选择文件，或把文件拖到这里</span>
</label>
<input type="hidden" name="confirm" value="true">`,
  })}`;
}

// One row, one menu: the same entries the file browser offers, because a search
// hit is a file you own, not a suggestion.
export function fileRowMenu(entry, {
  provider = "", accountId = "", dir = "/", csrf = "", caps = {}, reasons = {}, hrefFor = null, openParent = false,
}) {
  const path = String(entry.path ?? "");
  const isDir = Boolean(entry.is_dir ?? entry.isDir);
  const name = String(entry.name ?? path.split("/").pop() ?? "");
  const items = [];
  if (isDir && path && hrefFor) items.push(menuLink(hrefFor(path), "打开文件夹", "folder"));
  if (!isDir && openParent && hrefFor) items.push(menuLink(hrefFor(dir), "打开所在目录", "folder"));
  const scoped = `<input type="hidden" name="provider" value="${escapeHtml(provider)}">
<input type="hidden" name="account" value="${escapeHtml(String(accountId ?? ""))}">
<input type="hidden" name="paths" value="${escapeHtml(path)}">
<input type="hidden" name="confirm" value="true">`;
  if (!isDir && path) {
    items.push(menuForm({
      action: "/files/download",
      csrf,
      fields: `<input type="hidden" name="path" value="${escapeHtml(dir)}">${scoped}`,
      label: "加入下载队列",
      glyph: "download",
      disabled: !caps.download,
      title: reasons.download ?? "",
    }));
  }
  if (!isDir && path && caps.rename) {
    items.push(`<button class="mi" type="button" data-open-dialog="op-rename" data-fill-from="${escapeHtml(path)}">${icon("edit")}<span class="grow">重命名 / 移动</span></button>`);
  }
  if (path && caps.remove) {
    items.push(menuForm({
      action: "/files/remove",
      csrf,
      fields: `<input type="hidden" name="path" value="${escapeHtml(dir)}">${scoped}`,
      label: "删除（移入回收站）",
      glyph: "trash",
      danger: true,
      confirm: "true",
      plain: true,
      confirmTitle: `删除「${name}」？`,
      confirmBody: "会移入网盘回收站，可以在回收站恢复。",
      disabled: !caps.remove,
      title: reasons.remove ?? "",
    }));
  }
  items.push(`<button class="mi" type="button" data-copy-text="${escapeHtml(path)}">${icon("copy")}<span class="grow">复制路径</span></button>`);
  return menuTemplate(`menu-file-${path}`, items.join(""));
}
