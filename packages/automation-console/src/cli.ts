/**
 * Agent-agnostic and human-friendly CLI for `automation-console`.
 * Supports schema-versioned `--json` / `--ndjson` and `--pretty` across
 * `status`, `bottlenecks`, `trace`, `worktree-audit`, `dashboard`, and `serve`/`daemon`.
 */

import process from "node:process";
import {
  HELP_TEXT,
  loadSnapshotFile,
  parseMonitorCliArgs,
  parseRepoFlags,
  resolveCollectionConfig,
  VERSION,
} from "./cli-args.ts";
import { runDashboardCommand } from "./cli-dashboard.ts";
import {
  bridgeDaemonEventsToSse,
  buildLiveServerExtensions,
} from "./cli-live-events.ts";
import { escapeTableCell, formatSchemaJson } from "./shared/ndjson-format.ts";
import type { RepoSnapshotInput } from "./shared/types.ts";
import {
  analyzeBottlenecks,
  renderBottlenecksOutput,
} from "./slices/bottlenecks/index.ts";
import {
  computeMainRedBreakdown,
  createMonitorDaemon,
  filterRecordsSince,
  loadMonitorConfig,
  parseSinceCutoff,
  readJsonlRecords,
  resolveDefaultArtifactCachePath,
} from "./slices/daemon/index.ts";
import {
  computeFleetStatus,
  renderStatusOutput,
} from "./slices/status/index.ts";
import { queryTraces, renderTraceOutput } from "./slices/trace/index.ts";
import { startDashboardServer } from "./slices/web-ui/index.ts";
import {
  auditWorktrees,
  renderWorktreeAuditOutput,
} from "./slices/worktree-audit/index.ts";

export interface RunCliRuntime {
  readonly cwd?: string;
  readonly fetchImpl?: typeof fetch;
  readonly token?: string | null;
  readonly runGit?: (cwd: string, args: readonly string[]) => string;
  readonly observedAt?: string;
  readonly cacheFilePath?: string | null;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly log?: (line: string) => void;
}

export interface RunCliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly close?: () => Promise<void>;
}

/**
 * Execute one `automation-console` CLI invocation and return `{ exitCode, stdout, stderr, close? }`.
 */
