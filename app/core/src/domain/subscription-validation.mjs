import * as accountsRepo from "../db/repositories/accounts.mjs";
import * as providersRepo from "../db/repositories/providers.mjs";
import { nextRunMs } from "../pipeline/cron.mjs";
import { safeRemotePath } from "../util/paths.mjs";

// One validator for both entry points: the SSR form and the MCP tools. They
// used to carry private copies that had already drifted (cron default vs
// required, string vs number account ids), so every rule lives here now.

const TRANSFER_MODES = new Set(["auto", "native", "relay"]);

// Fields an update may omit; the stored row supplies the rest before the same
// rules run.
const MERGE_FIELDS = [
  "source_provider", "source_account_id", "target_provider", "target_account_id",
  "name", "share_url", "target_dir", "source_save_dir", "transfer_mode", "cron",
  "keep_source_copy", "download_enabled", "download_subdir", "dedupe_by_md5",
];

const isForm = (value) => Boolean(value) && typeof value.get === "function";

function fieldValue(source, key) {
  const raw = isForm(source) ? source.get(key) : source?.[key];
  if (raw === undefined || raw === null) return "";
  // Form input arrives padded (`" /TV"`, `" 0 3 * * * "`); trim every string
  // before the rules see it, exactly as the old route-local `formValue` did.
  return typeof raw === "string" ? raw.trim() : raw;
}

function fieldChecked(source, key) {
  if (isForm(source)) return source.get(key) !== null;
  const raw = source?.[key];
  return raw === true || raw === 1 || raw === "on" || raw === "1";
}

// `formOrObject` is either the parsed URL-encoded form or a snake_case object
// (the MCP tools use the latter); both yield the same bag.
export function collectSubscriptionValues(formOrObject) {
  return {
    source_provider: fieldValue(formOrObject, "source_provider"),
    source_account_id: fieldValue(formOrObject, "source_account_id"),
    target_provider: fieldValue(formOrObject, "target_provider"),
    target_account_id: fieldValue(formOrObject, "target_account_id"),
    name: fieldValue(formOrObject, "name"),
    share_url: fieldValue(formOrObject, "share_url"),
    pwd: fieldValue(formOrObject, "pwd"),
    target_dir: fieldValue(formOrObject, "target_dir"),
    source_save_dir: fieldValue(formOrObject, "source_save_dir"),
    transfer_mode: fieldValue(formOrObject, "transfer_mode") || "auto",
    keep_source_copy: fieldChecked(formOrObject, "keep_source_copy"),
    download_enabled: fieldChecked(formOrObject, "download_enabled"),
    dedupe_by_md5: fieldChecked(formOrObject, "dedupe_by_md5"),
    download_subdir: fieldValue(formOrObject, "download_subdir"),
    // 标签不是订阅身份的一部分，也不参与校验：原样带过去，由仓库层去重与限长。
    tags: fieldValue(formOrObject, "tags"),
    cron: fieldValue(formOrObject, "cron"),
  };
}

function rowValues(row) {
  return {
    source_provider: row.source_provider,
    source_account_id: row.source_account_id,
    target_provider: row.target_provider,
    target_account_id: row.target_account_id,
    name: row.name,
    share_url: row.share_url,
    target_dir: row.target_dir,
    source_save_dir: row.source_save_dir ?? "",
    transfer_mode: row.transfer_mode,
    cron: row.cron,
    keep_source_copy: Boolean(row.keep_source_copy),
    download_enabled: Boolean(row.download_enabled),
    dedupe_by_md5: Boolean(row.dedupe_by_md5),
    download_subdir: row.download_subdir ?? "",
  };
}

