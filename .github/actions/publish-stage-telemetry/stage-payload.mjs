import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { mergeActionOptions } from "../../scripts/merge-action-options.mts";
import workflowCommands from "../../scripts/workflow-commands.cjs";
import {
  laneReport,
  MODEL_PATTERN,
  recordText,
  runContext,
} from "../report-lane-outcome/classify.cjs";
import {
  assignPresent,
  assignTrimmed,
  parseHarnessProblemsJson,
  parseInteger,
  parseList,
  parseNonNegInt,
  parseNonNegNumber,
  readJudgeProvenanceFromRunResult,
  readStartCounts,
  trimmed,
} from "./payload-values.mjs";

const ENTITY_ROUTES = new Map([
  ["pr", "pull"],
  ["issue", "issues"],
]);

function entityUrlOf(env, repoBase, runUrl) {
  const entityId = trimmed(env.ENTITY_ID);
  const route = ENTITY_ROUTES.get(trimmed(env.ENTITY_KIND));
  const derived =
    entityId && route ? `${repoBase}/${route}/${encodeURIComponent(entityId)}` : runUrl;
  return trimmed(env.ENTITY_URL) || derived;
}

function assignTelemetryContextFields(payload, env) {
  const serverUrl = trimmed(env.GITHUB_SERVER_URL).replace(/\/+$/u, "") || "https://github.com";
  const repo = trimmed(env.GITHUB_REPOSITORY);
  const repoBase = repo ? `${serverUrl}/${repo}` : serverUrl;
  const runId = encodeURIComponent(trimmed(env.RUN_ID) || "1");
  payload.runUrl = trimmed(env.RUN_URL) || `${repoBase}/actions/runs/${runId}`;
  payload.entityUrl = entityUrlOf(env, repoBase, payload.runUrl);

  assignTrimmed(payload, env, [
    ["ENTITY_KIND", "entityKind"],
    ["ENTITY_ID", "entityId"],
    ["GITHUB_REPOSITORY", "repository"],
    ["CREDENTIAL", "credentialSecretName"],
    ["RUNNER_OS", "runner"],
    ["PARENT_RUN_ID", "parentRunId"],
    ["PARENT_RUN_ATTEMPT", "parentRunAttempt"],
    ["ORIGIN_HEAD_SHA", "originHeadSha"],
    ["CACHE_RESTORE_OUTCOME", "cacheRestoreOutcome"],
    ["CACHE_MATCHED_KEY", "cacheMatchedKey"],
    ["WORK_TYPE", "workType"],
    ["PROVIDER", "provider"],
    ["PROVIDER_SYSTEM", "providerSystem"],
    ["HARNESS", "harness"],
  ]);
}

