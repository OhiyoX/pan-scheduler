-- The WebDAV password has to be shown again on demand, so keep an AES-GCM
-- encrypted copy next to the scrypt hash. The hash stays the only thing the
-- gateway verifies; users.json never gets this column. Rows written before this
-- migration have no copy and must be rotated once before the password is
-- viewable again.
ALTER TABLE webdav_credentials ADD COLUMN password_enc TEXT;
