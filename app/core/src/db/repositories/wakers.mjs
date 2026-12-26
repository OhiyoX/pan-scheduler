import { HubError } from "../../util/errors.mjs";
import { nowMs } from "../../util/time.mjs";
import { checkedSubscriptions, checkedTagGroups, nullableText, parseJson } from "./wake-scope.mjs";

// 批次唤醒的配置与投递记录（设计 §4）。token 只以 AES-GCM 密文入库，
// 本模块从不解密：行视图里没有 token_enc，只有 hasToken。
const KINDS = new Set(["intercom", "hermes", "generic"]);
const DELIVERY_STATUS = new Set(["sent", "failed"]);

function invalid(message) {
  return new HubError("VALIDATION_ERROR", message, 422);
}

function conflict(name) {
  return new HubError("CONFLICT", `唤醒条目名称已存在: ${name}`, 409);
}

function checkedKind(kind) {
  const value = String(kind ?? "");
  if (!KINDS.has(value)) throw invalid("kind 必须是 intercom / hermes / generic。");
  return value;
}

function checkedName(name) {
  const value = String(name ?? "").trim();
  if (!value) throw invalid("唤醒条目名称不能为空。");
  return value;
}

function checkedUrl(url) {
  const value = String(url ?? "").trim();
  if (!/^https?:\/\//i.test(value)) throw invalid("url 必须是 http(s) 地址。");
  return value;
}

// null = 继承任务的这一项；显式 true/false 才是自己的选择。
function optionalBool(value) {
  if (value === null || value === undefined) return null;
  return value ? 1 : 0;
}

function optionalMinItems(value) {
  if (value === null || value === undefined || value === "") return null;
  return Math.max(1, Number(value) || 1);
}

// null = 不挂在任何任务下（旧行为：用自己的配置）。
function nullableTaskId(value) {
  if (value === null || value === undefined || value === "") return null;
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id < 1) throw invalid("taskId 必须是正整数，或者 null 表示不挂任务。");
  return id;
}

function checkedTaskId(db, value) {
  const id = nullableTaskId(value);
  if (id !== null && !db.prepare("SELECT 1 AS ok FROM wake_tasks WHERE id=?").get(id)) {
    throw invalid(`taskId ${id} 不存在。`);
  }
  return id;
}

function checkedHeaders(headers) {
  if (headers === null || headers === undefined) return null;
  if (typeof headers !== "object" || Array.isArray(headers)) throw invalid("headers 必须是对象。");
  return JSON.stringify(headers);
}


// 对外的行视图：token_enc 永远不出现，只回 hasToken。
function row(value, { withToken = false } = {}) {
  if (!value) return null;
  const view = {
    id: Number(value.id),
    name: value.name,
    description: value.description ?? null,
    skill: value.skill ?? null,
    template: value.template ?? null,
    kind: value.kind,
    url: value.url,
    target: value.target ?? null,
    headers: parseJson(value.headers_json),
    // null 是「继承任务」，不能压成 false —— 那会把继承变成「不唤醒」。
    onSaved: value.on_saved === null ? null : Boolean(value.on_saved),
    onDownloaded: value.on_downloaded === null ? null : Boolean(value.on_downloaded),
    taskId: value.task_id === null || value.task_id === undefined ? null : Number(value.task_id),
    subscriptionIds: parseJson(value.subscription_ids),
    tagGroups: parseJson(value.tag_groups_json),
    minItems: value.min_items === null ? null : Number(value.min_items),
    enabled: Boolean(value.enabled),
    hasToken: Boolean(value.token_enc),
    createdAt: Number(value.created_at),
    updatedAt: Number(value.updated_at),
  };
  // 只有唤醒发送方要密文，它自己解；MCP 与页面从不带这个开关。
  if (withToken) view.tokenEnc = value.token_enc ?? null;
  return view;
}

