import test from "node:test";
import assert from "node:assert/strict";
import { searchPage } from "../../src/web/views/search.mjs";

// 搜索结果不是「建议」：它们是账号里真实存在的文件，所以行必须是可操作的。
// 这几条钉住「搜索页和文件页做同一件事」——同一批端点、同一套能力判断。
const hit = (index) => ({
  path: `/来自：小飞机/文件-${index}.mkv`,
  name: `文件-${index}.mkv`,
  size: 1024 ** 3 * index,
  isDir: false,
  mtime: 1_700_000_000_000,
  recorded: false,
});

const base = {
  tab: "search",
  q: "豆瓣",
  provider: "baidu",
  accountId: "1",
  accountName: "main",
  providers: [{ provider: "baidu", displayName: "百度网盘" }],
  accounts: [{ id: 1, provider: "baidu", name: "main" }],
  csrf: "csrf-token",
  caps: { rename: true, copy: true, share: true, download: true, remove: true },
  reasons: {},
  result: { keyword: "豆瓣", total: 2, truncated: false, hits: [hit(1), hit(2)] },
  page: 1,
  pageCount: 1,
  hitsTotal: 2,
  stats: {},
};

test("every search hit is selectable and has a row menu", () => {
  const html = searchPage(base);
  assert.match(html, /data-file-table/, "the table is one the selection engine knows");
  assert.equal((html.match(/class="row-select"/g) ?? []).length, 4, "表格与手机卡片各一行一个勾选框");
  assert.match(html, /class="mcards"/, "手机上卡片替代表格");
  assert.match(html, /data-select-all/, "表头能全选本页");
  assert.match(html, /template data-menu="menu-file-\/来自：小飞机\/文件-1\.mkv"/, "每行一个菜单模板");
});

test("the toolbar offers the same operations the file browser has", () => {
  const html = searchPage(base);
  for (const key of ["rename", "copy", "share", "download", "remove"]) {
    assert.match(html, new RegExp(`data-open-dialog="op-${key}"`), `${key} 可用`);
  }
  // 搜索页没有「当前目录」，所以新建目录/上传不出现——不是灰着给个点不动的按钮
  assert.doesNotMatch(html, /data-open-dialog="op-upload"/);
  assert.doesNotMatch(html, /data-open-dialog="op-mkdir"/);
  assert.doesNotMatch(html, /id="op-upload"/);
});

test("a capability the provider lacks disables the button and says why", () => {
  const html = searchPage({
    ...base,
    caps: { rename: true, copy: false, share: false, download: true, remove: false },
    reasons: { copy: "夸克不支持复制", remove: "删除需要人工验证" },
  });
  assert.match(html, /重命名 \/ 移动/, "能做的照常显示");
  assert.match(html, /disabled data-capability-disabled="1" title="夸克不支持复制"/);
  assert.match(html, /disabled data-capability-disabled="1" title="删除需要人工验证"/);
  // 菜单里也不该出现做不到的项（禁用的菜单项比没有更烦人）
  const menu = html.slice(html.indexOf('template data-menu="menu-file-'));
  assert.doesNotMatch(menu.slice(0, menu.indexOf("</template>")), /删除（移入回收站）/);
});

test("the index tab is operable too — it lists files, not links", () => {
  const html = searchPage({
    ...base,
    tab: "index",
    result: null,
    index: { rows: [hit(3)], total: 1 },
    stats: { rows: 1, dirs: 0, queries: 1 },
  });
  assert.match(html, /class="row-select"/);
  assert.match(html, /data-file-table/);
  assert.match(html, /data-open-dialog="op-rename"/);
  assert.match(html, /template data-menu="menu-file-/);
});

test("nothing is offered before there is anything to operate on", () => {
  const html = searchPage({ ...base, result: null });
  assert.doesNotMatch(html, /data-open-dialog="op-rename"/, "没结果就没有操作栏");
  assert.doesNotMatch(html, /id="op-remove"/, "也不再渲染一堆空对话框");
});
