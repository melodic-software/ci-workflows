const Z95 = 1.959963984540054;
const UNITS = 1e9;

export function mean(values) {
  return values.length === 0
    ? null
    : values.reduce((sum, value) => sum + value, 0) / values.length;
}

export function wilson(p, n) {
  if (n === 0) return { low: null, high: null };
  const z2 = Z95 ** 2;
  const denominator = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denominator;
  const half =
    (Z95 / denominator) * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n));
  return {
    low: Math.max(0, center - half),
    high: Math.min(1, center + half),
  };
}

/** Chance of a total this low when each difference is as likely up as down. */
export function signFlipTest(diffs) {
  const units = diffs.map((diff) => Math.round(diff * UNITS)).filter(Boolean);
  let counts = new Map([[0, 1]]);
  for (const unit of units) {
    const next = new Map();
    for (const [sum, count] of counts) {
      for (const flipped of [sum + unit, sum - unit]) {
        next.set(flipped, (next.get(flipped) ?? 0) + count);
      }
    }
    counts = next;
  }
  const observed = units.reduce((sum, unit) => sum + unit, 0);
  const roundingSlack = 2 * units.length;
  const limit = observed + roundingSlack;
  let asLow = 0;
  for (const [sum, count] of counts) {
    if (sum <= limit) asLow += count;
  }
  return asLow / 2 ** units.length;
}
