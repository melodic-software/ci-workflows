/**
 * Deduplicate GitHub REST `/commits/{sha}/check-runs` entries by `(app, name)`
 * to match GitHub's `statusCheckRollup` semantics across check suites.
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

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readNormalizedAppId(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  if (typeof value === "string" && value.trim() !== "") {
    return value.trim().toLowerCase();
  }
  return null;
}

function readNormalizedText(value: unknown): string | null {
  if (typeof value === "string" && value.trim() !== "") {
    return value.trim().toLowerCase();
  }
  return null;
}

function readCheckRunAppIdentity(run: Record<string, unknown>): {
  readonly id: string | null;
  readonly slug: string | null;
  readonly name: string | null;
} {
  const suite = asRecord(run.check_suite) ?? asRecord(run.checkSuite);
  const app = asRecord(run.app) ?? asRecord(suite?.app);
  const id =
    readNormalizedAppId(app?.id) ??
    readNormalizedAppId(run.app_id) ??
    readNormalizedAppId(run.appId);
  const slug =
    readNormalizedText(app?.slug) ??
    readNormalizedText(run.app_slug) ??
    readNormalizedText(run.appSlug);
  const name =
    readNormalizedText(app?.name) ??
    readNormalizedText(run.app_name) ??
    readNormalizedText(run.appName);
  return { id, slug, name };
}

function resolveCheckRunAppKey(
  identity: ReturnType<typeof readCheckRunAppIdentity>,
  slugToId: ReadonlyMap<string, string | null>,
): string {
  if (identity.id !== null) return `id:${identity.id}`;
  if (identity.slug !== null) {
    const mappedId = slugToId.get(identity.slug);
    if (mappedId) return `id:${mappedId}`;
    return `slug:${identity.slug}`;
  }
  if (identity.name !== null) return `name:${identity.name}`;
  return "";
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
 * Deduplicate GitHub check runs by `(app, name)`, keeping the latest run per app+name
 * (highest `id`, falling back to latest `started_at` / `completed_at`).
 * Intentionally does NOT key by `check_suite.id` so superseded `cancelled` runs from an
 * earlier suite for the same app+name are still replaced by the newer suite's run, while
 * distinct apps emitting the same check `name` both survive.
 */
export function deduplicateLatestCheckRuns(
  checkRuns: readonly Record<string, unknown>[],
): Record<string, unknown>[] {
  const slugToId = new Map<string, string | null>();
  for (const run of checkRuns) {
    if (!run || typeof run !== "object") continue;
    const identity = readCheckRunAppIdentity(run);
    if (identity.id !== null && identity.slug !== null) {
      const existingId = slugToId.get(identity.slug);
      if (existingId === undefined) {
        slugToId.set(identity.slug, identity.id);
      } else if (existingId !== identity.id) {
        slugToId.set(identity.slug, null);
      }
    }
  }

  const indexByKey = new Map<string, number>();
  const latest: Record<string, unknown>[] = [];
  for (const run of checkRuns) {
    if (!run || typeof run !== "object") continue;
    const name = typeof run.name === "string" ? run.name.trim() : "";
    if (name === "") {
      latest.push(run);
      continue;
    }
    const appKey = resolveCheckRunAppKey(
      readCheckRunAppIdentity(run),
      slugToId,
    );
    const dedupeKey = JSON.stringify([appKey, name]);
    const existingIdx = indexByKey.get(dedupeKey);
    if (existingIdx === undefined) {
      indexByKey.set(dedupeKey, latest.length);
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
