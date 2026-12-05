/**
 * CLI I/O adapter for `factory-monitor dashboard` (file input/output + optional loopback preview server).
 * Keeps `src/cli.ts` strictly <400 LOC and keeps `src/slices/dashboard/` strictly zero-I/O.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  type KpiRollup,
  readJsonlRecords,
} from "@melodic-software/factory-core";
import { escapeTableCell, formatSchemaJson } from "./shared/ndjson-format.ts";
import type {
  DashboardTheme,
  FactoryDashboardInput,
  FactoryDashboardOptions,
  MonitoredRepoConfig,
  RepoSnapshotInput,
} from "./shared/types.ts";
import { analyzeBottlenecks } from "./slices/bottlenecks/index.mjs";
import { createMonitorDaemon } from "./slices/daemon/index.mjs";
import {
  FACTORY_LIFECYCLE_STAGES,
  normalizeDashboardSnapshot,
  renderFactoryDashboardHtml,
} from "./slices/dashboard/index.mjs";
import { computeFleetStatus } from "./slices/status/index.mjs";
import { queryTraces } from "./slices/trace/index.mjs";
import { startDashboardServer } from "./slices/web-ui/index.mjs";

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
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isTelemetryRecord(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  if (Array.isArray(value.resourceSpans)) return true;
  return (
    typeof value.kind === "string" && TELEMETRY_EVENT_KINDS.has(value.kind)
  );
}

function buildTelemetryDashboardInput(
  records: readonly Record<string, unknown>[],
  observedAt: string,
  perfBudgetMs: number | undefined,
): FactoryDashboardInput {
  const rollups = records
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
  return {
    bottlenecks: analyzeBottlenecks({
      events: records,
      observedAt,
      ...(perfBudgetMs !== undefined ? { perfBudgetMs } : {}),
    }),
    traces: queryTraces(records, { observedAt }),
  };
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

function parseDashboardTheme(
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

function parseDashboardPort(raw: string | undefined): number {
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

function loadInputPayload(
  inputPath: string,
  observedAt: string,
  perfBudgetMs: number | undefined,
): FactoryDashboardInput {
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
    const records = readJsonlRecords(inputPath);
    return buildTelemetryDashboardInput(records, observedAt, perfBudgetMs);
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
    return buildTelemetryDashboardInput([parsed], observedAt, perfBudgetMs);
  }
  return parsed as FactoryDashboardInput;
}

export interface RunDashboardCliOptions {
  readonly inputPath?: string;
  readonly snapshotPath?: string;
  readonly telemetryPath?: string;
  readonly outputPath?: string;
  readonly serve: boolean;
  readonly host: string;
  readonly portRaw?: string;
  readonly once: boolean;
  readonly pretty: boolean;
  readonly ndjson: boolean;
  readonly title?: string;
  readonly themeRaw?: string;
  readonly perfBudgetMs?: number;
  readonly observedAt: string;
  readonly configuredRepos: readonly MonitoredRepoConfig[];
  readonly loadSnapshotFile: (
    snapshotPath: string | undefined,
  ) => RepoSnapshotInput[];
  readonly fetchImpl?: typeof fetch;
  readonly token?: string | null;
}

export interface DashboardCliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly close?: () => Promise<void>;
}

/**
 * Execute the `factory-monitor dashboard` CLI subcommand.
 */
