import { TEMPLATE_MAX_LENGTH } from "../../pipeline/batch-wake.mjs";
import { createTools } from "../../mcp/tools.mjs";
import { HubError, NotFound } from "../../util/errors.mjs";
import { layout } from "../views/layout.mjs";
import { page, pageBar, st, formatShortTime, drawerTemplate, drawerHead, drawerKv, escapeHtml as esc } from "../views/ui.mjs";
import { csrfForm, formValue, pathId, redirect, sendHtml } from "./common.mjs";

const kinds = { intercom: "Intercom", hermes: "Hermes", generic: "HTTP" };

function field(label, name, value = "", attributes = "") {
  return `<label class="fld"><span>${label}</span><input class="inp" name="${name}" value="${esc(value)}" ${attributes}></label>`;
}

// 三态：留空继承任务，1 唤醒，0 不唤醒。用 select 而不是 checkbox，
// 因为「继承」和「关」在 checkbox 里长得一模一样。
function tri(label, name, value) {
  const options = [["", "继承任务"], ["1", "唤醒"], ["0", "不唤醒"]]
    .map(([optionValue, text]) => `<option value="${optionValue}"${String(value ?? "") === optionValue ? " selected" : ""}>${text}</option>`)
    .join("");
  return `<label class="fld"><span>${label}</span><select class="sel" name="${name}">${options}</select></label>`;
}

function check(label, name, selected) {
  return `<label class="chk"><input type="checkbox" name="${name}"${selected ? " checked" : ""}><span>${label}</span></label>`;
}

function taskOptions(tasks, selected) {
  const none = `<option value=""${selected ? "" : " selected"}>不挂任务（用自己的配置）</option>`;
  return none + tasks.map((task) => `<option value="${task.id}"${Number(selected) === task.id ? " selected" : ""}>${esc(task.name)}</option>`).join("");
}

function taskForm(csrf, task) {
  return `<form class="stack wake-form" method="post" action="/wake/tasks${task ? `/${task.id}` : ""}">
<input type="hidden" name="csrf" value="${esc(csrf)}">
${field("名称", "name", task?.name, 'required maxlength="100"')}
${field("说明（可选）", "description", task?.description ?? "", 'maxlength="500"')}
<fieldset class="wake-fields"><legend>默认范围（个体可覆盖）</legend>
${field("订阅 ID（逗号分隔，留空为全部）", "subscriptions", task?.subscriptionIds?.join(", ") ?? "")}
<label class="fld"><span>标签组（每行一组，组内逗号分隔）</span><textarea class="inp" name="tagGroups" rows="2" placeholder="杂志&#10;视频, 4K">${esc((task?.tagGroups ?? []).map(group => group.join(", ")).join("\n"))}</textarea></label>
${check("转存完成后唤醒", "onSaved", task?.onSaved ?? true)}
${check("下载完成后唤醒", "onDownloaded", task?.onDownloaded ?? true)}
${field("最少条目", "minItems", task?.minItems ?? 1, 'type="number" min="1" max="1000" required')}
${check("启用", "enabled", task?.enabled ?? true)}
</fieldset>
<details class="wake-advanced"${task ? "" : " open"}><summary>默认消息</summary><div class="stack">
${field("技能（可选）", "skill", task?.skill ?? "", 'maxlength="200"')}
<label class="fld"><span>消息模板（可选）</span><textarea class="inp" name="template" maxlength="${TEMPLATE_MAX_LENGTH}" rows="3">${esc(task?.template ?? "")}</textarea></label>
</div></details>
<div class="wake-save"><button class="btn primary" type="submit">${task ? "保存" : "新建"}</button></div>
</form>`;
}

