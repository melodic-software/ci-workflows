/**
 * Agent-agnostic and human-friendly CLI for `factory-monitor`.
 * Supports schema-versioned `--json` / `--ndjson` and `--pretty` across
 * `status`, `bottlenecks`, `trace`, `worktree-audit`, and `serve`/`daemon`.
 */

import { existsSync, readFileSync } from "node:fs";
import process from "node:process";
import { parseArgs } from "node:util";
import { readJsonlRecords } from "@melodic-software/factory-core";
import { runDashboardCommand } from "./cli-dashboard.ts";
import { escapeTableCell, formatSchemaJson } from "./shared/ndjson-format.ts";
import type { MonitoredRepoConfig, RepoSnapshotInput } from "./shared/types.ts";
import {
  analyzeBottlenecks,
  renderBottlenecksOutput,
} from "./slices/bottlenecks/index.mjs";
import {
  createMonitorDaemon,
  loadMonitoredRepos,
} from "./slices/daemon/index.mjs";
import {
  computeFleetStatus,
  renderStatusOutput,
} from "./slices/status/index.mjs";
import { queryTraces, renderTraceOutput } from "./slices/trace/index.mjs";
import { startDashboardServer } from "./slices/web-ui/index.mjs";
import {
  auditWorktrees,
  renderWorktreeAuditOutput,
} from "./slices/worktree-audit/index.mjs";

const VERSION = "0.1.0";

const HELP_TEXT = `Usage: factory-monitor <command> [options]

Commands:
  status           Multi-repo PR readiness, frontier, and WIP status
  bottlenecks      Master Plan v3 §4 KPI scorecard and ranked bottlenecks
  trace            Correlated W3C trace timeline query (Issue -> Lane -> PR -> Merge)
  worktree-audit   Strictly read-only git worktree audit
  dashboard        Render self-contained HTML dashboard (file, stdout, or --serve)
  serve | daemon   Run event-driven multi-repo daemon + 127.0.0.1 Web UI

Options:
  --json                 Schema-versioned JSON output (default)
  --ndjson               Schema-versioned single-line NDJSON output
  --pretty               Human-readable Markdown table output
  --config <path>        Monitor config JSON ({ repositories: [...] })
  --input <path>         Canonical snapshot, KPI rollup, or JSONL input for dashboard
  --output <path>        Output HTML file path for dashboard (default: stdout)
  --serve                Serve dashboard preview on loopback (127.0.0.1 only)
  --bind <addr>          Loopback bind host alias for dashboard --serve (127.0.0.1)
  --title <text>         Custom title for rendered HTML dashboard
  --theme <mode>         Dashboard theme: auto, dark, or light (default: auto)
  --snapshot <path>      Pre-recorded RepoSnapshotInput[] JSON file (offline)
  --telemetry <path>     OTel spans / lane-outcome JSONL file
  --repo <owner/repo>    Target repository (repeatable)
  --repo-dir <path>      Git repository root for worktree-audit (default: cwd)
  --stale-days <n>       Stale threshold in days for worktree-audit (default: 7)
  --trace-id <hex>       Filter trace command by 32-hex traceId
  --entity-kind <kind>   Filter trace command by entity kind (issue, pr, repo, sweep)
  --entity-id <id>       Filter trace command by entity id
  --pr <number>          Shorthand for --entity-kind pr --entity-id <number>
  --issue <number>       Shorthand for --entity-kind issue --entity-id <number>
  --host <addr>          Loopback bind host for serve/daemon (127.0.0.1 only)
  --port <n>             HTTP port for serve/daemon (default: 0)
  --interval-ms <n>      Fallback conditional ETag poll interval (default: 60000)
  --once                 Run one monitor cycle and exit (for serve/daemon)
  -h, --help             Show help
  -v, --version          Show version
`;

function parseRepoFlags(
  rawRepos: readonly string[] | undefined,
): MonitoredRepoConfig[] {
  const out: MonitoredRepoConfig[] = [];
  for (const item of rawRepos ?? []) {
    const [owner, repo] = item.split("/");
    if (!owner || !repo) {
      throw new Error(`--repo must be owner/repo (got "${item}")`);
    }
    out.push(Object.freeze({ owner: owner.trim(), repo: repo.trim() }));
  }
  return out;
}

function loadSnapshotFile(
  snapshotPath: string | undefined,
): RepoSnapshotInput[] {
  if (!snapshotPath) return [];
  if (!existsSync(snapshotPath)) {
    throw new Error(`snapshot file not found: ${snapshotPath}`);
  }
  const parsed = JSON.parse(readFileSync(snapshotPath, "utf8")) as unknown;
  if (Array.isArray(parsed)) return parsed as RepoSnapshotInput[];
  if (
    parsed &&
    typeof parsed === "object" &&
    Array.isArray((parsed as { repositories?: unknown }).repositories)
  ) {
    return (parsed as { repositories: RepoSnapshotInput[] }).repositories;
  }
  throw new Error(
    "snapshot file must contain an array of repository snapshots",
  );
}

export interface RunCliRuntime {
  readonly cwd?: string;
  readonly fetchImpl?: typeof fetch;
  readonly token?: string | null;
  readonly runGit?: (cwd: string, args: readonly string[]) => string;
  readonly observedAt?: string;
}

export interface RunCliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly close?: () => Promise<void>;
}

/**
 * Execute one `factory-monitor` CLI invocation and return `{ exitCode, stdout, stderr, close? }`.
 */
