/**
 * CLI I/O adapter for `automation-console dashboard` (file input/output + live auto-refreshing loopback server).
 * Keeps `src/cli.ts` strictly <400 LOC and keeps `src/slices/dashboard/` strictly zero-I/O.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import type { CollectionConfig } from "./cli-args.ts";
import {
  loadDashboardInputPayload,
  parseDashboardPort,
  parseDashboardTheme,
} from "./cli-dashboard-input.ts";
import {
  bridgeDaemonEventsToSse,
  buildLiveServerExtensions,
} from "./cli-live-events.ts";
import { escapeTableCell, formatSchemaJson } from "./shared/ndjson-format.ts";
import type {
  AutomationDashboardInput,
  AutomationDashboardOptions,
  MonitoredRepoConfig,
  RepoSnapshotInput,
} from "./shared/types.ts";
import { analyzeBottlenecks } from "./slices/bottlenecks/index.ts";
import {
  computeMainRedBreakdown,
  createMonitorDaemon,
  filterRecordsSince,
  parseSinceCutoff,
  readJsonlRecords,
  resolveDefaultArtifactCachePath,
} from "./slices/daemon/index.ts";
import {
  AUTOMATION_LIFECYCLE_STAGES,
  normalizeDashboardSnapshot,
  renderAutomationDashboardHtml,
} from "./slices/dashboard/index.ts";
import { computeFleetStatus } from "./slices/status/index.ts";
import { queryTraces } from "./slices/trace/index.ts";
import { startDashboardServer } from "./slices/web-ui/index.ts";

export interface RunDashboardCliOptions {
  readonly inputPath?: string;
  readonly snapshotPath?: string;
  readonly telemetryPath?: string;
  readonly outputPath?: string;
  readonly serve: boolean;
  readonly host: string;
  readonly portRaw?: string;
  readonly collection: CollectionConfig;
  readonly log: (line: string) => void;
  readonly once: boolean;
  readonly pretty: boolean;
  readonly ndjson: boolean;
  readonly title?: string;
  readonly themeRaw?: string;
  readonly perfBudgetMs?: number;
  readonly observedAt: string;
  readonly org?: string;
  readonly since?: string;
  readonly tokenCmd?: string;
  readonly reposRoot?: string;
  readonly staleDays?: number;
  readonly runGit?: (cwd: string, args: readonly string[]) => string;
  readonly configuredRepos: readonly MonitoredRepoConfig[];
  readonly loadSnapshotFile: (
    snapshotPath: string | undefined,
  ) => RepoSnapshotInput[];
  readonly fetchImpl?: typeof fetch;
  readonly token?: string | null;
  readonly cacheFilePath?: string | null;
  readonly lifecycleEventsPath?: string | undefined;
  readonly runArtifactsDir?: string | undefined;
  readonly hilRepos?: readonly string[] | undefined;
}

export interface DashboardCliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly close?: () => Promise<void>;
}

async function finalizeServeResult(
  once: boolean,
  stdout: string,
  close: () => Promise<void>,
): Promise<DashboardCliResult> {
  if (once) {
    await close();
    return { exitCode: 0, stdout, stderr: "" };
  }
  return { exitCode: 0, stdout, stderr: "", close };
}

/**
 * Execute the `automation-console dashboard` CLI subcommand.
 */
