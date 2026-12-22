/**
 * Canonical `lifecycle-event.v1.jsonl` event builders and append-only JSONL writers.
 */

import {
  BoundaryParseError,
  type ChangeRef,
  type DeepLink,
  type HumanActionRequired,
  type LifecycleEvent,
  type LifecycleEventStatus,
  type LifecycleEventType,
  type RunRef,
  type WorkItemRef,
} from "#shared/kernel/index.ts";
import { appendJsonlRecord } from "#shared/runtime/index.ts";
import { isValidTraceparent } from "./otel-telemetry.ts";
import { sha256Hex } from "./sha256.ts";

export interface BuildLifecycleEventInput {
  readonly eventId?: string | undefined;
  readonly eventType: LifecycleEventType;
  readonly timestamp?: string | undefined;
  readonly traceparent: string;
  readonly repository: string;
  readonly stage: string;
  readonly status: LifecycleEventStatus;
  readonly workItemRef?: WorkItemRef | undefined;
  readonly changeRef?: ChangeRef | undefined;
  readonly runRef: RunRef;
  readonly humanActionRequired?: HumanActionRequired | undefined;
  readonly deepLinks?: readonly DeepLink[] | undefined;
  readonly dispatchMetadata?: Readonly<Record<string, unknown>> | undefined;
}

/** Builds a validated, immutable `lifecycle-event.v1.jsonl` event matching `schemas/v1/lifecycle-event.schema.json`. */
export function buildLifecycleEvent(
  input: BuildLifecycleEventInput,
): LifecycleEvent {
  if (!isValidTraceparent(input.traceparent)) {
    throw new BoundaryParseError(
      "lifecycle-event",
      "traceparent",
      `invalid W3C traceparent "${input.traceparent}"`,
    );
  }
  const timestamp = input.timestamp ?? new Date().toISOString();
  const eventId =
    input.eventId?.trim() ||
    sha256Hex(
      `${input.repository}:${input.eventType}:${input.stage}:${input.runRef.id}:${timestamp}`,
    ).slice(0, 24);

  return Object.freeze({
    schemaVersion: 1 as const,
    eventId,
    eventType: input.eventType,
    timestamp,
    traceparent: input.traceparent.trim().toLowerCase(),
    repository: input.repository,
    stage: input.stage,
    status: input.status,
    ...(input.workItemRef !== undefined
      ? { workItemRef: input.workItemRef }
      : {}),
    ...(input.changeRef !== undefined ? { changeRef: input.changeRef } : {}),
    runRef: input.runRef,
    ...(input.humanActionRequired !== undefined
      ? { humanActionRequired: input.humanActionRequired }
      : {}),
    deepLinks: Object.freeze([...(input.deepLinks ?? [])]),
    dispatchMetadata: Object.freeze({ ...(input.dispatchMetadata ?? {}) }),
  });
}

/** Formats a `LifecycleEvent` as a single canonical NDJSON line. */
export function formatLifecycleEventJsonl(event: LifecycleEvent): string {
  return `${JSON.stringify(event)}\n`;
}

/** Appends a `LifecycleEvent` to `lifecycle-event.v1.jsonl`. */
export async function appendLifecycleEventJsonl(
  filePath: string,
  event: LifecycleEvent,
): Promise<void> {
  await appendJsonlRecord(filePath, event);
}
