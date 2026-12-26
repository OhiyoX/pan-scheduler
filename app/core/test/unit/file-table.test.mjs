import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fileDrawer, fileRow, fileTable } from "../../src/web/views/file-table.mjs";

const views = join(dirname(fileURLToPath(import.meta.url)), "../../src/web/views");

test("a file row is the same row on every screen", () => {
  const row = fileRow(
    { path: "/a/b.mkv", name: "b.mkv", size: 2048, is_dir: false, mtime: 1_700_000_000_000 },
    { attrs: 'data-open-drawer="file-/a/b.mkv"', remoteKey: "rk-9", extraCells: [{ label: "转存", html: "已转存" }] },
  );

  assert.match(row, /class="file-row click"/, "a row with a drawer is clickable");
  assert.match(row, /data-path="\/a\/b\.mkv"/);
  assert.match(row, /data-remote-key="rk-9"/, "the key a POST needs rides on the row");
  assert.match(row, /class="row-select"/, "the selection checkbox is part of the row");
  assert.match(row, /data-label="大小"[^>]*>2\.00 KiB/, "size is rendered by the shared row");
  assert.match(row, /data-label="转存">已转存/, "a page adds its own trailing cells");
});

test("a folder row opens instead of downloading, and has no empty size cell", () => {
  const row = fileRow(
    { path: "/a", name: "a", is_dir: true },
    { hrefFor: (path) => `/files?path=${encodeURIComponent(path)}` },
  );
  assert.match(row, /<a href="\/files\?path=%2Fa">a<\/a>/, "a folder links into itself");
  assert.match(row, /data-isdir="1"/);
  assert.match(row, /data-label="大小"[^>]*>—/, "a folder shows a dash, not 0 B");
});

test("the table shell owns the selection column and the sortable header", () => {
  const html = fileTable({
    attrs: 'data-file-table',
    sortDefault: "3:desc",
    columns: [
      { label: "名称", sort: 1 },
      { label: "大小", sort: 3, cls: "c100" },
    ],
    rows: "<tr><td>x</td></tr>",
  });
  assert.match(html, /data-file-table data-sort-default="3:desc"/);
  assert.match(html, /<th class="select-cell">[\s\S]*data-select-all/, "select-all lives in the header");
  assert.match(html, /<th class="sortable" data-sort="1"/, "a sortable header carries its column index");
  assert.match(html, /data-col-min="160"/, "the name column never collapses to an icon");
  assert.match(html, /<th class="sortable c100" data-sort="3"/, "widths stay classes, never inline style");
  assert.doesNotMatch(html, /style="/);
});

test("an empty listing shows the page's empty state, not a bare table", () => {
  const html = fileTable({ columns: [{ label: "名称", sort: 1 }], rows: "", empty: "<div>没有条目</div>" });
  assert.match(html, /没有条目/);
  assert.doesNotMatch(html, /<thead>/, "no header over nothing");
});

test("the drawer shows the facts and only the actions the caller can honour", () => {
  const plain = fileDrawer({ path: "/a/b.mkv", name: "b.mkv", size: 1024 });
  assert.match(plain, /<template data-drawer="file-\/a\/b\.mkv">/);
  assert.match(plain, /路径/);
  assert.match(plain, /data-copy-text="\/a\/b\.mkv"/, "复制路径 is always there");
  assert.doesNotMatch(plain, /items\/transfer/, "search results have no subscription action");

  const owned = fileDrawer(
    { path: "/a/b.mkv", name: "b.mkv", size: 1024 },
    { provider: "baidu", accountId: 2, csrf: "t", caps: { download: true }, extraActions: "<form data-items-form></form>" },
  );
  assert.match(owned, /action="\/files\/download"/);
  assert.match(owned, /data-items-form/, "a subscription adds its own action");
});

test("the three listing pages all build on the shared component", () => {
  for (const file of ["files.mjs", "subscriptions.mjs", "search.mjs"]) {
    const source = readFileSync(join(views, file), "utf8");
    assert.match(source, /from "\.\/file-table\.mjs"/, `${file} uses the shared file table`);
    // No page hand-writes its own sortable header: that is how three listings
    // drifted apart before.
    assert.doesNotMatch(source, /<th[^>]*data-sort="\d"/, `${file} does not hand-write sortable headers`);
  }
  // The listings must ask the shared row for their rows. (subscriptions.mjs also
  // renders the native-import list, which is a list of subscriptions, not files.)
  for (const file of ["files.mjs", "subscriptions.mjs", "search.mjs"]) {
    const source = readFileSync(join(views, file), "utf8");
    assert.match(source, /fileRow\(/, `${file} renders rows through fileRow`);
  }
});
