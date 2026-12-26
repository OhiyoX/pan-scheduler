import test from "node:test";
import assert from "node:assert/strict";
import { searchPage } from "../../src/web/views/search.mjs";

const hit = (index) => ({
  path: `/dir/file-${index}.mkv`,
  name: `file-${index}.mkv`,
  size: 1024 * index,
  isDir: false,
  mtime: 1_700_000_000_000,
  recorded: false,
});

const base = {
  tab: "search",
  q: "sample",
  provider: "baidu",
  accountId: "2",
  providers: [{ provider: "baidu", displayName: "百度网盘" }],
  accounts: [{ id: 2, provider: "baidu", name: "main" }],
};

test("a page of hits carries its pager, and the pager keeps the query", () => {
  const result = { keyword: "sample", total: 120, truncated: false, hits: Array.from({ length: 50 }, (_, i) => hit(i + 1)) };
  const html = searchPage({ ...base, result, page: 2, pageCount: 3, hitsTotal: 120 });

  assert.match(html, /第 2 \/ 3 页 · 共 120 条/);
  assert.match(html, /rel="prev" href="\/search\?[^"]*q=sample[^"]*"/, "上一页 keeps the keyword");
  // page 1 is the bare URL, so 上一页 must not carry a page of its own
  assert.doesNotMatch(html, /rel="prev" href="[^"]*page=2"/);
  assert.match(html, /rel="next"/, "there is a page after this one");
  // one page = 50 rows, not 120
  assert.equal((html.match(/class="file-row/g) ?? []).length, 50);
});

test("the first page has no 上一页 and the last has no 下一页", () => {
  const first = searchPage({ ...base, result: { keyword: "sample", total: 60, truncated: false, hits: [hit(1)] }, page: 1, pageCount: 2, hitsTotal: 60 });
  assert.doesNotMatch(first, /rel="prev"/);
  assert.match(first, /rel="next"/);

  const last = searchPage({ ...base, result: { keyword: "sample", total: 60, truncated: false, hits: [hit(1)] }, page: 2, pageCount: 2, hitsTotal: 60 });
  assert.match(last, /rel="prev"/);
  assert.doesNotMatch(last, /rel="next"/);
});

test("a single page of results shows no pager at all", () => {
  const html = searchPage({ ...base, result: { keyword: "sample", total: 3, truncated: false, hits: [hit(1), hit(2), hit(3)] }, page: 1, pageCount: 1, hitsTotal: 3 });
  assert.doesNotMatch(html, /class="pager"/);
});

test("the index says when it is showing a capped window", () => {
  const index = { rows: [hit(1), hit(2)], total: 2565 };
  const html = searchPage({ ...base, tab: "index", index, stats: { rows: 2565, dirs: 10, queries: 4 } });
  assert.match(html, /只列最近 2 条（共 2565）/);
});
