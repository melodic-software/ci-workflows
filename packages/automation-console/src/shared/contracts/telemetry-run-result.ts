/**
 * Pure boundary parser for `agent-execution-result` (`run-result.v1.json`) records.
 * Zero Node builtins, zero I/O.
 */

import {
  AGENT_RUN_STATUSES,
  CAPABILITY_TIERS,
  COST_SOURCES,
  EFFORT_LEVELS,
  FAILURE_CLASSES,
  HARNESS_IDS,
  isJudgedStageId,
  REMEDIATION_KINDS,
  ROUTING_ENFORCEMENTS,
  STOP_REASONS,
  WORK_TYPES,
} from "./domain-values.ts";
import {
  failParse,
  GIT_SHA_RE,
  isRecord,
  parseChangeRef,
  parseUsageCounts,
  parseWorkItemRef,
  reqEnum,
  reqInt,
  reqStr,
  SHA256_RE,
} from "./telemetry-record-helpers.ts";
import type {
  AgentExecutionResult,
  AgentUsage,
  JudgeProvenance,
} from "./telemetry-types.ts";

const HANDOFF_REASONS = new Set(["credit-stop", "limit-stop", "auth"]);

function parseJudgeProvenance(raw: unknown, b: string): JudgeProvenance {
  if (!isRecord(raw)) failParse(b, "judgeProvenance", "expected object");
  const catalogSha = reqStr(raw, "catalogSha", b);
  if (!GIT_SHA_RE.test(catalogSha)) {
    failParse(b, "judgeProvenance.catalogSha", "invalid SHA");
  }
  const rubricHash = reqStr(raw, "rubricHash", b);
  if (!SHA256_RE.test(rubricHash)) {
    failParse(b, "judgeProvenance.rubricHash", "invalid sha256");
  }
  return Object.freeze({
    catalogSha,
    resolvedModelId: reqStr(raw, "resolvedModelId", b),
    rubricHash,
  });
}

function parseRunUsage(raw: unknown, b: string): AgentUsage {
  if (!isRecord(raw)) failParse(b, "usage", "expected object");
  const cw = raw.contextWindowTokens;
  if (
    cw !== null &&
    (typeof cw !== "number" || !Number.isInteger(cw) || cw < 0)
  ) {
    failParse(b, "usage.contextWindowTokens", "expected integer >= 0 or null");
  }
  return Object.freeze({
    ...parseUsageCounts(raw, b),
    contextWindowTokens: cw,
  });
}

