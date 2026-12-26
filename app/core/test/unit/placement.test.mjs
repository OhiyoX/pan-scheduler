import test from "node:test";
import assert from "node:assert/strict";
import {
  CONTAINER_DIRS, PLACEMENT_ALGORITHM, buildPlacementIndex, placeFile,
} from "../../src/domain/placement.mjs";

// A tiny alphabet shelf: three siblings already filed, and the new file is the
// next letter. This is the case the owner described.
function alphabetIndex() {
  return buildPlacementIndex([
    { name: "a.pdf", saved_path: "/字母表/a.pdf" },
    { name: "b.pdf", saved_path: "/字母表/b.pdf" },
    { name: "c.pdf", saved_path: "/字母表/c.pdf" },
  ]);
}

test("the next letter lands on the shelf that already holds the alphabet", () => {
  const out = placeFile("d.pdf", alphabetIndex());
  assert.equal(out.algorithm, PLACEMENT_ALGORITHM);
  assert.equal(out.candidates[0].dir, "/字母表");
  assert.equal(out.candidates[0].signals.lex, "tail");
  assert.ok(out.candidates[0].score > 0);
  assert.equal(out.coverage.dirs, 1, "coverage says how many directories took part");
});

test("a full-width name still matches its ASCII series", () => {
  const index = buildPlacementIndex([
    { name: "SAMPLE 2022年 10月号.pdf", saved_path: "/杂志/SAMPLE 2022年 10月号.pdf" },
    { name: "SAMPLE 2022年 11月号.pdf", saved_path: "/杂志/SAMPLE 2022年 11月号.pdf" },
  ]);
  const out = placeFile("ＳＡＭＰＬＥ 2022年 12月号.pdf", index);
  assert.equal(out.candidates[0].dir, "/杂志");
  assert.ok(out.candidates[0].signals.series > 0.5, JSON.stringify(out.candidates[0].signals));
});

test("a year alone does not move a file into another magazine's year folder", () => {
  const index = buildPlacementIndex([
    { name: "Sample issue 2022年 10月号.pdf", saved_path: "/Sample issue/2022年/Sample issue 2022年 10月号.pdf" },
    { name: "NEBULA 2022年 10月号.pdf", saved_path: "/NEBULA/2022年/NEBULA 2022年 10月号.pdf" },
  ]);
  const out = placeFile("Sample issue 2022年 11月号.pdf", index);
  assert.equal(out.candidates[0].dir, "/Sample issue/2022年", "the series beats the shared year");
});

test("a large unrelated folder does not win just because it has more files", () => {
  const rows = [];
  for (let i = 0; i < 1500; i += 1) rows.push({ name: `random-${i}.dat`, saved_path: `/收件箱/random-${i}.dat` });
  for (let i = 0; i < 3; i += 1) rows.push({ name: `episode-0${i}.mkv`, saved_path: `/剧集/episode-0${i}.mkv` });
  const out = placeFile("episode-03.mkv", buildPlacementIndex(rows));
  assert.equal(out.candidates[0].dir, "/剧集");
});

test("a name with nothing to match yields no candidates instead of a guess", () => {
  const empty = buildPlacementIndex([]);
  for (const name of ["d", "2022", "README", ".gitignore"]) {
    const out = placeFile(name, empty);
    assert.deepEqual(out.candidates, [], name);
    assert.equal(out.algorithm, PLACEMENT_ALGORITHM);
  }
});

test("the general-purpose containers are never candidates", () => {
  for (const dir of CONTAINER_DIRS) {
    const index = buildPlacementIndex([{ name: "a.pdf", saved_path: `${dir}/a.pdf` }]);
    const out = placeFile("b.pdf", index);
    assert.ok(!out.candidates.some((candidate) => candidate.dir === dir), dir);
  }
});

test("sorting inside an unrelated shelf is not evidence", () => {
  // Measured on the real drive: a short readme that happens to sort between two
  // filenames got offered a folder it has nothing to do with, because "inside"
  // alone scored 35. Inside only counts when the shelf holds related names.
  const index = buildPlacementIndex([
    { name: "Aa-notes.txt", saved_path: "/不相关/Aa-notes.txt" },
    { name: "Zz-notes.txt", saved_path: "/不相关/Zz-notes.txt" },
  ]);
  assert.deepEqual(placeFile("必读 选择库文件前请务必看说明", index).candidates, []);
  // Sorts between Aa and Zz, shares no word with either: still no candidate.
  assert.deepEqual(placeFile("Mm-diary.txt", index).candidates, []);
  // A related name still qualifies, inside or not.
  assert.equal(placeFile("Aa-notes-2.txt", index).candidates[0]?.dir, "/不相关");
});

test("the same input gives the same order every time", () => {
  const index = alphabetIndex();
  const first = JSON.stringify(placeFile("d.pdf", index));
  for (let i = 0; i < 10; i += 1) {
    assert.equal(JSON.stringify(placeFile("d.pdf", index)), first);
  }
});

test("a tie goes to the folder with more evidence, then the shallower one", () => {
  const index = buildPlacementIndex([
    { name: "x-01.mkv", saved_path: "/深/层/系列/x-01.mkv" },
    { name: "x-01.mkv", saved_path: "/系列/x-01.mkv" },
    { name: "x-02.mkv", saved_path: "/系列/x-02.mkv" },
  ]);
  const out = placeFile("x-03.mkv", index);
  assert.equal(out.candidates[0].dir, "/系列", "two siblings beat one, and shallower breaks the tie");
});

test("rows without a saved_path are ignored, not treated as a directory", () => {
  const index = buildPlacementIndex([
    { name: "a.pdf", saved_path: null },
    { name: "b.pdf", saved_path: "/字母表/b.pdf" },
  ]);
  assert.equal(index.count, 1);
  assert.equal(placeFile("c.pdf", index).candidates[0].dir, "/字母表");
});
