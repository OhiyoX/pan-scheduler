-- 订阅标签与「按标签限定唤醒范围」。
--
-- 纯新增 + 默认值，不需要数据迁移：老订阅 tags_json 为空数组，等于没有标签；
-- 老 waker tag_groups_json 为 NULL，等于不按标签限定（与 subscription_ids 为 NULL 同义）。
ALTER TABLE subscriptions ADD COLUMN tags_json TEXT NOT NULL DEFAULT '[]';

-- 标签组是 DNF：外层 OR、内层 AND。例如 [["杂志"],["视频","4K"]]
-- 命中条件 = 订阅带「杂志」，或者同时带「视频」和「4K」。
ALTER TABLE wakers ADD COLUMN tag_groups_json TEXT;
