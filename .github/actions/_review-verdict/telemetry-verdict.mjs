// @ts-check
import { isPlainObject } from "./merge-queue.mjs";

/** @import { OtlpKeyValue } from "#automation-core/types" */
/** @import { ExpectedSpan, TelemetryRecord, TelemetryQuery } from "./types.ts" */
/** @import { Options, TelemetryRequest } from "./types.ts" */

/** @param {number} prNumber @param {number} runId @param {number} runAttempt */
export const otelArtifactName = (prNumber, runId, runAttempt) =>
  `automation-otel-review-${prNumber}-${runId}-${runAttempt}`;

/** @param {string} text @returns {TelemetryRecord[]} */
function parseJsonLines(text) {
  return String(text ?? "")
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

/** @param {readonly OtlpKeyValue[]} attrs @param {string} key */
function spanAttributeValues(attrs, key) {
  return attrs
    .filter((a) => a.key === key)
    .map((a) =>
      String(
        (isPlainObject(a.value) && "stringValue" in a.value ? a.value.stringValue : undefined) ??
          "",
      ),
    );
}

/** @param {TelemetryRecord} rec @param {ExpectedSpan} expected */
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

/** @param {TelemetryRecord} rec @param {ExpectedSpan} expected */
function matchesSpanRecord(rec, expected) {
  const span = rec.resourceSpans?.[0]?.scopeSpans?.[0]?.spans?.[0];
  if (!isPlainObject(span) || span.status?.code !== 1) return false;
  const attrs = Array.isArray(span.attributes) ? span.attributes : [];
  /** @param {string} k @param {string} v */
  const has = (k, v) => spanAttributeValues(attrs, k).includes(v);
  /** @param {string} k @param {string} v */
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

/** @param {string} rollupJsonl @param {boolean} exempt */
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

/** @param {TelemetryQuery} params */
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
    baseRef: uniqueBases.length === 1 ? (uniqueBases[0] ?? "") : "~several",
  };
}

/** @param {TelemetryRequest} params */
export function verifyArtifactTelemetry({ gh, options, run, artifacts, prNumber, exempt }) {
  const runId = run.id;
  const runAttempt = run.run_attempt ?? 1;
  const expectedName = otelArtifactName(prNumber, runId, runAttempt);
  const suffix = `-${runId}-${runAttempt}`;
  const other = artifacts.some(
    (a) =>
      String(a.name ?? "").startsWith("automation-otel-review-") &&
      String(a.name ?? "").endsWith(suffix) &&
      a.name !== expectedName,
  );
  if (other) {
    throw new Error(
      `review run ${run.html_url ?? runId} holds the review record of another pull request`,
    );
  }
  const otelArtifact = artifacts
    .filter((a) => a.name === expectedName && !a.expired)
    .sort((a, b) => (a.id ?? 0) - (b.id ?? 0))
    .at(-1);
  if (!otelArtifact) return { status: "missing", baseRef: "" };

  const telemetryJsonl = gh.readArtifactFile(
    options.repository,
    otelArtifact.id,
    "telemetry.jsonl",
  );
  const rollupJsonl = gh.readArtifactFile(options.repository, otelArtifact.id, "rollup.jsonl");
  const parsed = parseTelemetryVerdict({
    telemetryJsonl,
    rollupJsonl,
    runId,
    runAttempt,
    prNumber,
    repository: options.repository,
    exempt,
  });
  return {
    status: parsed.valid ? "valid" : "invalid",
    baseRef: parsed.baseRef,
  };
}

/** @param {Options} options @param {string | number} runUrl @param {string} baseRef */
export function assertReviewedBase(options, runUrl, baseRef) {
  if (options.baseRef && baseRef !== options.baseRef) {
    throw new Error(
      `review run (${runUrl}) reviewed base '${baseRef || "missing"}' instead of '${options.baseRef}'`,
    );
  }
}
