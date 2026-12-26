-- 目录浏览缓存：保存目录选择器先用缓存秒开，再后台刷新。
-- 每次点开选择器都去列一次网盘目录既慢又容易被百度限流，而目录树在两次编辑之间
-- 几乎不变，所以按 (provider, account, path) 存一条，带抓取时间由调用方判断新鲜度。
CREATE TABLE IF NOT EXISTS dir_cache (
  provider TEXT NOT NULL,
  account_id INTEGER NOT NULL,
  path TEXT NOT NULL,
  entries_json TEXT NOT NULL,
  fetched_at INTEGER NOT NULL,
  PRIMARY KEY (provider, account_id, path)
);
