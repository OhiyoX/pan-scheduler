// "Where would this file go if someone filed it properly?" — the ranking half.
//
// This module only proposes. It is a pure function of a name and an index of
// directories that already exist, it never touches the network or the clock, and
// it returns the score *with its per-signal breakdown plus the algorithm id*. The
// owner's rule is that results stay neutral: no "strong/weak/recommended" labels,
// just an order and the arithmetic that produced it, so a person or an agent can
// look at it and decide.
import { posix } from "node:path";

export const PLACEMENT_ALGORITHM = "relevance-v1";

// Folders that accept anything: picking one is the same as not filing at all.
export const CONTAINER_DIRS = new Set([
  "/", "/我的转存", "/我的资源", "/我的电脑", "/我的分享", "/我的文档", "/下载",
]);

// Extensions carry no subject matter; keeping them would make every PDF look like
// every other PDF.
const EXTENSIONS = new Set([
  "pdf", "epub", "mobi", "azw3", "txt", "zip", "rar", "7z", "tar", "gz", "iso", "psd", "ai", "ens",
  "mkv", "mp4", "avi", "mov", "wmv", "flv", "ts", "srt", "ass", "mp3", "flac", "wav", "m4a",
  "jpg", "jpeg", "png", "webp", "gif", "bmp", "tif", "tiff", "heic", "dmg", "exe", "apk",
]);

const COLLATOR = new Intl.Collator("zh-Hans-CN", { numeric: true, sensitivity: "base" });

function stemOf(name) {
  const base = String(name ?? "").split("/").pop() ?? "";
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(0, dot) : base;
}

// NFKC folds full-width latin onto ASCII before matching, so "ＳＡＭＰＬＥ" meets "SAMPLE".
export function normalize(text) {
  return String(text ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{Letter}\p{Number}]+/gu, " ")
    .trim();
}

export function tokensOf(name) {
  return normalize(stemOf(name))
    .split(" ")
    .filter((token) => token && !EXTENSIONS.has(token));
}

function dice(a, b) {
  if (!a.length || !b.length) return 0;
  const left = new Set(a);
  const right = new Set(b);
  let shared = 0;
  for (const token of left) if (right.has(token)) shared += 1;
  return (2 * shared) / (left.size + right.size);
}

const YEAR = /(?:19|20)\d{2}/;
const ISSUE = /(\d{1,2})\s*月号/;

function yearsOf(text) {
  return new Set(String(text).normalize("NFKC").match(/(?:19|20)\d{2}/g) ?? []);
}

function depthOf(dir) {
  return String(dir).split("/").filter(Boolean).length;
}

// Is `next` the step after `last`? Letters a→b and numbers 02→03 are the two
// sequences that actually occur in a filing shelf.
function isSuccessor(next, last) {
  if (!next || !last) return false;
  if (/^[a-z]$/.test(next) && /^[a-z]$/.test(last)) {
    return next.charCodeAt(0) === last.charCodeAt(0) + 1;
  }
  const tailNext = next.match(/(\d+)$/);
  const tailLast = last.match(/(\d+)$/);
  if (tailNext && tailLast) {
    const headNext = next.slice(0, tailNext.index);
    const headLast = last.slice(0, tailLast.index);
    return headNext === headLast && Number(tailNext[1]) === Number(tailLast[1]) + 1;
  }
  return false;
}

export function buildPlacementIndex(rows = []) {
  const dirs = new Map();
  for (const row of rows) {
    const path = String(row?.saved_path ?? "");
    if (!path.startsWith("/")) continue; // no saved path (skipped/failed rows) proves nothing
    const dir = posix.dirname(path);
    if (!dir) continue;
    const name = String(row?.name ?? path.split("/").pop() ?? "");
    if (!name) continue;
    const entry = dirs.get(dir) ?? { dir, children: [] };
    entry.children.push({ name, stem: normalize(stemOf(name)), tokens: tokensOf(name) });
    dirs.set(dir, entry);
  }
  return { dirs, count: dirs.size };
}

