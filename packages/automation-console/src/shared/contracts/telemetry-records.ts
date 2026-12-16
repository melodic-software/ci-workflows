/**
 * Pure boundary parsers for `lifecycle-event` and `canonical-transcript` records
 * matching canonical v1 JSON schemas. Zero Node builtins, zero I/O.
 */

import {
  CANONICAL_TRANSCRIPT_KINDS,
  HARNESS_IDS,
  LIFECYCLE_EVENT_STATUSES,
  LIFECYCLE_EVENT_TYPES,
  STOP_REASONS,
} from "./domain-values.ts";
import {
  failParse,
  isRecord,
  parseChangeRef,
  parseDeepLinks,
  parseRunRef,
  parseUsageCounts,
  parseWorkItemRef,
  reqEnum,
  reqInt,
  reqStr,
  TRACEPARENT_RE,
} from "./telemetry-record-helpers.ts";
import { parseAgentExecutionResult } from "./telemetry-run-result.ts";
import type {
  CanonicalTranscriptEvent,
  LifecycleEvent,
} from "./telemetry-types.ts";

export { parseAgentExecutionResult };

const ROLES = new Set(["system", "user", "assistant", "tool"]);

/** Validate and normalize a `lifecycle-event.v1.jsonl` record. */
export function parseLifecycleEvent(raw: unknown): LifecycleEvent {
  const b = "lifecycle-event";
  if (!isRecord(raw)) failParse(b, "payload", "expected object");
  if (raw.schemaVersion !== 1) failParse(b, "schemaVersion", "expected 1");
  const traceparent = reqStr(raw, "traceparent", b);
  if (!TRACEPARENT_RE.test(traceparent)) {
    failParse(b, "traceparent", "expected W3C traceparent");
  }
  if (!isRecord(raw.dispatchMetadata)) {
    failParse(b, "dispatchMetadata", "expected object");
  }
  let humanActionRequired: LifecycleEvent["humanActionRequired"];
  if (raw.humanActionRequired !== undefined) {
    if (!isRecord(raw.humanActionRequired)) {
      failParse(b, "humanActionRequired", "expected object");
    }
    const tier = raw.humanActionRequired.tier;
    if (tier !== 2 && tier !== 3) {
      failParse(b, "humanActionRequired.tier", "expected 2 or 3");
    }
    humanActionRequired = Object.freeze({
      tier,
      kind: reqStr(raw.humanActionRequired, "kind", b),
      summary: reqStr(raw.humanActionRequired, "summary", b),
      ...(Array.isArray(raw.humanActionRequired.options)
        ? {
            options: Object.freeze(
              raw.humanActionRequired.options.filter(
                (o): o is string => typeof o === "string" && o.length > 0,
              ),
            ),
          }
        : {}),
      deepLinks: parseDeepLinks(
        raw.humanActionRequired.deepLinks,
        b,
        "humanActionRequired.deepLinks",
      ),
    });
  }
  return Object.freeze({
    schemaVersion: 1 as const,
    eventId: reqStr(raw, "eventId", b),
    eventType: reqEnum(raw.eventType, LIFECYCLE_EVENT_TYPES, b, "eventType"),
    timestamp: reqStr(raw, "timestamp", b),
    traceparent,
    repository: reqStr(raw, "repository", b),
    stage: reqStr(raw, "stage", b),
    status: reqEnum(raw.status, LIFECYCLE_EVENT_STATUSES, b, "status"),
    workItemRef: parseWorkItemRef(raw.workItemRef, b),
    ...(raw.changeRef !== undefined
      ? { changeRef: parseChangeRef(raw.changeRef, b) }
      : {}),
    runRef: parseRunRef(raw.runRef, b),
    ...(humanActionRequired !== undefined ? { humanActionRequired } : {}),
    deepLinks: parseDeepLinks(raw.deepLinks, b, "deepLinks"),
    dispatchMetadata: Object.freeze({ ...raw.dispatchMetadata }),
  });
}

/** Validate and normalize a `canonical-transcript.v1.jsonl` event record. */
export function parseCanonicalTranscriptEvent(
  raw: unknown,
): CanonicalTranscriptEvent {
  const b = "canonical-transcript";
  if (!isRecord(raw)) failParse(b, "payload", "expected object");
  if (raw.schemaVersion !== 1) failParse(b, "schemaVersion", "expected 1");
  if (
    raw.role !== undefined &&
    (typeof raw.role !== "string" || !ROLES.has(raw.role))
  ) {
    failParse(b, "role", "invalid transcript role");
  }
  const usage =
    raw.usage !== undefined ? parseUsageCounts(raw.usage, b) : undefined;
  const stopReason =
    raw.stopReason !== undefined
      ? reqEnum(raw.stopReason, STOP_REASONS, b, "stopReason")
      : undefined;
  let rateLimit: CanonicalTranscriptEvent["rateLimit"];
  if (raw.rateLimit !== undefined) {
    if (!isRecord(raw.rateLimit)) failParse(b, "rateLimit", "expected object");
    rateLimit = Object.freeze({
      window: reqStr(raw.rateLimit, "window", b),
      status: reqStr(raw.rateLimit, "status", b),
      ...(raw.rateLimit.utilization !== undefined
        ? {
            utilization:
              raw.rateLimit.utilization === null
                ? null
                : Number(raw.rateLimit.utilization),
          }
        : {}),
      ...(raw.rateLimit.resetsAt !== undefined
        ? {
            resetsAt:
              raw.rateLimit.resetsAt === null
                ? null
                : String(raw.rateLimit.resetsAt),
          }
        : {}),
    });
  }
  return Object.freeze({
    schemaVersion: 1 as const,
    sequence: reqInt(raw, "sequence", b, 0),
    timestamp: reqStr(raw, "timestamp", b),
    kind: reqEnum(raw.kind, CANONICAL_TRANSCRIPT_KINDS, b, "kind"),
    harness: reqEnum(raw.harness, HARNESS_IDS, b, "harness"),
    ...(raw.role !== undefined
      ? { role: raw.role as CanonicalTranscriptEvent["role"] }
      : {}),
    ...(typeof raw.turn === "number" ? { turn: raw.turn } : {}),
    ...(typeof raw.messageId === "string" ? { messageId: raw.messageId } : {}),
    ...(raw.parentToolUseId !== undefined
      ? {
          parentToolUseId:
            raw.parentToolUseId === null ? null : String(raw.parentToolUseId),
        }
      : {}),
    ...(typeof raw.model === "string" ? { model: raw.model } : {}),
    ...(typeof raw.toolName === "string" ? { toolName: raw.toolName } : {}),
    ...(typeof raw.toolUseId === "string" ? { toolUseId: raw.toolUseId } : {}),
    ...(typeof raw.text === "string" ? { text: raw.text } : {}),
    ...(typeof raw.isError === "boolean" ? { isError: raw.isError } : {}),
    ...(stopReason !== undefined ? { stopReason } : {}),
    ...(usage !== undefined ? { usage } : {}),
    ...(raw.costUsd !== undefined
      ? { costUsd: raw.costUsd === null ? null : Number(raw.costUsd) }
      : {}),
    ...(raw.durationMs !== undefined
      ? { durationMs: raw.durationMs === null ? null : Number(raw.durationMs) }
      : {}),
    ...(rateLimit !== undefined ? { rateLimit } : {}),
  });
}
