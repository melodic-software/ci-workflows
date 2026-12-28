import { isPlainObject } from "./merge-queue.mjs";

function parseJsonLines(text) {
  return String(text ?? "")
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function spanAttributeValues(attrs, key) {
  return attrs.filter((a) => a.key === key).map((a) => String(a.value?.stringValue ?? ""));
}

function matchesStageRecord(rec, expected) {
  const dm = rec.dispatchMetadata ?? {};
  const workIdOk =
    rec.workItemRef === null ||
    rec.workItemRef === undefined ||
    String(rec.workItemRef.id ?? "") === expected.pr;
  return (
    rec.schemaVersion === 1 &&
    rec.eventType === "stage.completed" &&
    rec.stage === "review" &&
    rec.status === "completed" &&
    rec.repository === expected.repository &&
    workIdOk &&
    String(rec.runRef?.id ?? "") === expected.runId &&
    String(rec.runRef?.attempt ?? "") === expected.runAttempt &&
    dm.capability === "pull-request-review" &&
    dm.outcome === "success" &&
    dm.entityKind === "pr" &&
    String(dm.entityId ?? "") === expected.pr &&
    String(dm.runId ?? "") === expected.runId &&
    String(dm.runAttempt ?? "") === expected.runAttempt
  );
}

function matchesSpanRecord(rec, expected) {
  const span = rec.resourceSpans?.[0]?.scopeSpans?.[0]?.spans?.[0];
  if (!isPlainObject(span) || span.status?.code !== 1) return false;
  const attrs = Array.isArray(span.attributes) ? span.attributes : [];
  const has = (k, v) => spanAttributeValues(attrs, k).includes(v);
  const optMatch = (k, v) => {
    const vals = spanAttributeValues(attrs, k);
    return vals.length === 0 || (vals.length === 1 && vals[0] === v);
  };
  return (
    has("automation.stage", "review") &&
    has("automation.capability", "pull-request-review") &&
    has("automation.status", "pass") &&
    has("cicd.pipeline.run.id", expected.runId) &&
    optMatch("automation.entity.kind", "pr") &&
    optMatch("automation.entity.id", expected.pr) &&
    optMatch("automation.repository", expected.repository)
  );
}

function validateRollupJsonl(rollupJsonl, exempt) {
  if (!rollupJsonl.trim()) return true;
  let rollups;
  try {
    rollups = parseJsonLines(rollupJsonl);
  } catch {
    return false;
  }
  return rollups.some(
    (r) =>
      isPlainObject(r) &&
      typeof r.runsTotal === "number" &&
      (exempt || r.runsTotal >= 2) &&
      r.passCount === r.runsTotal &&
      r.failCount === 0 &&
      r.skipCount === 0 &&
      r.holdCount === 0,
  );
}

export function parseTelemetryVerdict(params) {
  const {
    telemetryJsonl,
    rollupJsonl = "",
    runId,
    runAttempt,
    prNumber,
    repository,
    exempt = false,
  } = params;
  let records;
  try {
    records = parseJsonLines(telemetryJsonl);
  } catch {
    return { valid: false, baseRef: "" };
  }
  const expected = {
    runId: String(runId),
    runAttempt: String(runAttempt),
    pr: String(prNumber),
    repository,
  };
  const stageRecords = records.filter((r) => matchesStageRecord(r, expected));
  if (
    stageRecords.length === 0 ||
    !records.some((r) => matchesSpanRecord(r, expected)) ||
    !validateRollupJsonl(rollupJsonl, exempt)
  ) {
    return { valid: false, baseRef: "" };
  }
  const bases = stageRecords.map((r) => String(r.dispatchMetadata?.baseRef ?? ""));
  if (bases.some((b) => !b)) return { valid: true, baseRef: "" };
  const uniqueBases = [...new Set(bases)];
  return {
    valid: true,
    baseRef: uniqueBases.length === 1 ? uniqueBases[0] : "~several",
  };
}
