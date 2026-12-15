/**
 * Runtime collection control for `slices/daemon`: the on/off switch and poll interval
 * (configured defaults, overridden from the app and persisted on disk), the schedule
 * timer, and the budget-reserve gate that skips a scheduled cycle before the limit.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import process from "node:process";
import type {
  CollectionStatus,
  RateLimitBudgetState,
} from "../../shared/types.ts";
import {
  type BudgetReserveBreach,
  describeReserveBreach,
  type PoolBudget,
} from "./rate-limit-tracker.ts";

export const DEFAULT_POLL_INTERVAL_MS = 60_000;
export const MIN_APP_POLL_INTERVAL_MS = 30_000;
export const MAX_APP_POLL_INTERVAL_MS = 3_600_000;

export interface CollectionSettings {
  readonly enabled: boolean;
  readonly pollIntervalMs: number;
}

export interface CollectionSettingsUpdate {
  readonly enabled?: boolean;
  readonly pollIntervalMs?: number;
  readonly reset?: boolean;
}

interface PersistedSettings extends Partial<CollectionSettings> {
  readonly updatedAt?: string;
}

export interface CollectionControlOptions {
  /** Configured default; `undefined` means on. */
  readonly enabled: boolean | undefined;
  /** Configured default; `undefined` means 60 s. */
  readonly pollIntervalMs: number | undefined;
  readonly budgetReserve: number;
  readonly settingsFilePath: string | null;
  readonly getReserveBreach: () => BudgetReserveBreach | null;
  readonly runCycle: () => Promise<unknown>;
  readonly onError: (error: unknown) => void;
  readonly log: ((line: string) => void) | undefined;
  readonly nowMs: () => number;
}

function loadPersisted(filePath: string | null): PersistedSettings | null {
  if (filePath === null || !existsSync(filePath)) return null;
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as Record<
      string,
      unknown
    >;
    const interval = raw?.pollIntervalMs;
    return Object.freeze({
      ...(typeof raw?.enabled === "boolean" ? { enabled: raw.enabled } : {}),
      ...(typeof interval === "number" && isAppPollIntervalMs(interval)
        ? { pollIntervalMs: interval }
        : {}),
      ...(typeof raw?.updatedAt === "string"
        ? { updatedAt: raw.updatedAt }
        : {}),
    });
  } catch {
    return null;
  }
}

function writePersisted(
  filePath: string,
  value: PersistedSettings | null,
): string | null {
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  try {
    if (value === null) {
      rmSync(filePath, { force: true });
      return null;
    }
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(
      tmpPath,
      `${JSON.stringify({ schemaVersion: 1, ...value })}\n`,
      {
        encoding: "utf8",
        mode: 0o600,
      },
    );
    renameSync(tmpPath, filePath);
    return null;
  } catch (error) {
    rmSync(tmpPath, { force: true });
    return error instanceof Error ? error.message : String(error);
  }
}

/** Validate an interval set from the app: whole seconds within the allowed range. */
export function isAppPollIntervalMs(value: number): boolean {
  return (
    Number.isInteger(value / 1000) &&
    value >= MIN_APP_POLL_INTERVAL_MS &&
    value <= MAX_APP_POLL_INTERVAL_MS
  );
}

/** Format one `key=value` log line; `null` values print as `-`. */
export function formatLogLine(
  event: string,
  fields: Readonly<Record<string, string | number | boolean | null>>,
): string {
  const pairs = Object.entries(fields).map(
    ([key, value]) => `${key}=${value === null ? "-" : String(value)}`,
  );
  return `automation-console: ${event} v1 ${pairs.join(" ")}`;
}

type RequestCounts = Pick<
  RateLimitBudgetState,
  "requestsSent" | "notModifiedHits"
>;

export interface CycleLogInput {
  readonly cycle: number;
  readonly errors: number;
  readonly durationMs: number | null;
  readonly pollIntervalMs: number;
  readonly before: RequestCounts;
  readonly after: RequestCounts;
  readonly pools: readonly PoolBudget[];
}

/**
 * Format the one line each completed cycle writes: requests this cycle sent that count
 * against the limit, conditional `304` hits, and each pool's remaining budget and reset.
 */
export function formatCycleLog(input: CycleLogInput): string {
  const fields: Record<string, string | number | null> = {
    cycle: input.cycle,
    outcome: input.errors > 0 ? "partial" : "ok",
    requests: input.after.requestsSent - input.before.requestsSent,
    not_modified: input.after.notModifiedHits - input.before.notModifiedHits,
  };
  for (const pool of input.pools) {
    fields[`${pool.pool}_remaining`] = pool.remaining;
    fields[`${pool.pool}_limit`] = pool.limit;
    fields[`${pool.pool}_reset`] = pool.resetAtIso;
  }
  fields.errors = input.errors;
  fields.duration_ms = input.durationMs;
  fields.interval_s = Math.round(input.pollIntervalMs / 1000);
  return formatLogLine("cycle", fields);
}