function candidateFor(dir, newName, newStem, newTokens, children) {
  const dirStem = normalize(dir.split("/").filter(Boolean).pop() ?? "");
  const dirStems = String(dir).split("/").filter(Boolean).map(normalize);

  let bestSeries = 0;
  let siblings = 0;
  for (const child of children) {
    const overlap = dice(newTokens, child.tokens);
    if (overlap > bestSeries) bestSeries = overlap;
    if (overlap >= 0.3) siblings += 1;
  }

  // Lexicographic fit: where does this name sit among the stems already filed?
  const stems = children.map((child) => child.stem).filter(Boolean).sort(COLLATOR.compare);
  let lex = null;
  if (stems.length && newStem) {
    const first = stems[0];
    const last = stems[stems.length - 1];
    if (COLLATOR.compare(newStem, last) > 0 && isSuccessor(newStem, last)) lex = "tail";
    else if (COLLATOR.compare(newStem, first) >= 0 && COLLATOR.compare(newStem, last) <= 0) lex = "inside";
  }
  // "Inside the shelf" only means something when the shelf holds related names.
  // A file that merely sorts between two unrelated titles has no evidence at all:
  // measured on the real drive, a 12 KB readme was offered /购买资料/尼康工坊…
  // purely because it sorted inside that folder's alphabet.
  if (lex === "inside" && bestSeries < 0.3) lex = null;

  const newYears = yearsOf(newName);
  let year = null;
  if (newYears.size) {
    if ([...newYears].some((value) => dirStem.includes(value))) year = "leaf";
    else if ([...newYears].some((value) => dirStems.some((segment) => segment.includes(value)))) year = "ancestor";
  }

  const issueMatch = String(newName).normalize("NFKC").match(ISSUE);
  let issue = false;
  if (issueMatch) {
    const wanted = Number(issueMatch[1]);
    issue = children.some((child) => {
      const other = child.name.normalize("NFKC").match(ISSUE);
      if (!other) return false;
      const value = Number(other[1]);
      return Math.abs(value - wanted) === 1 && dice(newTokens, child.tokens) >= 0.3;
    });
  }

  const depth = depthOf(dir);
  const score = Math.round(
    bestSeries * 60
    + (lex === "tail" ? 50 : lex === "inside" ? 35 : 0)
    + (year === "leaf" ? 40 : year === "ancestor" ? 25 : 0)
    + (issue ? 20 : 0)
    + 2 * Math.min(siblings, 10)
    - 2 * depth,
  );

  return {
    dir,
    score,
    signals: {
      series: Number(bestSeries.toFixed(3)),
      lex,
      year,
      issue,
      siblings,
      depth,
    },
    // Evidence, not arithmetic: a year or an issue alone is only corroboration.
    evidence: bestSeries >= 0.3 || lex === "tail",
  };
}

export function placeFile(name, index, { limit = 8 } = {}) {
  const newStem = normalize(stemOf(name));
  const newTokens = tokensOf(name);
  const empty = { algorithm: PLACEMENT_ALGORITHM, coverage: { dirs: index?.count ?? 0, siblings: 0 }, candidates: [] };
  if (!newTokens.length) return empty; // "README", "2022", ".gitignore": nothing to match on

  const candidates = [];
  for (const [dir, entry] of index?.dirs ?? []) {
    if (CONTAINER_DIRS.has(dir)) continue;
    const candidate = candidateFor(dir, name, newStem, newTokens, entry.children);
    if (candidate.evidence && candidate.score > 0) candidates.push(candidate);
  }

  // Deterministic order: score, then the amount of evidence, then the shallower
  // folder, then the path itself so ties never depend on Map iteration.
  candidates.sort((a, b) => (
    b.score - a.score
    || b.signals.siblings - a.signals.siblings
    || a.signals.depth - b.signals.depth
    || COLLATOR.compare(a.dir, b.dir)
  ));

  return {
    algorithm: PLACEMENT_ALGORITHM,
    coverage: { dirs: index?.count ?? 0, siblings: candidates.reduce((n, c) => n + c.signals.siblings, 0) },
    candidates: candidates.slice(0, Math.max(1, limit)),
  };
}
