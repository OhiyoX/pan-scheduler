-- Where a file *would* land, and where it was decided to land.
--
-- These are two different facts and they must not share a column: a suggestion is
-- computed (and recomputed) by the ranking algorithm and belongs to the machine;
-- save_target is a decision taken by a person or an agent, and recomputing
-- suggestions must never silently overwrite it. The row also records which
-- algorithm produced the suggestion, so a result from last week can still be
-- explained after the ranking changes.
ALTER TABLE items ADD COLUMN placement_dir TEXT;
ALTER TABLE items ADD COLUMN placement_score INTEGER;
ALTER TABLE items ADD COLUMN placement_reason TEXT;    -- JSON: per-signal breakdown, rendered as-is
ALTER TABLE items ADD COLUMN placement_algorithm TEXT; -- e.g. "relevance-v1"
ALTER TABLE items ADD COLUMN save_target TEXT;         -- the accepted destination (NULL = follow the subscription)
ALTER TABLE items ADD COLUMN save_target_by TEXT;      -- 'human' | 'agent:<label>'
ALTER TABLE items ADD COLUMN save_target_at INTEGER;

-- off | suggest | apply.  'suggest' is the default because the owner's rule is
-- that the machine proposes and a person or agent decides: with this default the
-- deploy changes no file's destination at all.
ALTER TABLE subscriptions ADD COLUMN placement_mode TEXT NOT NULL DEFAULT 'suggest';

-- Which ordering produced a search result, so the page can say it out loud
-- instead of presenting an order as if it were inherent.
ALTER TABLE drive_queries ADD COLUMN order_algorithm TEXT;