/** Validate and normalize an `agent-execution-result` (`run-result.v1.json`) record. */
export function parseAgentExecutionResult(raw: unknown): AgentExecutionResult {
  const b = "agent-execution-result";
  if (!isRecord(raw)) failParse(b, "payload", "expected object");
  if (raw.schemaVersion !== 1) failParse(b, "schemaVersion", "expected 1");
  const stage = reqStr(raw, "stage", b);
  const status = reqEnum(raw.status, AGENT_RUN_STATUSES, b, "status");
  if (!isRecord(raw.routing)) failParse(b, "routing", "expected object");
  if (!isRecord(raw.cost)) failParse(b, "cost", "expected object");
  const amountUsd = raw.cost.amountUsd;
  if (
    amountUsd !== null &&
    (typeof amountUsd !== "number" ||
      !Number.isFinite(amountUsd) ||
      amountUsd < 0)
  ) {
    failParse(b, "cost.amountUsd", "expected non-negative number or null");
  }
  if (
    isJudgedStageId(stage) &&
    status !== "skip" &&
    raw.judgeProvenance === undefined
  ) {
    failParse(b, "judgeProvenance", `required for judged stage "${stage}"`);
  }
  const judgeProvenance =
    raw.judgeProvenance !== undefined
      ? parseJudgeProvenance(raw.judgeProvenance, b)
      : undefined;
  let handoffReason: AgentExecutionResult["handoffReason"];
  if (raw.handoffReason !== undefined) {
    if (
      typeof raw.handoffReason !== "string" ||
      !HANDOFF_REASONS.has(raw.handoffReason)
    ) {
      failParse(b, "handoffReason", "invalid handoffReason");
    }
    handoffReason = raw.handoffReason as AgentExecutionResult["handoffReason"];
  }

  return Object.freeze({
    schemaVersion: 1 as const,
    runId: reqStr(raw, "runId", b),
    ...(typeof raw.runAttempt === "number"
      ? { runAttempt: raw.runAttempt }
      : {}),
    ...(typeof raw.traceId === "string" ? { traceId: raw.traceId } : {}),
    ...(typeof raw.spanId === "string" ? { spanId: raw.spanId } : {}),
    ...(typeof raw.traceparent === "string"
      ? { traceparent: raw.traceparent }
      : {}),
    ...(typeof raw.capability === "string"
      ? { capability: raw.capability }
      : {}),
    stage,
    status,
    ...(raw.failureClass !== undefined
      ? {
          failureClass: reqEnum(
            raw.failureClass,
            FAILURE_CLASSES,
            b,
            "failureClass",
          ),
        }
      : {}),
    harness: reqEnum(raw.harness, HARNESS_IDS, b, "harness"),
    provider: reqStr(raw, "provider", b),
    model: reqStr(raw, "model", b, true),
    routing: Object.freeze({
      workType: reqEnum(
        raw.routing.workType,
        WORK_TYPES,
        b,
        "routing.workType",
      ),
      capabilityTier: reqEnum(
        raw.routing.capabilityTier,
        CAPABILITY_TIERS,
        b,
        "routing.capabilityTier",
      ),
      ...(raw.routing.effort !== undefined
        ? {
            effort: reqEnum(
              raw.routing.effort,
              EFFORT_LEVELS,
              b,
              "routing.effort",
            ),
          }
        : {}),
      enforcement: reqEnum(
        raw.routing.enforcement,
        ROUTING_ENFORCEMENTS,
        b,
        "routing.enforcement",
      ),
      ...(typeof raw.routing.catalogSha === "string"
        ? { catalogSha: raw.routing.catalogSha }
        : {}),
    }),
    stopReason: reqEnum(raw.stopReason, STOP_REASONS, b, "stopReason"),
    usage: parseRunUsage(raw.usage, b),
    cost: Object.freeze({
      amountUsd,
      source: reqEnum(raw.cost.source, COST_SOURCES, b, "cost.source"),
    }),
    durationMs: reqInt(raw, "durationMs", b, 0),
    turnsUsed: reqInt(raw, "turnsUsed", b, 0),
    ...(typeof raw.maxTurns === "number" ? { maxTurns: raw.maxTurns } : {}),
    ...(raw.resetsAt !== undefined
      ? { resetsAt: raw.resetsAt === null ? null : String(raw.resetsAt) }
      : {}),
    ...(typeof raw.handoff === "boolean" ? { handoff: raw.handoff } : {}),
    ...(handoffReason !== undefined ? { handoffReason } : {}),
    ...(Array.isArray(raw.harnessProblems)
      ? {
          harnessProblems: Object.freeze(
            raw.harnessProblems.filter(
              (p): p is string => typeof p === "string",
            ),
          ),
        }
      : {}),
    ...(raw.remediationKind !== undefined
      ? {
          remediationKind: reqEnum(
            raw.remediationKind,
            REMEDIATION_KINDS,
            b,
            "remediationKind",
          ),
        }
      : {}),
    ...(judgeProvenance !== undefined ? { judgeProvenance } : {}),
    ...(raw.workItemRef !== undefined
      ? { workItemRef: parseWorkItemRef(raw.workItemRef, b) }
      : {}),
    ...(raw.changeRef !== undefined
      ? { changeRef: parseChangeRef(raw.changeRef, b) }
      : {}),
    recordedAt: reqStr(raw, "recordedAt", b),
  });
}
