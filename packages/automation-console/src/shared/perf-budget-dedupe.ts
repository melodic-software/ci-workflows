/**
 * Deduplicate perf-budget candidate events (`perf-check`, `workflow-run`, `lane-outcome`)
 * so OTel `checks` lane-outcomes (including those missing `repository`) do not double-count
 * against matching GitHub Actions workflow runs sharing the same `runId`.
 * Zero Node builtins, zero I/O.
 */

const PERF_BUDGET_EVENT_KINDS = new Set([
  "perf-check",
  "workflow-run",
  "lane-outcome",
]);

function normalizeRunIdKey(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  const text = String(raw).trim();
  return text !== "" ? text : null;
}

function readEventRepository(ev: Record<string, unknown>): string | null {
  for (const key of ["repository", "repo"] as const) {
    const val = ev[key];
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (trimmed !== "" && trimmed.toLowerCase() !== "unknown") {
        return trimmed;
      }
    }
  }
  return null;
}

function isChecksLaneOutcome(ev: Record<string, unknown>): boolean {
  if (ev.kind !== "lane-outcome") return false;
  const lane = typeof ev.lane === "string" ? ev.lane.trim().toLowerCase() : "";
  const stage =
    typeof ev.stage === "string" ? ev.stage.trim().toLowerCase() : "";
  return (
    lane === "checks" ||
    stage === "checks" ||
    lane === "run-checks" ||
    lane === "repository-checks" ||
    lane === "pr-require-checks"
  );
}

function readNormalizedString(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function readNormalizedId(value: unknown): string {
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return readNormalizedString(value);
}

function readFirstNormalizedId(
  ev: Record<string, unknown>,
  keys: readonly string[],
): string {
  for (const key of keys) {
    const id = readNormalizedId(ev[key]);
    if (id !== "") return id;
  }
  return "";
}

function readCredentialIdentity(ev: Record<string, unknown>): string {
  const kind = readFirstNormalizedId(ev, ["credentialKind", "credential_kind"]);
  const topSecret = readFirstNormalizedId(ev, [
    "credentialSecretName",
    "credential_secret_name",
    "credentialRef",
  ]);
  const rawCred = ev.credential;
  if (typeof rawCred === "string") {
    const cred = readNormalizedId(rawCred);
    if (kind && cred && kind !== cred) return `${kind}:${cred}`;
    const combined = kind || cred;
    return topSecret && combined && combined !== topSecret
      ? `${combined}:${topSecret}`
      : combined || topSecret;
  }
  if (
    rawCred !== null &&
    typeof rawCred === "object" &&
    !Array.isArray(rawCred)
  ) {
    const credObj = rawCred as Record<string, unknown>;
    const objKind = readNormalizedId(credObj.kind);
    const objSecret = readNormalizedId(credObj.secret) || topSecret;
    return [kind || objKind, objSecret].filter(Boolean).join(":");
  }
  return [kind, topSecret].filter(Boolean).join(":");
}

function buildLaneOutcomeDedupeKey(
  runId: string,
  ev: Record<string, unknown>,
): string {
  return JSON.stringify([
    runId,
    readNormalizedString(ev.lane),
    readNormalizedString(ev.stage),
    readFirstNormalizedId(ev, ["spanId", "span_id"]),
    readFirstNormalizedId(ev, ["shard", "shardId", "shard_id"]),
    readFirstNormalizedId(ev, ["leg", "legId", "leg_id"]),
    readFirstNormalizedId(ev, ["runAttempt", "attempt", "run_attempt"]),
    readCredentialIdentity(ev),
    readFirstNormalizedId(ev, ["jobId", "job", "jobName", "job_id"]),
  ]);
}

function scorePerfEvent(ev: Record<string, unknown> | undefined): number {
  if (!ev) return -1;
  const hasMeasurableDuration =
    typeof ev.durationMs === "number" &&
    Number.isFinite(ev.durationMs) &&
    ev.durationMs >= 0;
  const hasPositiveDuration =
    hasMeasurableDuration && (ev.durationMs as number) > 0;
  return (
    (hasMeasurableDuration ? 8 : 0) +
    (hasPositiveDuration ? 4 : 0) +
    (readEventRepository(ev) !== null ? 2 : 0) +
    (typeof ev.url === "string" && ev.url.trim() !== "" ? 1 : 0)
  );
}

function indexRunCandidates(events: readonly Record<string, unknown>[]) {
  const perfCheckRunIds = new Set<string>();
  const repoWorkflowRunIds = new Set<string>();
  const repoWorkflowRunStageKeys = new Set<string>();
  const bestPerfCheckIndexByRunId = new Map<string, number>();
  const bestLaneOutcomeIndexByKey = new Map<string, number>();

  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    if (!ev || typeof ev !== "object") continue;
    const runId = normalizeRunIdKey(ev.runId);
    if (runId === null) continue;
    const kind = typeof ev.kind === "string" ? ev.kind : "";
    const repo = readEventRepository(ev);

    if (kind === "perf-check") {
      perfCheckRunIds.add(runId);
      if (repo !== null) repoWorkflowRunIds.add(runId);
      const prevIdx = bestPerfCheckIndexByRunId.get(runId);
      if (
        prevIdx === undefined ||
        scorePerfEvent(ev) > scorePerfEvent(events[prevIdx])
      ) {
        bestPerfCheckIndexByRunId.set(runId, i);
      }
    } else if (kind === "workflow-run" && repo !== null) {
      repoWorkflowRunIds.add(runId);
      const lane = readNormalizedString(ev.lane);
      const stage = readNormalizedString(ev.stage);
      if (lane) repoWorkflowRunStageKeys.add(`${runId}:${lane}`);
      if (stage) repoWorkflowRunStageKeys.add(`${runId}:${stage}`);
    } else if (kind === "lane-outcome") {
      const dedupeKey = buildLaneOutcomeDedupeKey(runId, ev);
      const prevIdx = bestLaneOutcomeIndexByKey.get(dedupeKey);
      if (
        prevIdx === undefined ||
        scorePerfEvent(ev) > scorePerfEvent(events[prevIdx])
      ) {
        bestLaneOutcomeIndexByKey.set(dedupeKey, i);
      }
    }
  }

  return {
    perfCheckRunIds,
    repoWorkflowRunIds,
    repoWorkflowRunStageKeys,
    bestPerfCheckIndexByRunId,
    bestLaneOutcomeIndexByKey,
  };
}