export function validateSubscription(
  db, inputValues, { mode = "create", existing = null, registry = null } = {},
) {
  const values = { ...(inputValues ?? {}) };
  if (mode === "update" && existing) {
    const stored = rowValues(existing);
    for (const key of MERGE_FIELDS) {
      // Only an omitted field falls back to the stored row. An explicit null
      // is a caller error and must reach the required-field rules below
      // instead of being silently replaced by a value that then gets written.
      if (values[key] === undefined) values[key] = stored[key];
    }
  }
  if (values.transfer_mode === undefined || values.transfer_mode === null || values.transfer_mode === "") {
    values.transfer_mode = "auto";
  }
  if (typeof values.cron === "string") values.cron = values.cron.trim();

  const errors = {};
  const providerRows = providersRepo.list(db);
  const providerIds = new Set(providerRows.map((row) => row.provider));
  const providersById = new Map(providerRows.map((row) => [row.provider, row]));
  const sourceAccount = values.source_account_id
    ? accountsRepo.get(db, Number(values.source_account_id))
    : null;
  const targetAccount = values.target_account_id
    ? accountsRepo.get(db, Number(values.target_account_id))
    : null;

  if (!values.source_provider) errors.source_provider = "请选择源服务商。";
  else if (!providerIds.has(values.source_provider)) errors.source_provider = "该服务商尚未上线。";
  if (!values.target_provider) errors.target_provider = "请选择目标服务商。";
  else if (!providerIds.has(values.target_provider)) errors.target_provider = "该服务商尚未上线。";

  if (!values.source_account_id) errors.source_account_id = "请选择源账号。";
  else if (!sourceAccount) errors.source_account_id = "源账号不存在。";
  else if (sourceAccount.provider !== values.source_provider) {
    errors.source_account_id = "源账号不属于所选服务商。";
  }
  if (!values.target_account_id) errors.target_account_id = "请选择目标账号。";
  else if (!targetAccount) errors.target_account_id = "目标账号不存在。";
  else if (targetAccount.provider !== values.target_provider) {
    errors.target_account_id = "目标账号不属于所选服务商。";
  }

  if (!values.name) errors.name = "请填写订阅名称。";
  if (!values.share_url) errors.share_url = "请填写分享链接。";
  // The same normalisation every file route applies: absolute, no `..`, no
  // backslash, no control characters. The leading-slash message is unchanged.
  if (!values.target_dir) {
    errors.target_dir = "请填写保存目录。";
  } else {
    try {
      values.target_dir = safeRemotePath(String(values.target_dir), { label: "保存目录" });
    } catch (error) {
      errors.target_dir = error.message;
    }
  }
  if (values.source_save_dir) {
    try {
      values.source_save_dir = safeRemotePath(String(values.source_save_dir), { label: "暂存目录" });
    } catch (error) {
      errors.source_save_dir = error.message;
    }
  }

  if (!TRANSFER_MODES.has(values.transfer_mode)) {
    errors.transfer_mode = "请选择有效的转存方式。";
  } else if (values.transfer_mode === "native") {
    const same = values.source_provider === values.target_provider
      && Number(values.source_account_id) === Number(values.target_account_id);
    if (!same) {
      errors.transfer_mode = "原生转存要求源与目标使用同一服务商、同一账号。跨盘或跨账号请选择中转或自动。";
    }
  }
  // `auto` resolves to relay whenever the source and target identity differ;
  // that path needs a relay dir just as much as an explicit relay.
  const sameIdentity = values.source_provider === values.target_provider
    && Number(values.source_account_id) === Number(values.target_account_id);
  const effectiveMode = values.transfer_mode === "auto"
    ? (sameIdentity ? "native" : "relay")
    : values.transfer_mode;
  if (effectiveMode === "relay" && !errors.source_save_dir
    && !String(values.source_save_dir ?? "").startsWith("/")) {
    errors.source_save_dir = "跨服务商或跨账号需要填写以 / 开头的暂存目录。";
  }

  // Spec §8.1: save-time validation must name the unhealthy provider or the
  // missing capability instead of accepting a row that can only fail at run
  // time. The registry is optional so repository-level callers and tests can
  // still apply the shape rules without adapter state.
  if (registry && typeof registry.can === "function") {
    const healthy = (provider, field) => {
      if (!provider || errors[field]) return null;
      const row = providersById.get(provider);
      if (!row) return null;
      if (row.status !== "ok") {
        const label = row.display_name ?? provider;
        errors[field] = `${field === "source_provider" ? "源" : "目标"}服务商${label}当前不可用（${row.status}），请先在服务商页恢复。`;
        return null;
      }
      return row;
    };
    const sourceRow = healthy(values.source_provider, "source_provider");
    const targetRow = healthy(values.target_provider, "target_provider");
    if (sourceRow) {
      const missing = ["share.probe", "share.transfer"].filter(
        (capability) => !registry.can(values.source_provider, capability),
      );
      if (effectiveMode === "relay" && !registry.can(values.source_provider, "own.download")) {
        missing.push("own.download");
      }
      if (missing.length) {
        errors.source_provider = `源服务商${sourceRow.display_name ?? values.source_provider}缺少能力：${missing.join("、")}。`;
      }
    }
    if (targetRow && effectiveMode === "relay") {
      // own.remove is intentionally not required: cleanup degrades with a
      // notified "source kept" result, so a missing capability is not fatal.
      const missing = ["own.upload", "own.mkdir"].filter(
        (capability) => !registry.can(values.target_provider, capability),
      );
      if (missing.length) {
        errors.target_provider = `目标服务商${targetRow.display_name ?? values.target_provider}缺少能力：${missing.join("、")}。`;
      }
    }
  }

  let nextRunAt = null;
  if (!values.cron) {
    errors.cron = "请填写 Cron 表达式。";
  } else {
    try {
      nextRunAt = nextRunMs(values.cron, Date.now());
    } catch {
      errors.cron = "Cron 表达式无效，请使用 5 段格式，例如 0 3 * * *。";
    }
  }

  return { errors, values, nextRunAt, effectiveMode };
}
