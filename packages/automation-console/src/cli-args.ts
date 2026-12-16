/**
 * CLI option schema, help text, and argument parsing helpers for `automation-console`.
 */

import { existsSync, readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import type { MonitoredRepoConfig, RepoSnapshotInput } from "./shared/types.ts";

export const VERSION = "0.1.0";
export const DEFAULT_INTERVAL_MS = 60_000;

export const HELP_TEXT = `Usage: automation-console <command> [options]

Commands:
  status           Multi-repo PR readiness, next PR, and open PR counts
  bottlenecks      Master Plan v3 §4 KPI scorecard and ranked bottlenecks
  trace            Correlated W3C trace timeline query (Issue -> Lane -> PR -> Merge)
  worktree-audit   Strictly read-only git worktree audit
  dashboard        Render self-contained HTML dashboard (file, stdout, or --serve)
  serve | daemon   Run event-driven multi-repo daemon + loopback (127.0.0.1 / ::1) Web UI

Options:
  --json                 Schema-versioned JSON output (default)
  --ndjson               Schema-versioned single-line NDJSON output
  --pretty               Human-readable Markdown table output
  --config <path>        Monitor config JSON ({ org?, repositories?, pollIntervalMs?, enabled?, budgetReserve? })
  --org <org>            Discover active non-archived repos with automation.json in GitHub org
  --token-cmd <cmd>      Command returning a GitHub token on stdout (no shell interpolation)
  --input <path>         Canonical snapshot, KPI rollup, or JSONL input for dashboard
  --output <path>        Output HTML file path for dashboard (default: stdout)
  --serve                Serve live dashboard on loopback (127.0.0.1 or ::1 only)
  --bind <addr>          Loopback bind host alias for dashboard --serve (127.0.0.1 or ::1)
  --title <text>         Custom title for rendered HTML dashboard
  --theme <mode>         Dashboard theme: auto, dark, or light (default: auto)
  --snapshot <path>      Pre-recorded RepoSnapshotInput[] JSON file (offline)
  --telemetry <path>     OTel spans / lane-outcome JSONL file
  --repo <owner/repo>    Target repository (repeatable)
  --repo-dir <path>      Git repository root for worktree-audit (default: cwd)
  --repos-root <dir>     Root directory of local repo clones for live worktree audit (default: ghq.root)
  --stale-days <n>       Stale threshold in days for worktree-audit (default: 7)
  --trace-id <hex>       Filter trace command by 32-hex traceId
  --entity-kind <kind>   Filter trace command by entity kind (issue, pr, repo, sweep)
  --entity-id <id>       Filter trace command by entity id
  --pr <number>          Shorthand for --entity-kind pr --entity-id <number>
  --issue <number>       Shorthand for --entity-kind issue --entity-id <number>
  --host <addr>          Loopback bind host for serve/daemon (127.0.0.1 or ::1 only)
  --port <n>             HTTP port for serve/daemon (default: 0; dashboard --serve default: 8775)
  --interval <sec>       Live refresh poll interval in seconds (default: 60)
  --interval-ms <n>      Live refresh poll interval in milliseconds (overrides default)
  --budget-reserve <n>   Skip collection while fewer GitHub API requests remain this hour (default: 2000)
  --since <iso>          Ignore workflow runs, artifacts, and merged PRs before ISO-8601 cutover timestamp
  --events-file <path>   Tail lifecycle-event JSONL file onto /api/events and /api/runs
  --artifacts-dir <dir>  Directory of per-run transcripts and run-result JSON artifacts
  --hil-repo <owner/repo> Allow HIL dispatch/signal routes for repository (repeatable)
  --once                 Run one monitor cycle and exit (for serve/daemon/dashboard --serve)
  -h, --help             Show help
  -v, --version          Show version

Environment (used when the matching option is absent; overrides --config):
  AUTOMATION_CONSOLE_ENABLED         on or off: start with live collection switched on or off
  AUTOMATION_CONSOLE_INTERVAL        Live poll interval in seconds
  AUTOMATION_CONSOLE_BUDGET_RESERVE  Same as --budget-reserve

Changes made in the live dashboard's collection controls are saved beside the artifact
cache and override these defaults until "Use configured defaults" is chosen.
`;

export interface CollectionConfig {
  readonly enabled: boolean;
  readonly pollIntervalMs: number;
  readonly budgetReserve?: number;
}

function parseWholeNumber(raw: string, name: string, min: number): number {
  const value = Number(raw);
  if (!/^\d+$/u.test(raw.trim()) || value < min) {
    throw new RangeError(
      `${name} must be a whole number >= ${min} (got "${raw}")`,
    );
  }
  return value;
}

/**
 * Resolve live collection defaults: command-line option, then environment, then the
 * `--config` file (`enabled`, `pollIntervalMs`, `budgetReserve`), then built-in defaults.
 */
export function resolveCollectionConfig(
  values: {
    readonly interval?: string | undefined;
    readonly "interval-ms"?: string | undefined;
    readonly "budget-reserve"?: string | undefined;
  },
  env: Readonly<Record<string, string | undefined>>,
  file: {
    readonly enabled?: boolean;
    readonly pollIntervalMs?: number;
    readonly budgetReserve?: number;
  },
): CollectionConfig {
  const envInterval = env.AUTOMATION_CONSOLE_INTERVAL?.trim() || undefined;
  const pollIntervalMs =
    values.interval === undefined &&
    values["interval-ms"] === undefined &&
    envInterval !== undefined
      ? parseWholeNumber(envInterval, "AUTOMATION_CONSOLE_INTERVAL", 1) * 1000
      : parsePollIntervalMs(
          values.interval,
          values["interval-ms"],
          file.pollIntervalMs,
        );
  const envEnabled = env.AUTOMATION_CONSOLE_ENABLED?.trim().toLowerCase() || "";
  if (
    envEnabled &&
    !["on", "off", "true", "false", "1", "0"].includes(envEnabled)
  ) {
    throw new RangeError(
      `AUTOMATION_CONSOLE_ENABLED must be on or off (got "${envEnabled}")`,
    );
  }
  const reserveRaw =
    values["budget-reserve"] ??
    (env.AUTOMATION_CONSOLE_BUDGET_RESERVE?.trim() || undefined);
  const budgetReserve =
    reserveRaw !== undefined
      ? parseWholeNumber(reserveRaw, "--budget-reserve", 0)
      : file.budgetReserve;
  return Object.freeze({
    enabled: envEnabled
      ? ["on", "true", "1"].includes(envEnabled)
      : (file.enabled ?? true),
    pollIntervalMs,
    ...(budgetReserve !== undefined ? { budgetReserve } : {}),
  });
}

export function parseMonitorCliArgs(argv: readonly string[]) {
  return parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      json: { type: "boolean", default: false },
      ndjson: { type: "boolean", default: false },
      pretty: { type: "boolean", default: false },
      config: { type: "string" },
      org: { type: "string" },
      "token-cmd": { type: "string" },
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
      "repos-root": { type: "string" },
      "stale-days": { type: "string" },
      "trace-id": { type: "string" },
      "entity-kind": { type: "string" },
      "entity-id": { type: "string" },
      pr: { type: "string" },
      issue: { type: "string" },
      host: { type: "string" },
      port: { type: "string" },
      interval: { type: "string" },
      "interval-ms": { type: "string" },
      "budget-reserve": { type: "string" },
      "perf-budget-ms": { type: "string" },
      since: { type: "string" },
      "events-file": { type: "string" },
      "artifacts-dir": { type: "string" },
      "hil-repo": { type: "string", multiple: true },
      once: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
      version: { type: "boolean", short: "v", default: false },
    },
  });
}

export function parseRepoFlags(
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

export function parsePollIntervalMs(
  intervalSecRaw: string | undefined,
  intervalMsRaw: string | undefined,
  configPollIntervalMs: number | undefined,
): number {
  if (intervalSecRaw !== undefined) {
    const sec = Number(intervalSecRaw);
    if (!Number.isFinite(sec) || sec <= 0) {
      throw new RangeError(
        `--interval must be a positive number of seconds (got "${intervalSecRaw}")`,
      );
    }
    return Math.max(1000, Math.round(sec * 1000));
  }
  if (intervalMsRaw !== undefined) {
    const ms = Number(intervalMsRaw);
    if (!Number.isFinite(ms) || ms <= 0) {
      throw new RangeError(
        `--interval-ms must be a positive number of milliseconds (got "${intervalMsRaw}")`,
      );
    }
    return Math.max(1000, Math.round(ms));
  }
  if (
    configPollIntervalMs !== undefined &&
    Number.isFinite(configPollIntervalMs) &&
    configPollIntervalMs > 0
  ) {
    return Math.max(1000, Math.round(configPollIntervalMs));
  }
  return DEFAULT_INTERVAL_MS;
}

export function loadSnapshotFile(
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
