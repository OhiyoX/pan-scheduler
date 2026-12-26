import { escapeHtml } from "./escape.mjs";
import { feedbackBanner } from "../feedback.mjs";
import {
  banner, drawerTemplate, emptyState, formatTime, icon, menuForm, menuTemplate, moreButton,
  page, pageBar, st, table, tag,
} from "./ui.mjs";

const STATUS = {
  active: ["有效", "ok"],
  revoked: ["已吊销", "danger"],
  expired: ["已过期", "off"],
};

function statusOf(row) {
  const [label, tone] = STATUS[row.status] ?? [row.status, "off"];
  return st(label, tone);
}

function subjectLabel(subject, usersById) {
  if (subject === "admin") return "管理员 admin";
  const match = /^user:(\d+)$/.exec(String(subject ?? ""));
  if (!match) return String(subject ?? "—");
  const user = usersById.get(Number(match[1]));
  return user ? `${user.username}（${user.display_name}）` : `已删除用户 #${match[1]}`;
}

function rowMenu(row, csrf, label) {
  const id = `menu-sess-${row.sid_hash.slice(0, 12)}`;
  return menuTemplate(id, [
    menuForm({
      action: `/sessions/${encodeURIComponent(row.sid_hash)}/revoke`,
      csrf,
      label: "吊销该会话…",
      glyph: "ban",
      danger: true,
      confirm: label,
      confirmTitle: `吊销「${label}」的这个会话？`,
      confirmBody: "这台设备会立即退回登录页；其他会话不受影响。",
      confirmHint: "主体名称",
    }),
    "<hr>",
    menuForm({
      action: "/sessions/revoke-subject",
      csrf,
      fields: `<input type="hidden" name="subject" value="${escapeHtml(row.subject)}">`,
      label: `吊销该主体的全部会话…`,
      glyph: "ban",
      danger: true,
      confirm: label,
      confirmTitle: `吊销「${label}」的全部会话？`,
      confirmBody: "该主体在所有设备上的会话都会立即失效。",
      confirmHint: "主体名称",
    }),
  ].join(""));
}

export function sessionsPage({
  sessions = [], users = [], csrf = "", currentHash = "", params = null, error = "",
}) {
  const usersById = new Map(users.map((user) => [Number(user.id), user]));
  const rows = sessions.map((row) => {
    const label = subjectLabel(row.subject, usersById);
    const menuId = `menu-sess-${row.sid_hash.slice(0, 12)}`;
    const current = row.sid_hash === currentHash;
    return `<tr class="click${row.status === "active" ? "" : " dim"}" data-open-drawer="sess-${row.sid_hash}" data-filter-row>
<td><div class="nm"><b>${escapeHtml(label)}</b><span class="sub2"><span class="mono">${escapeHtml(String(row.subject))}</span>${current ? ` ${tag("当前")}` : ""}</span></div></td>
<td>${statusOf(row)}</td>
<td class="cellt num">${escapeHtml(formatTime(row.created_at))}</td>
<td class="cellt num">${escapeHtml(formatTime(row.last_seen_at))}</td>
<td class="cellt num">${escapeHtml(formatTime(row.expires_at))}</td>
<td class="ell">${escapeHtml(row.user_agent || "未知设备")}</td>
<td class="act">${moreButton(menuId)}</td>
</tr>`;
  });

  const cards = sessions.map((row) => {
    const label = subjectLabel(row.subject, usersById);
    const menuId = `menu-sess-${row.sid_hash.slice(0, 12)}`;
    return `<div class="mc click${row.status === "active" ? "" : " dim"}" data-open-drawer="sess-${row.sid_hash}" data-filter-row>
<div class="b"><b>${escapeHtml(label)}</b><div class="meta">${statusOf(row)}${row.sid_hash === currentHash ? ` ${tag("当前")}` : ""}</div><div class="meta"><span>最近活动 ${escapeHtml(formatTime(row.last_seen_at))}</span></div><div class="meta"><span>过期 ${escapeHtml(formatTime(row.expires_at))}</span></div><div class="meta"><span>${escapeHtml(row.user_agent || "未知设备")}</span></div></div>
${moreButton(menuId)}</div>`;
  });

  const tableHtml = table({
    cols: [
      { label: "主体" }, { label: "状态", width: 90 }, { label: "创建", width: 150 },
      { label: "最近活动", width: 150 }, { label: "过期", width: 150 }, { label: "UA" },
      { label: "", width: 48, cls: "act" },
    ],
    rows,
    empty: emptyState({ message: "还没有会话记录", hint: "登录后会在这里出现；已吊销与过期的记录也会保留。", icon: "lock" }),
  });

  const drawers = sessions.map((row) => {
    const label = subjectLabel(row.subject, usersById);
    return drawerTemplate(`sess-${row.sid_hash}`, `<header class="bar"><h1 class="ell">${escapeHtml(label)}</h1>${statusOf(row)}<span class="grow"></span><button class="ibtn" type="button" data-act="dclose" aria-label="关闭">${icon("x")}</button></header><div class="dbody scroll">
<div class="kv">
<div class="k">主体</div><div class="mono">${escapeHtml(row.subject)}</div>
<div class="k">状态</div><div>${statusOf(row)}</div>
<div class="k">创建</div><div>${escapeHtml(formatTime(row.created_at))}</div>
<div class="k">最近活动</div><div>${escapeHtml(formatTime(row.last_seen_at))}</div>
<div class="k">过期</div><div>${escapeHtml(formatTime(row.expires_at))}</div>
<div class="k">UA</div><div>${escapeHtml(row.user_agent || "未知设备")}</div>
<div class="k">sid 哈希</div><div class="mono break">${escapeHtml(row.sid_hash)}</div>
<div class="k">吊销时间</div><div>${escapeHtml(formatTime(row.revoked_at))}</div>
</div>
${row.status === "active" ? `<div class="dsec">${menuForm({
      action: `/sessions/${encodeURIComponent(row.sid_hash)}/revoke`,
      csrf,
      label: "吊销该会话",
      glyph: "ban",
      danger: true,
      confirm: label,
      confirmTitle: `吊销「${label}」的这个会话？`,
      confirmBody: "这台设备会立即退回登录页。",
      confirmHint: "主体名称",
    })}</div>` : ""}
</div>`);
  });

  const revokeOthers = `<form method="post" action="/sessions/revoke-others" data-confirm="吊销其他会话" data-confirm-title="吊销除当前外的全部会话？" data-confirm-body="其他设备上的网页会话会立即失效。你正在使用的这一个保留。" data-confirm-ok="吊销其他会话">
<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
<button class="btn danger-o sm" type="submit">${icon("ban")}吊销其他会话</button>
</form>`;

  return page({
    bar: pageBar({ title: "会话", count: sessions.length, actions: revokeOthers }),
    body: `<p class="lede">全部网页登录会话，包括已吊销与已过期的记录。管理员会话 4 小时，普通用户 12 小时。</p>
${feedbackBanner(params)}${error ? banner("danger", error) : ""}
<p class="help">改密、停用、删号会让对应会话立即失效；强制下线也在这里操作。UA 由浏览器提供，最多显示 120 个字符。</p>
${tableHtml}
${cards.length ? `<div class="mcards">${cards.join("")}</div>` : ""}
${drawers.join("")}
${sessions.map((row) => rowMenu(row, csrf, subjectLabel(row.subject, usersById))).join("")}`,
  });
}
