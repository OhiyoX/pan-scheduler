// 事件任务：一组唤醒目标共享的「看什么、怎么说」。
//
// 作用域与模板写在任务上，waker 默认继承；waker 自己填了非空值就覆盖自己那一份。
// 这里只负责存取与校验；「谁覆盖了谁」在 pipeline/batch-wake.mjs 的 resolveWaker 里。
import { HubError } from "../../util/errors.mjs";
import { nowMs } from "../../util/time.mjs";
import { checkedSubscriptions, checkedTagGroups, nullableText, parseJson } from "./wake-scope.mjs";

function invalid(message) {
  return new HubError("VALIDATION_ERROR", message, 422);
}

function checkedName(name) {
  const value = String(name ?? "").trim();
  if (!value) throw invalid("事件任务名称不能为空。");
  return value;
}

function checkedMinItems(value) {
  if (value === null || value === undefined || value === "") return 1;
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1 || number > 1000) {
    throw invalid("minItems 必须是 1 到 1000 之间的整数。");
  }
  return number;
}

function row(value) {
  if (!value) return null;
  return {
    id: Number(value.id),
    name: value.name,
    description: value.description ?? null,
    skill: value.skill ?? null,
    template: value.template ?? null,
    onSaved: Boolean(value.on_saved),
    onDownloaded: Boolean(value.on_downloaded),
    minItems: Math.max(1, Number(value.min_items) || 1),
    subscriptionIds: parseJson(value.subscription_ids),
    tagGroups: parseJson(value.tag_groups_json),
    enabled: Boolean(value.enabled),
    createdAt: Number(value.created_at),
    updatedAt: Number(value.updated_at),
  };
}

export function create(db, input = {}) {
  const now = nowMs();
  try {
    const created = db.prepare(`INSERT INTO wake_tasks(
      name,description,skill,template,on_saved,on_downloaded,min_items,
      subscription_ids,tag_groups_json,enabled,created_at,updated_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      checkedName(input.name),
      nullableText(input.description),
      nullableText(input.skill),
      nullableText(input.template),
      input.onSaved === false ? 0 : 1,
      input.onDownloaded === false ? 0 : 1,
      checkedMinItems(input.minItems),
      checkedSubscriptions(input.subscriptionIds),
      checkedTagGroups(input.tagGroups),
      input.enabled === false ? 0 : 1,
      now,
      now,
    );
    return Number(created.lastInsertRowid);
  } catch (error) {
    if (/UNIQUE/i.test(String(error?.message))) {
      throw new HubError("CONFLICT", `事件任务名称已存在: ${input.name}`, 409);
    }
    throw error;
  }
}

export function list(db) {
  return db.prepare("SELECT * FROM wake_tasks ORDER BY id").all().map(row);
}

export function get(db, id) {
  return row(db.prepare("SELECT * FROM wake_tasks WHERE id=?").get(Number(id)));
}

// 只改给定的字段；name 一旦重复就是 409，不当成静默合并。
export function update(db, id, fields = {}) {
  const allowed = {
    name: checkedName,
    description: nullableText,
    skill: nullableText,
    template: nullableText,
    onSaved: (value) => (value ? 1 : 0),
    onDownloaded: (value) => (value ? 1 : 0),
    minItems: checkedMinItems,
    subscriptionIds: checkedSubscriptions,
    tagGroups: checkedTagGroups,
    enabled: (value) => (value ? 1 : 0),
  };
  const columns = {
    name: "name",
    description: "description",
    skill: "skill",
    template: "template",
    onSaved: "on_saved",
    onDownloaded: "on_downloaded",
    minItems: "min_items",
    subscriptionIds: "subscription_ids",
    tagGroups: "tag_groups_json",
    enabled: "enabled",
  };
  const keys = Object.keys(fields).filter((key) => allowed[key] && fields[key] !== undefined);
  if (!keys.length) return get(db, id);
  try {
    db.prepare(`UPDATE wake_tasks SET ${keys.map((key) => `${columns[key]}=?`).join(",")}, updated_at=? WHERE id=?`)
      .run(...keys.map((key) => allowed[key](fields[key])), nowMs(), Number(id));
  } catch (error) {
    if (/UNIQUE/i.test(String(error?.message))) {
      throw new HubError("CONFLICT", `事件任务名称已存在: ${fields.name}`, 409);
    }
    throw error;
  }
  return get(db, id);
}

// 删任务不删它的 waker：它们退回「不挂任务」，继续按自己的配置工作
// （外键是 ON DELETE SET NULL）。删掉投递目标才是丢数据。
export function remove(db, id) {
  const result = db.prepare("DELETE FROM wake_tasks WHERE id=?").run(Number(id));
  return Number(result.changes) > 0;
}
