/**
 * Deduplicate GitHub REST `/commits/{sha}/check-runs` entries by check `name`
 * to match GitHub's `statusCheckRollup` semantics.
 */

function parseCheckRunMs(raw: unknown): number | null {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

function readCheckRunId(run: Record<string, unknown>): number | null {
  if (typeof run.id === "number" && Number.isFinite(run.id)) {
    return run.id;
  }
  if (typeof run.id === "string" && /^\d+$/u.test(run.id.trim())) {
    const parsed = Number(run.id.trim());
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

function isCheckRunNewer(
  candidate: Record<string, unknown>,
  existing: Record<string, unknown>,
): boolean {
  const candidateId = readCheckRunId(candidate);
  const existingId = readCheckRunId(existing);
  if (
    candidateId !== null &&
    existingId !== null &&
    candidateId !== existingId
  ) {
    return candidateId > existingId;
  }
  const candidateStarted = parseCheckRunMs(candidate.started_at);
  const existingStarted = parseCheckRunMs(existing.started_at);
  if (
    candidateStarted !== null &&
    existingStarted !== null &&
    candidateStarted !== existingStarted
  ) {
    return candidateStarted > existingStarted;
  }
  const candidateTs =
    parseCheckRunMs(candidate.completed_at) ?? candidateStarted;
  const existingTs = parseCheckRunMs(existing.completed_at) ?? existingStarted;
  if (
    candidateTs !== null &&
    existingTs !== null &&
    candidateTs !== existingTs
  ) {
    return candidateTs > existingTs;
  }
  if (candidateTs !== null && existingTs === null) return true;
  if (candidateTs === null && existingTs !== null) return false;
  return true;
}

/**
 * Deduplicate GitHub check runs by check `name`, keeping the latest run per name
 * (highest `id`, falling back to latest `completed_at` / `started_at`) so
 * superseded `cancelled` suites do not flag clean PRs as blocked.
 */
export function deduplicateLatestCheckRuns(
  checkRuns: readonly Record<string, unknown>[],
): Record<string, unknown>[] {
  const indexByName = new Map<string, number>();
  const latest: Record<string, unknown>[] = [];
  for (const run of checkRuns) {
    if (!run || typeof run !== "object") continue;
    const name = typeof run.name === "string" ? run.name.trim() : "";
    if (name === "") {
      latest.push(run);
      continue;
    }
    const existingIdx = indexByName.get(name);
    if (existingIdx === undefined) {
      indexByName.set(name, latest.length);
      latest.push(run);
      continue;
    }
    const existing = latest[existingIdx];
    if (existing && isCheckRunNewer(run, existing)) {
      latest[existingIdx] = run;
    }
  }
  return latest;
}
