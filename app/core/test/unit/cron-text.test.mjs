import test from "node:test";
import assert from "node:assert/strict";
import { describeCron, CRON_PRESETS } from "../../src/web/assets/cron-text.js";

test("describeCron reads the shapes people actually pick", () => {
  const cases = {
    "* * * * *": "每分钟",
    "*/30 * * * *": "每 30 分钟",
    "0 * * * *": "每小时",
    "15 * * * *": "每小时的第 15 分",
    "0 */6 * * *": "每 6 小时",
    "30 8 * * *": "每天 08:30",
    "30 8 * * 1": "每周一 08:30",
    "15 2 * * 1,4": "每 周一、周四 02:15",
    "0 5 1 * *": "每月 1 日 05:00",
  };
  for (const [expr, expected] of Object.entries(cases)) {
    assert.equal(describeCron(expr), expected, expr);
  }
});

test("describeCron returns null instead of a wrong sentence", () => {
  for (const expr of ["bad", "0 3 * *", "0 3 * * 1-5", "0 3 L * *", "", null, "0 0 1 1 * *"]) {
    assert.equal(describeCron(expr), null, String(expr));
  }
});

test("every preset is a real expression the module can describe", () => {
  for (const [label, expr] of CRON_PRESETS) {
    assert.equal(describeCron(expr), label, expr);
  }
});