const TELEMETRY_OPTION_SPECS = [
  { key: "pipeline-name", envVar: "PIPELINE_NAME", defaultValue: "" },
  { key: "task-name", envVar: "TASK_NAME", defaultValue: "" },
  { key: "stage", envVar: "STAGE", defaultValue: "" },
  { key: "lane", envVar: "LANE", defaultValue: "" },
  { key: "capability", envVar: "CAPABILITY", defaultValue: "" },
  { key: "leg-id", envVar: "LEG_ID", defaultValue: "" },
  { key: "partition-id", envVar: "PARTITION_ID", defaultValue: "" },
  { key: "core-engine", envVar: "CORE_ENGINE", defaultValue: "automation" },
  { key: "task-result", envVar: "TASK_RESULT", defaultValue: "" },
  { key: "push-result", envVar: "PUSH_RESULT", defaultValue: "" },
  { key: "failure-class", envVar: "FAILURE_CLASS", defaultValue: "" },
  { key: "handoff", envVar: "HANDOFF", defaultValue: "" },
  { key: "handoff-reason", envVar: "HANDOFF_REASON", defaultValue: "" },
  { key: "fallback-reason", envVar: "FALLBACK_REASON", defaultValue: "" },
  { key: "stop-reason", envVar: "STOP_REASON", defaultValue: "" },
  { key: "entity-kind", envVar: "ENTITY_KIND", defaultValue: "" },
  { key: "entity-id", envVar: "ENTITY_ID", defaultValue: "" },
  { key: "entity-url", envVar: "ENTITY_URL", defaultValue: "" },
  { key: "run-url", envVar: "RUN_URL", defaultValue: "" },
  { key: "work-type", envVar: "WORK_TYPE", defaultValue: "" },
  { key: "provider", envVar: "PROVIDER", defaultValue: "" },
  { key: "provider-system", envVar: "PROVIDER_SYSTEM", defaultValue: "" },
  { key: "harness", envVar: "HARNESS", defaultValue: "" },
  { key: "parent-traceparent", envVar: "PARENT_TRACEPARENT", defaultValue: "" },
  { key: "credential", envVar: "CREDENTIAL", defaultValue: "" },
  { key: "models", envVar: "MODELS", defaultValue: "" },
  { key: "turns", envVar: "TURNS", defaultValue: "" },
  { key: "max-turns", envVar: "MAX_TURNS", defaultValue: "" },
  { key: "effort", envVar: "EFFORT", defaultValue: "" },
  { key: "start-time-ms", envVar: "START_TIME_MS", defaultValue: "" },
  { key: "duration-ms", envVar: "DURATION_MS", defaultValue: "" },
  { key: "input-tokens", envVar: "INPUT_TOKENS", defaultValue: "" },
  { key: "output-tokens", envVar: "OUTPUT_TOKENS", defaultValue: "" },
  { key: "cache-read-tokens", envVar: "CACHE_READ_TOKENS", defaultValue: "" },
  { key: "cache-creation-tokens", envVar: "CACHE_CREATION_TOKENS", defaultValue: "" },
  { key: "cost-usd", envVar: "COST_USD", defaultValue: "" },
  { key: "verify-hold", envVar: "VERIFY_HOLD", defaultValue: "" },
  { key: "harness-problems", envVar: "HARNESS_PROBLEMS", defaultValue: "" },
  { key: "harness-problems-json", envVar: "HARNESS_PROBLEMS_JSON", defaultValue: "" },
  { key: "artifact-name", envVar: "ARTIFACT_NAME", defaultValue: "" },
  { key: "file-stem", envVar: "FILE_STEM", defaultValue: "" },
  { key: "include-rollup", envVar: "INCLUDE_ROLLUP", defaultValue: "false" },
  { key: "write-summary", envVar: "WRITE_SUMMARY", defaultValue: "false" },
  { key: "retention-days", envVar: "RETENTION_DAYS", defaultValue: "1" },
];

function pushDidNotFinish(env) {
  return env.PUSH_RESULT === "failure" || env.PUSH_RESULT === "cancelled";
}

export function resolveTelemetryEnv(rawEnv) {
  const merged = mergeActionOptions({ env: rawEnv, specs: TELEMETRY_OPTION_SPECS });
  if (merged.TASK_RESULT !== "failure" && pushDidNotFinish(merged)) {
    merged.TASK_RESULT = merged.PUSH_RESULT;
  }
  const stem = (merged.FILE_STEM || "").trim();
  const runnerTemp = (merged.RUNNER_TEMP || "").trim();
  const origStem = (rawEnv.FILE_STEM || "").trim();
  if (stem !== "" && runnerTemp !== "" && stem !== origStem) {
    merged.PAYLOAD_FILE = `${runnerTemp}/telemetry-payload-${stem}.json`;
    merged.OTEL_FILE = `${runnerTemp}/automation-telemetry-${stem}/telemetry.jsonl`;
    merged.LIFECYCLE_FILE = `${runnerTemp}/automation-telemetry-${stem}/lifecycle-event.v1.jsonl`;
  }
  if (merged.INCLUDE_ROLLUP === "true" && !merged.ROLLUP_FILE && runnerTemp !== "" && stem !== "") {
    merged.ROLLUP_FILE = `${runnerTemp}/automation-telemetry-${stem}/rollup.jsonl`;
  }
  return merged;
}

const REPORTED_RESULTS = new Set(["success", "skipped", "cancelled"]);

