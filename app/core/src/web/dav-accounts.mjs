// The virtual root of an all-accounts WebDAV credential is one folder per
// account. A folder has to be a single safe path segment and stable for the
// lifetime of the account name, so this is the only place that turns an
// account name into a WebDAV name.

const MAX_FOLDER_LENGTH = 80;
const UNSAFE = /[\/\\:*?"<>|\u0000-\u001f\u007f]/g;

function cleanName(name, id) {
  const text = String(name ?? "")
    .replace(UNSAFE, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_FOLDER_LENGTH)
    .trim();
  if (!text || text === "." || text === "..") return `账号 ${id}`;
  return text;
}

// `accounts` may be a repository result or a hand-built fixture. Keep the input
// order untouched: callers use the returned array only.
export function accountMounts(accounts) {
  const rows = [...(accounts ?? [])].sort((a, b) => Number(a.id) - Number(b.id));
  const used = new Set();
  return rows.map((account) => {
    const id = Number(account.id);
    const base = cleanName(account.name, id);
    let folder = base;
    if (used.has(folder.toLowerCase())) {
      folder = `${base} (${id})`;
      let suffix = 2;
      while (used.has(folder.toLowerCase())) {
        folder = `${base} (${id}-${suffix})`;
        suffix += 1;
      }
    }
    used.add(folder.toLowerCase());
    return {
      folder,
      name: String(account.name ?? ""),
      provider: String(account.provider ?? ""),
      accountId: id,
      status: String(account.status ?? ""),
    };
  });
}
