-- 事件任务：一组「看同样的订阅、用同样的 skill 与模板」的唤醒目标。
--
-- 之前 scope 只能写在每个 waker 上：Pocket 和 Hermes 想盯同一批订阅，就得配两遍，
-- 改一次忘一处就有一边收不到或多收。任务把「看什么」和「发到哪」拆开：
-- 任务持 scope / skill / 模板，waker 挂在任务下，默认继承，自己填了就覆盖。
--
-- NULL 一律表示「继承任务」；任务上为 NULL 表示「不限定」。wakers 的既有行 task_id 为
-- NULL 且自带配置，行为完全不变。
CREATE TABLE IF NOT EXISTS wake_tasks (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  name             TEXT    NOT NULL UNIQUE,
  description      TEXT,
  skill            TEXT,
  template         TEXT,
  subscription_ids TEXT,
  tag_groups_json  TEXT,
  enabled          INTEGER NOT NULL DEFAULT 1,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL
);

ALTER TABLE wakers ADD COLUMN task_id INTEGER REFERENCES wake_tasks(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS wakers_task ON wakers(task_id);