export async function runCli(
  argv: readonly string[],
  runtime: RunCliRuntime = {},
): Promise<RunCliResult> {
  const { values, positionals } = parseMonitorCliArgs(argv);

  if (values.help) {
    return { exitCode: 0, stdout: HELP_TEXT, stderr: "" };
  }
  if (values.version) {
    return { exitCode: 0, stdout: `${VERSION}\n`, stderr: "" };
  }

  const command = positionals[0];
  if (!command) {
    return { exitCode: 2, stdout: "", stderr: HELP_TEXT };
  }

  const pretty = Boolean(values.pretty) && !values.json;
  const ndjson = Boolean(values.ndjson);
  const observedAt = runtime.observedAt ?? new Date().toISOString();

  const fileConfig = loadMonitorConfig(values.config);
  const configuredRepos = [
    ...fileConfig.repositories,
    ...parseRepoFlags(values.repo),
  ];
  const org = values.org?.trim() || fileConfig.org;
  const since = values.since?.trim() || fileConfig.since;
  let sinceCutoffMs: number | null = null;
  if (since !== undefined) {
    try {
      sinceCutoffMs = parseSinceCutoff(since)?.ms ?? null;
    } catch {
      throw new RangeError(
        `--since must be a valid ISO-8601 timestamp (got "${since}")`,
      );
    }
  }
  const tokenCmd = values["token-cmd"]?.trim() || undefined;
  const reposRoot = values["repos-root"]?.trim() || undefined;
  const parsedStaleDays = values["stale-days"]
    ? Number(values["stale-days"])
    : undefined;
  const staleDays =
    parsedStaleDays !== undefined && Number.isFinite(parsedStaleDays)
      ? parsedStaleDays
      : undefined;
  const resolveCollection = () =>
    resolveCollectionConfig(values, runtime.env ?? process.env, fileConfig);
  const log =
    runtime.log ??
    ((line: string) => {
      process.stderr.write(`${line}\n`);
    });

  if (command === "status") {
    if (values.snapshot) {
      const report = computeFleetStatus(loadSnapshotFile(values.snapshot), {
        observedAt,
      });
      return {
        exitCode: 0,
        stdout: renderStatusOutput(report, { pretty, ndjson }),
        stderr: "",
      };
    }
    const daemon = createMonitorDaemon({
      repos: configuredRepos,
      ...(org ? { org } : {}),
      ...(since ? { since } : {}),
      ...(tokenCmd ? { tokenCmd } : {}),
      ...(runtime.fetchImpl ? { fetchImpl: runtime.fetchImpl } : {}),
      ...(runtime.token !== undefined ? { token: runtime.token } : {}),
    });
    const state = await daemon.runCycle();
    daemon.stop();
    return {
      exitCode: 0,
      stdout: renderStatusOutput(state.status, { pretty, ndjson }),
      stderr: "",
    };
  }

  if (command === "bottlenecks") {
    const events = values.telemetry
      ? filterRecordsSince(
          await readJsonlRecords<Record<string, unknown>>(values.telemetry),
          sinceCutoffMs,
        )
      : [];
    let repoSnapshots: RepoSnapshotInput[] = [];
    if (values.snapshot) {
      repoSnapshots = loadSnapshotFile(values.snapshot);
    } else if (org || configuredRepos.length > 0) {
      const parsedObservedAtMs = Date.parse(observedAt);
      const daemon = createMonitorDaemon({
        repos: configuredRepos,
        ...(org ? { org } : {}),
        ...(tokenCmd ? { tokenCmd } : {}),
        ...(values.telemetry ? { telemetryFile: values.telemetry } : {}),
        ...(since ? { since } : {}),
        ...(values["perf-budget-ms"]
          ? { perfBudgetMs: Number(values["perf-budget-ms"]) }
          : {}),
        ...(Number.isFinite(parsedObservedAtMs)
          ? { nowMs: () => parsedObservedAtMs }
          : {}),
        ...(runtime.fetchImpl ? { fetchImpl: runtime.fetchImpl } : {}),
        ...(runtime.token !== undefined ? { token: runtime.token } : {}),
      });
      const state = await daemon.runCycle();
      daemon.stop();
      return {
        exitCode: 0,
        stdout: renderBottlenecksOutput(state.bottlenecks, { pretty, ndjson }),
        stderr: "",
      };
    }
    const mainRed = computeMainRedBreakdown(events, observedAt);
    const report = analyzeBottlenecks({
      events,
      repoSnapshots,
      observedAt,
      mainRedDurationMs: mainRed.mainRedDurationMs,
      mainRedByRepo: mainRed.mainRedByRepo,
      ...(values["perf-budget-ms"]
        ? { perfBudgetMs: Number(values["perf-budget-ms"]) }
        : {}),
    });
    return {
      exitCode: 0,
      stdout: renderBottlenecksOutput(report, { pretty, ndjson }),
      stderr: "",
    };
  }

  if (command === "trace") {
    const records = values.telemetry
      ? filterRecordsSince(
          await readJsonlRecords<Record<string, unknown>>(values.telemetry),
          sinceCutoffMs,
        )
      : [];
    const entityKind = values.pr
      ? "pr"
      : values.issue
        ? "issue"
        : values["entity-kind"];
    const entityId = values.pr ?? values.issue ?? values["entity-id"];
    const report = queryTraces(records, {
      ...(values["trace-id"] ? { traceId: values["trace-id"] } : {}),
      ...(entityKind ? { entityKind } : {}),
      ...(entityId ? { entityId } : {}),
      observedAt,
    });
    return {
      exitCode: 0,
      stdout: renderTraceOutput(report, { pretty, ndjson }),
      stderr: "",
    };
  }

  if (command === "worktree-audit") {
    const repoDir = values["repo-dir"] ?? runtime.cwd ?? process.cwd();
    const report = auditWorktrees({
      repoDir,
      ...(staleDays !== undefined ? { staleDays } : {}),
      ...(runtime.runGit ? { runGit: runtime.runGit } : {}),
      observedAt,
    });
    return {
      exitCode: 0,
      stdout: renderWorktreeAuditOutput(report, { pretty, ndjson }),
      stderr: "",
    };
  }

  if (command === "dashboard") {
    const collection = resolveCollection();
    return runDashboardCommand({
      ...(values.input ? { inputPath: values.input } : {}),
      ...(values.snapshot ? { snapshotPath: values.snapshot } : {}),
      ...(values.telemetry ? { telemetryPath: values.telemetry } : {}),
      ...(values.output ? { outputPath: values.output } : {}),
      serve: Boolean(values.serve),
      host: values.bind ?? values.host ?? "127.0.0.1",
      ...(values.port !== undefined ? { portRaw: values.port } : {}),
      collection,
      log,
      once: Boolean(values.once),
      pretty,
      ndjson,
      ...(values.title ? { title: values.title } : {}),
      ...(values.theme ? { themeRaw: values.theme } : {}),
      ...(values["perf-budget-ms"]
        ? { perfBudgetMs: Number(values["perf-budget-ms"]) }
        : {}),
      observedAt,
      ...(org ? { org } : {}),
      ...(since ? { since } : {}),
      ...(tokenCmd ? { tokenCmd } : {}),
      ...(reposRoot ? { reposRoot } : {}),
      ...(staleDays !== undefined ? { staleDays } : {}),
      ...(runtime.runGit ? { runGit: runtime.runGit } : {}),
      configuredRepos,
      loadSnapshotFile,
      ...(runtime.fetchImpl ? { fetchImpl: runtime.fetchImpl } : {}),
      ...(runtime.token !== undefined ? { token: runtime.token } : {}),
      ...(runtime.cacheFilePath !== undefined
        ? { cacheFilePath: runtime.cacheFilePath }
        : {}),
      ...(values["events-file"]
        ? { lifecycleEventsPath: values["events-file"] }
        : {}),
      ...(values["artifacts-dir"]
        ? { runArtifactsDir: values["artifacts-dir"] }
        : {}),
      ...(values["hil-repo"] ? { hilRepos: values["hil-repo"] } : {}),
    });
  }

  if (command === "serve" || command === "daemon") {
    const collection = resolveCollection();
    const port = Number.parseInt(values.port ?? "0", 10);
    const host = values.bind ?? values.host ?? "127.0.0.1";
    const repoDir = values["repo-dir"] ?? runtime.cwd ?? process.cwd();
    const cacheFilePath =
      runtime.cacheFilePath !== undefined
        ? runtime.cacheFilePath
        : runtime.fetchImpl || process.env.NODE_TEST_CONTEXT
          ? null
          : resolveDefaultArtifactCachePath();
    const daemon = createMonitorDaemon({
      repos: configuredRepos,
      ...(org ? { org } : {}),
      ...(since ? { since } : {}),
      ...(tokenCmd ? { tokenCmd } : {}),
      ...(values.telemetry ? { telemetryFile: values.telemetry } : {}),
      ...(reposRoot ? { reposRoot } : {}),
      ...(staleDays !== undefined ? { staleDays } : {}),
      ...(runtime.runGit ? { runGit: runtime.runGit } : {}),
      ...collection,
      cacheFilePath,
      log,
      ...(runtime.fetchImpl ? { fetchImpl: runtime.fetchImpl } : {}),
      ...(runtime.token !== undefined ? { token: runtime.token } : {}),
    });
    await daemon.start();
    const getWorktrees = () => {
      const liveWorktrees = daemon.getState().worktrees;
      if (liveWorktrees) return liveWorktrees;
      try {
        return auditWorktrees({
          repoDir,
          ...(staleDays !== undefined ? { staleDays } : {}),
          ...(runtime.runGit ? { runGit: runtime.runGit } : {}),
        });
      } catch {
        return null;
      }
    };
    const server = await startDashboardServer({
      host,
      port: Number.isFinite(port) ? port : 0,
      getSnapshot: () => ({ ...daemon.getState(), worktrees: getWorktrees() }),
      renderOptions: {
        refreshIntervalSec: Math.max(
          1,
          Math.round(collection.pollIntervalMs / 1000),
        ),
        apiStateUrl: "/api/state",
      },
      updateCollection: (change) => {
        daemon.updateSettings(change);
      },
      ...buildLiveServerExtensions({
        lifecycleEventsPath: values["events-file"],
        runArtifactsDir: values["artifacts-dir"],
        hilRepos: values["hil-repo"],
      }),
    });

    const unbridgeEvents = bridgeDaemonEventsToSse(
      daemon.events,
      server.publishEvent,
    );
    const payload = {
      kind: "serve",
      url: server.url,
      host: server.host,
      port: server.port,
      ...(org ? { org } : {}),
      pollIntervalMs: daemon.getState().collector.pollIntervalMs,
      status: daemon.getState().status,
      budget: daemon.getState().budget,
    };
    const stdout = pretty
      ? `Repository automation serving at ${escapeTableCell(server.url)}\n`
      : formatSchemaJson(payload, { ndjson });

    let closed = false;
    const close = async (): Promise<void> => {
      if (closed) return;
      closed = true;
      unbridgeEvents();
      await server.close();
      daemon.stop();
    };
    if (values.once) {
      await close();
      return { exitCode: 0, stdout, stderr: "" };
    }
    return { exitCode: 0, stdout, stderr: "", close };
  }

  return {
    exitCode: 2,
    stdout: "",
    stderr: `Unknown command: ${command}\n\n${HELP_TEXT}`,
  };
}
