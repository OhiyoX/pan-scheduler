// 批次唤醒。
//
// 一浪 = 调度器连续跑完到期订阅、静默 idleMs 无新 run。静默后聚合判一次：
// 每个启用的 waker 最多被叫醒一次，发的是事实，不是指令。发送在后台跑，
// 绝不阻塞 scheduler.tick；失败留 wake_deliveries 记录并 warn。
import { randomBytes } from "node:crypto";
import * as downloadsRepo from "../db/repositories/downloads.mjs";
import * as subsRepo from "../db/repositories/subscriptions.mjs";
import * as wakersRepoDefault from "../db/repositories/wakers.mjs";
import * as wakeTasksRepo from "../db/repositories/wake-tasks.mjs";
import { HubError } from "../util/errors.mjs";

export const TEMPLATE_VARIABLES = Object.freeze([
  "batchId", "runs", "newItems", "saved", "downloaded", "downloading", "failed",
  "subscriptions", "skill", "from", "to", "waker",
]);

export const TEMPLATE_MAX_LENGTH = 4000;
// 1 次首发 + 3 次重试，退避 1s / 5s / 30s。
export const RETRY_DELAYS = Object.freeze([1000, 5000, 30000]);
const REQUEST_TIMEOUT_MS = 10_000;
const RESPONSE_LIMIT = 512;

// 内置事实模板（设计 §6.2）。第一行的批次标识由代码加，模板自己去不掉。
const DEFAULT_TEMPLATE = [
  "{{runs}} 个订阅跑完：新增 {{newItems}} · 转存 {{saved}} · 已下载 {{downloaded}} · 在下载 {{downloading}} · 失败 {{failed}}",
  "{{subscriptions}}",
  "skill: {{skill}}",
].join("\n");

const messageOf = (error) => (error instanceof Error ? error.message : String(error));
const batchIdOf = (at) => `${new Date(at).toISOString().replace(/\.\d{3}Z$/, "Z")}-${randomBytes(2).toString("hex")}`;

// 白名单外的变量在保存时就被拒，并且指出那一个变量（设计 §6.1）。
export function validateTemplate(template) {
  if (template === null || template === undefined) return null;
  const text = String(template);
  if (text.length > TEMPLATE_MAX_LENGTH) {
    throw new HubError("VALIDATION_ERROR", `模板长度上限 ${TEMPLATE_MAX_LENGTH} 字符（当前 ${text.length}）`, 422);
  }
  for (const match of text.matchAll(/\{\{([^{}]*)\}\}/g)) {
    const name = match[1].trim();
    if (!TEMPLATE_VARIABLES.includes(name)) {
      throw new HubError("VALIDATION_ERROR", `模板里有未知变量 {{${name}}}；可用变量：${TEMPLATE_VARIABLES.join(", ")}`, 422);
    }
  }
  return text.trim() ? text : null;
}

function expand(template, vars, { dropSkillLine = false } = {}) {
  const lines = template.split("\n");
  // skill 为空时连 `skill:` 那一行都不出现（不是空的 `skill: `）。
  const kept = dropSkillLine
    ? lines.filter((line) => !line.trim().startsWith("skill:"))
    : lines;
  return kept.join("\n").replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (whole, name) => (
    name in vars ? vars[name] : whole
  ));
}

// 订阅行的标签：库里的 tags_json 是数组；解析失败按「没有标签」处理，
// 绝不让一条坏数据把整个批次判空。
const tagsOf = (sub) => {
  try {
    const parsed = JSON.parse(sub?.tags_json || "[]");
    return Array.isArray(parsed) ? parsed.map((tag) => String(tag).trim()).filter(Boolean) : [];
  } catch {
    return [];
  }
};

