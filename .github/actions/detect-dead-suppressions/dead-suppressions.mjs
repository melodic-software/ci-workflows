function planRounds(suppressions, candidates) {
  const rounds = [];
  for (const suppression of suppressions) {
    const keys = candidates.get(suppression);
    let round = rounds.find(({ taken }) => keys.every((key) => !taken.has(key)));
    if (round === undefined) {
      round = { suppressions: [], taken: new Set() };
      rounds.push(round);
    }
    round.suppressions.push(suppression);
    for (const key of keys) round.taken.add(key);
  }
  return rounds.map((round) => round.suppressions);
}

export function textWithOnly(text, suppressions, { working, unused }) {
  const lines = text.split("\n");
  for (const { line, offset, rule } of suppressions
    .filter((suppression) => !working.has(suppression))
    .toReversed()) {
    const content = lines[line - 1];
    lines[line - 1] = content.slice(0, offset) + unused + content.slice(offset + rule.length);
  }
  return lines.join("\n");
}

export async function findDeadSuppressions({
  suppressions,
  unsuppressedFindings,
  findingsWithOnly,
}) {
  const candidates = new Map(
    suppressions.map((suppression) => [
      suppression,
      [
        ...new Set(
          unsuppressedFindings
            .filter((finding) => suppression.canHide(finding))
            .map(({ key }) => key),
        ),
      ],
    ]),
  );
  const undecided = suppressions.filter((suppression) => candidates.get(suppression).length > 0);

  const hidden = new Map();
  for (const round of planRounds(undecided, candidates)) {
    const visible = await findingsWithOnly(new Set(round));
    const visibleKeys = new Set(visible.map(({ key }) => key));
    for (const suppression of round) {
      hidden.set(
        suppression,
        candidates.get(suppression).filter((key) => !visibleKeys.has(key)),
      );
    }
  }

  const kept = new Set(undecided);
  for (const suppression of undecided) {
    const others = [...kept].filter((other) => other !== suppression);
    const isCovered = hidden
      .get(suppression)
      .every((key) => others.some((other) => hidden.get(other).includes(key)));
    if (isCovered) kept.delete(suppression);
  }
  return suppressions.filter((suppression) => !kept.has(suppression));
}
