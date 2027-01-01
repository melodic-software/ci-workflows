import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { inspect } from "node:util";

const DEFAULT_MAX_SHELL_TEST_CONCURRENCY = 4;
const POSITIVE_INTEGER_PATTERN = /^[1-9]\d*$/u;
const TEST_SETTINGS = fileURLToPath(new URL("with-test-git-settings.sh", import.meta.url));
const SHELL_TEST_PATTERNS = [".github/actions/**/*.test.sh", ".github/scripts/**/*.test.sh"];

export const TOKEN_TESTS: ReadonlyMap<string, string> = new Map([
  [
    ".github/actions/repin-actions-lock/advance-live.test.sh",
    "resolves live action tags through the GitHub API",
  ],
  [
    ".github/scripts/verify-actionlint-attestation.test.sh",
    "verifies a build attestation through the GitHub API",
  ],
]);

export interface ShellTestResult {
  readonly file: string;
  readonly exitCode: number;
  readonly output: string;
  readonly seconds: number;
}

export function discoverShellTests(rootDir: string): string[] {
  return fs
    .globSync(SHELL_TEST_PATTERNS, {
      cwd: rootDir,
      exclude: (entry) => path.basename(entry) === "node_modules",
    })
    .map((file) => file.replaceAll(path.sep, "/"))
    .filter((file) => !TOKEN_TESTS.has(file))
    .sort();
}

function runShellTest(rootDir: string, file: string): Promise<ShellTestResult> {
  const startedAt = Date.now();
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    const finish = (exitCode: number) =>
      resolve({
        file,
        exitCode,
        output: Buffer.concat(chunks).toString("utf8"),
        seconds: Math.round((Date.now() - startedAt) / 1000),
      });
    const child = spawn(
      "bash",
      ["-c", 'source "$1" && exec bash "$2"', "bash", TEST_SETTINGS, file],
      { cwd: rootDir, stdio: ["ignore", "pipe", "pipe"] },
    );
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.on("error", (error) => {
      chunks.push(Buffer.from(`${error.message}\n`));
      finish(1);
    });
    child.on("close", (code) => finish(code ?? 1));
  });
}

export function resolveShellTestConcurrency(
  env: NodeJS.ProcessEnv = process.env,
  availableParallelism = os.availableParallelism(),
): number {
  const raw = (env.CI_SHELL_JOBS ?? "").trim();
  if (raw !== "") {
    if (POSITIVE_INTEGER_PATTERN.test(raw)) {
      const parsed = Number.parseInt(raw, 10);
      if (Number.isSafeInteger(parsed) && parsed >= 1) {
        return parsed;
      }
    }
    throw new RangeError(
      `Invalid CI_SHELL_JOBS value ${JSON.stringify(raw)}: expected a positive integer.`,
    );
  }
  const cpus = Math.max(1, Math.floor(availableParallelism));
  return Math.min(cpus, DEFAULT_MAX_SHELL_TEST_CONCURRENCY);
}

export async function runShellTests(
  rootDir: string,
  files: readonly string[],
  onResult: (result: ShellTestResult) => void,
  options?: { readonly concurrency?: number },
): Promise<string[]> {
  const queue = [...files];
  const failed: string[] = [];
  const workerCount = Math.min(
    Math.max(1, options?.concurrency ?? resolveShellTestConcurrency()),
    Math.max(1, files.length),
  );
  const work = async () => {
    for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
      const result = await runShellTest(rootDir, file);
      if (result.exitCode !== 0) failed.push(file);
      onResult(result);
    }
  };
  await Promise.all(Array.from({ length: workerCount }, work));
  return failed.sort((a, b) => a.localeCompare(b));
}

export function describeResult(result: ShellTestResult): string {
  const verdict = result.exitCode === 0 ? "PASS" : "FAIL";
  const inertOutput = `workflow-commands-off-${randomUUID()}`;
  const report = [
    `::group::${verdict} ${result.file} (${result.seconds}s)`,
    `::stop-commands::${inertOutput}`,
    result.output.trimEnd(),
    `::${inertOutput}::`,
    "::endgroup::\n",
  ].join("\n");
  if (result.exitCode === 0) return report;
  return `${report}::error file=${result.file}::${result.file} exited ${result.exitCode}. Every *.test.sh here must pass. Fix the script it tests, or the test if the intended behavior changed, then run: bash ${result.file}. Renaming, deleting, skipping or excluding the test is not a fix.\n`;
}

async function main(): Promise<number> {
  const rootDir = process.cwd();
  const files = discoverShellTests(rootDir);
  if (files.length === 0) {
    process.stdout.write(
      `::error::No file matches ${SHELL_TEST_PATTERNS.join(" or ")} in ${rootDir}. Run this from the repository root.\n`,
    );
    return 1;
  }
  const failed = await runShellTests(rootDir, files, (result) =>
    process.stdout.write(describeResult(result)),
  );
  process.stdout.write(
    `${files.length - failed.length} of ${files.length} shell test files passed.\n`,
  );
  for (const [file, reason] of TOKEN_TESTS) {
    process.stdout.write(`Not run here: ${file} (${reason}; needs GH_TOKEN).\n`);
  }
  return failed.length === 0 ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().then(
    (exitCode) => {
      process.exitCode = exitCode;
    },
    (error: unknown) => {
      process.stderr.write(`${inspect(error)}\n`);
      process.exitCode = 1;
    },
  );
}
