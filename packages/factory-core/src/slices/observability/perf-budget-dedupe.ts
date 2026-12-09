/**
 * Deduplicate perf-budget candidate events (`perf-check`, `workflow-run`, `lane-outcome`)
 * so OTel `checks` lane-outcomes (including those missing `repository`) do not double-count
 * against matching GitHub Actions workflow runs sharing the same `runId`.
 */

const PERF_BUDGET_EVENT_KINDS = new Set([
  "perf-check",
  "workflow-run",
  "lane-outcome",
]);

function normalizeRunIdKey(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  const s = String(raw).trim();
  return s !== "" ? s : null;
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
    lane === "factory-checks" ||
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
  if (rawCred && typeof rawCred === "object" && !Array.isArray(rawCred)) {
    const credObj = rawCred as Record<string, unknown>;
    const objKind = readNormalizedId(credObj.kind);
    const objSecret = readNormalizedId(credObj.secret) || topSecret;
    const effectiveKind = kind || objKind;
    return [effectiveKind, objSecret].filter(Boolean).join(":");
  }
  return [kind, topSecret].filter(Boolean).join(":");
}

function buildLaneOutcomeDedupeKey(
  runId: string,
  ev: Record<string, unknown>,
): string {
  const lane = readNormalizedString(ev.lane);
  const stage = readNormalizedString(ev.stage);
  const spanId = readFirstNormalizedId(ev, ["spanId", "span_id"]);
  const shard = readFirstNormalizedId(ev, ["shard", "shardId", "shard_id"]);
  const leg = readFirstNormalizedId(ev, ["leg", "legId", "leg_id"]);
  const attempt = readFirstNormalizedId(ev, [
    "runAttempt",
    "attempt",
    "run_attempt",
  ]);
  const credential = readCredentialIdentity(ev);
  const job = readFirstNormalizedId(ev, ["jobId", "job", "jobName", "job_id"]);
  return JSON.stringify([
    runId,
    lane,
    stage,
    spanId,
    shard,
    leg,
    attempt,
    credential,
    job,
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

/**
 * Filter perf-budget candidate events (`perf-check`, `workflow-run`, `lane-outcome`),
 * deduplicating OTel `checks` lane-outcomes (including those missing `repository`)
 * against matching workflow runs by `runId` and collapsing duplicate `lane-outcome`
 * records for the same execution (`runId`, `lane`, `stage`, and execution identity
 * such as `spanId` / `shard` / `leg` / `attempt` / `credential`) while preserving
 * distinct matrix shards and fallback executions.
 */
export function selectPerfBudgetEvents(
  events: readonly Record<string, unknown>[],
): Record<string, unknown>[] {
  const perfCheckRunIds = new Set<string>();
  const repoWorkflowRunIds = new Set<string>();
  const repoWorkflowRunStageKeys = new Set<string>();

  for (const ev of events) {
    if (!ev || typeof ev !== "object") continue;
    const kind = typeof ev.kind === "string" ? ev.kind : "";
    const runId = normalizeRunIdKey(ev.runId);
    if (runId === null) continue;
    const repo = readEventRepository(ev);
    if (kind === "perf-check") {
      perfCheckRunIds.add(runId);
      if (repo !== null) {
        repoWorkflowRunIds.add(runId);
      }
    } else if (kind === "workflow-run" && repo !== null) {
      repoWorkflowRunIds.add(runId);
      const lane = readNormalizedString(ev.lane);
      const stage = readNormalizedString(ev.stage);
      if (lane) repoWorkflowRunStageKeys.add(`${runId}:${lane}`);
      if (stage) repoWorkflowRunStageKeys.add(`${runId}:${stage}`);
    }
  }

  const bestPerfCheckIndexByRunId = new Map<string, number>();
  const bestLaneOutcomeIndexByKey = new Map<string, number>();
  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    if (!ev || typeof ev !== "object") continue;
    const runId = normalizeRunIdKey(ev.runId);
    if (runId === null) continue;

    if (ev.kind === "perf-check") {
      const prevIdx = bestPerfCheckIndexByRunId.get(runId);
      if (
        prevIdx === undefined ||
        scorePerfEvent(ev) > scorePerfEvent(events[prevIdx])
      ) {
        bestPerfCheckIndexByRunId.set(runId, i);
      }
    } else if (ev.kind === "lane-outcome") {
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

  const out: Record<string, unknown>[] = [];
  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    if (!ev || typeof ev !== "object") continue;
    const kind = typeof ev.kind === "string" ? ev.kind : "";
    if (!PERF_BUDGET_EVENT_KINDS.has(kind)) continue;
    const runId = normalizeRunIdKey(ev.runId);

    if (kind === "perf-check" && runId !== null) {
      if (bestPerfCheckIndexByRunId.get(runId) !== i) continue;
    }

    if (kind === "lane-outcome" && runId !== null) {
      const lane = readNormalizedString(ev.lane);
      const stage = readNormalizedString(ev.stage);
      if (
        bestLaneOutcomeIndexByKey.get(buildLaneOutcomeDedupeKey(runId, ev)) !==
        i
      ) {
        continue;
      }
      if (isChecksLaneOutcome(ev) && perfCheckRunIds.has(runId)) {
        continue;
      }
      if (readEventRepository(ev) === null) {
        if (
          perfCheckRunIds.has(runId) ||
          (isChecksLaneOutcome(ev) && repoWorkflowRunIds.has(runId)) ||
          (lane !== "" && repoWorkflowRunStageKeys.has(`${runId}:${lane}`)) ||
          (stage !== "" && repoWorkflowRunStageKeys.has(`${runId}:${stage}`))
        ) {
          continue;
        }
      }
    }

    out.push(ev);
  }
  return out;
}