function describeStage(env) {
  const stage = env.STAGE || "automation";
  const capability = trimmed(env.CAPABILITY || env.LANE || stage);
  const result = trimmed(env.TASK_RESULT);
  return {
    pipelineName: env.PIPELINE_NAME || "automation",
    taskName: env.TASK_NAME || capability || "stage",
    stage,
    capability,
    taskResult: REPORTED_RESULTS.has(result) ? result : "failure",
    parentTraceparent: env.PARENT_TRACEPARENT || "",
    runId: env.RUN_ID || "1",
    runAttempt: env.RUN_ATTEMPT || "1",
    job: env.JOB_ID || "",
    otelOutputFile: env.OTEL_FILE || "",
  };
}

function assignLeg(payload, env) {
  const legId = trimmed(env.LEG_ID);
  const handoff = trimmed(env.HANDOFF);
  assignPresent(payload, {
    legId: legId || null,
    partitionId: trimmed(env.PARTITION_ID) || legId || null,
  });
  if (env.FAILURE_CLASS || env.PIPELINE_NAME === "run-agent-stage") {
    payload.failureClass = env.FAILURE_CLASS || null;
  }
  if (handoff === "true" || handoff === "false") {
    payload.handoff = handoff === "true";
  }
  assignTrimmed(payload, env, [
    ["HANDOFF_REASON", "handoffReason"],
    ["FALLBACK_REASON", "fallbackReason"],
    ["STOP_REASON", "stopReason"],
    ["TELEMETRY_BASE_REF", "baseRef"],
  ]);
}

function measureDuration(env, startTimeMs) {
  const explicit = parseNonNegInt(env.DURATION_MS);
  const nowMs = Date.now();
  if (explicit !== null || startTimeMs === null || startTimeMs > nowMs) return explicit;
  return Math.max(1, nowMs - startTimeMs);
}

function readMeasures(env) {
  const startTimeMs = parseNonNegInt(env.START_TIME_MS);
  const harnessProblems = parseHarnessProblemsJson(env.HARNESS_PROBLEMS_JSON);
  const counts = [parseNonNegInt(env.HARNESS_PROBLEMS), harnessProblems?.length ?? null];
  const known = counts.filter((count) => count !== null);
  return {
    startTimeMs,
    durationMs: measureDuration(env, startTimeMs),
    inputTokens: parseNonNegInt(env.INPUT_TOKENS),
    outputTokens: parseNonNegInt(env.OUTPUT_TOKENS),
    cacheReadTokens: parseNonNegInt(env.CACHE_READ_TOKENS),
    cacheCreationTokens: parseNonNegInt(env.CACHE_CREATION_TOKENS),
    costUsd: parseNonNegNumber(env.COST_USD),
    harnessProblemsCount: known.length > 0 ? Math.max(...known) : null,
    harnessProblems: harnessProblems && [...harnessProblems],
  };
}

function readKpiEvents(env) {
  const isHeld = env.VERIFY_HOLD === "true";
  if (env.ENTITY_KIND !== "pr" && !isHeld && env.VERIFY_HOLD !== "false") return null;
  return [{ kind: "pr-ci-hold", holdCount: isHeld ? 1 : 0, recheckCount: 0 }];
}

/** @returns {Record<string, unknown>} */
export function buildTelemetryPayload(rawEnv) {
  const env = resolveTelemetryEnv(rawEnv);
  const models = parseList(env.MODELS);
  const payload = describeStage(env);
  assignLeg(payload, env);
  assignTelemetryContextFields(payload, env);
  assignPresent(payload, {
    models: models.length > 0 ? models : null,
    turns: parseInteger(env.TURNS),
    maxTurns: parseInteger(env.MAX_TURNS),
    ...readStartCounts(env),
    effort: trimmed(env.EFFORT) || null,
    ...readMeasures(env),
    kpiEvents: readKpiEvents(env),
    lifecycleOutputFile: env.LIFECYCLE_FILE || null,
    rollupOutputFile: env.ROLLUP_FILE || null,
    judgeProvenance: readJudgeProvenanceFromRunResult(env),
  });
  return payload;
}

