-- When the hub last looked at a subscription's share (preview or run), separate
-- from when its content last changed: a share that has not changed still gets
-- checked every day, and a row that was never run must not look like "no data".
ALTER TABLE subscriptions ADD COLUMN last_checked_at INTEGER;
