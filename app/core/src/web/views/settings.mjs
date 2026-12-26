import { escapeHtml } from "./escape.mjs";
import { icon, page, pageBar } from "./ui.mjs";
import { PRODUCT_NAME, VERSION, buildTimeText, deployedText } from "./layout.mjs";
import { assetVersion } from "../../build-info.mjs";
import { build } from "../../build-info.mjs";

// Deliberately a stub, like the prototype: there is no per-instance settings
// store yet, and inventing toggles that nothing reads would be worse than
// saying so. The theme switch is real (it is stored in the browser).
// One line an operator can paste into a chat, commit included: 「上线了吗」 should
// be answerable from this page alone.
const versionLine = `v${build.version} · ${build.shortCommit}`;

export function settingsPage() {
  return page({
    narrow: true,
    bar: pageBar({ title: "设置" }),
    body: `<div class="banner amber">${icon("info")}<div>设置页目前是占位：监听目录、NAS 目标、并发与通知等仍由环境变量与 compose 决定。</div></div>
<div class="sect">
<div class="sect-h"><h2>外观</h2></div>
<div class="li card"><div class="grow"><b>主题</b><div class="help">快捷键 <kbd>t</kbd>；选择保存在本机浏览器。</div></div>
<button class="btn sm" type="button" data-act="theme">${icon("sun")}切换深浅色</button></div>
</div>
<div class="sect">
<div class="sect-h"><h2>关于</h2></div>
<div class="kv">
<div class="k">产品</div><div>${escapeHtml(PRODUCT_NAME)}</div>
<div class="k">版本</div><div class="row"><span class="mono" data-copy-text="${escapeHtml(versionLine)}">${escapeHtml(versionLine)}</span><button class="ibtn" type="button" data-copy-text="${escapeHtml(versionLine)}" aria-label="复制版本信息" title="复制版本信息">${icon("copy")}</button></div>
<div class="k">提交</div><div class="mono" data-copy-text="${escapeHtml(build.commit)}">${escapeHtml(build.commit)}</div>
<div class="k">构建时间</div><div>${escapeHtml(buildTimeText)}</div>
<div class="k">部署时间</div><div>${escapeHtml(deployedText)}</div>
<div class="k">资源版本</div><div class="mono">css ${escapeHtml(assetVersion("assets/app.css"))} · js ${escapeHtml(assetVersion("assets/app.js"))}</div>
<div class="k">当前页面</div><div class="mono" data-build-check data-state="checking">检查中…</div>
<div class="k">界面来源</div><div>docs/ui-proto（4px 栅格 · 13/14/16/20 字阶 · data-theme token）</div>
<div class="k">快捷键</div><div><kbd>?</kbd> 面板 · <kbd>/</kbd> 搜索 · <kbd>g</kbd> 后接字母跳转</div>
</div>
</div>
<div class="sect">
<div class="sect-h"><h2>仍然由部署决定</h2></div>
<div class="kv">
<div class="k">数据目录</div><div class="mono">DATA_DIR</div>
<div class="k">本地下载根</div><div class="mono">DOWNLOAD_ROOT</div>
<div class="k">上传上限</div><div class="mono">UPLOAD_MAX_BYTES</div>
<div class="k">并发</div><div>按账号串行（下载 / 中转各一条队列）</div>
</div>
</div>`,
  });
}