function readLaneRun(env) {
  const usage = {};
  assignPresent(usage, {
    input: parseNonNegInt(env.INPUT_TOKENS),
    output: parseNonNegInt(env.OUTPUT_TOKENS),
    cacheRead: parseNonNegInt(env.CACHE_READ_TOKENS),
    cacheCreation: parseNonNegInt(env.CACHE_CREATION_TOKENS),
  });
  return {
    turns: parseNonNegInt(env.TURNS),
    durationMs: parseNonNegInt(env.DURATION_MS),
    costUsd: parseNonNegNumber(env.COST_USD),
    models: parseList(env.MODELS).filter((model) => MODEL_PATTERN.test(model)),
    usage: Object.keys(usage).length > 0 ? usage : null,
  };
}

function readLaneFacts(env, laneId) {
  const credential = trimmed(env.CREDENTIAL);
  const outcome = trimmed(env.TASK_RESULT) || "failure";
  const failureClass = trimmed(env.FAILURE_CLASS);
  return {
    laneId,
    outcome,
    failureClass,
    recordClass: failureClass || (outcome === "success" ? "" : "other"),
    maxTurns: trimmed(env.MAX_TURNS),
    credential,
    fallbackReason: trimmed(env.FALLBACK_REASON),
    handoff: trimmed(env.HANDOFF),
    context: runContext({
      runId: env.RUN_ID,
      runAttempt: env.RUN_ATTEMPT,
      job: env.JOB_ID,
      laneId,
      credential,
      budgetDir: env.API_BUDGET_DIR,
      parentTraceparent: env.PARENT_TRACEPARENT,
    }),
  };
}

export function laneRecordLine(rawEnv) {
  const env = resolveTelemetryEnv(rawEnv);
  if (trimmed(env.LANE_RECORD) === "false") return "";
  const laneId = trimmed(env.CAPABILITY || env.LANE || env.STAGE);
  const { record } = laneReport(readLaneRun(env), readLaneFacts(env, laneId));
  if (record === null) return "";
  const isFine = record.outcome === "success" || record.outcome === "skip" || record.handoff;
  const text = workflowCommands.escapeData(`${laneId} leg recorded. ${recordText(record)}`);
  return `::${isFine ? "notice" : "warning"}::${text}`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const resolvedEnv = resolveTelemetryEnv(process.env);
  const payloadFile = resolvedEnv.PAYLOAD_FILE || "";
  if (!payloadFile) {
    throw new Error("PAYLOAD_FILE is required");
  }
  const otelFile = resolvedEnv.OTEL_FILE || "";
  if (otelFile) {
    mkdirSync(path.dirname(otelFile), { recursive: true });
  }
  const lifecycleFile = resolvedEnv.LIFECYCLE_FILE || "";
  if (lifecycleFile) {
    mkdirSync(path.dirname(lifecycleFile), { recursive: true });
  }
  mkdirSync(path.dirname(payloadFile), { recursive: true });
  writeFileSync(payloadFile, JSON.stringify(buildTelemetryPayload(resolvedEnv)), "utf8");
  if (resolvedEnv.GITHUB_OUTPUT) {
    const otelDir = otelFile
      ? `${path.dirname(otelFile)}/`
      : resolvedEnv.RUNNER_TEMP && resolvedEnv.FILE_STEM
        ? `${resolvedEnv.RUNNER_TEMP}/automation-telemetry-${resolvedEnv.FILE_STEM}/`
        : "";
    const outLines = [
      `payload-file=${payloadFile}`,
      `otel-dir=${otelDir}`,
      `artifact-name=${resolvedEnv.ARTIFACT_NAME || ""}`,
      `write-summary=${resolvedEnv.WRITE_SUMMARY || "false"}`,
      `retention-days=${resolvedEnv.RETENTION_DAYS || "1"}`,
    ];
    appendFileSync(resolvedEnv.GITHUB_OUTPUT, `${outLines.join("\n")}\n`, "utf8");
  }
  let recordLine = "";
  try {
    recordLine = laneRecordLine(resolvedEnv);
  } catch (error) {
    recordLine = `::warning::${workflowCommands.escapeData(`publish-stage-telemetry wrote no lane record: ${error.name}: ${error.message}`)}`;
  }
  if (recordLine !== "") process.stdout.write(`${recordLine}\n`);
}
