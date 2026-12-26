// Shared form pieces for the three subjects that carry a grant: users, OAuth
// clients and OAuth tokens (static keys reuse them too). The markup has no
// JavaScript dependency: radios select the mode, checkboxes carry the list, and
// a JSON textarea is the fallback for parameter-level rules.
import { TOOL_DEFS } from "../../mcp/defs.mjs";
import { READ_TOOL_NAMES, SCOPES, WRITE_TOOL_NAMES } from "../../oauth/scopes.mjs";
import { escapeHtml } from "./escape.mjs";

const TOOL_NAMES = new Set(TOOL_DEFS.map(([name]) => name));
const TOOL_DESCRIPTIONS = new Map(TOOL_DEFS.map(([name, description]) => [name, description]));
const DAY_LABELS = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];
const DAY_SHORT = ["一", "二", "三", "四", "五", "六", "日"];
const SCOPE_LABELS = { "mcp.read": "只读", "mcp.write": "写入" };

function checked(value) {
  return value ? " checked" : "";
}

function selected(value, wanted) {
  return String(value) === String(wanted) ? " checked" : "";
}

function safeArray(value) {
  return Array.isArray(value) ? value : null;
}

function toolList(policy) {
  const list = safeArray(policy);
  if (!list) return [];
  return list.filter((entry) => typeof entry === "string");
}

function hasParameterRules(policy) {
  const list = safeArray(policy);
  return Boolean(list?.some((entry) => entry && typeof entry === "object"));
}

export function toolPolicyMode(policy) {
  if (policy === null || policy === undefined) return "all";
  const list = safeArray(policy);
  if (!list || list.length === 0) return "all";
  return hasParameterRules(policy) ? "json" : "list";
}

export function accountMode(allowedAccounts) {
  return allowedAccounts === null || allowedAccounts === undefined ? "all" : "list";
}

export function windowMode(window) {
  return window && typeof window === "object" && !Array.isArray(window) ? "set" : "none";
}

export function prettyJson(value) {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return "";
  }
}

// ---------------------------------------------------------------- HTML
export function scopeFields({ scopes = [] }) {
  return `<div class="fld"><span class="l">scope 上限</span>
<div class="tags">${SCOPES.map((scope) => `<label class="chk"><input type="checkbox" name="scope" value="${escapeHtml(scope)}"${checked(scopes.includes(scope))}><span>${escapeHtml(scope)}（${SCOPE_LABELS[scope]}）</span></label>`).join("")}</div>
<span class="help">只读与写入至少选一个；未选的 scope 永远不能授予。</span></div>`;
}

export function accountFields({
  accounts = [], allowedAccounts = null, note = "指定但不勾选 = 没有任何网盘账号。",
}) {
  const mode = accountMode(allowedAccounts);
  const ids = new Set((safeArray(allowedAccounts) ?? []).map(Number));
  const options = accounts.length
    ? accounts.map((account) => `<label class="chk"><input type="checkbox" name="account" value="${Number(account.id)}"${checked(ids.has(Number(account.id)))}><span>${escapeHtml(account.provider)} · ${escapeHtml(account.name)} <span class="mono">#${Number(account.id)}</span></span></label>`).join("")
    : `<p class="help">还没有网盘账号；指定模式下将看不到任何数据。</p>`;
  return `<div class="fld"><span class="l">可见账号</span>
<label class="chk"><input type="radio" name="accounts_mode" value="all"${selected(mode, "all")}><span>不限制（全部账号）</span></label>
<label class="chk"><input type="radio" name="accounts_mode" value="list"${selected(mode, "list")}><span>指定账号</span></label>
<div class="chk-list">${options}</div>
<span class="help">${escapeHtml(note)}</span></div>`;
}