function wakeForm(csrf, row, tasks = []) {
  return `<form class="stack wake-form" method="post" action="/wake${row ? `/${row.id}` : ""}">
<input type="hidden" name="csrf" value="${esc(csrf)}">
${field("名称", "name", row?.name, 'required maxlength="100"')}
<label class="fld"><span>目标类型</span><select class="sel" name="kind">${Object.entries(kinds).map(([id, label]) => `<option value="${id}"${row?.kind === id ? " selected" : ""}>${label}</option>`).join("")}</select></label>
${field("目标地址", "url", "", row ? 'type="url" placeholder="留空保留当前地址"' : 'type="url" required')}
${field("目标会话", "target", row?.target ?? "", 'maxlength="300"')}
<fieldset class="wake-fields"><legend>触发条件</legend>
<label class="fld"><span>事件任务</span><select class="sel" name="taskId">${taskOptions(tasks, row?.taskId)}</select><span class="help">挂到任务下就继承它的范围、技能与模板；下面填了就用自己的。</span></label>
${field("订阅 ID（逗号分隔，留空继承任务）", "subscriptions", row?.subscriptionIds?.join(", ") ?? "")}
<label class="fld"><span>标签组（每行一组，组内逗号分隔）</span><textarea class="inp" name="tagGroups" rows="2" placeholder="杂志&#10;视频, 4K">${esc((row?.tagGroups ?? []).map(group => group.join(", ")).join("\n"))}</textarea><span class="help">组间 OR、组内 AND，与上面的订阅 ID 取并集。例如两行「杂志」和「视频, 4K」＝带杂志标签，或同时带视频和 4K。</span></label>
${tri("转存完成后", "onSaved", row?.onSaved)}
${tri("下载完成后", "onDownloaded", row?.onDownloaded)}
${field("最少条目（留空继承任务）", "minItems", row?.minItems ?? "", 'type="number" min="1" max="1000" placeholder="继承任务"')}
</fieldset>
<details class="wake-advanced"><summary>消息与访问凭据</summary><div class="stack">
${field("技能（可选）", "skill", row?.skill ?? "", 'maxlength="200"')}
<label class="fld"><span>消息模板（可选）</span><textarea class="inp" name="template" maxlength="${TEMPLATE_MAX_LENGTH}" rows="3">${esc(row?.template ?? "")}</textarea></label>
${field("访问凭据", "token", "", 'type="password" autocomplete="new-password" placeholder="留空保留当前凭据"')}
${row?.hasToken ? check("清除已保存的凭据", "clearToken", false) : ""}
</div></details>
${check("启用", "enabled", row?.enabled ?? false)}
<div class="wake-save"><button class="btn primary" type="submit">${row ? "保存" : "新建"}</button></div>
</form>`;
}

// 一个目标的摘要：触发条件、范围、门槛。继承来的值要标出来，
// 否则「至少 1 条」看不出是任务的还是它自己的。
function wakerScopeText(row) {
  const parts = [];
  if (row.subscriptionIds) parts.push(`${row.subscriptionIds.length} 个订阅`);
  if (row.tagGroups?.length) parts.push(row.tagGroups.map(group => group.join("+")).join(" 或 "));
  return parts.length ? `限定 ${parts.join(" / ")}` : "全部订阅";
}

// 任务自己写的是绝对值，不带「继承」两个字 —— 它上面没有别的东西可继承。
function taskTriggers(task) {
  const bits = [task.onSaved ? "转存" : "不转存", task.onDownloaded ? "下载" : "不下载"];
  return `${bits.join(" + ")} · 至少 ${task.minItems} 条`;
}

// 目标显示的是「实际生效什么」，并标出哪几项是跟任务走的 ——
// 否则改了任务却看不到谁受影响。
function wakerTriggers(row, task) {
  const bit = (own, label) => {
    if (own === null || own === undefined) return task ? `${label}（继承）` : label;
    return own ? label : `不${label}`;
  };
  const triggers = [bit(row.onSaved, "转存"), bit(row.onDownloaded, "下载")].join(" + ");
  const min = row.minItems ?? task?.minItems ?? 1;
  const inherited = task && (row.minItems === null || row.minItems === undefined);
  return `${triggers} · 至少 ${min} 条${inherited ? "（继承）" : ""}`;
}