// 任务持默认值，waker 自己填了非空的就用自己那份（null 才是「继承」）。
// 空值不会走到这里：空数组在仓库层就被拒了，所以「想显式不限」只能挂在任务上。
export function resolveWaker(waker, task) {
  // 没有任务时 defaults 是空对象，下面的 ?? 就把内置默认值填上去 ——
  // 不挂任务的老条目行为不变，不必给它们写迁移数据。
  const defaults = task ?? {};
  return {
    ...waker,
    subscriptionIds: waker.subscriptionIds ?? defaults.subscriptionIds ?? null,
    tagGroups: waker.tagGroups ?? defaults.tagGroups ?? null,
    skill: waker.skill ?? defaults.skill ?? null,
    template: waker.template ?? defaults.template ?? null,
    // ?? 而不是 ||：false 是「不唤醒」的有效选择，不能被当成「继承」。
    onSaved: waker.onSaved ?? defaults.onSaved ?? true,
    onDownloaded: waker.onDownloaded ?? defaults.onDownloaded ?? true,
    minItems: waker.minItems ?? defaults.minItems ?? 1,
  };
}

// scope = null 表示「全部订阅」；否则是 { ids, groups }，命中 = ID 在内 或 某一组全中。
const scopeOf = (waker) => {
  const ids = Array.isArray(waker.subscriptionIds) ? waker.subscriptionIds.map(Number) : [];
  const groups = (Array.isArray(waker.tagGroups) ? waker.tagGroups : [])
    .map((group) => (Array.isArray(group) ? group : [group]).map((tag) => String(tag).trim()).filter(Boolean))
    .filter((group) => group.length);
  if (!ids.length && !groups.length) return null;
  return { ids: new Set(ids), groups };
};

const inScopeOf = (scope, bucket) => {
  if (scope === null) return true;
  if (bucket.id !== null && scope.ids.has(Number(bucket.id))) return true;
  const tags = new Set(bucket.tags ?? []);
  return scope.groups.some((group) => group.every((tag) => tags.has(tag)));
};

function subscriptionLine(entry) {
  const parts = [];
  if (entry.newItems) parts.push(`新增 ${entry.newItems}`);
  if (entry.saved) parts.push(`转存 ${entry.saved}`);
  if (entry.downloaded) parts.push(`已下载 ${entry.downloaded}`);
  if (entry.downloading) parts.push(`在下载 ${entry.downloading}`);
  if (entry.failed) parts.push(`失败 ${entry.failed}`);
  return `- #${entry.id} ${entry.name}：${parts.join(" · ") || "无变化"}`;
}

// 模板只决定「怎么说」；变量值全部来自事实。
export function renderWakeText(waker, facts) {
  const totals = facts.totals;
  const skill = waker.skill ? String(waker.skill) : "";
  const vars = {
    batchId: facts.batchId,
    runs: String(facts.window.runs),
    newItems: String(totals.newItems),
    saved: String(totals.saved),
    downloaded: String(totals.downloaded),
    downloading: String(totals.downloading),
    failed: String(totals.failed),
    subscriptions: facts.subscriptions.map(subscriptionLine).join("\n"),
    skill,
    from: new Date(facts.window.from).toISOString(),
    to: new Date(facts.window.to).toISOString(),
    waker: String(waker.name ?? ""),
  };
  const template = String(waker.template ?? "").trim() || DEFAULT_TEMPLATE;
  let body = expand(template, vars, { dropSkillLine: !skill }).trimEnd();
  // 空批次（没有新增也没有转存）是常态：明确写一句「别复核旧文件」，否则目标端会花几十次调用
  // 去重核上一轮已经核过的东西（2026-11-13/14 各实测到 23 次与 25 次）。
  if (!totals.newItems && !totals.saved) {
    body += "\n本批 0 新增：只核 list_runs 与 list_downloads 各一次就结束，不要复核库内旧文件。";
  }
  // 目标端靠这一行回查批次；模板作者改不掉它。
  return `pan-scheduler 批次 ${facts.batchId}${body ? `\n${body}` : ""}`;
}

const endpoint = (url, path) => `${String(url ?? "").replace(/\/+$/, "")}${path}`;
const bearer = (token) => (token ? { authorization: `Bearer ${token}` } : {});

// 发送器只有一份；intercom 与 Hermes 只是 generic 上的两个预设：各自算 request
// 形状 + 校验必填项。headers_json 只在 generic 生效，预设不读它。
const PRESET_KINDS = new Set(["intercom", "hermes", "generic"]);