export async function runDashboardCommand(
  opts: RunDashboardCliOptions,
): Promise<DashboardCliResult> {
  const theme = parseDashboardTheme(opts.themeRaw);
  const renderOptions: FactoryDashboardOptions = {
    ...(opts.title ? { title: opts.title } : {}),
    ...(theme ? { theme } : {}),
    generatedAt: opts.observedAt,
  };

  let dashboardInput: FactoryDashboardInput = null;
  if (opts.inputPath) {
    dashboardInput = loadInputPayload(
      opts.inputPath,
      opts.observedAt,
      opts.perfBudgetMs,
    );
  } else if (opts.snapshotPath) {
    const repoSnapshots = opts.loadSnapshotFile(opts.snapshotPath);
    const events = opts.telemetryPath
      ? readJsonlRecords(opts.telemetryPath)
      : [];
    dashboardInput = {
      status: computeFleetStatus(repoSnapshots, {
        observedAt: opts.observedAt,
      }),
      bottlenecks: analyzeBottlenecks({
        events,
        repoSnapshots,
        observedAt: opts.observedAt,
        ...(opts.perfBudgetMs !== undefined
          ? { perfBudgetMs: opts.perfBudgetMs }
          : {}),
      }),
      traces: queryTraces(events, { observedAt: opts.observedAt }),
    };
  } else if (opts.configuredRepos.length > 0) {
    const daemon = createMonitorDaemon({
      repos: opts.configuredRepos,
      ...(opts.telemetryPath ? { telemetryFile: opts.telemetryPath } : {}),
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      ...(opts.token !== undefined ? { token: opts.token } : {}),
    });
    const state = await daemon.runCycle();
    daemon.stop();
    const events = opts.telemetryPath
      ? readJsonlRecords(opts.telemetryPath)
      : [];
    dashboardInput = {
      status: computeFleetStatus(state.snapshots, {
        observedAt: opts.observedAt,
      }),
      bottlenecks: analyzeBottlenecks({
        events,
        repoSnapshots: state.snapshots,
        observedAt: opts.observedAt,
        ...(opts.perfBudgetMs !== undefined
          ? { perfBudgetMs: opts.perfBudgetMs }
          : {}),
      }),
      traces: queryTraces(events, { observedAt: opts.observedAt }),
      budget: state.budget,
    };
  } else if (opts.telemetryPath) {
    const events = readJsonlRecords(opts.telemetryPath);
    dashboardInput = {
      status: computeFleetStatus([], {
        observedAt: opts.observedAt,
      }),
      bottlenecks: analyzeBottlenecks({
        events,
        repoSnapshots: [],
        observedAt: opts.observedAt,
        ...(opts.perfBudgetMs !== undefined
          ? { perfBudgetMs: opts.perfBudgetMs }
          : {}),
      }),
      traces: queryTraces(events, { observedAt: opts.observedAt }),
    };
  }

  const normalized = normalizeDashboardSnapshot(dashboardInput, renderOptions);

  if (opts.serve) {
    const port = parseDashboardPort(opts.portRaw);
    const server = await startDashboardServer({
      host: opts.host,
      port,
      getSnapshot: () => ({
        status: normalized.status,
        bottlenecks: normalized.bottlenecks,
        traces: normalized.traces,
        worktrees: normalized.worktrees,
        ...(normalized.budget ? { budget: normalized.budget } : {}),
        history: normalized.history,
      }),
      renderOptions,
    });
    const payload = {
      kind: "dashboard-serve",
      url: server.url,
      host: server.host,
      port: server.port,
      observedAt: normalized.observedAt,
      stageCount: FACTORY_LIFECYCLE_STAGES.length,
    };
    const stdout = opts.pretty
      ? `Factory Monitor dashboard preview at ${escapeTableCell(server.url)}\n`
      : formatSchemaJson(payload, { ndjson: opts.ndjson });
    if (opts.once) {
      await server.close();
      return { exitCode: 0, stdout, stderr: "" };
    }
    return {
      exitCode: 0,
      stdout,
      stderr: "",
      close: () => server.close(),
    };
  }

  const html = renderFactoryDashboardHtml(normalized, renderOptions);
  if (opts.outputPath) {
    mkdirSync(path.dirname(path.resolve(opts.outputPath)), { recursive: true });
    writeFileSync(opts.outputPath, html, "utf8");
    const payload = {
      kind: "dashboard",
      outputPath: opts.outputPath,
      bytes: Buffer.byteLength(html, "utf8"),
      observedAt: normalized.observedAt,
      stageCount: FACTORY_LIFECYCLE_STAGES.length,
      repoCount: normalized.status.summary.repoCount,
      prCount: normalized.status.summary.totalPrs,
      bottleneckCount: normalized.bottlenecks.bottlenecks.length,
    };
    const stdout = opts.pretty
      ? `Wrote factory dashboard HTML (${payload.bytes} bytes) to ${escapeTableCell(opts.outputPath)}\n`
      : formatSchemaJson(payload, { ndjson: opts.ndjson });
    return { exitCode: 0, stdout, stderr: "" };
  }

  return { exitCode: 0, stdout: html, stderr: "" };
}
