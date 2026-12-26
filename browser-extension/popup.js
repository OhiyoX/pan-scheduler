import {
  PROVIDERS, formatCookies, missingCookie, originFor,
} from "./lib/cookies.mjs";

const DEFAULT_BASE_URL = "http://localhost:5277";
const DEFAULT_ACCOUNT_NAME = "main";
const STORAGE_KEY = "panSchedulerHelper";

const baseInput = document.querySelector("#base-url");
const nameInput = document.querySelector("#account-name");
const statusEl = document.querySelector("#status");

function setStatus(text, tone = "") {
  statusEl.textContent = text;
  if (tone) statusEl.dataset.tone = tone;
  else delete statusEl.dataset.tone;
}

function setProviderState(providerId, text, tone = "") {
  const el = document.querySelector(`[data-provider="${providerId}"] [data-state]`);
  if (!el) return;
  el.textContent = text;
  if (tone) el.dataset.tone = tone;
  else delete el.dataset.tone;
}

async function loadSettings() {
  const stored = await chrome.storage.local.get(STORAGE_KEY);
  const settings = stored[STORAGE_KEY] ?? {};
  baseInput.value = settings.baseUrl || DEFAULT_BASE_URL;
  nameInput.value = settings.accountName || DEFAULT_ACCOUNT_NAME;
}

async function saveSettings() {
  await chrome.storage.local.set({
    [STORAGE_KEY]: {
      baseUrl: baseInput.value.trim().replace(/\/+$/, ""),
      accountName: nameInput.value.trim(),
    },
  });
}

async function readCookies(providerId) {
  const provider = PROVIDERS[providerId];
  if (!provider) throw new Error("未知服务商");
  const batches = [];
  for (const domain of provider.domains) {
    batches.push(await chrome.cookies.getAll({ domain }));
  }
  for (const url of provider.urls) {
    batches.push(await chrome.cookies.getAll({ url }));
  }
  return batches.flat();
}

async function cookieFor(providerId) {
  const cookies = await readCookies(providerId);
  const missing = missingCookie(cookies, providerId);
  if (missing) {
    setProviderState(providerId, "未登录", "bad");
    throw new Error(missing);
  }
  setProviderState(providerId, "已读取", "ok");
  return formatCookies(cookies, providerId);
}

async function copyCookie(providerId) {
  const provider = PROVIDERS[providerId];
  const value = await cookieFor(providerId);
  await navigator.clipboard.writeText(value);
  setStatus(`已复制 ${provider.label} Cookie，请粘贴到账号表单。`, "ok");
}

function originOfBase() {
  const base = baseInput.value.trim().replace(/\/+$/, "");
  const origin = originFor(base);
  if (!origin) throw new Error("调度器地址无效，请填写完整的 http(s) 地址。");
  return { base, origin };
}

async function ensureOriginPermission(origin) {
  const origins = [`${origin}/*`];
  const has = await chrome.permissions.contains({ origins });
  if (has) return;
  const granted = await chrome.permissions.request({ origins });
  if (!granted) throw new Error("没有获得访问调度器的权限，无法自动填入。");
}

function accountsUrl(base) {
  return `${base.replace(/\/+$/, "")}/accounts`;
}

// Activating a tab closes the action popup and kills this script, so the tab
// stays in the background until the form has been filled.
async function findOrOpenAccountsTab(url) {
  const tabs = await chrome.tabs.query({});
  const existing = tabs.find((tab) => tab.url && tab.url.startsWith(url));
  if (existing) return existing;
  return chrome.tabs.create({ url, active: false });
}

async function waitForComplete(tabId, origin, timeoutMs = 10_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const tab = await chrome.tabs.get(tabId);
    if (tab.status === "complete" && tab.url && tab.url.startsWith(origin)) return tab;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error("账号页加载超时，请检查调度器地址。");
}

// The add-account form lives in a <template> until its drawer is opened; click
// the page's own trigger and wait for the cloned form.
async function fillAccountsForm(provider, name, cookie) {
  let form = document.querySelector('form[action="/accounts"]');
  if (!form) {
    const opener = document.querySelector('[data-drawer-open="new-account"]');
    if (opener) {
      opener.click();
      const started = Date.now();
      while (!form && Date.now() - started < 3000) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        form = document.querySelector('form[action="/accounts"]');
      }
    }
  }
  if (!form) return { ok: false, reason: "no-form" };

  const select = form.querySelector('select[name="provider"]');
  if (select) {
    select.value = provider;
    if (select.value !== provider) return { ok: false, reason: "no-provider" };
    select.dispatchEvent(new Event("change", { bubbles: true }));
  }

  const nameInput = form.querySelector('input[name="name"]');
  if (nameInput) nameInput.value = name;

  const cookieInput = form.querySelector('textarea[name="cookie"]');
  if (!cookieInput) return { ok: false, reason: "no-cookie-field" };
  cookieInput.value = cookie;
  cookieInput.dispatchEvent(new Event("input", { bubbles: true }));
  cookieInput.focus();
  cookieInput.scrollIntoView({ block: "center", behavior: "smooth" });

  return { ok: true };
}

async function fillCookie(providerId) {
  const provider = PROVIDERS[providerId];
  const { base, origin } = originOfBase();
  const name = nameInput.value.trim() || DEFAULT_ACCOUNT_NAME;
  const cookie = await cookieFor(providerId);

  await ensureOriginPermission(origin);
  const tab = await findOrOpenAccountsTab(accountsUrl(base));
  await waitForComplete(tab.id, origin);

  const [result] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: fillAccountsForm,
    args: [providerId, name, cookie],
  });

  if (!result?.result?.ok) {
    const reason = result?.result?.reason;
    if (reason === "no-form") {
      throw new Error("未找到账号表单；请先在调度器登录，并确认能打开「添加账号」抽屉。");
    }
    if (reason === "no-provider") {
      throw new Error(`调度器账号页没有 ${provider.label} 选项，请检查适配器是否已注册。`);
    }
    throw new Error("账号页结构已变化，未找到 Cookie 输入框。");
  }
  setStatus(`${provider.label} Cookie 已填入账号名“${name}”，请在页面确认后提交。`, "ok");
  await chrome.tabs.update(tab.id, { active: true });
  if (typeof tab.windowId === "number") {
    await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
  }
}

document.addEventListener("click", async (event) => {
  const button = event.target.closest("button[data-action]");
  if (!button) return;
  event.preventDefault();
  const action = button.dataset.action;
  const providerId = button.dataset.provider;
  const buttons = document.querySelectorAll("button");
  buttons.forEach((item) => { item.disabled = true; });
  setStatus("正在读取…");
  try {
    await saveSettings();
    if (action === "copy") await copyCookie(providerId);
    else if (action === "fill") await fillCookie(providerId);
    else throw new Error("未知操作");
  } catch (error) {
    setStatus(error?.message || String(error), "bad");
  } finally {
    buttons.forEach((item) => { item.disabled = false; });
  }
});

baseInput.addEventListener("change", saveSettings);
nameInput.addEventListener("change", saveSettings);

loadSettings().catch((error) => setStatus(error.message, "bad"));