function render(ctx, tools, error = "") {
  const entries = tools.listWakers();
  const tasks = tools.listWakeTasks();
  const taskById = new Map(tasks.map(task => [task.id, task]));
  const wakerCard = (row) => {
    const task = row.taskId ? taskById.get(row.taskId) ?? null : null;
    const taskName = row.taskId ? task?.name ?? `已删除任务 #${row.taskId}` : "未挂任务";
    return `<details class="card wake-card wake-sub"><summary><span class="wake-summary"><span class="wake-title"><b>${esc(row.name)}</b><span class="muted">${kinds[row.kind]} · ${esc(taskName)}</span></span><span class="wake-description">${esc(wakerTriggers(row, task))} · ${esc(wakerScopeText(row))}</span></span>${st(row.enabled ? "已启用" : "已停用", row.enabled ? "ok" : "")}</summary>${wakeForm(ctx.csrf, row, tasks)}</details>`;
  };
  const taskCards = tasks.map(task => {
    const children = entries.filter(entry => entry.taskId === task.id);
    const scopeBits = [];
    if (task.subscriptionIds) scopeBits.push(`${task.subscriptionIds.length} 个订阅`);
    if (task.tagGroups?.length) scopeBits.push(task.tagGroups.map(group => group.join("+")).join(" 或 "));
    const summary = [
      scopeBits.length ? `限定 ${scopeBits.join(" / ")}` : "全部订阅",
      taskTriggers(task),
    ].join(" · ");
    const childHtml = children.length
      ? children.map(wakerCard).join("")
      : '<p class="help">还没有目标挂在这个任务下。新建目标时选它即可。</p>';
    return `<div class="wake-task-group"><details class="card wake-card wake-task"><summary><span class="wake-summary"><span class="wake-title"><b>${esc(task.name)}</b><span class="muted">事件任务 · ${children.length} 个目标</span></span><span class="wake-description">${esc(summary)}${task.skill ? ` · ${esc(task.skill)}` : ""}</span></span>${st(task.enabled ? "已启用" : "已停用", task.enabled ? "ok" : "")}</summary>${taskForm(ctx.csrf, task)}</details><div class="wake-children"><h3>目标</h3>${childHtml}</div></div>`;
  }).join("");
  const loose = entries.filter(entry => !entry.taskId);
  const { rows } = tools.listWakeDeliveries({ limit: 30 });
  const names = new Map(entries.map(row => [row.id, row.name]));
  const looseCards = loose.map(wakerCard).join("");
  const deliveries = rows.map(row => `<tr>
<td class="cellt num" title="${esc(formatShortTime(row.created_at))}">${esc(formatShortTime(row.created_at))}</td>
<td><span class="wake-target" title="${esc(names.get(row.waker_id) ?? `已删除目标 #${row.waker_id}`)}">${esc(names.get(row.waker_id) ?? `已删除目标 #${row.waker_id}`)}</span></td>
<td>${st(row.status === "sent" ? "已送达" : "失败", row.status === "sent" ? "ok" : "danger")}</td>
<td class="num">${row.http_status ?? "—"}</td>
<td><button class="btn ghost sm" type="button" data-drawer-open="wake-delivery-${row.id}" aria-label="查看投递详情">详情</button></td>
</tr>`).join("");
  const deliveryCards = rows.map(row => `<div class="mc"><div class="b"><b>${esc(names.get(row.waker_id) ?? `已删除目标 #${row.waker_id}`)}</b><div class="meta">${st(row.status === "sent" ? "已送达" : "失败", row.status === "sent" ? "ok" : "danger")}<span>HTTP ${row.http_status ?? "—"}</span></div><div class="sub2">${esc(formatShortTime(row.created_at))}</div></div><button class="btn ghost" type="button" data-drawer-open="wake-delivery-${row.id}" aria-label="查看投递详情">详情</button></div>`).join("");
  const deliveryDrawers = rows.map(row => drawerTemplate(`wake-delivery-${row.id}`,
    drawerHead({ title: "投递详情", statusHtml: st(row.status === "sent" ? "已送达" : "失败", row.status === "sent" ? "ok" : "danger") }) +
    `<div class="dbody scroll"><div class="dsec">${drawerKv([
      ["目标", esc(names.get(row.waker_id) ?? `已删除目标 #${row.waker_id}`)],
      ["时间", esc(formatShortTime(row.created_at))],
      ["批次", `<span class="mono">${esc(row.batch_id)}</span>`],
      ["HTTP", esc(String(row.http_status ?? "—"))],
      ["耗时", row.duration_ms === null ? "—" : `${row.duration_ms} ms`],
      ...(row.error ? [["错误", esc(row.error)]] : []),
    ])}</div></div>`)).join("");
  const body = `<div class="wake-page"><p class="lede">事件任务说明「看哪些订阅、什么时候叫、消息怎么写」；目标说明「叫谁」。目标留空的项目继承它所属的任务。</p>
${error ? `<p class="field-error" role="alert">${esc(error)}</p>` : ""}
<section aria-label="事件任务"><div class="cards">${taskCards || '<p class="help">还没有事件任务。任务用来给一组目标共享范围与消息模板。</p>'}
<details class="card wake-card wake-new"><summary>新建事件任务</summary>${taskForm(ctx.csrf)}</details></div></section>
<section aria-label="未挂任务的目标"><h2>未挂任务的目标 <span class="muted">${loose.length} 个</span></h2><div class="cards">${looseCards || '<p class="help">所有目标都挂在任务下。</p>'}
<details class="card wake-card wake-new"><summary>新建唤醒目标</summary>${wakeForm(ctx.csrf, null, tasks)}</details></div></section>
<section class="wake-history" aria-labelledby="wake-history-title"><h2 id="wake-history-title">最近投递 <span class="muted">最近 30 条</span></h2>
${rows.length ? `<div class="tw hide-m"><table class="tbl wake-deliveries"><thead><tr><th class="c170">时间</th><th>目标</th><th class="c100">状态</th><th class="c80">HTTP</th><th class="c80">明细</th></tr></thead><tbody>${deliveries}</tbody></table></div><div class="mcards">${deliveryCards}</div>` : '<p class="help">还没有投递记录。</p>'}</section></div>${deliveryDrawers}`;
  sendHtml(ctx.res, error ? 422 : 200, layout({ title: "批次唤醒", current: "/wake", csrf: ctx.csrf, db: ctx.db, body: page({ bar: pageBar({ title: "批次唤醒" }), body }) }));
}

function taskFields(form) {
  const name = formValue(form, "name");
  if (!name || name.length > 100) {
    throw new HubError("VALIDATION_ERROR", "请填写事件任务名称（最多 100 字）。", 422);
  }
  const minItems = Number(formValue(form, "minItems") || 1);
  if (!Number.isInteger(minItems) || minItems < 1 || minItems > 1000) {
    throw new HubError("VALIDATION_ERROR", "最少条目必须是 1 到 1000 之间的整数。", 422);
  }
  const subscriptionIds = formValue(form, "subscriptions").split(",").map(value => value.trim()).filter(Boolean).map(Number);
  if (subscriptionIds.some(id => !Number.isSafeInteger(id) || id < 1)) {
    throw new HubError("VALIDATION_ERROR", "订阅 ID 必须都是正整数。", 422);
  }
  const tagGroups = formValue(form, "tagGroups").split("\n")
    .map(line => line.split(/[,，;；\s]+/).map(tag => tag.trim()).filter(Boolean))
    .filter(group => group.length);
  return {
    name,
    description: formValue(form, "description"),
    skill: formValue(form, "skill"),
    template: formValue(form, "template"),
    subscriptionIds: subscriptionIds.length ? subscriptionIds : null,
    tagGroups: tagGroups.length ? tagGroups : null,
    onSaved: form.has("onSaved"),
    onDownloaded: form.has("onDownloaded"),
    minItems,
    enabled: form.has("enabled"),
  };
}

function wakeFields(form, editing) {
  const kind = formValue(form, "kind");
  const name = formValue(form, "name");
  const url = formValue(form, "url");
  // 空 = 继承任务；非空才校验。
  const rawMinItems = formValue(form, "minItems").trim();
  const minItems = rawMinItems === "" ? null : Number(rawMinItems);
  const triValue = (name) => {
    const raw = formValue(form, name);
    return raw === "" ? null : raw === "1";
  };
  const subscriptionIds = formValue(form, "subscriptions").split(",").map(value => value.trim()).filter(Boolean).map(Number);
  // 每行一组；组内逗号（或中文逗号/空格）分隔。空行忽略。
  const tagGroups = formValue(form, "tagGroups").split("\n")
    .map(line => line.split(/[,，;；\s]+/).map(tag => tag.trim()).filter(Boolean))
    .filter(group => group.length);
  if (!Object.hasOwn(kinds, kind) || !name || name.length > 100 || (!editing && !url) ||
      (minItems !== null && (!Number.isInteger(minItems) || minItems < 1 || minItems > 1000)) ||
      subscriptionIds.some(id => !Number.isSafeInteger(id) || id < 1)) {
    throw new HubError("VALIDATION_ERROR", "请检查名称、目标类型、地址、条目数和订阅 ID。", 422);
  }
  if (url) {
    const parsed = URL.parse(url);
    if (!parsed || !["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) {
      throw new HubError("VALIDATION_ERROR", "请输入 HTTP(S) 地址，访问凭据请填写在单独的字段中。", 422);
    }
  }
  const token = String(form.get("token") ?? "");
  return {
    name, kind, ...(url ? { url } : {}),
    target: formValue(form, "target"), skill: formValue(form, "skill"), template: formValue(form, "template"),
    ...(form.has("clearToken") ? { token: null } : token ? { token } : {}),
    // 空 = 不挂任务。表单留空的订阅/标签同样表示「继承任务」，所以写 null。
    taskId: Number(formValue(form, "taskId")) || null,
    subscriptionIds: subscriptionIds.length ? subscriptionIds : null,
    tagGroups: tagGroups.length ? tagGroups : null,
    minItems, onSaved: triValue("onSaved"), onDownloaded: triValue("onDownloaded"), enabled: form.has("enabled"),
  };
}

export function createWakeRoutes() {
  const toolsFor = ctx => createTools({ db: ctx.db, config: ctx.config, actor: "admin:web" });
  return [
    { method: "GET", match: path => path === "/wake", handler: ctx => render(ctx, toolsFor(ctx)) },
    { method: "POST", match: path => /^\/wake\/tasks(?:\/[1-9]\d*)?$/.test(path), handler: async ctx => {
      const form = await csrfForm(ctx);
      if (!form) return;
      // /wake/tasks/5 → 第三段才是 id（pathId 默认读第二段）。
      const id = pathId(ctx.url.pathname, 3);
      const tools = toolsFor(ctx);
      try {
        const fields = taskFields(form);
        if (id) tools.updateWakeTask({ id, ...fields });
        else tools.addWakeTask(fields);
      } catch (error) {
        if (error instanceof NotFound || !(error instanceof HubError)) throw error;
        return render(ctx, tools, error.message);
      }
      redirect(ctx.res, "/wake", 303);
    } },
    { method: "POST", match: path => /^\/wake(?:\/[1-9]\d*)?$/.test(path), handler: async ctx => {
      const form = await csrfForm(ctx);
      if (!form) return;
      const id = pathId(ctx.url.pathname);
      const tools = toolsFor(ctx);
      try {
        const fields = wakeFields(form, Boolean(id));
        if (id) tools.updateWaker({ id, ...fields });
        else tools.addWaker(fields);
      } catch (error) {
        if (error instanceof NotFound || !(error instanceof HubError)) throw error;
        return render(ctx, tools, error.message);
      }
      redirect(ctx.res, "/wake", 303);
    } },
  ];
}
