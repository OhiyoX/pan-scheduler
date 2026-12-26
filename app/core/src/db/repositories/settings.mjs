export function get(db, key) {
  return db.prepare("SELECT value FROM settings WHERE key=?").get(key)?.value ?? null;
}

export function set(db, key, value) {
  db.prepare("INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    .run(key, String(value));
}

export function remove(db, key) {
  db.prepare("DELETE FROM settings WHERE key=?").run(key);
}
