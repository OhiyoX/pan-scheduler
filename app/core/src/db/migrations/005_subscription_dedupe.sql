-- 订阅级去重开关：同一订阅里 md5 已保存过的文件不再转存。
-- 分享方自己的盘里常有「平铺 + 合集」两份同一套文件（实测 sampleShow 多占 6.47 GiB），
-- 打开后只保留先到的一份。
ALTER TABLE subscriptions ADD COLUMN dedupe_by_md5 INTEGER NOT NULL DEFAULT 0;
