function editDistance(from: string, to: string): number {
  const target = [...to];
  let previous = [...target.keys(), target.length];
  for (const [row, fromChar] of [...from].entries()) {
    const current = [row + 1];
    for (const [column, toChar] of target.entries()) {
      current.push(
        Math.min(
          (previous[column + 1] ?? 0) + 1,
          (current[column] ?? 0) + 1,
          (previous[column] ?? 0) + (fromChar === toChar ? 0 : 1),
        ),
      );
    }
    previous = current;
  }
  return previous.at(-1) ?? 0;
}

export function closestName(
  name: string,
  candidates: readonly string[],
): string | undefined {
  const [closest] = candidates
    .map((candidate) => ({
      candidate,
      distance: editDistance(name, candidate),
    }))
    .sort((a, b) => a.distance - b.distance);
  return closest !== undefined && closest.distance <= name.length / 3
    ? closest.candidate
    : undefined;
}
