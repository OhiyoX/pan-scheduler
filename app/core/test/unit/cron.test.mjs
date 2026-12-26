import test from "node:test";
import assert from "node:assert/strict";
import { nextRunMs } from "../../src/pipeline/cron.mjs";

// 2026-10-31 08:00 Asia/Shanghai, a Saturday.
const SAT_0800 = Date.UTC(2026, 9, 31, 0, 0, 0);
// 2026-11-12 00:00 Asia/Shanghai, a Thursday after Monday the 9th.
const THU_0000 = Date.UTC(2026, 10, 11, 16, 0, 0);
// 2026-11-16 12:00 Asia/Shanghai, a Monday after the 15th.
const MON_1200 = Date.UTC(2026, 10, 16, 4, 0, 0);

const iso = (ms) => new Date(ms).toISOString();

test("supports lists ranges steps", () => {
  const next = nextRunMs("*/15 9-10 * * *", SAT_0800);
  assert.equal(iso(next), "2026-10-31T01:00:00.000Z");
});

test("wildcard day-of-month only constrains day-of-week", () => {
  // Must not fire on the wildcard DOM every day; next Monday 03:00 Shanghai.
  const next = nextRunMs("0 3 * * 1", SAT_0800);
  assert.equal(iso(next), "2026-11-01T19:00:00.000Z");
});

test("wildcard day-of-week only constrains day-of-month", () => {
  const next = nextRunMs("0 3 15 * *", SAT_0800);
  assert.equal(iso(next), "2026-11-14T19:00:00.000Z");
});

test("restricted day-of-month and day-of-week match either", () => {
  // Monday 2026-11-02 comes before the 15th, so the DOW branch fires.
  assert.equal(iso(nextRunMs("0 3 15 * 1", SAT_0800)), "2026-11-01T19:00:00.000Z");
  // From Thursday 2026-11-12 the next match is the 15th (a Sunday).
  assert.equal(iso(nextRunMs("0 3 15 * 1", THU_0000)), "2026-11-14T19:00:00.000Z");
  // After the 15th the next match is Monday 2026-11-23.
  assert.equal(iso(nextRunMs("0 3 15 * 1", MON_1200)), "2026-11-22T19:00:00.000Z");
});

test("normalizes Sunday 7 to 0", () => {
  // Saturday 08:00 -> Sunday 2026-11-01 03:00 Shanghai.
  assert.equal(iso(nextRunMs("0 3 * * 7", SAT_0800)), "2026-10-31T19:00:00.000Z");
  assert.equal(iso(nextRunMs("0 3 * * 0", SAT_0800)), "2026-10-31T19:00:00.000Z");
});

test("fires every minute and aligns down to the minute", () => {
  const from = Date.UTC(2026, 9, 31, 0, 0, 30);
  assert.equal(iso(nextRunMs("* * * * *", from)), "2026-10-31T00:01:00.000Z");
});

test("step without a range starts at the value and runs to the max", () => {
  // Minutes expand to 5,20,35,50. From 08:06 Shanghai the next is 08:20.
  const from = Date.UTC(2026, 9, 31, 0, 6, 0);
  const next = nextRunMs("5/15 * * * *", from);
  assert.equal(iso(next), "2026-10-31T00:20:00.000Z");
  assert.ok([5, 20, 35, 50].includes(new Date(next).getUTCMinutes()));
  // From 08:03 Shanghai (first candidate 08:04) the next is 08:05.
  assert.equal(
    iso(nextRunMs("5/15 * * * *", Date.UTC(2026, 9, 31, 0, 3, 0))),
    "2026-10-31T00:05:00.000Z",
  );
});

test("finds a distant annual match without scanning every minute", () => {
  // 2026-01-01 00:00 Shanghai; the next 15 December 03:00 is 348 days away.
  const next = nextRunMs("0 3 15 12 *", Date.UTC(2025, 11, 31, 16, 0, 0));
  assert.equal(iso(next), "2026-12-14T19:00:00.000Z");
});

test("rejects invalid cron", () => {
  assert.throws(() => nextRunMs("bad", Date.now()), /cron/);
  assert.throws(() => nextRunMs("0 0 * *", Date.now()), /cron/);
  assert.throws(() => nextRunMs("*/0 * * * *", Date.now()), /cron/);
  assert.throws(() => nextRunMs("60 * * * *", Date.now()), /cron/);
});
