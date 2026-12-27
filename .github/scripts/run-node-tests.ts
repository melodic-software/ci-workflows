import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

export const DEFAULT_MAX_TEST_CONCURRENCY = 4;

const POSITIVE_INTEGER_PATTERN = /^[1-9]\d*$/u;

export interface BoundedConcurrencyOptions {
  readonly envVar: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly availableParallelism?: number;
  readonly defaultMax?: number;
}

export function resolveBoundedConcurrency(options: BoundedConcurrencyOptions): number {
  const {
    envVar,
    env = process.env,
    availableParallelism = os.availableParallelism(),
    defaultMax = DEFAULT_MAX_TEST_CONCURRENCY,
  } = options;
  const raw = (env[envVar] ?? "").trim();
  if (raw !== "") {
    if (POSITIVE_INTEGER_PATTERN.test(raw)) {
      const parsed = Number.parseInt(raw, 10);
      if (Number.isSafeInteger(parsed) && parsed >= 1) {
        return parsed;
      }
    }
    throw new RangeError(
      `Invalid ${envVar} value ${JSON.stringify(raw)}: expected a positive integer.`,
    );
  }
  const cpus = Math.max(1, Math.floor(availableParallelism));
  const cap = Math.max(1, Math.floor(defaultMax));
  return Math.min(cpus, cap);
}

export function resolveNodeTestConcurrency(
  env: NodeJS.ProcessEnv = process.env,
  availableParallelism = os.availableParallelism(),
): number {
  return resolveBoundedConcurrency({
    envVar: "NODE_TEST_CONCURRENCY",
    env,
    availableParallelism,
  });
}

export function buildNodeTestArgs(
  patterns: readonly string[],
  options?: {
    readonly concurrency?: number;
    readonly env?: NodeJS.ProcessEnv;
    readonly availableParallelism?: number;
  },
): string[] {
  const concurrency =
    options?.concurrency ?? resolveNodeTestConcurrency(options?.env, options?.availableParallelism);
  return ["--test", `--test-concurrency=${String(concurrency)}`, ...patterns];
}

function main(argv: readonly string[]): number {
  if (argv.length === 0) {
    process.stderr.write("usage: run-node-tests.ts <test-pattern> [...]\n");
    return 2;
  }
  const args = buildNodeTestArgs(argv);
  const result = spawnSync(process.execPath, args, { stdio: "inherit" });
  if (result.error) {
    process.stderr.write(`run-node-tests: ${result.error.message}\n`);
    return 1;
  }
  if (result.signal) {
    const signalCode = os.constants.signals[result.signal];
    return typeof signalCode === "number" ? 128 + signalCode : 1;
  }
  return result.status ?? 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error: unknown) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