/**
 * Create the collection controller. `start()` runs the first scheduled cycle and arms
 * the timer; `update()` applies and persists an app override and reschedules.
 */
export function createCollectionControl(options: CollectionControlOptions) {
  const configured: CollectionSettings = Object.freeze({
    enabled: options.enabled !== false,
    pollIntervalMs: Math.max(
      1000,
      options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
    ),
  });
  let override = loadPersisted(options.settingsFilePath);
  let timer: ReturnType<typeof setInterval> | null = null;
  let started = false;

  function settings(): CollectionSettings {
    return {
      enabled: override?.enabled ?? configured.enabled,
      pollIntervalMs: override?.pollIntervalMs ?? configured.pollIntervalMs,
    };
  }

  function describe(): CollectionStatus {
    const { enabled, pollIntervalMs } = settings();
    const breach = enabled ? options.getReserveBreach() : null;
    const seconds = Math.round(pollIntervalMs / 1000);
    const base = {
      enabled,
      pollIntervalMs,
      budgetReserve: Math.max(0, Math.trunc(options.budgetReserve) || 0),
      source: override ? ("app" as const) : ("config" as const),
      ...(override?.updatedAt ? { updatedAt: override.updatedAt } : {}),
    };
    if (!enabled) {
      return Object.freeze({
        ...base,
        state: "paused" as const,
        message:
          "Collection is switched off. The data shown is not updating until collection is switched back on.",
      });
    }
    if (breach) {
      return Object.freeze({
        ...base,
        state: "budget-reserve" as const,
        message: describeReserveBreach(breach),
        ...(breach.resetAtIso ? { resumeAt: breach.resetAtIso } : {}),
      });
    }
    return Object.freeze({
      ...base,
      state: "active" as const,
      message: `Collecting every ${seconds} s.`,
    });
  }

  async function tick(): Promise<void> {
    if (!settings().enabled) return;
    const breach = options.getReserveBreach();
    if (breach) {
      options.log?.(
        formatLogLine("cycle", {
          outcome: "skipped",
          reason: "budget-reserve",
          pool: breach.pool,
          remaining: breach.remaining,
          limit: breach.limit,
          reserve: breach.reserve,
          reset: breach.resetAtIso,
        }),
      );
      return;
    }
    try {
      await options.runCycle();
    } catch (error) {
      options.onError(error);
    }
  }

  function schedule(): void {
    if (timer) clearInterval(timer);
    timer = null;
    const current = settings();
    if (!started || !current.enabled) return;
    timer = setInterval(() => {
      void tick();
    }, current.pollIntervalMs);
    timer.unref();
  }

  async function start(): Promise<void> {
    started = true;
    await tick();
    if (started) schedule();
  }

  function stop(): void {
    started = false;
    schedule();
  }

  function update(change: CollectionSettingsUpdate): CollectionStatus {
    if (
      change.pollIntervalMs !== undefined &&
      !isAppPollIntervalMs(change.pollIntervalMs)
    ) {
      throw new RangeError(
        `poll interval must be whole seconds from ${MIN_APP_POLL_INTERVAL_MS / 1000} to ${MAX_APP_POLL_INTERVAL_MS / 1000}`,
      );
    }
    const before = settings();
    const enabled = change.enabled ?? override?.enabled;
    const pollIntervalMs = change.pollIntervalMs ?? override?.pollIntervalMs;
    override = change.reset
      ? null
      : Object.freeze({
          ...(enabled !== undefined ? { enabled } : {}),
          ...(pollIntervalMs !== undefined ? { pollIntervalMs } : {}),
          updatedAt: new Date(options.nowMs()).toISOString(),
        });
    const writeError =
      options.settingsFilePath === null
        ? null
        : writePersisted(options.settingsFilePath, override);
    const after = settings();
    options.log?.(
      formatLogLine("settings", {
        enabled: after.enabled,
        interval_s: Math.round(after.pollIntervalMs / 1000),
        source: override ? "app" : "config",
        persisted: options.settingsFilePath !== null && writeError === null,
      }),
    );
    schedule();
    if (started && after.enabled && !before.enabled) void tick();
    return describe();
  }

  return Object.freeze({
    settings,
    describe,
    start,
    stop,
    isStarted: () => started,
    update,
    wake: () => {
      void tick();
    },
  });
}
