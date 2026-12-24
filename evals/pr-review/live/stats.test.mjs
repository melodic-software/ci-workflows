import assert from "node:assert/strict";
import test from "node:test";

import { mean, signFlipTest, wilson } from "./stats.mjs";

function bruteForce(diffs) {
  const total = (signs) =>
    diffs.reduce((sum, diff, i) => sum + (signs & (1 << i) ? diff : -diff), 0);
  const observed = diffs.reduce((sum, diff) => sum + diff, 0);
  let asLow = 0;
  for (let signs = 0; signs < 2 ** diffs.length; signs += 1) {
    if (total(signs) <= observed + 1e-6) asLow += 1;
  }
  return asLow / 2 ** diffs.length;
}

test("wilson matches the published 95% intervals", () => {
  for (const [passed, n, low, high] of [
    [8, 10, 49, 94],
    [16, 20, 58, 92],
    [0, 10, 0, 28],
  ]) {
    const interval = wilson(passed / n, n);
    assert.deepEqual(
      [interval.low, interval.high].map((x) => Math.round(x * 100)),
      [low, high],
    );
  }
  assert.deepEqual(wilson(null, 0), { low: null, high: null });
});

test("signFlipTest gives the exact one-sided p-value by hand count", () => {
  assert.equal(signFlipTest([-1, -1, -1, -1, -1]), 1 / 32);
  assert.equal(signFlipTest([-1, -1, -1, -1]), 1 / 16);
  assert.equal(signFlipTest([-1, 0, 0]), 0.5);
  assert.equal(signFlipTest([1, 1, 1]), 1);
  assert.equal(signFlipTest([0, 0]), 1);
  assert.equal(signFlipTest([]), 1);
});

test("signFlipTest equals brute force, ties between thirds included", () => {
  for (const diffs of [
    [-1 / 3, -1 / 3, 2 / 3],
    [-2 / 3, 1 / 3, 1 / 3, -1],
    [-1, -2 / 3, -1 / 3, 1 / 3, -1 / 3, 0, 1 - 2 / 3, -1],
    [-0.2, 1 / 3, -0.8, -0.25, 0.6, -1, -1 / 3, 0.4, -0.75, -1],
  ]) {
    assert.equal(signFlipTest(diffs), bruteForce(diffs));
  }
});

test("mean of nothing is not zero", () => {
  assert.equal(mean([]), null);
  assert.equal(mean([1, 0, 0.5]), 0.5);
});
