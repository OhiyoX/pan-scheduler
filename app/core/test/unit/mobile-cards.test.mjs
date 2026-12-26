import test from "node:test";
import assert from "node:assert/strict";
import { tokensPage } from "../../src/web/views/tokens.mjs";
import { relaysPage } from "../../src/web/views/relays.mjs";
import { accountsPage } from "../../src/web/views/accounts.mjs";
import { contentsBlock } from "../../src/web/views/subscriptions.mjs";

// 手机卡片要能替代表格：折到 390px 宽时列头没了，卡片里少一个字段就等于那一列
// 消失。这两条把「卡片覆盖表格的每一列」钉住，避免下次加列只加表格。
function cardsOf(html) {
  const start = html.indexOf('<div class="mcards">');
  assert.ok(start > -1, "the page renders a card list");
  return html.slice(start, html.indexOf('<div class="tw', start));
}

test("the token card carries every column the table has", () => {
  const html = tokensPage({
    csrf: "c",
    tokens: [{
      id: 3,
      label: "MCP · Cursor",
      prefix: "sched_ab12",
      role: "agent",
      revoked_at: null,
      created_at: 1_700_000_000_000,
      last_used_at: 1_700_100_000_000,
    }],
  });
  const cards = cardsOf(html);
  assert.match(cards, /MCP · Cursor/, "标签");
  assert.match(cards, /sched_ab12…/, "前缀");
  assert.match(cards, /#3/, "ID");
  assert.match(cards, /最近使用/, "最近使用（表格有这一列，卡片以前没有）");
  assert.match(cards, /2023-11-1[45] /, "最近使用的具体时间");
});

test("the relay card carries the route direction and the target path", () => {
  const html = relaysPage({
    csrf: "c",
    rows: [{
      id: 7,
      sourceText: "百度网盘 · main",
      targetText: "夸克 · backup",
      source_account_id: 1,
      target_account_id: 2,
      target_path: "/中转/电影/ep01.mkv",
      state: "uploading",
      bytes_done: 1024 ** 3,
      bytes_total: 2 * 1024 ** 3,
      error: null,
      updated_at: 1_700_000_000_000,
    }],
  });
  const cards = cardsOf(html);
  assert.match(cards, /百度网盘 · main/, "源");
  assert.match(cards, /→ 夸克 · backup/, "目标（表格在副行里，卡片以前丢了）");
  assert.match(cards, /\/中转\/电影\/ep01\.mkv/, "目标路径（表格有这一列，卡片以前没有）");
  assert.match(cards, /1\.00 GiB\/2\.00 GiB/, "已下/总");
});

test("the account card carries 最近检查 like the table does", () => {
  const html = accountsPage({
    csrf: "c",
    providers: [{ provider: "baidu", displayName: "百度网盘", capabilities: [] }],
    accounts: [{
      id: 2,
      provider: "baidu",
      name: "main",
      status: "ok",
      quota_total: 2 * 1024 ** 4,
      quota_used: 1024 ** 4,
      last_checked_at: 1_700_100_000_000,
      provider_meta_json: "{}",
    }],
  });
  const cards = cardsOf(html);
  assert.match(cards, /main/, "账号");
  assert.match(cards, /百度网盘/, "服务商");
  assert.match(cards, /正常/, "状态");
  assert.match(cards, /最近检查/, "最近检查（表格有这一列，卡片以前没有）");
});

test("the subscription contents card carries the folder and file names", () => {
  const html = contentsBlock(
    { id: 1, name: "F. 《SAMPLE》（17-25年）", target_provider: "baidu", target_account_id: 1 },
    {
      filter: "all",
      summary: { total: 2, saved: 1, downloaded: 1, failed: 0 },
      lastRunAt: 1_700_000_000_000,
      dir: "/",
      crumbs: [],
      dirs: [{ path: "/闲鱼", name: "闲鱼", count: 118 }],
      files: [{
        path: "/闲鱼/a.pdf", name: "a.pdf", size: 1024, is_dir: false,
        remote_key: "k1", save_status: "saved", download_status: "done",
        first_seen_at: 1_700_000_000_000, mtime: null,
      }],
      counts: { all: 1, new: 0, downloaded: 1, failed: 0 },
      csrf: "c",
      flagsOf: () => "downloaded",
    },
  );

  assert.match(html, /class="tw hide-m"/, "the table is hidden on a phone");
  assert.match(html, /class="mcards"/, "cards replace it");
  assert.match(html, /闲鱼/, "the folder name is readable");
  assert.match(html, /data-dir-scope="\/闲鱼"/, "a folder card is a selectable scope");
  assert.match(html, /a\.pdf/, "the file name is readable");
  assert.match(html, /data-open-drawer="file-\/闲鱼\/a\.pdf"/, "a file card opens the same drawer");
  assert.match(html, /已转存/);
  assert.match(html, /已下载/);
});