export async function runDashboardCommand(
  opts: RunDashboardCliOptions,
): Promise<DashboardCliResult> {
  const theme = parseDashboardTheme(opts.themeRaw);
  const sinceCutoffMs = parseSinceCutoff(opts.since)?.ms ?? null;
  const hasLiveTarget = Boolean(opts.org) || opts.configuredRepos.length > 0;
  const isLiveServe =
    opts.serve && !opts.inputPath && !opts.snapshotPath && hasLiveTarget;

  if (isLiveServe) {
    const port = parseDashboardPort(opts.portRaw);
    const cacheFilePath =
      opts.cacheFilePath !== undefined
        ? opts.cacheFilePath
        : opts.fetchImpl || process.env.NODE_TEST_CONTEXT
          ? null
          : resolveDefaultArtifactCachePath();
    const daemon = createMonitorDaemon({
      repos: opts.configuredRepos,
      ...(opts.org ? { org: opts.org } : {}),
      ...(opts.since ? { since: opts.since } : {}),
      ...(opts.telemetryPath ? { telemetryFile: opts.telemetryPath } : {}),
      ...opts.collection,
      cacheFilePath,
      log: opts.log,
      ...(opts.perfBudgetMs !== undefined
        ? { perfBudgetMs: opts.perfBudgetMs }
        : {}),
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      ...(opts.token !== undefined ? { token: opts.token } : {}),
      ...(opts.tokenCmd ? { tokenCmd: opts.tokenCmd } : {}),
      ...(opts.reposRoot ? { reposRoot: opts.reposRoot } : {}),
      ...(opts.staleDays !== undefined ? { staleDays: opts.staleDays } : {}),
      ...(opts.runGit ? { runGit: opts.runGit } : {}),
    });

    if (opts.once) {
      await daemon.start();
    }
    const liveRenderOptions: AutomationDashboardOptions = {
      ...(opts.title ? { title: opts.title } : {}),
      ...(theme ? { theme } : {}),
      refreshIntervalSec: Math.max(
        1,
        Math.round(opts.collection.pollIntervalMs / 1000),
      ),
      apiStateUrl: "/api/state",
    };

    let server: Awaited<ReturnType<typeof startDashboardServer>>;
    try {
      server = await startDashboardServer({
        host: opts.host,
        port,
        getSnapshot: () => {
          const live = daemon.getState();
          return {
            status: live.status,
            bottlenecks: live.bottlenecks,
            traces: live.traces,
            worktrees: live.worktrees,
            budget: live.budget,
            history: live.history,
            repoConventions: live.repoConventions,
            collector: live.collector,
            mainRedDurationMs: live.mainRedDurationMs,
            mainRedByRepo: live.mainRedByRepo,
          };
        },
        renderOptions: liveRenderOptions,
        updateCollection: (change) => {
          daemon.updateSettings(change);
        },
        ...buildLiveServerExtensions(opts),
      });
    } catch (error) {
      daemon.stop();
      throw error;
    }

    const unbridgeEvents = bridgeDaemonEventsToSse(
      daemon.events,
      server.publishEvent,
    );
    if (!opts.once) {
      void daemon.start().catch((error: unknown) => {
        const message = daemon.recordError(error);
        process.stderr.write(
          `automation-console daemon startup error: ${message}\n`,
        );
      });
    }

    let closed = false;
    const close = async (): Promise<void> => {
      if (closed) return;
      closed = true;
      unbridgeEvents();
      await server.close();
      daemon.stop();
    };

    const initialState = daemon.getState();
    const initialCycleCount = initialState.collector.cycleCount ?? 0;
    const pollIntervalMs =
      initialState.collector.pollIntervalMs ?? opts.collection.pollIntervalMs;
    const payload = {
      kind: "dashboard-serve",
      live: true,
      initializing: initialCycleCount === 0,
      cycleCount: initialCycleCount,
      url: server.url,
      host: server.host,
      port: server.port,
      pollIntervalMs,
      collection: initialState.collector.collection?.state ?? "active",
      ...(opts.org ? { org: opts.org } : {}),
      observedAt: initialState.status.observedAt,
      repoCount: initialState.status.summary.repoCount,
      stageCount: AUTOMATION_LIFECYCLE_STAGES.length,
    };
    const stdout = opts.pretty
      ? `Repository automation live dashboard at ${escapeTableCell(server.url)} (refresh ${Math.round(pollIntervalMs / 1000)}s)\n`
      : formatSchemaJson(payload, { ndjson: opts.ndjson });

    return finalizeServeResult(opts.once, stdout, close);
  }

  const renderOptions: AutomationDashboardOptions = {
    ...(opts.title ? { title: opts.title } : {}),
    ...(theme ? { theme } : {}),
    generatedAt: opts.observedAt,
  };

  let dashboardInput: AutomationDashboardInput = null;
  if (opts.inputPath) {
    dashboardInput = await loadDashboardInputPayload(
      opts.inputPath,
      opts.observedAt,
      opts.perfBudgetMs,
      sinceCutoffMs,
    );
  } else if (opts.snapshotPath) {
    const repoSnapshots = opts.loadSnapshotFile(opts.snapshotPath);
    const events = opts.telemetryPath
      ? filterRecordsSince(
          await readJsonlRecords<Record<string, unknown>>(opts.telemetryPath),
          sinceCutoffMs,
        )
      : [];
    const mainRed = computeMainRedBreakdown(events, opts.observedAt);
    dashboardInput = {
      status: computeFleetStatus(repoSnapshots, {
        observedAt: opts.observedAt,
      }),
      bottlenecks: analyzeBottlenecks({
        events,
        repoSnapshots,
        observedAt: opts.observedAt,
        mainRedDurationMs: mainRed.mainRedDurationMs,
        mainRedByRepo: mainRed.mainRedByRepo,
        ...(opts.perfBudgetMs !== undefined
          ? { perfBudgetMs: opts.perfBudgetMs }
          : {}),
      }),
      traces: queryTraces(events, { observedAt: opts.observedAt }),
      mainRedDurationMs: mainRed.mainRedDurationMs,
      mainRedByRepo: mainRed.mainRedByRepo,
    };
  } else if (hasLiveTarget) {
    const parsedObservedAtMs = Date.parse(opts.observedAt);
    const daemon = createMonitorDaemon({
      repos: opts.configuredRepos,
      ...(opts.org ? { org: opts.org } : {}),
      ...(opts.since ? { since: opts.since } : {}),
      ...(opts.telemetryPath ? { telemetryFile: opts.telemetryPath } : {}),
      ...(opts.perfBudgetMs !== undefined
        ? { perfBudgetMs: opts.perfBudgetMs }
        : {}),
      ...(Number.isFinite(parsedObservedAtMs)
        ? { nowMs: () => parsedObservedAtMs }
        : {}),
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      ...(opts.token !== undefined ? { token: opts.token } : {}),
      ...(opts.tokenCmd ? { tokenCmd: opts.tokenCmd } : {}),
      ...(opts.reposRoot ? { reposRoot: opts.reposRoot } : {}),
      ...(opts.staleDays !== undefined ? { staleDays: opts.staleDays } : {}),
      ...(opts.runGit ? { runGit: opts.runGit } : {}),
    });
    const state = await daemon.runCycle();
    daemon.stop();
    dashboardInput = {
      status: state.status,
      bottlenecks: state.bottlenecks,
      traces: state.traces,
      worktrees: state.worktrees,
      budget: state.budget,
      history: state.history,
      repoConventions: state.repoConventions,
      collector: state.collector,
      mainRedDurationMs: state.mainRedDurationMs,
      mainRedByRepo: state.mainRedByRepo,
    };
  } else if (opts.telemetryPath) {
    const events = filterRecordsSince(
      await readJsonlRecords<Record<string, unknown>>(opts.telemetryPath),
      sinceCutoffMs,
    );
    const mainRed = computeMainRedBreakdown(events, opts.observedAt);
    dashboardInput = {
      status: computeFleetStatus([], {
        observedAt: opts.observedAt,
      }),
      bottlenecks: analyzeBottlenecks({
        events,
        repoSnapshots: [],
        observedAt: opts.observedAt,
        mainRedDurationMs: mainRed.mainRedDurationMs,
        mainRedByRepo: mainRed.mainRedByRepo,
        ...(opts.perfBudgetMs !== undefined
          ? { perfBudgetMs: opts.perfBudgetMs }
          : {}),
      }),
      traces: queryTraces(events, { observedAt: opts.observedAt }),
      mainRedDurationMs: mainRed.mainRedDurationMs,
      mainRedByRepo: mainRed.mainRedByRepo,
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
        repoConventions: normalized.repoConventions,
        collector: normalized.collector,
        mainRedDurationMs: normalized.mainRedDurationMs,
        mainRedByRepo: normalized.mainRedByRepo,
      }),
      renderOptions: {
        ...renderOptions,
        apiStateUrl: "/api/state",
      },
      ...buildLiveServerExtensions(opts),
    });
    const payload = {
      kind: "dashboard-serve",
      live: false,
      url: server.url,
      host: server.host,
      port: server.port,
      observedAt: normalized.observedAt,
      stageCount: AUTOMATION_LIFECYCLE_STAGES.length,
    };
    const stdout = opts.pretty
      ? `Repository automation dashboard preview at ${escapeTableCell(server.url)}\n`
      : formatSchemaJson(payload, { ndjson: opts.ndjson });
    return finalizeServeResult(opts.once, stdout, () => server.close());
  }

  const html = renderAutomationDashboardHtml(normalized, renderOptions);
  if (opts.outputPath) {
    mkdirSync(path.dirname(path.resolve(opts.outputPath)), { recursive: true });
    writeFileSync(opts.outputPath, html, "utf8");
    const payload = {
      kind: "dashboard",
      outputPath: opts.outputPath,
      bytes: Buffer.byteLength(html, "utf8"),
      observedAt: normalized.observedAt,
      stageCount: AUTOMATION_LIFECYCLE_STAGES.length,
      repoCount: normalized.status.summary.repoCount,
      prCount: normalized.status.summary.totalPrs,
      bottleneckCount: normalized.bottlenecks.bottlenecks.length,
    };
    const stdout = opts.pretty
      ? `Wrote automation dashboard HTML (${payload.bytes} bytes) to ${escapeTableCell(opts.outputPath)}\n`
      : formatSchemaJson(payload, { ndjson: opts.ndjson });
    return { exitCode: 0, stdout, stderr: "" };
  }

  return { exitCode: 0, stdout: html, stderr: "" };
}
