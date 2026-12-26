// Kept in its own module so `layout.mjs` (shell) and `ui.mjs` (components) can
// both use it without importing each other.
export function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}
