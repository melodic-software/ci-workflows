/**
 * Bounded file-system and lifecycle-event reading helpers with `realpathSync` containment checks
 * for `/api/runs`, `/api/runs/:id/transcript`, and `/api/runs/:id/result`.
 */

import {
  closeSync,
  existsSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import path from "node:path";
import type {
  ChangeRef,
  DeepLinkRef,
  RunSummary,
  SseEventEnvelope,
  WorkItemRef,
} from "./console-types.ts";

export const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
export const DEFAULT_MAX_TRANSCRIPT_BYTES = 1024 * 1024;
export const DEFAULT_MAX_TRANSCRIPT_LINES = 2000;
export const DEFAULT_MAX_RESULT_BYTES = 512 * 1024;
const MAX_LIFECYCLE_READ_BYTES = 2 * 1024 * 1024;

export interface RunArtifactsOptions {
  readonly runArtifactsDir?: string | undefined;
  readonly lifecycleEventsPath?: string | undefined;
  readonly maxTranscriptBytes?: number | undefined;
  readonly maxTranscriptLines?: number | undefined;
  readonly maxResultBytes?: number | undefined;
  readonly getBufferedEvents?: (() => readonly SseEventEnvelope[]) | undefined;
}

export type ContainedPathResult =
  | { readonly kind: "ok"; readonly realPath: string }
  | { readonly kind: "missing" }
  | { readonly kind: "escape" };

export function isPlainObject(
  value: unknown,
): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isInsideBase(baseReal: string, targetReal: string): boolean {
  const prefix = baseReal.endsWith(path.sep)
    ? baseReal
    : `${baseReal}${path.sep}`;
  return targetReal.startsWith(prefix);
}

/**
 * Decode and strictly validate a `:id` route segment against `RUN_ID_PATTERN`.
 */
export function parseValidRunId(rawSegment: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawSegment);
  } catch {
    return null;
  }
  if (
    decoded === "." ||
    decoded === ".." ||
    decoded.includes("/") ||
    decoded.includes("\\") ||
    decoded.includes("\0")
  ) {
    return null;
  }
  return RUN_ID_PATTERN.test(decoded) ? decoded : null;
}

export function resolveContainedRunDir(
  runArtifactsDir: string | undefined,
  runId: string,
): ContainedPathResult {
  if (!runArtifactsDir || !existsSync(runArtifactsDir))
    return { kind: "missing" };
  let baseReal: string;
  let runReal: string;
  try {
    baseReal = realpathSync(runArtifactsDir);
    const candidate = path.join(baseReal, runId);
    if (!existsSync(candidate)) return { kind: "missing" };
    runReal = realpathSync(candidate);
  } catch {
    return { kind: "missing" };
  }
  if (!isInsideBase(baseReal, runReal)) return { kind: "escape" };
  try {
    return statSync(runReal).isDirectory()
      ? { kind: "ok", realPath: runReal }
      : { kind: "missing" };
  } catch {
    return { kind: "missing" };
  }
}

export function resolveContainedFile(
  runRealDir: string,
  fileName: string,
): ContainedPathResult {
  const candidate = path.join(runRealDir, fileName);
  if (!existsSync(candidate)) return { kind: "missing" };
  let fileReal: string;
  try {
    fileReal = realpathSync(candidate);
  } catch {
    return { kind: "missing" };
  }
  if (!isInsideBase(runRealDir, fileReal)) return { kind: "escape" };
  try {
    return statSync(fileReal).isFile()
      ? { kind: "ok", realPath: fileReal }
      : { kind: "missing" };
  } catch {
    return { kind: "missing" };
  }
}

export function readBoundedUtf8(
  filePath: string,
  maxBytes: number,
  fromTail = false,
): { readonly text: string; readonly truncated: boolean } {
  let fd: number | null = null;
  try {
    const totalSize = statSync(filePath).size;
    if (totalSize === 0) return { text: "", truncated: false };
    const truncated = totalSize > maxBytes;
    const toRead = Math.min(totalSize, maxBytes);
    const startOffset = fromTail && truncated ? totalSize - toRead : 0;
    const buf = Buffer.allocUnsafe(toRead);
    fd = openSync(filePath, "r");
    let offset = 0;
    while (offset < toRead) {
      const readBytes = readSync(
        fd,
        buf,
        offset,
        toRead - offset,
        startOffset + offset,
      );
      if (readBytes <= 0) break;
      offset += readBytes;
    }
    return { text: buf.subarray(0, offset).toString("utf8"), truncated };
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        void 0;
      }
    }
  }
}

export function parseJsonlRecords(
  text: string,
  maxLines: number,
  options: {
    readonly dropPartialTail?: boolean;
    readonly dropPartialHead?: boolean;
  } = {},
): {
  readonly records: Record<string, unknown>[];
  readonly truncatedByLines: boolean;
} {
  const rawLines = text.split("\n");
  if (options.dropPartialHead && rawLines.length > 0) rawLines.shift();
  if (options.dropPartialTail && rawLines.length > 0) rawLines.pop();
  const records: Record<string, unknown>[] = [];
  let truncatedByLines = false;
  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (records.length >= maxLines) {
      truncatedByLines = true;
      break;
    }
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (isPlainObject(parsed)) records.push(parsed);
    } catch {
      records.push({ kind: "log", text: trimmed });
    }
  }
  return { records, truncatedByLines };
}

