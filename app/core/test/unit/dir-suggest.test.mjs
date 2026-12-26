import test from "node:test";
import assert from "node:assert/strict";

import { rankDirs } from "../../src/domain/dir-suggest.mjs";

const DIRS = [
  "/",
  "/我的转存",
  "/纪录片/星球",
  "/纪录片/备份",
  "/电影/NEBULA 2021",
  "/电影/其他",
  "/TV/NEBULA",
  "/TV/Other Show",
];

test("a title in the name puts the matching directory first", () => {
  const ranked = rankDirs(DIRS, "NEBULA 2021 蓝光原盘");
  assert.equal(ranked[0], "/电影/NEBULA 2021", ranked.join(" | "));
  // The folder that only matches "NEBULA" still ranks, and unrelated folders
  // are dropped rather than padding the list.
  assert.ok(ranked.includes("/TV/NEBULA"));
  assert.ok(!ranked.includes("/纪录片/星球"), "no match, no suggestion");
});

test("cjk names rank on their own characters, not on a latin prefix", () => {
  const ranked = rankDirs(DIRS, "纪录片 星球 第二季");
  assert.equal(ranked[0], "/纪录片/星球", ranked.join(" | "));
});

test("punctuation and case do not get in the way", () => {
  assert.equal(rankDirs(DIRS, "nebula.2021")[0], "/电影/NEBULA 2021");
  assert.equal(rankDirs(DIRS, "ＳＨＯＷ")[0], "/TV/Other Show", "full-width latin folds onto ascii");
});

test("a shallow directory wins a tie, because it is the safer default", () => {
  const ranked = rankDirs(["/纪录片/星球/备份", "/纪录片/星球", "/纪录片"], "星球");
  // 备份 matches only through its parent, so the folder actually named 星球 wins.
  assert.equal(ranked[0], "/纪录片/星球");
  assert.deepEqual(rankDirs(["/A/星球/备份", "/B/星球"], "星球")[0], "/B/星球");
});

test("no match still offers somewhere to start instead of an empty list", () => {
  const ranked = rankDirs(DIRS, "完全不相干的东西");
  assert.ok(ranked.length > 0);
  assert.deepEqual(ranked, DIRS.slice(0, 5));
});

test("limit is honoured and the order is stable", () => {
  const many = Array.from({ length: 40 }, (_, i) => `/剧集/Show${i}`);
  const ranked = rankDirs(many, "Show", { limit: 3 });
  assert.equal(ranked.length, 3);
  assert.deepEqual(rankDirs(many, "Show", { limit: 3 }), rankDirs(many, "Show", { limit: 3 }));
});
