-- The adapter reports a manifest version; store it so the provider page can
-- show what build answered, instead of guessing from the capability list.
ALTER TABLE providers ADD COLUMN version TEXT;
