/**
 * Input file loading and validation helpers for `automation-console dashboard`.
 */

import { existsSync, readFileSync } from "node:fs";
import { readJsonlRecords } from "@melodic-software/automation-core";
import type { KpiRollup } from "./shared/kpi-types.ts";
import type {
  AutomationDashboardInput,
  DashboardTheme,
  RepoSnapshotInput,
} from "./shared/types.ts";
import { analyzeBottlenecks } from "./slices/bottlenecks/index.mjs";
import {
  computeMainRedBreakdown,
  filterRecordsSince,
} from "./slices/daemon/index.mjs";
import { computeFleetStatus } from "./slices/status/index.mjs";
import { queryTraces } from "./slices/trace/index.mjs";

const DEFAULT_DASHBOARD_SERVE_PORT = 8775;
const MAX_TCP_PORT = 65535;
const VALID_THEMES = new Set<DashboardTheme>(["auto", "dark", "light"]);
const TELEMETRY_EVENT_KINDS = new Set([
  "lane-outcome",
  "workflow-run",
  "e2e-lead-time",
  "pr-ci-hold",
  "merge-queue",
  "concurrency-sample",
  "pr-merge",
  "perf-check",
  "runner-queue-wait",
  "main-branch-ci",
  "main-branch-ci-coverage",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isTelemetryRecord(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  if (Array.isArray(value.resourceSpans)) return true;
  if (
    typeof value.stage === "string" &&
    typeof value.status === "string" &&
    typeof value.runId === "string" &&
    (value.schemaVersion === "1.0.0" || value.schemaVersion === 1)
  ) {
    return true;
  }
  if (
    typeof value.eventType === "string" &&
    typeof value.timestamp === "string" &&
    isRecord(value.runRef)
  ) {
    return true;
  }
  return (
    typeof value.kind === "string" && TELEMETRY_EVENT_KINDS.has(value.kind)
  );
}

function isKpiRollupRecord(value: unknown): value is KpiRollup {
  return (
    isRecord(value) &&
    isRecord(value.e2eLeadTime) &&
    isRecord(value.autonomousMerge) &&
    isRecord(value.mergeQueue) &&
    isRecord(value.perfBudget)
  );
}

function isRepoSnapshotArray(value: unknown): value is RepoSnapshotInput[] {
  if (!Array.isArray(value)) return false;
  if (value.length === 0) return true;
  const first = value[0];
  return (
    isRecord(first) &&
    typeof first.owner === "string" &&
    typeof first.repo === "string"
  );
}

function buildTelemetryDashboardInput(
  records: readonly Record<string, unknown>[],
  observedAt: string,
  perfBudgetMs: number | undefined,
  sinceCutoffMs: number | null = null,
): AutomationDashboardInput {
  const filteredRecords = filterRecordsSince(records, sinceCutoffMs);
  const rollups = filteredRecords
    .map((rec) =>
      rec.kind === "kpi-rollup" && isKpiRollupRecord(rec.rollup)
        ? rec.rollup
        : isKpiRollupRecord(rec)
          ? rec
          : null,
    )
    .filter((r): r is KpiRollup => r !== null);
  if (rollups.length > 0) {
    const latest = rollups[rollups.length - 1];
    return {
      ...(latest ? { kpiRollup: latest } : {}),
      history: rollups,
    };
  }
  const mainRed = computeMainRedBreakdown(filteredRecords, observedAt);
  return {
    bottlenecks: analyzeBottlenecks({
      events: filteredRecords,
      observedAt,
      mainRedDurationMs: mainRed.mainRedDurationMs,
      mainRedByRepo: mainRed.mainRedByRepo,
      ...(perfBudgetMs !== undefined ? { perfBudgetMs } : {}),
    }),
    traces: queryTraces(filteredRecords, { observedAt }),
    mainRedDurationMs: mainRed.mainRedDurationMs,
    mainRedByRepo: mainRed.mainRedByRepo,
  };
}

export function parseDashboardTheme(
  raw: string | undefined,
): DashboardTheme | undefined {
  if (raw === undefined) return undefined;
  if (!VALID_THEMES.has(raw as DashboardTheme)) {
    throw new RangeError(
      `--theme must be one of auto, dark, light (got "${raw}")`,
    );
  }
  return raw as DashboardTheme;
}

export function parseDashboardPort(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_DASHBOARD_SERVE_PORT;
  if (!/^\d+$/u.test(raw)) {
    throw new RangeError(
      `--port must be an integer between 0 and ${MAX_TCP_PORT} (got "${raw}")`,
    );
  }
  const port = Number(raw);
  if (!Number.isSafeInteger(port) || port < 0 || port > MAX_TCP_PORT) {
    throw new RangeError(
      `--port must be an integer between 0 and ${MAX_TCP_PORT} (got "${raw}")`,
    );
  }
  return port;
}

export async function loadDashboardInputPayload(
  inputPath: string,
  observedAt: string,
  perfBudgetMs: number | undefined,
  sinceCutoffMs: number | null = null,
): Promise<AutomationDashboardInput> {
  if (!existsSync(inputPath)) {
    throw new Error(`input file not found: ${inputPath}`);
  }
  const raw = readFileSync(inputPath, "utf8").trim();
  if (!raw) return null;

  let parsed: unknown;
  let parsedAsJson = false;
  try {
    parsed = JSON.parse(raw) as unknown;
    parsedAsJson = true;
  } catch {
    parsedAsJson = false;
  }

  if (!parsedAsJson) {
    const records = await readJsonlRecords<Record<string, unknown>>(inputPath);
    return buildTelemetryDashboardInput(
      records,
      observedAt,
      perfBudgetMs,
      sinceCutoffMs,
    );
  }

  if (Array.isArray(parsed)) {
    if (parsed.length > 0 && parsed.every(isKpiRollupRecord)) {
      const latest = parsed[parsed.length - 1];
      return {
        ...(latest ? { kpiRollup: latest } : {}),
        history: parsed,
      };
    }
    if (parsed.length > 0 && parsed.some(isTelemetryRecord)) {
      return buildTelemetryDashboardInput(
        parsed.filter(isRecord),
        observedAt,
        perfBudgetMs,
        sinceCutoffMs,
      );
    }
    if (isRepoSnapshotArray(parsed)) {
      return {
        status: computeFleetStatus(parsed, { observedAt }),
        bottlenecks: analyzeBottlenecks({
          repoSnapshots: parsed,
          observedAt,
          ...(perfBudgetMs !== undefined ? { perfBudgetMs } : {}),
        }),
        traces: queryTraces([], { observedAt }),
      };
    }
    throw new Error("unsupported JSON array in --input file");
  }
  if (
    isRecord(parsed) &&
    Array.isArray(parsed.repositories) &&
    !isRecord(parsed.summary)
  ) {
    const repos = parsed.repositories as RepoSnapshotInput[];
    return {
      status: computeFleetStatus(repos, { observedAt }),
      bottlenecks: analyzeBottlenecks({
        repoSnapshots: repos,
        observedAt,
        ...(perfBudgetMs !== undefined ? { perfBudgetMs } : {}),
      }),
      traces: queryTraces([], { observedAt }),
    };
  }
  if (isTelemetryRecord(parsed)) {
    return buildTelemetryDashboardInput(
      [parsed],
      observedAt,
      perfBudgetMs,
      sinceCutoffMs,
    );
  }
  return parsed as AutomationDashboardInput;
}