export function toolPolicyFields({ policy = null, idPrefix = "tool", corrupt = false }) {
  const mode = corrupt ? "keep" : toolPolicyMode(policy);
  const selectedTools = new Set(toolList(policy));
  const render = (name) => `<label class="chk"><input type="checkbox" name="tool" value="${escapeHtml(name)}"${checked(selectedTools.has(name))}><span><span class="mono">${escapeHtml(name)}</span>${TOOL_DESCRIPTIONS.get(name) ? ` <span class="help">${escapeHtml(TOOL_DESCRIPTIONS.get(name))}</span>` : ""}</span></label>`;
  const read = READ_TOOL_NAMES.length ? READ_TOOL_NAMES.map(render).join("") : `<p class="help">没有只读工具。</p>`;
  const write = WRITE_TOOL_NAMES.length ? WRITE_TOOL_NAMES.map(render).join("") : `<p class="help">没有写入工具。</p>`;
  const locked = corrupt
    ? `<p class="field-error" role="alert">当前工具策略 JSON 已损坏，已按全部禁止处理。保持「保持损坏值」不会改写它；选择其它模式并保存才会显式替换。</p><label class="chk"><input type="radio" name="tool_mode" value="keep"${selected(mode, "keep")}><span>保持损坏值（不改写）</span></label>`
    : "";
  return `<div class="fld grant-tool"><span class="l">工具权限</span>
${locked}
<label class="chk"><input type="radio" name="tool_mode" value="all"${selected(mode, "all")}><span>不限制（在 scope 内全部允许）</span></label>
<label class="chk"><input type="radio" name="tool_mode" value="list"${selected(mode, "list")}><span>只允许勾选的工具（一个都不勾 = 全部禁止）</span></label>
<label class="chk"><input type="radio" name="tool_mode" value="json"${selected(mode, "json")}><span>参数级规则（JSON）</span></label>
<div class="chk-list grant-tool-list"><details><summary>只读工具（${READ_TOOL_NAMES.length}）</summary>${read}</details>
<details><summary>写入工具（${WRITE_TOOL_NAMES.length}）</summary>${write}</details></div>
<div class="fld grant-tool-json"><label for="${escapeHtml(idPrefix)}-json">参数级规则 JSON</label>
<textarea class="inp mono" id="${escapeHtml(idPrefix)}-json" name="tool_grants_json" rows="3" spellcheck="false" placeholder='[{"tool":"list_files","args":{"accountId":2}}]'>${escapeHtml(hasParameterRules(policy) ? prettyJson(policy) : "")}</textarea>
<span class="help">字符串 = 工具白名单；对象 = 还要求参数匹配（值写数组表示任一命中）。</span></div>
<span class="help">这一层与 scope、用户、客户端上限取交集；参数不匹配时调用返回 GRANT_DENIED。</span></div>`;
}

function windowValue(window, key) {
  const value = window?.[key];
  return typeof value === "string" ? value : "";
}

const WINDOW_KEYS = new Set(["tz", "days", "start", "end", "from", "until"]);

function windowJsonText(window) {
  if (!window || typeof window !== "object" || Array.isArray(window)) return "";
  return Object.keys(window).some((key) => !WINDOW_KEYS.has(key)) ? prettyJson(window) : "";
}

