import test from "node:test";
import assert from "node:assert/strict";
import { matchesEvent } from "../../src/web/views/runs.mjs";

// The 运行 page's event axis answers one question per chip: did this run
// actually do that? Status says how the run ended; the event says what it did.
const row = (stats, downloads = 0) => ({ stats, detail: downloads ? { counts: { downloads } } : null });

test("each event chip matches only runs that did that thing", () => {
  const saved = row({ discovered: 3, newItems: 1, saved: 1, relayed: 0, skipped: 2, failed: 0 });
  const relayed = row({ discovered: 5, newItems: 2, saved: 0, relayed: 2, skipped: 3, failed: 0 });
  const idle = row({ discovered: 4, newItems: 0, saved: 0, relayed: 0, skipped: 4, failed: 0 });

  assert.equal(matchesEvent(saved, "saved"), true);
  assert.equal(matchesEvent(saved, "new"), true);
  assert.equal(matchesEvent(saved, "relay"), false);
  assert.equal(matchesEvent(saved, "download"), false);

  assert.equal(matchesEvent(relayed, "relay"), true);
  assert.equal(matchesEvent(relayed, "saved"), false);

  assert.equal(matchesEvent(idle, "new"), false);
  assert.equal(matchesEvent(idle, "saved"), false);
});

test("download is read from the run's own detail, not from the stats blob", () => {
  assert.equal(matchesEvent(row({ newItems: 0, saved: 0 }, 2), "download"), true);
  assert.equal(matchesEvent(row({ newItems: 0, saved: 3 }, 0), "download"), false);
});

test("an empty or unknown event means no filtering", () => {
  const idle = row({ newItems: 0, saved: 0 });
  assert.equal(matchesEvent(idle, ""), true);
  assert.equal(matchesEvent(idle, null), true);
  assert.equal(matchesEvent(idle, "nonsense"), true);
});
