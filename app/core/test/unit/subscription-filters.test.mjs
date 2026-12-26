import test from "node:test";
import assert from "node:assert/strict";
import { compileFilters, validateFilters } from "../../src/domain/subscription-filters.mjs";

test("no rules means everything is allowed", () => {
  const filter = compileFilters("{}");
  assert.equal(filter.active, false);
  assert.equal(filter.allows("/sampleShow/2024/x.pdf"), true);
});

test("exclude_dirs drops the whole subtree, including the directory itself", () => {
  const filter = compileFilters({ exclude_dirs: ["/sampleShow/广告"] });
  assert.equal(filter.allows("/sampleShow/广告/banner.jpg"), false);
  assert.equal(filter.allows("/sampleShow/广告"), false);
  // 前缀相近但不是子目录的不能误伤
  assert.equal(filter.allows("/sampleShow/广告2/banner.jpg"), true);
  assert.equal(filter.allows("/sampleShow/2024/x.pdf"), true);
});

test("include_dirs whitelists subtrees only", () => {
  const filter = compileFilters({ include_dirs: ["/sampleShow/2024年"] });
  assert.equal(filter.allows("/sampleShow/2024年/x.pdf"), true);
  assert.equal(filter.allows("/sampleShow/2023年/x.pdf"), false);
  assert.equal(filter.allows("/other/x.pdf"), false);
});

test("patterns match the whole relative path, not just the name", () => {
  const filter = compileFilters({ include_pattern: "\.pdf$", exclude_pattern: "试读|preview" });
  assert.equal(filter.allows("/sampleShow/2024年/x.pdf"), true);
  assert.equal(filter.allows("/sampleShow/2024年/x.jpg"), false);
  assert.equal(filter.allows("/sampleShow/2024年/preview.pdf"), false);
  assert.equal(filter.allows("/sampleShow/试读/x.pdf"), false);
});

test("apply_to can scope rules to one pipeline", () => {
  const filter = compileFilters({ exclude_pattern: "\.jpg$", apply_to: { transfer: true, download: false } });
  assert.equal(filter.allows("/a/b.jpg", "transfer"), false);
  assert.equal(filter.allows("/a/b.jpg", "download"), true);
});

test("a bad pattern is rejected instead of silently allowing everything", () => {
  assert.throws(() => compileFilters({ include_pattern: "([a-z" }), /不是合法的正则/);
  const result = validateFilters({ include_pattern: "([a-z" });
  assert.equal(result.ok, false);
  assert.match(result.errors.filters, /正则/);
});

test("validateFilters normalises paths and rejects contradictory input", () => {
  const ok = validateFilters({ include_dirs: ["sampleShow/2024年/"], exclude_dirs: [] });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.value.include_dirs, ["/sampleShow/2024年"]);
  const clash = validateFilters({ include_dirs: ["/a"], exclude_dirs: ["/a"] });
  assert.equal(clash.ok, false);
  assert.match(clash.errors.include_dirs, /既包含又排除/);
});

test("dirs given as a non-array are rejected, not coerced", () => {
  const result = validateFilters({ include_dirs: "/a" });
  assert.equal(result.ok, false);
  assert.match(result.errors.include_dirs, /数组/);
});