export function readLifecycleEventsFromFile(
  filePath: string | undefined,
): Record<string, unknown>[] {
  if (!filePath || !existsSync(filePath)) return [];
  try {
    if (!statSync(filePath).isFile()) return [];
  } catch {
    return [];
  }
  const { text, truncated } = readBoundedUtf8(
    filePath,
    MAX_LIFECYCLE_READ_BYTES,
    true,
  );
  const { records } = parseJsonlRecords(text, MAX_LIFECYCLE_READ_BYTES, {
    dropPartialHead: truncated,
  });
  return records.filter(
    (rec) =>
      !("kind" in rec && Object.keys(rec).length === 2 && rec.kind === "log"),
  );
}

export function collectLifecycleEventsForRun(
  runId: string,
  runDir: string | null,
  options: RunArtifactsOptions,
  pregroupedEvents?: readonly Record<string, unknown>[],
): Record<string, unknown>[] {
  const collected: Record<string, unknown>[] = [];
  const seenEventIds = new Set<string>();
  const appendIfMatching = (
    ev: Record<string, unknown>,
    checkRunId: boolean,
  ): void => {
    if (checkRunId) {
      const runRef = isPlainObject(ev.runRef) ? ev.runRef : null;
      if ((typeof runRef?.id === "string" ? runRef.id : null) !== runId) return;
    }
    const eventId = typeof ev.eventId === "string" ? ev.eventId : "";
    if (eventId) {
      if (seenEventIds.has(eventId)) return;
      seenEventIds.add(eventId);
    }
    collected.push(ev);
  };
  if (runDir) {
    const localRes = resolveContainedFile(runDir, "lifecycle-event.v1.jsonl");
    if (localRes.kind === "ok") {
      for (const ev of readLifecycleEventsFromFile(localRes.realPath)) {
        appendIfMatching(ev, false);
      }
    }
  }
  if (pregroupedEvents !== undefined) {
    for (const ev of pregroupedEvents) {
      appendIfMatching(ev, false);
    }
    return collected;
  }
  for (const ev of readLifecycleEventsFromFile(options.lifecycleEventsPath)) {
    appendIfMatching(ev, true);
  }
  for (const envelope of options.getBufferedEvents?.() ?? []) {
    appendIfMatching(envelope.data, true);
  }
  return collected;
}

export function buildRunSummary(
  runId: string,
  runDir: string | null,
  events: readonly Record<string, unknown>[],
): RunSummary | null {
  let resultObj: Record<string, unknown> | null = null;
  let hasTranscript = false;
  if (runDir) {
    const resFile = resolveContainedFile(runDir, "run-result.v1.json");
    if (resFile.kind === "ok") {
      try {
        const { text } = readBoundedUtf8(
          resFile.realPath,
          DEFAULT_MAX_RESULT_BYTES,
        );
        const parsed = JSON.parse(text) as unknown;
        if (isPlainObject(parsed)) resultObj = parsed;
      } catch {
        resultObj = null;
      }
    }
    hasTranscript =
      resolveContainedFile(runDir, "canonical-transcript.v1.jsonl").kind ===
      "ok";
  }
  if (!resultObj && !hasTranscript && events.length === 0) return null;

  const latestEvent = events.at(-1);
  const latestRunRef = isPlainObject(latestEvent?.runRef)
    ? latestEvent.runRef
    : null;
  const costObj = isPlainObject(resultObj?.cost) ? resultObj.cost : null;
  const workItemRef =
    (isPlainObject(resultObj?.workItemRef)
      ? (resultObj.workItemRef as unknown as WorkItemRef)
      : undefined) ??
    (isPlainObject(latestEvent?.workItemRef)
      ? (latestEvent.workItemRef as unknown as WorkItemRef)
      : undefined) ??
    null;
  const changeRef =
    (isPlainObject(resultObj?.changeRef)
      ? (resultObj.changeRef as unknown as ChangeRef)
      : undefined) ??
    (isPlainObject(latestEvent?.changeRef)
      ? (latestEvent.changeRef as unknown as ChangeRef)
      : undefined) ??
    null;

  return {
    runId,
    repository:
      typeof latestEvent?.repository === "string"
        ? latestEvent.repository
        : null,
    stage:
      typeof resultObj?.stage === "string"
        ? resultObj.stage
        : typeof latestEvent?.stage === "string"
          ? latestEvent.stage
          : null,
    status:
      typeof resultObj?.status === "string"
        ? resultObj.status
        : typeof latestEvent?.status === "string"
          ? latestEvent.status
          : null,
    harness: typeof resultObj?.harness === "string" ? resultObj.harness : null,
    model: typeof resultObj?.model === "string" ? resultObj.model : null,
    recordedAt:
      typeof resultObj?.recordedAt === "string"
        ? resultObj.recordedAt
        : typeof latestEvent?.timestamp === "string"
          ? latestEvent.timestamp
          : null,
    durationMs:
      typeof resultObj?.durationMs === "number" ? resultObj.durationMs : null,
    costUsd: typeof costObj?.amountUsd === "number" ? costObj.amountUsd : null,
    hasResult: resultObj !== null,
    hasTranscript,
    eventCount: events.length,
    workItemRef,
    changeRef,
    runUrl: typeof latestRunRef?.url === "string" ? latestRunRef.url : null,
    deepLinks: Array.isArray(latestEvent?.deepLinks)
      ? (latestEvent.deepLinks as readonly DeepLinkRef[])
      : [],
  };
}
