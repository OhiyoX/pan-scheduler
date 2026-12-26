import { escapeHtml } from "./escape.mjs";
import {
  emptyState, formatTime, icon, page, pageBar, providerPill, st, tag,
} from "./ui.mjs";

// Every capability the manifests declare today, in Chinese. An unknown key is
// still printed (once, as the raw key) so a new capability is never hidden.
const CAPABILITY_LABELS = {
  "own.list": "文件浏览", "own.meta": "文件信息", "own.mkdir": "新建目录",
  "own.rename": "重命名", "own.copy": "复制", "own.remove": "删除",
  "own.recycle": "回收站", "own.share": "分享", "own.upload": "上传",
  "own.download": "下载",
  "share.probe": "分享探测", "share.transfer": "分享转存",
  "share.list": "分享列表", "share.create": "创建分享", "share.cancel": "取消分享",
  "share.subscribe": "原生订阅", "share.auto_transfer": "自动转存",
  "account.check": "账号检查",
  files: "文件", shares: "分享", recycle: "回收站", download: "下载",
  relay: "中转", subscribe: "订阅", upload: "上传", mkdir: "建目录",
  rename: "重命名", copy: "复制", remove: "删除", share: "分享",
  native: "原生转存",
};

// The capability list comes from the adapter manifest; an unknown key is
// printed as-is so a new capability never gets hidden by the UI.
function capabilityLabel(key) {
  return CAPABILITY_LABELS[key] ?? key;
}

export function providersPage({ providers, csrf }) {
  const cards = providers.map((row) => {
    const online = row.status === "ok";
    // A known capability shows its Chinese label plus the raw key; an unknown one
    // only prints the key, because repeating it twice says nothing.
    const capabilities = row.capabilities.length
      ? `<div class="caps">${row.capabilities.map((cap) => {
        const label = capabilityLabel(cap);
        const extra = label === cap ? "" : `<span class="muted mono">${escapeHtml(cap)}</span>`;
        return `<span class="cap"><span class="dot ok"></span>${escapeHtml(label)}${extra}</span>`;
      }).join("")}</div>`
      : `<div class="caps"><span class="cap off"><span class="dot"></span>未声明能力</span></div>`;
    return `<div class="vcard">
<div class="vh">${providerPill(row.provider)}<b>${escapeHtml(row.displayName)}</b><span class="grow"></span><span class="muted sm" data-check-result="prov-${escapeHtml(row.provider)}"></span>${online ? st("在线", "ok") : st("离线", "danger")}</div>
<div class="kv">
<div class="k">标识</div><div class="mono">${escapeHtml(row.provider)}</div>
<div class="k">版本</div><div>${row.version ? `v${escapeHtml(row.version)}` : `<span class="muted">未上报</span>`}</div>
<div class="k">心跳</div><div>${escapeHtml(formatTime(row.lastSeenAt))}</div>
<div class="k">延迟</div><div data-latency="prov-${escapeHtml(row.provider)}"><span class="muted">检查后显示</span></div>
<div class="k">能力</div><div>${row.capabilities.length} 项</div>
</div>
${row.error ? `<div class="banner danger">${escapeHtml(row.error)}</div>` : ""}
${capabilities}
<div class="row"><button class="btn sm" type="button" data-check-provider="${escapeHtml(row.provider)}" data-csrf="${escapeHtml(csrf)}">${icon("refresh")}检查</button></div>
</div>`;
  }).join("");

  return page({
    bar: pageBar({
      title: "服务商",
      count: providers.length,
      actions: `<a class="btn sm" href="/providers">${icon("refresh")}刷新</a>`,
    }),
    body: `<p class="lede">能力清单由 adapter 的 manifest 提供；离线时保留最后一次成功读取的结果。入口始终显示，缺能力时置灰并给出原因。</p>
${providers.length ? `<div class="vgrid">${cards}</div>` : emptyState({
      message: "还没有服务商",
      hint: "启动一个 adapter 容器后，注册表会在 60 秒内发现它并写入能力清单。",
      icon: "server",
    })}`,
  });
}