export async function runCli(
  argv: readonly string[],
  runtime: RunCliRuntime = {},
): Promise<RunCliResult> {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      json: { type: "boolean", default: false },
      ndjson: { type: "boolean", default: false },
      pretty: { type: "boolean", default: false },
      config: { type: "string" },
      input: { type: "string" },
      output: { type: "string" },
      serve: { type: "boolean", default: false },
      bind: { type: "string" },
      title: { type: "string" },
      theme: { type: "string" },
      snapshot: { type: "string" },
      telemetry: { type: "string" },
      repo: { type: "string", multiple: true },
      "repo-dir": { type: "string" },
      "stale-days": { type: "string" },
      "trace-id": { type: "string" },
      "entity-kind": { type: "string" },
      "entity-id": { type: "string" },
      pr: { type: "string" },
      issue: { type: "string" },
      host: { type: "string" },
      port: { type: "string" },
      "interval-ms": { type: "string", default: "60000" },
      "perf-budget-ms": { type: "string" },
      once: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
      version: { type: "boolean", short: "v", default: false },
    },
  });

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

  const pretty = values.pretty === true && values.json !== true;
  const ndjson = values.ndjson === true;
  const observedAt = runtime.observedAt ?? new Date().toISOString();

  const configuredRepos = [
    ...loadMonitoredRepos(values.config),
    ...parseRepoFlags(values.repo),
  ];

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
    const events = values.telemetry ? readJsonlRecords(values.telemetry) : [];
    let repoSnapshots: RepoSnapshotInput[] = [];
    if (values.snapshot) {
      repoSnapshots = loadSnapshotFile(values.snapshot);
    } else if (configuredRepos.length > 0) {
      const daemon = createMonitorDaemon({
        repos: configuredRepos,
        ...(values.telemetry ? { telemetryFile: values.telemetry } : {}),
        ...(runtime.fetchImpl ? { fetchImpl: runtime.fetchImpl } : {}),
        ...(runtime.token !== undefined ? { token: runtime.token } : {}),
      });
      const state = await daemon.runCycle();
      daemon.stop();
      return {
        exitCode: 0,
        stdout: renderBottlenecksOutput(
          analyzeBottlenecks({
            events,
            observedAt,
            ...(values["perf-budget-ms"]
              ? { perfBudgetMs: Number(values["perf-budget-ms"]) }
              : {}),
            repoSnapshots: state.snapshots,
          }),
          { pretty, ndjson },
        ),
        stderr: "",
      };
    }
    const report = analyzeBottlenecks({
      events,
      repoSnapshots,
      observedAt,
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
    const records = values.telemetry ? readJsonlRecords(values.telemetry) : [];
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
    const staleDays = values["stale-days"]
      ? Number(values["stale-days"])
      : undefined;
    const report = auditWorktrees({
      repoDir,
      ...(staleDays !== undefined && Number.isFinite(staleDays)
        ? { staleDays }
        : {}),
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
    return runDashboardCommand({
      ...(values.input ? { inputPath: values.input } : {}),
      ...(values.snapshot ? { snapshotPath: values.snapshot } : {}),
      ...(values.telemetry ? { telemetryPath: values.telemetry } : {}),
      ...(values.output ? { outputPath: values.output } : {}),
      serve: values.serve === true,
      host: values.bind ?? values.host ?? "127.0.0.1",
      ...(values.port !== undefined ? { portRaw: values.port } : {}),
      once: values.once === true,
      pretty,
      ndjson,
      ...(values.title ? { title: values.title } : {}),
      ...(values.theme ? { themeRaw: values.theme } : {}),
      ...(values["perf-budget-ms"]
        ? { perfBudgetMs: Number(values["perf-budget-ms"]) }
        : {}),
      observedAt,
      configuredRepos,
      loadSnapshotFile,
      ...(runtime.fetchImpl ? { fetchImpl: runtime.fetchImpl } : {}),
      ...(runtime.token !== undefined ? { token: runtime.token } : {}),
    });
  }

  if (command === "serve" || command === "daemon") {
    const port = Number.parseInt(values.port ?? "0", 10);
    const intervalMs = Number.parseInt(values["interval-ms"] ?? "60000", 10);
    const host = values.bind ?? values.host ?? "127.0.0.1";
    const repoDir = values["repo-dir"] ?? runtime.cwd ?? process.cwd();
    const daemon = createMonitorDaemon({
      repos: configuredRepos,
      ...(values.telemetry ? { telemetryFile: values.telemetry } : {}),
      pollIntervalMs: Number.isFinite(intervalMs) ? intervalMs : 60_000,
      ...(runtime.fetchImpl ? { fetchImpl: runtime.fetchImpl } : {}),
      ...(runtime.token !== undefined ? { token: runtime.token } : {}),
    });
    await daemon.start();
    const getWorktrees = () => {
      try {
        return auditWorktrees({
          repoDir,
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
    });

    const payload = {
      kind: "serve",
      url: server.url,
      host: server.host,
      port: server.port,
      status: daemon.getState().status,
      budget: daemon.getState().budget,
    };
    const stdout = pretty
      ? `Factory Monitor serving at ${escapeTableCell(server.url)}\n`
      : formatSchemaJson(payload, { ndjson });

    if (values.once) {
      await server.close();
      daemon.stop();
      return { exitCode: 0, stdout, stderr: "" };
    }
    return {
      exitCode: 0,
      stdout,
      stderr: "",
      close: async () => {
        await server.close();
        daemon.stop();
      },
    };
  }

  return {
    exitCode: 2,
    stdout: "",
    stderr: `Unknown command: ${command}\n\n${HELP_TEXT}`,
  };
}