const presets = {
  intercom: {
    required: "target",
    build: (waker, text, facts) => ({
      url: endpoint(waker.url, "/v1/inbox"),
      body: { to_session: waker.target ?? null, id: `${facts.batchId}-${waker.id}`, text },
    }),
  },
  hermes: {
    build: (waker, text) => ({
      url: endpoint(waker.url, "/v1/runs"),
      body: waker.target ? { input: text, session_id: waker.target } : { input: text },
    }),
  },
};

// 必填项在保存时就拒，不要等到发送时才 400。
export function assertWakerReady(waker = {}) {
  const kind = String(waker.kind ?? "");
  if (!PRESET_KINDS.has(kind)) {
    throw new HubError("VALIDATION_ERROR", `kind 必须是 intercom / hermes / generic，收到 ${kind || "空"}`, 422);
  }
  if (!String(waker.url ?? "").trim()) {
    throw new HubError("VALIDATION_ERROR", `${kind} 唤醒条目必须有 url`, 422);
  }
  const required = presets[kind]?.required;
  if (required && !String(waker[required] ?? "").trim()) {
    throw new HubError("VALIDATION_ERROR", `${kind} 唤醒条目必须有 ${required}`, 422);
  }
  if (Array.isArray(waker.subscriptionIds) && !waker.subscriptionIds.length) {
    throw new HubError(
      "VALIDATION_ERROR",
      "subscriptionIds 不能是空数组；不限定订阅就不要传 subscriptionIds（空数组不等于全部）。",
      422,
    );
  }
  return waker;
}

