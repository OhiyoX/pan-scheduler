-- 按 token 的授权：能力白名单 + 时间窗（语义对齐 mcp-admin-kit 的 guard）。
-- 两列都为空 = 该 token 保持旧行为（全部工具、无时间限制），所以升迁移不改存量语义。
ALTER TABLE tokens ADD COLUMN capabilities_json TEXT;
ALTER TABLE tokens ADD COLUMN window_json TEXT;
