-- 触发条件搬上事件任务：任务说明「这件事什么时候该叫人」，目标只决定「叫谁」。
--
-- 语义与 scope 一致：目标上为 NULL = 继承任务，自己填了（0/1、条数）就用自己的。
-- 因此 wakers 的三个列必须允许 NULL，而 SQLite 不能 DROP NOT NULL —— 重建表。
-- wake_deliveries.waker_id 没有外键，所以重建 wakers 不影响投递历史。
ALTER TABLE wake_tasks ADD COLUMN on_saved INTEGER NOT NULL DEFAULT 1;
ALTER TABLE wake_tasks ADD COLUMN on_downloaded INTEGER NOT NULL DEFAULT 1;
ALTER TABLE wake_tasks ADD COLUMN min_items INTEGER NOT NULL DEFAULT 1;

CREATE TABLE wakers_new (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  name             TEXT    NOT NULL UNIQUE,
  description      TEXT,
  skill            TEXT,
  template         TEXT,
  kind             TEXT    NOT NULL CHECK (kind IN ('intercom','hermes','generic')),
  url              TEXT    NOT NULL,
  token_enc        TEXT,
  target           TEXT,
  headers_json     TEXT,
  -- NULL = 继承任务的对应字段。
  on_saved         INTEGER,
  on_downloaded    INTEGER,
  min_items        INTEGER,
  task_id          INTEGER REFERENCES wake_tasks(id) ON DELETE SET NULL,
  subscription_ids TEXT,
  tag_groups_json  TEXT,
  enabled          INTEGER NOT NULL DEFAULT 1,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL
);

INSERT INTO wakers_new(
  id,name,description,skill,template,kind,url,token_enc,target,headers_json,
  on_saved,on_downloaded,min_items,task_id,subscription_ids,tag_groups_json,enabled,created_at,updated_at
)
SELECT
  id,name,description,skill,template,kind,url,token_enc,target,headers_json,
  on_saved,on_downloaded,min_items,task_id,subscription_ids,tag_groups_json,enabled,created_at,updated_at
FROM wakers;

DROP TABLE wakers;
ALTER TABLE wakers_new RENAME TO wakers;
CREATE INDEX IF NOT EXISTS wakers_task ON wakers(task_id);