// waker.token 是内存里的明文（由调用方解密），只进 Authorization 头：
// 不进日志、不进 payload、不进 wake_deliveries。
export function buildWakeRequest(waker, text, facts) {
  assertWakerReady(waker);
  const headers = { "content-type": "application/json", ...bearer(waker.token) };
  const preset = presets[waker.kind];
  if (preset) return { ...preset.build(waker, text, facts), method: "POST", headers };
  return {
    method: "POST",
    url: String(waker.url),
    headers: { ...headers, ...(waker.headers ?? {}) },
    body: { ...facts, text },
  };
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

// 一次投递：2xx 算成功；其余（含超时）按 retryDelays 重试。
export async function sendWake({
  waker, text, facts,
  fetchImpl = globalThis.fetch,
  retryDelays = RETRY_DELAYS,
  timeoutMs = REQUEST_TIMEOUT_MS,
}) {
  const request = buildWakeRequest(waker, text, facts);
  const startedAt = Date.now();
  let outcome = { status: "failed", httpStatus: null, response: null, error: "not attempted" };
  for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
    if (attempt > 0) await sleep(retryDelays[attempt - 1]);
    try {
      const res = await fetchImpl(request.url, {
        method: request.method,
        headers: request.headers,
        body: JSON.stringify(request.body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const raw = typeof res.text === "function" ? await res.text().catch(() => "") : "";
      outcome = {
        status: res.ok ? "sent" : "failed",
        httpStatus: Number(res.status),
        response: raw ? raw.slice(0, RESPONSE_LIMIT) : null,
        error: res.ok ? null : `HTTP ${res.status}`,
      };
      if (res.ok) break;
    } catch (error) {
      outcome = { status: "failed", httpStatus: null, response: null, error: messageOf(error) };
    }
  }
  return { ...outcome, durationMs: Date.now() - startedAt };
}

export function createBatchWake({
  db,
  wakersRepo = wakersRepoDefault,
  deliveriesRepo = null,
  log = null,
  idleMs = 90_000,
  now = Date.now,
  fetchImpl = globalThis.fetch,
  decryptToken = () => {
    throw new HubError("CONFIG_ERROR", "batch wake 未装配 decryptToken，无法读取唤醒条目 token", 500);
  },
  retryDelays = RETRY_DELAYS,
  timeoutMs = REQUEST_TIMEOUT_MS,
} = {}) {
  if (!db) throw new Error("createBatchWake requires db");
  const deliveries = deliveriesRepo ?? wakersRepo;
  const logger = typeof log === "function" ? log : () => {};

  let batch = null;
  let timer = null;
  let closed = false;

  const emptyBucket = (id = null) => ({
    id, name: id === null ? "global" : null, tags: [],
    runs: 0, newItems: 0, saved: 0, downloaded: 0, failed: 0, lastRunId: 0,
  });

  function bucketFor(subscriptionId) {
    const id = subscriptionId === null || subscriptionId === undefined ? null : Number(subscriptionId);
    const key = id === null ? "global" : String(id);
    let bucket = batch.subs.get(key);
    if (!bucket) {
      bucket = emptyBucket(id);
      if (id !== null) {
        const sub = subsRepo.get(db, id);
        bucket.name = sub?.name ?? `#${id}`;
        bucket.tags = tagsOf(sub);
      }
      batch.subs.set(key, bucket);
    }
    return bucket;
  }

  function armTimer(at) {
    batch.to = at;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      // 发送在后台跑：note()/tick 的调用方永不被唤醒发送拖住。
      flush().catch((error) => logger("warn", "wake.flush_failed", { error: messageOf(error) }));
    }, idleMs);
    // 一个待判的批次不该让进程活着不退出。
    if (typeof timer.unref === "function") timer.unref();
  }

  function factsFor(current, waker, inFlight) {
    const scope = scopeOf(waker);
    const inScope = (bucket) => inScopeOf(scope, bucket);
    const totals = { newItems: 0, saved: 0, downloaded: 0, downloading: 0, failed: 0 };
    const subscriptions = [];
    let runs = 0;
    for (const bucket of current.subs.values()) {
      // 全局桶（拿不到 subscriptionId 的下载）只在「不限定订阅」时计入：
      // 一条只盯 #12 的 waker 不该被无关的手工下载吵醒。
      if (bucket.id === null) {
        if (scope !== null) continue;
        totals.newItems += bucket.newItems;
        totals.saved += bucket.saved;
        totals.downloaded += bucket.downloaded;
        totals.failed += bucket.failed;
        runs += bucket.runs;
        continue;
      }
      if (!inScope(bucket)) continue;
      const downloading = Number(inFlight.get(bucket.id) ?? 0);
      subscriptions.push({
        id: bucket.id,
        name: bucket.name,
        newItems: bucket.newItems,
        saved: bucket.saved,
        downloaded: bucket.downloaded,
        downloading,
        failed: bucket.failed,
        lastRunId: bucket.lastRunId,
      });
      totals.newItems += bucket.newItems;
      totals.saved += bucket.saved;
      totals.downloaded += bucket.downloaded;
      totals.downloading += downloading;
      totals.failed += bucket.failed;
      runs += bucket.runs;
    }
    return {
      kind: "batch",
      batchId: current.batchId,
      window: { from: current.from, to: current.to, runs },
      totals,
      subscriptions,
    };
  }

  // 条件：on_saved / on_downloaded 独立开关；min_items 数「这个 waker 真正关心
  // 的那类事件」有多少条，所以只开一半的条目也算得对。
  function shouldWake(waker, facts) {
    const totals = facts.totals;
    const counted = (waker.onSaved ? totals.saved : 0) + (waker.onDownloaded ? totals.downloaded : 0);
    return counted > 0 && counted >= Number(waker.minItems ?? 1);
  }

  async function flush() {
    if (timer) { clearTimeout(timer); timer = null; }
    const current = batch;
    if (!current) return { batchId: null, woke: 0, tried: 0 };
    batch = null;
    current.to = Math.max(current.to, now());

    let inFlight = new Map();
    try {
      inFlight = downloadsRepo.countInFlightBySubscription(db) ?? new Map();
    } catch (error) {
      logger("warn", "wake.inflight_failed", { error: messageOf(error) });
    }

    // 任务一次读进来：这一浪里每个 waker 都可能要它，不该按 waker 逐条查库。
    let tasks = new Map();
    try {
      tasks = new Map(wakeTasksRepo.list(db).map((task) => [task.id, task]));
    } catch (error) {
      logger("warn", "wake.tasks_failed", { error: messageOf(error) });
    }

    const tried = [];
    for (const raw of wakersRepo.list(db, { withToken: true })) {
      if (!raw.enabled) continue;
      const task = raw.taskId === null ? null : tasks.get(raw.taskId) ?? null;
      // 任务停用 = 它下面所有目标都停：一个开关停一组，不必逐个点。
      if (task && !task.enabled) continue;
      const waker = resolveWaker(raw, task);
      const facts = factsFor(current, waker, inFlight);
      if (!shouldWake(waker, facts)) continue;
      const text = renderWakeText(waker, facts);
      let outcome;
      try {
        const token = waker.tokenEnc ? decryptToken(waker.tokenEnc) : null;
        outcome = await sendWake({
          waker: { ...waker, token }, text, facts, fetchImpl, retryDelays, timeoutMs,
        });
      } catch (error) {
        // 一个坏条目（token 解不开、kind 不认识）不能连累其它条目。
        outcome = { status: "failed", httpStatus: null, response: null, durationMs: 0, error: messageOf(error) };
      }
      try {
        deliveries.recordDelivery(db, {
          wakerId: waker.id,
          batchId: current.batchId,
          status: outcome.status,
          httpStatus: outcome.httpStatus,
          durationMs: outcome.durationMs,
          response: outcome.response,
          error: outcome.error,
          payload: text,
        });
      } catch (error) {
        logger("error", "wake.delivery_record_failed", { waker: waker.id, error: messageOf(error) });
      }
      if (outcome.status !== "sent") {
        logger("warn", "wake.failed", {
          waker: waker.id, batchId: current.batchId,
          httpStatus: outcome.httpStatus, error: outcome.error,
        });
      }
      tried.push({ wakerId: waker.id, status: outcome.status, httpStatus: outcome.httpStatus });
    }

    const woke = tried.filter((entry) => entry.status === "sent").length;
    if (tried.length) {
      logger("info", "wake.batch", { batchId: current.batchId, tried: tried.length, woke });
    }
    return { batchId: current.batchId, woke, tried: tried.length, deliveries: tried };
  }

  return {
    // run 结束。
    note({ subscriptionId = null, runId = 0, stats = {} } = {}) {
      if (closed) return;
      const at = now();
      if (!batch) {
        batch = { batchId: batchIdOf(at), from: at, to: at, subs: new Map() };
      }
      armTimer(at);
      const bucket = bucketFor(subscriptionId);
      bucket.runs += 1;
      bucket.newItems += Number(stats.newItems ?? 0) || 0;
      bucket.saved += Number(stats.saved ?? 0) || 0;
      bucket.failed += Number(stats.failed ?? 0) || 0;
      if (Number(runId) > 0) bucket.lastRunId = Number(runId);
    },

    // 下载完成。
    noteDownload({ subscriptionId = null, itemId = null } = {}) {
      if (closed) return;
      const at = now();
      if (!batch) {
        batch = { batchId: batchIdOf(at), from: at, to: at, subs: new Map() };
      }
      armTimer(at);
      const bucket = bucketFor(subscriptionId);
      bucket.downloaded += 1;
      if (itemId !== null && itemId !== undefined) bucket.lastItemId = Number(itemId);
    },

    flush,
    stop() {
      if (timer) clearTimeout(timer);
      timer = null;
      // 批次只在内存里：重启会丢掉当前这一浪，只留一条日志（设计 §3 非目标）。
      if (batch) {
        logger("warn", "wake.batch_dropped", {
          batchId: batch.batchId, subscriptions: batch.subs.size,
        });
      }
      batch = null;
      closed = true;
    },
    // 测试与排障用：当前批次快照（没有批次返回 null）。
    pending() {
      if (!batch) return null;
      return {
        batchId: batch.batchId,
        from: batch.from,
        to: batch.to,
        subscriptions: [...batch.subs.values()].map((bucket) => ({ ...bucket })),
      };
    },
  };
}
