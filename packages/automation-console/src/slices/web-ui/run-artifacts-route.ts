/**
 * Read-only HTTP handlers for `/api/runs`, `/api/runs/:id/transcript`, and `/api/runs/:id/result`.
 */

import { existsSync, readdirSync } from "node:fs";
import type { RunSummary } from "./console-types.ts";
import {
  buildRunSummary,
  collectLifecycleEventsForRun,
  DEFAULT_MAX_RESULT_BYTES,
  DEFAULT_MAX_TRANSCRIPT_BYTES,
  DEFAULT_MAX_TRANSCRIPT_LINES,
  isPlainObject,
  parseJsonlRecords,
  parseValidRunId,
  RUN_ID_PATTERN,
  type RunArtifactsOptions,
  readBoundedUtf8,
  readLifecycleEventsFromFile,
  resolveContainedFile,
  resolveContainedRunDir,
} from "./run-artifacts-store.ts";
import { scrubSecrets } from "./secret-scrub.ts";

export {
  DEFAULT_MAX_RESULT_BYTES,
  DEFAULT_MAX_TRANSCRIPT_BYTES,
  DEFAULT_MAX_TRANSCRIPT_LINES,
  parseValidRunId,
  RUN_ID_PATTERN,
  type RunArtifactsOptions,
};

