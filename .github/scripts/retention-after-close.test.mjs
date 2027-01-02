import assert from "node:assert/strict";
import { test } from "node:test";

import { isRetentionOver } from "./retention-after-close.mjs";

test("the retention is over exactly when its last day has passed", () => {
  const now = Date.parse("2027-01-10T12:00:00Z");
  const isOver = (closedAt, retentionDaysAfterClose) =>
    isRetentionOver({ closedAt, retentionDaysAfterClose, now });
  assert.equal(isOver(null, 0), false);
  assert.equal(isOver("2027-01-10T12:00:00Z", 0), true);
  assert.equal(isOver("2027-01-09T12:00:00Z", 1), true);
  assert.equal(isOver("2027-01-09T12:00:01Z", 1), false);
  assert.throws(() => isOver("soon", 1), /closing time/u);
});