function shouldKeepLaneOutcome(
  ev: Record<string, unknown>,
  index: number,
  runId: string,
  indexed: ReturnType<typeof indexRunCandidates>,
): boolean {
  if (
    indexed.bestLaneOutcomeIndexByKey.get(
      buildLaneOutcomeDedupeKey(runId, ev),
    ) !== index
  ) {
    return false;
  }
  if (isChecksLaneOutcome(ev) && indexed.perfCheckRunIds.has(runId)) {
    return false;
  }
  if (readEventRepository(ev) !== null) return true;
  if (indexed.perfCheckRunIds.has(runId)) return false;
  if (isChecksLaneOutcome(ev) && indexed.repoWorkflowRunIds.has(runId)) {
    return false;
  }
  const lane = readNormalizedString(ev.lane);
  const stage = readNormalizedString(ev.stage);
  const matchesLane =
    lane !== "" && indexed.repoWorkflowRunStageKeys.has(`${runId}:${lane}`);
  const matchesStage =
    stage !== "" && indexed.repoWorkflowRunStageKeys.has(`${runId}:${stage}`);
  return !matchesLane && !matchesStage;
}

/**
 * Filter perf-budget candidate events (`perf-check`, `workflow-run`, `lane-outcome`),
 * deduplicating OTel `checks` lane-outcomes against matching workflow runs by `runId`.
 */
export function selectPerfBudgetEvents(
  events: readonly Record<string, unknown>[],
): Record<string, unknown>[] {
  const indexed = indexRunCandidates(events);
  const out: Record<string, unknown>[] = [];

  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    if (!ev || typeof ev !== "object") continue;
    const kind = typeof ev.kind === "string" ? ev.kind : "";
    if (!PERF_BUDGET_EVENT_KINDS.has(kind)) continue;
    const runId = normalizeRunIdKey(ev.runId);

    if (
      kind === "perf-check" &&
      runId !== null &&
      indexed.bestPerfCheckIndexByRunId.get(runId) !== i
    ) {
      continue;
    }
    if (
      kind === "lane-outcome" &&
      runId !== null &&
      !shouldKeepLaneOutcome(ev, i, runId, indexed)
    ) {
      continue;
    }
    out.push(ev);
  }
  return out;
}
