import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { searchPage } from "../../src/web/views/search.mjs";
import { auditPage } from "../../src/web/routes/audit.mjs";
import { fileOpsDialogs } from "../../src/web/views/file-table.mjs";

// 2026-12-25 v2.13.3 mobile polish: phone-only layout, touch targets and press
// motion. These pin the rules that keep data-heavy strips from clipping on a
// 320–390 px screen and keep every control reachable with a thumb.

const here = dirname(fileURLToPath(import.meta.url));
const css = readFileSync(join(here, "../../src/web/assets/app.css"), "utf8");

function mediaBlocks(predicate) {
  const out = [];
  let at = 0;
  while ((at = css.indexOf("@media", at)) !== -1) {
    const open = css.indexOf("{", at);
    const head = css.slice(at, open);
    if (!(typeof predicate === "function" ? predicate(head) : predicate.test(head))) {
      at = open + 1;
      continue;
    }
    let depth = 0;
    for (let i = open; i < css.length; i += 1) {
      if (css[i] === "{") depth += 1;
      else if (css[i] === "}") {
        depth -= 1;
        if (depth === 0) {
          out.push(css.slice(open + 1, i));
          at = i + 1;
          break;
        }
      }
    }
  }
  return out;
}

const mobile = mediaBlocks((head) => /max-width:\s*720px/.test(head)).join("\n");
const narrow = mediaBlocks((head) => /max-width:\s*360px/.test(head)).join("\n");
const coarse = mediaBlocks((head) => /pointer:\s*coarse/.test(head)).join("\n");
const noPref = mediaBlocks((head) => /prefers-reduced-motion:\s*no-preference/.test(head)).join("\n");
const reduce = mediaBlocks((head) => /prefers-reduced-motion:\s*reduce/.test(head)).join("\n");

test("search recent queries use touch cards on phones and hide the wide table", () => {
  const base = {
    tab: "search", q: "sampleShow", provider: "baidu", accountId: "1", providers: [], accounts: [],
    csrf: "c", caps: {}, reasons: {}, stats: {}, result: null,
  };
  const recent = [
    { keyword: "sampleShow", asked_at: 1_700_000_000_000, returned: 3, total: 5, truncated: false, error: null, source: "search" },
    { keyword: "sweepword", asked_at: 1_700_100_000_000, returned: 500, total: 500, truncated: true, error: null, source: "sweep" },
    { keyword: "broken", asked_at: 1_700_200_000_000, returned: 0, total: null, truncated: false, error: "boom", source: "search" },
  ];
  const html = searchPage({ ...base, recent });
  const start = html.indexOf("最近的查询");
  assert.ok(start > -1, "recent queries section rendered");
  const block = html.slice(start, html.indexOf("</section>", start) > -1 ? html.indexOf("</section>", start) : undefined);
  assert.match(block, /<div class="tw hide-m">/, "the desktop table is hidden on a phone");
  assert.match(block, /<div class="mcards recent-cards">/, "cards replace the table");
  assert.match(block, /<a class="mc click" href="\/search\?[^"]*q=sampleShow"/, "each recent query is a full-row link");
  assert.match(block, /返回 3/);
  assert.match(block, /服务端总数 5/);
  assert.match(block, /扫描/);
  assert.match(block, /打满/);
  assert.match(block, /失败/);
});

test("audit result tabs wrap on phones instead of hiding the last filter", () => {
  const html = auditPage({
    rows: [], total: 0,
    query: { action: "", actor: "", result: "", page: 1 },
    counts: {}, csrf: "c",
  });
  assert.match(html, /<div class="seg" role="tablist" aria-label="按结果筛选" data-tab-group="audit-result">/);
  const wrapRule = css.split("}").find((rule) => rule.includes('[data-tab-group="audit-result"]')) ?? "";
  assert.ok(wrapRule.includes('[data-tab-group="dl-state"]'), "joins the shared wrapping strip rule");
  assert.ok(wrapRule.includes("flex-wrap:wrap"), "the matching rule wraps");
});

