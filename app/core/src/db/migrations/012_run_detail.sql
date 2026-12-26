-- 一次运行的逐条结果。items 只保留「这一条现在怎么样」，没有 run_id，
-- 也没有「这次运行何时保存」；重跑之前失败的行时 first_seen_at 还是旧的，
-- 所以按时间窗推断运行明细必然漏项。这张表让每次运行自己留档：
-- 这次发现了哪些文件、存到哪、下载到哪、为什么失败。

CREATE TABLE IF NOT EXISTS run_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  item_id INTEGER REFERENCES items(id) ON DELETE SET NULL,
  remote_key TEXT,
  name TEXT NOT NULL,
  size INTEGER NOT NULL DEFAULT 0,
  source_path TEXT,
  -- saved | relayed | skipped | failed
  outcome TEXT NOT NULL,
  -- 原生转存的目标路径；中转时是源盘中转副本的路径。
  saved_path TEXT,
  -- 中转的目标路径（目标网盘里的最终位置）。
  target_path TEXT,
  error TEXT,
  -- 异步任务只放 id：下载/中转的状态与本地路径以任务行为准，运行页实时 join。
  download_id INTEGER REFERENCES downloads(id) ON DELETE SET NULL,
  relay_id INTEGER REFERENCES relay_jobs(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS ix_run_items_run ON run_items(run_id, id);
CREATE INDEX IF NOT EXISTS ix_run_items_item ON run_items(item_id);

-- 0 = 这次运行早于逐条明细；1 = run_items 是完整记录（包括「本次 0 条」）。
-- 没有这个标记，就无法区分「新运行确实没有新文件」和「旧运行没有留档」。
ALTER TABLE runs ADD COLUMN detail_version INTEGER NOT NULL DEFAULT 0;
