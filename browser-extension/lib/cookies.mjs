// Pure helpers shared by the popup and the unit tests.
export const PROVIDERS = {
  baidu: {
    label: "百度网盘",
    domains: ["baidu.com"],
    urls: ["https://pan.baidu.com/"],
    marker: "BDUSS",
    markerLabel: "BDUSS",
    names: [
      "BDUSS", "BDUSS_BFESS", "STOKEN", "STOKEN_BFESS",
      "PTOKEN", "PTOKEN_BFESS", "BAIDUID", "BAIDUID_BFESS",
      "PANWEB", "PANPSC",
    ],
    hostHints: ["pan.baidu.com"],
  },
  quark: {
    label: "夸克网盘",
    domains: ["quark.cn"],
    urls: ["https://pan.quark.cn/"],
    marker: "__puus",
    markerLabel: "__puus",
    names: ["__pus", "__puus", "__kp", "__kps", "__ktd", "__uid", "b-user-id"],
    hostHints: ["pan.quark.cn"],
  },
};

function domainScore(cookie, provider) {
  const domain = String(cookie.domain ?? "").replace(/^\./, "");
  return provider.hostHints.includes(domain) ? 2 : 1;
}

// Keep only the names this adapter needs, drop expired entries, and prefer the
// pan.* host when the same name exists on both the host and the parent domain.
export function selectCookies(cookies, providerId) {
  const provider = PROVIDERS[providerId];
  if (!provider) return [];
  const wanted = new Map(provider.names.map((name, index) => [name, index]));
  const now = Date.now() / 1000;
  const chosen = new Map();

  for (const cookie of Array.isArray(cookies) ? cookies : []) {
    if (!cookie || typeof cookie.name !== "string") continue;
    if (!wanted.has(cookie.name)) continue;
    if (cookie.expirationDate && cookie.expirationDate <= now) continue;
    const current = chosen.get(cookie.name);
    if (!current || domainScore(cookie, provider) > domainScore(current, provider)) {
      chosen.set(cookie.name, cookie);
    }
  }

  return [...chosen.values()].sort(
    (a, b) => wanted.get(a.name) - wanted.get(b.name),
  );
}

export function formatCookies(cookies, providerId) {
  return selectCookies(cookies, providerId)
    .map((cookie) => `${cookie.name}=${cookie.value}`)
    .join("; ");
}

export function missingCookie(cookies, providerId) {
  const provider = PROVIDERS[providerId];
  if (!provider) return "未知服务商";
  const present = new Set(selectCookies(cookies, providerId).map((cookie) => cookie.name));
  return present.has(provider.marker)
    ? null
    : `未检测到登录态（缺少 ${provider.markerLabel}），请先在浏览器登录 ${provider.label}`;
}

export function originFor(baseUrl) {
  try {
    const url = new URL(baseUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.origin;
  } catch {
    return null;
  }
}