test("mobile hints wrap, pickers align left, inputs avoid iOS zoom, and tap highlight is replaced", () => {
  const statHint = css.match(/\.stat \.d\{([^}]*)\}/)?.[1] ?? "";
  assert.ok(statHint, "stat hint rule exists");
  assert.doesNotMatch(statHint, /white-space\s*:\s*nowrap/, "the hint no longer truncates a warning");
  assert.doesNotMatch(statHint, /text-overflow\s*:\s*ellipsis/);
  assert.match(statHint, /overflow-wrap:anywhere/);
  assert.match(statHint, /word-break:keep-all/);
  assert.match(statHint, /line-height:18px/);
  assert.match(mobile, /\.toolbar:has\(> \.subpick\) > \.grow\{display:none\}/, "the hidden spacer no longer pushes the picker right");
  assert.match(mobile, /\.inp,\.inp\.sm,\.sel,\.sel\.sm,\.pick-btn,\.pick\.sm \.pick-btn,\.search input,textarea\.inp,\.dir-browser \.dir-search\{font-size:16px\}/);
  assert.match(css, /html\{-webkit-tap-highlight-color:transparent\}/);
  assert.match(css, /a,button,summary,label\{touch-action:manipulation\}/);
  assert.match(mobile, /\.kv \.row\{gap:var\(--s1\)\}/, "version copy stays on its line at 320");
  assert.match(narrow, /\.li\.card\{flex-wrap:wrap;row-gap:var\(--s2\)\}/);
});

test("coarse pointers get 44px hit areas for checkboxes, tabs, breadcrumbs, reveal and pickers", () => {
  assert.match(coarse, /\.checkbox-hit::after\{[^}]*width:44px;height:44px/);
  assert.match(coarse, /\.reveal-code\{[^}]*min-height:44px/);
  assert.match(coarse, /\.filenav \.ni::after\{[^}]*height:44px/);
  assert.match(coarse, /\.crumbs a::after\{[^}]*height:44px/);
  assert.match(coarse, /\.pick-panel \.mi\{min-height:44px\}/);
  assert.match(coarse, /\.seg button,\.seg a\{min-width:44px\}/);
  assert.match(coarse, /\.chk,\.checkbox\{min-height:44px;align-items:center;padding:10px var\(--s2\)\}/);
  assert.match(coarse, /\.wake-advanced>summary\{min-height:44px;padding-block:12px\}/);
  assert.match(coarse, /\.dir-name,\.dir-enter,\.crumb\{min-height:44px/);
  assert.match(coarse, /\.dir-enter\{min-width:44px;justify-content:center\}/);
});

test("wake tasks flatten to one card on phones; add forms read as dashed rows", () => {
  assert.match(mobile, /\.wake-task-group\{border:1px solid var\(--line\);border-radius:var\(--r2\);background:var\(--pane\);box-shadow:var\(--shadow-sm\)\}/);
  assert.match(mobile, /\.wake-task-group>\.wake-task\{border:0;border-radius:0;background:transparent;box-shadow:none\}/);
  assert.match(mobile, /\.wake-task-group>\.wake-children\{margin:0;padding:0 var\(--s3\) var\(--s2\);border-left:0;border-top:1px solid var\(--line\);gap:0\}/);
  assert.match(mobile, /\.wake-children \.wake-sub\{border:0;border-radius:0;background:transparent;box-shadow:none\}/);
  assert.match(mobile, /\.wake-new\{border-style:dashed;background:transparent;box-shadow:none\}/);
  assert.match(mobile, /\.wake-new\[open\]\{border-style:solid;background:var\(--pane\);box-shadow:var\(--shadow-sm\)\}/);
});

test("mobile modal keeps the safe-area inset and press motion respects reduced motion", () => {
  assert.match(mobile, /\.modal,? ?dialog\.modal\[open\]\{bottom:calc\(16px \+ env\(safe-area-inset-bottom\)\)\}|\.modal\{top:auto;bottom:calc\(16px \+ env\(safe-area-inset-bottom\)\)\}/);
  assert.match(mobile, /\.mnav a\.on \.i,\.mnav button\.on \.i\{color:var\(--accent-tx\)\}/);
  assert.match(mobile, /\.mc\.click:active\{background:var\(--sel\)\}/);
  assert.match(noPref, /\.mc\.click:active\{transform:scale\(\.995\)\}/);
  assert.match(noPref, /\.mnav a:active \.i,\.mnav button:active \.i\{transform:scale\(\.92\)\}/);
  assert.match(reduce, /\.mc\.click,\.mnav a,\.mnav button,\.mnav \.i\{transition:none;animation:none\}/);
  assert.match(reduce, /\.mc\.click:active,\.mnav a:active \.i,\.mnav button:active \.i\{transform:none\}/);
});

test("the file remove dialog submits with the danger button, not the primary one", () => {
  const html = fileOpsDialogs({
    csrf: "c", provider: "baidu", accountId: 1, dir: "/", caps: { remove: true },
  });
  assert.match(html, /id="op-remove"[\s\S]*class="btn danger" type="submit">删除<\/button>/);
  assert.doesNotMatch(html, /id="op-remove"[\s\S]*class="btn primary" type="submit">删除/);
});