export function create(db, input = {}) {
  const now = nowMs();
  try {
    const created = db.prepare(`INSERT INTO wakers(
      name,description,skill,template,kind,url,token_enc,target,headers_json,
      on_saved,on_downloaded,task_id,subscription_ids,tag_groups_json,min_items,enabled,created_at,updated_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      checkedName(input.name),
      nullableText(input.description),
      nullableText(input.skill),
      nullableText(input.template),
      checkedKind(input.kind),
      checkedUrl(input.url),
      nullableText(input.tokenEnc),
      nullableText(input.target),
      checkedHeaders(input.headers),
      optionalBool(input.onSaved),
      optionalBool(input.onDownloaded),
      checkedTaskId(db, input.taskId),
      checkedSubscriptions(input.subscriptionIds),
      checkedTagGroups(input.tagGroups),
      optionalMinItems(input.minItems),
      input.enabled === false ? 0 : 1,
      now,
      now,
    );
    return Number(created.lastInsertRowid);
  } catch (error) {
    if (/UNIQUE/i.test(String(error?.message))) throw conflict(checkedName(input.name));
    throw error;
  }
}

export function list(db, options = {}) {
  return db.prepare("SELECT * FROM wakers ORDER BY id").all().map((value) => row(value, options));
}

export function get(db, id, options = {}) {
  return row(db.prepare("SELECT * FROM wakers WHERE id=?").get(Number(id)), options);
}

// An edit replaces whatever fields it names; tokenEnc is written by the caller
// (which owns the key), so a rename or a re-target never touches the secret.
export function update(db, id, fields = {}) {
  const allowed = {
    name: (value) => checkedName(value),
    description: nullableText,
    skill: nullableText,
    template: (value) => nullableText(value),
    kind: checkedKind,
    url: checkedUrl,
    tokenEnc: nullableText,
    target: nullableText,
    headers: checkedHeaders,
    onSaved: optionalBool,
    onDownloaded: optionalBool,
    taskId: (value) => checkedTaskId(db, value),
    subscriptionIds: checkedSubscriptions,
    tagGroups: checkedTagGroups,
    minItems: optionalMinItems,
    enabled: (value) => (value ? 1 : 0),
  };
  const columns = {
    name: "name",
    description: "description",
    skill: "skill",
    template: "template",
    kind: "kind",
    url: "url",
    tokenEnc: "token_enc",
    target: "target",
    headers: "headers_json",
    onSaved: "on_saved",
    onDownloaded: "on_downloaded",
    taskId: "task_id",
    subscriptionIds: "subscription_ids",
    tagGroups: "tag_groups_json",
    minItems: "min_items",
    enabled: "enabled",
  };
  const keys = Object.keys(fields).filter((key) => allowed[key] && fields[key] !== undefined);
  if (!keys.length) return get(db, id);
  try {
    db.prepare(`UPDATE wakers SET ${keys.map((key) => `${columns[key]}=?`).join(",")}, updated_at=? WHERE id=?`)
      .run(...keys.map((key) => allowed[key](fields[key])), nowMs(), Number(id));
  } catch (error) {
    if (/UNIQUE/i.test(String(error?.message))) throw conflict(checkedName(fields.name));
    throw error;
  }
  return get(db, id);
}

export function remove(db, id) {
  const result = db.prepare("DELETE FROM wakers WHERE id=?").run(Number(id));
  return Number(result.changes) > 0;
}

// 每次投递都落库：失败的唤醒必须留痕（设计反目标）。
export function recordDelivery(db, {
  wakerId, batchId, status, httpStatus = null, durationMs = null,
  response = null, error = null, payload = null,
}) {
  if (!DELIVERY_STATUS.has(String(status))) throw invalid(`投递状态必须是 sent 或 failed: ${status}`);
  const created = db.prepare(`INSERT INTO wake_deliveries(
    waker_id,batch_id,status,http_status,duration_ms,response,error,payload,created_at
  ) VALUES(?,?,?,?,?,?,?,?,?)`).run(
    Number(wakerId), String(batchId), String(status),
    httpStatus === null ? null : Number(httpStatus),
    durationMs === null ? null : Number(durationMs),
    response ? String(response).slice(0, 512) : null,
    error ? String(error).slice(0, 1000) : null,
    payload ? String(payload).slice(0, 2000) : null,
    nowMs(),
  );
  return Number(created.lastInsertRowid);
}

export function listDeliveries(db, { wakerId = null, batchId = null, limit = 50 } = {}) {
  const where = [];
  const params = [];
  if (wakerId !== null && wakerId !== undefined) { where.push("waker_id=?"); params.push(Number(wakerId)); }
  if (batchId) { where.push("batch_id=?"); params.push(String(batchId)); }
  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  return db.prepare(`SELECT * FROM wake_deliveries ${clause} ORDER BY id DESC LIMIT ?`)
    .all(...params, Math.min(200, Math.max(1, Number(limit) || 50)));
}
