import assert from "node:assert/strict";
import test from "node:test";

import { countScheduledRuns } from "./cron-frequency.ts";

const YEARS_COUNTED = 28;
const LEAP_DAYS = 7;
const DAYS_COUNTED = YEARS_COUNTED * 365 + LEAP_DAYS;

test("countScheduledRuns counts every form GitHub accepts and refuses the rest", () => {
  const counts: Readonly<Record<string, number | null>> = {
    "37 * * * *": DAYS_COUNTED * 24,
    "37 0-13,15-23 * * *": DAYS_COUNTED * 23,
    "*/15 */6 * * *": DAYS_COUNTED * 16,
    "0 5 30 2 *": 0,
    "0 3 1 * *": YEARS_COUNTED * 12,
    "0 3 * JAN,JUL *": YEARS_COUNTED * 62,
    "47 7 * * 1,3,5": (DAYS_COUNTED / 7) * 3,
    "47 7 * * MON-FRI": (DAYS_COUNTED / 7) * 5,
    "0 0 1 * 0": YEARS_COUNTED * 12 + DAYS_COUNTED / 7 - 48,
    "0 0 */2 * 1": null,
    "0,1 * * * *": null,
    "* * * * *": null,
    "0 0 * * 7": null,
    "0 24 * * *": null,
    "5/10 * * * *": null,
    "@daily": null,
    "0 0 * *": null,
  };
  for (const [expression, expected] of Object.entries(counts)) {
    assert.equal(countScheduledRuns(expression), expected, expression);
  }
});