export function windowFields({ window = null, idPrefix = "win", corrupt = false }) {
  const mode = corrupt ? "keep" : windowMode(window);
  const days = new Set((safeArray(window?.days) ?? []).map(Number));
  const dayBoxes = DAY_LABELS.map((label, index) => {
    const day = index + 1;
    return `<label class="chk"><input type="checkbox" name="window_day" value="${day}"${checked(days.has(day))}><span>${label}</span></label>`;
  }).join("");
  const locked = corrupt
    ? `<p class="field-error" role="alert">当前时间窗 JSON 已损坏，已按全部拒绝处理。保持「保持损坏值」不会改写它；选择其它模式并保存才会显式替换。</p><label class="chk"><input type="radio" name="window_mode" value="keep"${selected(mode, "keep")}><span>保持损坏值（不改写）</span></label>`
    : "";
  return `<div class="fld grant-window"><span class="l">调用时间窗</span>
${locked}
<label class="chk"><input type="radio" name="window_mode" value="none"${selected(mode, "none")}><span>不限时</span></label>
<label class="chk"><input type="radio" name="window_mode" value="set"${selected(mode, "set")}><span>只在下列时段允许调用</span></label>
<div class="grant-window-fields">
<div class="fld"><label for="${escapeHtml(idPrefix)}-tz">时区</label><input class="inp" id="${escapeHtml(idPrefix)}-tz" name="window_tz" value="${escapeHtml(windowValue(window, "tz") || "Asia/Shanghai")}" placeholder="Asia/Shanghai" spellcheck="false"></div>
<div class="grant-window-times"><div class="fld"><label for="${escapeHtml(idPrefix)}-start">开始</label><input class="inp" id="${escapeHtml(idPrefix)}-start" name="window_start" value="${escapeHtml(windowValue(window, "start"))}" placeholder="09:00" inputmode="numeric"></div>
<div class="fld"><label for="${escapeHtml(idPrefix)}-end">结束</label><input class="inp" id="${escapeHtml(idPrefix)}-end" name="window_end" value="${escapeHtml(windowValue(window, "end"))}" placeholder="22:00" inputmode="numeric"></div>
</div>
<div class="tags">${dayBoxes}</div>
<p class="help">不勾星期 = 每天；支持跨午夜（如 22:00–06:00）。</p>
<div class="grant-window-times">
<div class="fld"><label for="${escapeHtml(idPrefix)}-from">生效日期与时间（可选）</label><input class="inp" id="${escapeHtml(idPrefix)}-from" name="window_from" value="${escapeHtml(windowValue(window, "from"))}" placeholder="2026-11-01T00:00:00+08:00" spellcheck="false"></div>
<div class="fld"><label for="${escapeHtml(idPrefix)}-until">过期日期与时间（可选）</label><input class="inp" id="${escapeHtml(idPrefix)}-until" name="window_until" value="${escapeHtml(windowValue(window, "until"))}" placeholder="2026-12-01T00:00:00+08:00" spellcheck="false"></div>
</div>
<details${windowJsonText(window) ? " open" : ""}><summary>高级时间窗设置</summary><div class="fld"><label for="${escapeHtml(idPrefix)}-json">时间窗 JSON（可选；填了就优先于上面的字段）</label>
<textarea class="inp mono" id="${escapeHtml(idPrefix)}-json" name="window_grants_json" rows="2" spellcheck="false" placeholder='{"tz":"Asia/Shanghai","days":[1,2,3,4,5],"start":"09:00","end":"22:00"}'>${escapeHtml(windowJsonText(window))}</textarea></div></details></div>
<span class="help">每层时间窗取交集；窗外调用一律拒绝。admin 不受时间窗限制。</span></div>`;
}

// One block used by the user, client and token forms.
export function grantsFields({
  accounts = [], allowedAccounts = null, policy = null, window = null,
  scopes = null, idPrefix = "grants", note = "指定但不勾选 = 没有任何网盘账号。",
  policyCorrupt = false, windowCorrupt = false,
} = {}) {
  const scopeBlock = scopes === null ? "" : scopeFields({ scopes });
  return `${scopeBlock}${accountFields({ accounts, allowedAccounts, note })}${toolPolicyFields({ policy, idPrefix, corrupt: policyCorrupt })}${windowFields({ window, idPrefix: `${idPrefix}-win`, corrupt: windowCorrupt })}`;
}

// ---------------------------------------------------------------- parsing
function parseJsonField(form, key) {
  const text = String(form.get(key) ?? "").trim();
  if (!text) return { ok: true, value: undefined };
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, error: `${key === "window_grants_json" || key === "window_json" || key === "window" ? "时间窗" : "工具规则"}不是合法 JSON。` };
  }
}

