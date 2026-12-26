// 订阅级「只存/只下载某些目录和文件」的规则。
//
// 规则来自 subscriptions.filters_json，形状固定为：
//   {
//     "include_pattern": "regex",       // 完整相对路径必须匹配（可选）
//     "exclude_pattern": "regex",       // 命中即排除（可选，优先于 include）
//     "include_dirs": ["/sampleShow/2024"],  // 目录前缀白名单（可选）
//     "exclude_dirs": ["/sampleShow/广告"],  // 目录前缀黑名单（可选）
//     "apply_to": { "transfer": true, "download": true }   // 哪条链路生效，缺省都 true
//   }
//
// 判定对象是**分享内的相对路径**（例如 /sampleShow/2024年/x.pdf），不是服务器上的绝对路径——
// 这样同一条订阅换了 target_dir 之后规则依然成立。
//
// 一处实现、两边用：runner 在转存前过滤条目，在下载排队前再按 download 开关过滤一次；
// 不在 adapter 里另写一份，避免两边语义漂移（adapter 里那份 _passes_filters 只是历史遗留）。
const DEFAULT_APPLY = { transfer: true, download: true };

function compileOne(source, label) {
  const text = String(source ?? "").trim();
  if (!text) return null;
  try {
    return new RegExp(text);
  } catch {
    // 写错的正则不能悄悄变成「全部放行」也不能变成「全部拦住」：抛给调用方，
    // 由表单校验显示错误（服务端保存前也会再校验一次）。
    throw new Error(`${label} 不是合法的正则：${text}`);
  }
}

const normalizeDir = (value) => {
  const text = String(value ?? "").trim();
  if (!text) return null;
  const withSlash = text.startsWith("/") ? text : `/${text}`;
  return withSlash.replace(/\/+$/, "") || "/";
};

export function compileFilters(raw) {
  let parsed = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw || "{}");
    } catch {
      parsed = {};
    }
  }
  const source = parsed && typeof parsed === "object" ? parsed : {};
  const includePattern = compileOne(source.include_pattern, "include_pattern");
  const excludePattern = compileOne(source.exclude_pattern, "exclude_pattern");
  const includeDirs = (Array.isArray(source.include_dirs) ? source.include_dirs : []).map(normalizeDir).filter(Boolean);
  const excludeDirs = (Array.isArray(source.exclude_dirs) ? source.exclude_dirs : []).map(normalizeDir).filter(Boolean);
  const applyTo = {
    transfer: source.apply_to?.transfer !== false,
    download: source.apply_to?.download !== false,
  };
  const active = Boolean(includePattern || excludePattern || includeDirs.length || excludeDirs.length);

  return {
    active,
    applyTo,
    // kind: "transfer" | "download"；返回 true = 允许
    allows(path, kind = "transfer") {
      return this.explain(path, kind).allowed;
    },
    // 同一次判定，但说出理由：MCP 的 preview_filters 要让 agent 看见
    // 「这条为什么被排除」，否则规则写完没人敢用。reason 是稳定的机器标识，
    // detail 才是给人看的（目录/正则原文）。
    explain(path, kind = "transfer") {
      if (!active) return { allowed: true, reason: "no_filters", detail: null };
      if (kind === "download" && !applyTo.download) return { allowed: true, reason: "apply_to_download_off", detail: null };
      if (kind === "transfer" && !applyTo.transfer) return { allowed: true, reason: "apply_to_transfer_off", detail: null };
      const value = String(path ?? "");
      const inDir = (dir) => value === dir || value.startsWith(`${dir}/`);
      const hitExcludeDir = excludeDirs.find(inDir);
      if (hitExcludeDir) return { allowed: false, reason: "exclude_dirs", detail: hitExcludeDir };
      if (includeDirs.length && !includeDirs.some(inDir)) {
        return { allowed: false, reason: "not_in_include_dirs", detail: includeDirs.join(", ") };
      }
      if (excludePattern && excludePattern.test(value)) {
        return { allowed: false, reason: "exclude_pattern", detail: String(source.exclude_pattern ?? "") };
      }
      if (includePattern && !includePattern.test(value)) {
        return { allowed: false, reason: "include_pattern_miss", detail: String(source.include_pattern ?? "") };
      }
      return { allowed: true, reason: "matched", detail: null };
    },
  };
}

// 保存前校验表单/接口传来的形状，返回 { ok, value, errors }。
export function validateFilters(raw) {
  const errors = {};
  const source = raw && typeof raw === "object" ? raw : {};
  let compiled;
  try {
    compiled = compileFilters(source);
  } catch (error) {
    return { ok: false, value: null, errors: { filters: error.message } };
  }
  const dirs = (list, label) => {
    if (list === undefined) return [];
    if (!Array.isArray(list)) {
      errors[label] = "必须是路径数组";
      return [];
    }
    return list.map(normalizeDir).filter(Boolean);
  };
  const includeDirs = dirs(source.include_dirs, "include_dirs");
  const excludeDirs = dirs(source.exclude_dirs, "exclude_dirs");
  const value = {
    include_pattern: String(source.include_pattern ?? "").trim(),
    exclude_pattern: String(source.exclude_pattern ?? "").trim(),
    include_dirs: includeDirs,
    exclude_dirs: excludeDirs,
    apply_to: {
      transfer: source.apply_to?.transfer !== false,
      download: source.apply_to?.download !== false,
    },
  };
  if (includeDirs.some((dir) => excludeDirs.includes(dir))) {
    errors.include_dirs = "同一个目录不能既包含又排除";
  }
  return { ok: Object.keys(errors).length === 0, value, errors, compiled };
}