export interface RouteJsonResponse {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

function listAllRuns(options: RunArtifactsOptions): RouteJsonResponse {
  const eventsByRun = new Map<string, Record<string, unknown>[]>();
  const addEvent = (ev: Record<string, unknown>): void => {
    const runRef = isPlainObject(ev.runRef) ? ev.runRef : null;
    const runId = typeof runRef?.id === "string" ? runRef.id : "";
    if (!RUN_ID_PATTERN.test(runId)) return;
    const list = eventsByRun.get(runId) ?? [];
    list.push(ev);
    eventsByRun.set(runId, list);
  };
  for (const ev of readLifecycleEventsFromFile(options.lifecycleEventsPath)) {
    addEvent(ev);
  }
  for (const env of options.getBufferedEvents?.() ?? []) {
    addEvent(env.data);
  }

  const discoveredIds = new Set<string>(eventsByRun.keys());
  const dirMap = new Map<string, string>();
  if (options.runArtifactsDir && existsSync(options.runArtifactsDir)) {
    try {
      for (const entry of readdirSync(options.runArtifactsDir, {
        withFileTypes: true,
      })) {
        if (!RUN_ID_PATTERN.test(entry.name)) continue;
        const resolved = resolveContainedRunDir(
          options.runArtifactsDir,
          entry.name,
        );
        if (resolved.kind === "ok") {
          discoveredIds.add(entry.name);
          dirMap.set(entry.name, resolved.realPath);
        }
      }
    } catch {
      void 0;
    }
  }

  const summaries: RunSummary[] = [];
  for (const runId of discoveredIds) {
    const runDir = dirMap.get(runId) ?? null;
    const events = collectLifecycleEventsForRun(
      runId,
      runDir,
      options,
      eventsByRun.get(runId) ?? [],
    );
    const summary = buildRunSummary(runId, runDir, events);
    if (summary) summaries.push(summary);
  }
  summaries.sort(
    (a, b) =>
      (b.recordedAt ?? "").localeCompare(a.recordedAt ?? "") ||
      a.runId.localeCompare(b.runId),
  );
  return {
    status: 200,
    body: scrubSecrets({ schemaVersion: 1, runs: summaries.slice(0, 200) }),
  };
}

/**
 * Handle `GET /api/runs`, `GET /api/runs/:id/transcript`, and `GET /api/runs/:id/result`.
 * Returns `null` when the pathname is not a `/api/runs` route.
 */
export function handleRunArtifactsRoute(
  pathname: string,
  options: RunArtifactsOptions,
): RouteJsonResponse | null {
  if (pathname === "/api/runs") return listAllRuns(options);
  if (!pathname.startsWith("/api/runs/")) return null;

  const suffixMatch = pathname.match(
    /^\/api\/runs\/(.+)\/(transcript|result)$/u,
  );
  if (!suffixMatch) {
    const rest = pathname.slice("/api/runs/".length);
    if (rest && !rest.includes("/") && !parseValidRunId(rest)) {
      return { status: 400, body: { error: "Invalid run ID" } };
    }
    return { status: 404, body: { error: "Not Found" } };
  }

  const rawId = suffixMatch[1] ?? "";
  const kind = suffixMatch[2];
  if (rawId.includes("/"))
    return { status: 400, body: { error: "Invalid run ID" } };
  const runId = parseValidRunId(rawId);
  if (!runId) return { status: 400, body: { error: "Invalid run ID" } };

  const dirCheck = resolveContainedRunDir(options.runArtifactsDir, runId);
  if (dirCheck.kind === "escape") {
    return {
      status: 403,
      body: { error: "Forbidden (run path escapes artifacts root)" },
    };
  }
  const runDir = dirCheck.kind === "ok" ? dirCheck.realPath : null;
  const lifecycleEvents = collectLifecycleEventsForRun(runId, runDir, options);

  if (kind === "transcript") {
    if (!runDir && lifecycleEvents.length === 0) {
      return { status: 404, body: { error: "Run not found" } };
    }
    let transcript: Record<string, unknown>[] = [];
    let truncated = false;
    if (runDir) {
      const txCheck = resolveContainedFile(
        runDir,
        "canonical-transcript.v1.jsonl",
      );
      if (txCheck.kind === "escape") {
        return {
          status: 403,
          body: { error: "Forbidden (transcript path escapes run directory)" },
        };
      }
      if (txCheck.kind === "ok") {
        const maxBytes =
          options.maxTranscriptBytes ?? DEFAULT_MAX_TRANSCRIPT_BYTES;
        const maxLines =
          options.maxTranscriptLines ?? DEFAULT_MAX_TRANSCRIPT_LINES;
        const readRes = readBoundedUtf8(txCheck.realPath, maxBytes, false);
        const parsed = parseJsonlRecords(readRes.text, maxLines, {
          dropPartialTail: readRes.truncated,
        });
        transcript = parsed.records;
        truncated = readRes.truncated || parsed.truncatedByLines;
      } else if (
        resolveContainedFile(runDir, "run-result.v1.json").kind !== "ok" &&
        lifecycleEvents.length === 0
      ) {
        return { status: 404, body: { error: "Run transcript not found" } };
      }
    }
    return {
      status: 200,
      body: scrubSecrets({
        schemaVersion: 1,
        runId,
        transcript,
        lifecycleEvents,
        truncated,
        totalLines: transcript.length,
      }),
    };
  }

  if (!runDir && lifecycleEvents.length === 0) {
    return { status: 404, body: { error: "Run not found" } };
  }
  let result: Record<string, unknown> | null = null;
  if (runDir) {
    const resCheck = resolveContainedFile(runDir, "run-result.v1.json");
    if (resCheck.kind === "escape") {
      return {
        status: 403,
        body: { error: "Forbidden (result path escapes run directory)" },
      };
    }
    if (resCheck.kind === "ok") {
      const maxBytes = options.maxResultBytes ?? DEFAULT_MAX_RESULT_BYTES;
      const readRes = readBoundedUtf8(resCheck.realPath, maxBytes, false);
      if (readRes.truncated) {
        return {
          status: 413,
          body: { error: "Run result exceeds maximum size" },
        };
      }
      try {
        const parsed = JSON.parse(readRes.text) as unknown;
        if (!isPlainObject(parsed)) {
          return { status: 422, body: { error: "Invalid run result payload" } };
        }
        result = parsed;
      } catch {
        return { status: 422, body: { error: "Malformed run result JSON" } };
      }
    } else if (lifecycleEvents.length === 0) {
      return { status: 404, body: { error: "Run result not found" } };
    }
  }

  return {
    status: 200,
    body: scrubSecrets({ schemaVersion: 1, runId, result, lifecycleEvents }),
  };
}