function jsonAccountGrant(value) {
  if (!/^\s*\[/.test(value)) return null;
  try {
    const parsed = JSON.parse(value);
    if (!Array.isArray(parsed)) return { ok: false, error: "可见账号必须是数组。" };
    const ids = parsed.map(Number);
    if (!ids.every((id) => Number.isInteger(id) && id > 0)) {
      return { ok: false, error: "账号 ID 无效。" };
    }
    return { ok: true, value: [...new Set(ids)] };
  } catch {
    return { ok: false, error: "可见账号不是合法 JSON。" };
  }
}

export function parseAccountGrant(form, { defaultMode = "all" } = {}) {
  // A JSON array in `allowed_accounts`/`accounts` is an explicit list, with or
  // without a mode field (handy for scripts and older forms).
  for (const key of ["allowed_accounts", "accounts"]) {
    const json = jsonAccountGrant(String(form.get(key) ?? ""));
    if (json) return { ...json, present: true };
  }
  const hasIds = ["account", "allowed_account", "account_ids"]
    .some((key) => form.has(key));
  const hasMode = form.has("accounts_mode") || form.has("account_mode");
  const hasPlain = form.has("accounts") || form.has("allowed_accounts");
  if (!hasMode && !hasIds && !hasPlain) {
    return { ok: true, present: false, value: undefined };
  }
  let mode = form.has("accounts_mode")
    ? String(form.get("accounts_mode"))
    : form.has("account_mode")
      ? String(form.get("account_mode"))
      : hasIds ? "list" : defaultMode;
  if (!hasMode) {
    const plain = String(form.get("accounts") ?? form.get("allowed_accounts") ?? "").trim();
    if (plain === "all") mode = "all";
    else if (plain === "none") mode = "none";
  }
  if (mode === "all") return { ok: true, present: true, value: null };
  if (mode === "none") return { ok: true, present: true, value: [] };
  if (mode !== "list") return { ok: false, error: "可见账号的选择无效。" };
  const ids = [];
  for (const key of ["account", "allowed_account", "account_ids"]) {
    for (const raw of form.getAll(key)) {
      const id = Number(raw);
      if (!Number.isInteger(id) || id <= 0) return { ok: false, error: "账号 ID 无效。" };
      if (!ids.includes(id)) ids.push(id);
    }
  }
  return { ok: true, present: true, value: ids };
}

function validRule(entry) {
  if (typeof entry === "string") return TOOL_NAMES.has(entry);
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
  if (typeof entry.tool !== "string" || !TOOL_NAMES.has(entry.tool)) return false;
  if (entry.args !== undefined && (entry.args === null || typeof entry.args !== "object" || Array.isArray(entry.args))) {
    return false;
  }
  return true;
}

const TOOL_JSON_KEYS = ["tool_grants_json", "capabilities_json", "tool_policy", "capabilities"];

function firstPresent(form, keys) {
  return keys.find((key) => form.has(key)) ?? null;
}

export function parseToolPolicy(form, { legacyKey = "capabilities" } = {}) {
  // A rendered editor always sends tool_mode. An older form may send only a
  // capabilities/tool_grants_json field: a non-empty JSON body is applied.
  // No key at all means this partial POST did not touch the policy.
  const jsonKey = firstPresent(form, TOOL_JSON_KEYS) ?? legacyKey;
  let modeRaw = form.has("tool_mode") ? String(form.get("tool_mode")) : null;
  if (modeRaw === null) {
    const text = String(form.get(jsonKey) ?? "").trim();
    if (!text) return { ok: true, present: false, value: undefined };
    modeRaw = "json";
  }
  if (modeRaw === "keep") return { ok: true, present: false, value: undefined };
  const mode = modeRaw;
  if (mode === "all") return { ok: true, present: true, value: null };
  if (mode === "list") {
    const names = [];
    for (const raw of form.getAll("tool")) {
      const name = String(raw).trim();
      // A hand-edited checkbox must not widen the policy to an unknown name.
      if (!TOOL_NAMES.has(name)) continue;
      if (!names.includes(name)) names.push(name);
    }
    // [] still means "unrestricted" (spec §8.2), so "nothing checked" is
    // represented by a whitelist that matches no tool.
    return { ok: true, present: true, value: names.length ? names : ["__none__"] };
  }
  if (mode !== "json") return { ok: false, error: "工具权限的选择无效。" };
  const parsed = parseJsonField(form, jsonKey);
  if (!parsed.ok) return parsed;
  if (parsed.value === undefined) {
    return { ok: false, error: "请填写工具规则；要清空限制请选择「不限制」。" };
  }
  if (!Array.isArray(parsed.value)) return { ok: false, error: "工具规则必须是数组。" };
  // [] is the legacy "unrestricted" value (spec §8.2), so JSON mode accepts it.

  if (!parsed.value.every(validRule)) {
    return { ok: false, error: "工具规则里的工具名不存在，或 args 不是对象。" };
  }
  return { ok: true, present: true, value: parsed.value };
}

function validTime(value) {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(String(value ?? ""));
}

function validDate(value) {
  return Number.isFinite(Date.parse(String(value ?? "")));
}

function validTimezone(value) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

const WINDOW_JSON_KEYS = ["window_grants_json", "window_json", "window"];

export function parseWindow(form, { legacyKey = "window" } = {}) {
  // Same rule as the tool policy: a non-empty JSON body without window_mode is
  // an old form and must be applied, not silently ignored.
  const jsonKey = firstPresent(form, WINDOW_JSON_KEYS) ?? legacyKey;
  let modeRaw = form.has("window_mode") ? String(form.get("window_mode")) : null;
  if (modeRaw === null) {
    const text = String(form.get(jsonKey) ?? "").trim();
    if (!text) return { ok: true, present: false, value: undefined };
    modeRaw = "json";
  }
  if (modeRaw === "keep") return { ok: true, present: false, value: undefined };
  const mode = modeRaw;
  if (mode === "none") return { ok: true, present: true, value: null };
  if (mode !== "set" && mode !== "json") return { ok: false, error: "时间窗的选择无效。" };

  const parsed = parseJsonField(form, jsonKey);
  if (!parsed.ok) return parsed;
  if (parsed.value !== undefined) {
    if (parsed.value === null) return { ok: true, present: true, value: null };
    if (typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
      return { ok: false, error: "时间窗必须是对象。" };
    }
    try {
      return { ok: true, present: true, value: normalizeWindow(parsed.value) };
    } catch (error) {
      return { ok: false, error: error.message || "时间窗无效。" };
    }
  }
  if (mode === "json") {
    return { ok: false, error: "请填写时间窗 JSON；要清空限制请选择「不限时」。" };
  }

  const result = {};
  const tz = String(form.get("window_tz") ?? "").trim() || "Asia/Shanghai";
  result.tz = tz;
  const days = [];
  for (const raw of form.getAll("window_day")) {
    const day = Number(raw);
    if (!Number.isInteger(day) || day < 1 || day > 7) {
      return { ok: false, error: "星期必须是 1–7。" };
    }
    if (!days.includes(day)) days.push(day);
  }
  if (days.length) result.days = days.sort((a, b) => a - b);
  for (const key of ["start", "end"]) {
    const value = String(form.get(`window_${key}`) ?? "").trim();
    if (value === "") continue;
    if (!validTime(value)) return { ok: false, error: `${key === "start" ? "开始" : "结束"}时间应为 HH:MM。` };
    result[key] = value;
  }
  if ((result.start === undefined) !== (result.end === undefined)) {
    return { ok: false, error: "开始与结束时间要一起填写。" };
  }
  for (const key of ["from", "until"]) {
    const value = String(form.get(`window_${key}`) ?? "").trim();
    if (value === "") continue;
    if (!validDate(value)) return { ok: false, error: `${key === "from" ? "绝对起" : "绝对止"}不是合法时间。` };
    result[key] = value;
  }
  const hasRule = result.days || result.start || result.from || result.until;
  if (!hasRule) return { ok: true, present: true, value: null };
  return { ok: true, present: true, value: result };
}

// Corrupt JSON is rendered as text, not parsed; values that came from a form
// still get their types checked so windowAllows never sees e.g. days:"1".
function normalizeWindow(value) {
  const out = { ...value };
  if (out.tz !== undefined) out.tz = String(out.tz);
  if (out.days !== undefined) {
    if (!Array.isArray(out.days) || out.days.length === 0) throw new Error("时间窗 days 必须是非空数组。");
    const days = out.days.map(Number);
    if (!days.every((day) => Number.isInteger(day) && day >= 1 && day <= 7)) {
      throw new Error("时间窗 days 只能是 1–7。");
    }
    out.days = [...new Set(days)].sort((a, b) => a - b);
  }
  for (const key of ["start", "end"]) {
    if (out[key] !== undefined) {
      if (!validTime(out[key])) throw new Error("时间窗的 start/end 应为 HH:MM。");
      out[key] = String(out[key]);
    }
  }
  for (const key of ["from", "until"]) {
    if (out[key] !== undefined) {
      if (!Number.isFinite(Date.parse(String(out[key])))) throw new Error("时间窗的 from/until 不是合法时间。");
      out[key] = String(out[key]);
    }
  }
  if (out.tz !== undefined && !validTimezone(out.tz)) throw new Error("时区无效。");
  return out;
}

// parseWindow wraps normalizeWindow errors for a JSON object; the form path
// only calls it with already-validated values, so the throw would be a bug.
export function safeParseWindow(form, options) {
  try {
    return parseWindow(form, options);
  } catch (error) {
    return { ok: false, error: error.message || "时间窗无效。" };
  }
}

// ---------------------------------------------------------------- summaries
export function describeAccounts(allowedAccounts, accounts = []) {
  if (allowedAccounts === null || allowedAccounts === undefined) return "全部账号";
  const ids = (safeArray(allowedAccounts) ?? []).map(Number);
  if (ids.length === 0) return "无账号";
  const byId = new Map(accounts.map((row) => [Number(row.id), row]));
  return ids.map((id) => {
    const row = byId.get(id);
    return row ? `${row.provider} · ${row.name}` : `#${id}`;
  }).join("、");
}

export function describeToolPolicy(policy, { max = 3 } = {}) {
  if (policy === null || policy === undefined) return "不限制";
  const list = safeArray(policy);
  if (!list || list.length === 0) return "不限制";
  if (list.length === 1 && list[0] === "__none__") return "全部禁止";
  const strings = list.filter((entry) => typeof entry === "string");
  if (strings.length === list.length) {
    const shown = strings.slice(0, max).join("、");
    return strings.length > max ? `${shown} 等 ${strings.length} 个工具` : shown;
  }
  return `${list.length} 条规则`;
}

export function describeWindow(window) {
  if (!window || typeof window !== "object" || Array.isArray(window)) return "不限时";
  const parts = [];
  if (Array.isArray(window.days) && window.days.length) {
    const days = window.days.map(Number).sort((a, b) => a - b);
    const contiguous = days.every((day, index) => index === 0 || day === days[index - 1] + 1);
    parts.push(contiguous && days.length > 1
      ? `周${DAY_SHORT[days[0] - 1]}–周${DAY_SHORT[days[days.length - 1] - 1]}`
      : days.map((day) => `周${DAY_SHORT[day - 1]}`).join("、"));
  }
  if (window.start && window.end) parts.push(`${window.start}–${window.end}`);
  if (window.tz) parts.push(String(window.tz));
  if (window.from) parts.push(`${String(window.from)} 起`);
  if (window.until) parts.push(`${String(window.until)} 止`);
  return parts.length ? parts.join(" · ") : "不限时";
}
