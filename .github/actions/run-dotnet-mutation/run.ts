import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

export interface DotnetMutationDeps {
  readonly spawn?: (
    command: string,
    args: readonly string[],
    options: {
      readonly cwd?: string;
      readonly env: NodeJS.ProcessEnv;
      readonly stdio: "inherit";
    },
  ) => Pick<SpawnSyncReturns<string>, "status">;
  readonly writeStdout?: (chunk: string) => void;
}

const defaultSpawn: NonNullable<DotnetMutationDeps["spawn"]> = (command, args, options) =>
  spawnSync(command, args, options);

function isExecutable(filePath: string): boolean {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function installedStrykerVersion(toolDir: string): string | undefined {
  try {
    return fs.readdirSync(path.join(toolDir, ".store", "dotnet-stryker"))[0];
  } catch {
    return undefined;
  }
}

function ensureStryker(
  spawn: NonNullable<DotnetMutationDeps["spawn"]>,
  env: NodeJS.ProcessEnv,
  toolDir: string,
  version: string,
): number {
  const dotnetTool = (...args: readonly string[]): number =>
    spawn("dotnet", ["tool", ...args], { env, stdio: "inherit" }).status ?? 1;
  if (isExecutable(path.join(toolDir, "dotnet-stryker"))) {
    const installed = installedStrykerVersion(toolDir);
    if (installed === undefined || installed === version) return 0;
    const removed = dotnetTool("uninstall", "dotnet-stryker", "--tool-path", toolDir);
    if (removed !== 0) return removed;
  }
  return dotnetTool("install", "dotnet-stryker", "--tool-path", toolDir, "--version", version);
}

function findFirstMarkdownFile(rootDir: string): string | undefined {
  if (!fs.existsSync(rootDir)) return undefined;
  const entries = fs
    .readdirSync(rootDir, { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    const full = path.join(rootDir, entry.name);
    if (entry.isFile() && entry.name.endsWith(".md")) {
      return full;
    }
    if (entry.isDirectory()) {
      const nested = findFirstMarkdownFile(full);
      if (nested) return nested;
    }
  }
  return undefined;
}

function runStryker(
  spawn: NonNullable<DotnetMutationDeps["spawn"]>,
  env: NodeJS.ProcessEnv,
  { toolDir, reportDir }: { readonly toolDir: string; readonly reportDir: string },
): number {
  const args = ["--output", reportDir, "--reporter", "markdown", "--reporter", "json"];
  if (env.STRYKER_SINCE) args.push(`--since:${env.STRYKER_SINCE}`);
  if (env.STRYKER_SOLUTION) args.push("--solution", env.STRYKER_SOLUTION);
  if (env.STRYKER_PROJECT) args.push("--project", env.STRYKER_PROJECT);
  const run = spawn(path.join(toolDir, "dotnet-stryker"), args, {
    cwd: env.STRYKER_WORKING_DIRECTORY || ".",
    env: { ...env, PATH: `${toolDir}${path.delimiter}${env.PATH ?? ""}` },
    stdio: "inherit",
  });
  return run.status ?? 1;
}

function judgeRun(
  rc: number,
  env: NodeJS.ProcessEnv,
  reportDir: string,
  writeStdout: (chunk: string) => void,
): number {
  const mdReport = findFirstMarkdownFile(reportDir);
  if (mdReport === undefined) {
    writeStdout(
      `::error::dotnet-stryker exited ${String(rc)} and wrote no report, so no mutant was tested. The log above names the cause. Not a fix: fail-on-threshold=false, which only accepts a low mutation score.\n`,
    );
    return rc || 1;
  }
  if (env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(env.GITHUB_STEP_SUMMARY, fs.readFileSync(mdReport, "utf8"));
  }
  if (rc === 0 || env.FAIL_ON_THRESHOLD === "true") return rc;
  writeStdout(
    `::warning::dotnet-stryker exited ${String(rc)} in advisory mode (fail-on-threshold=false).\n`,
  );
  return 0;
}

export function runDotnetMutation(
  env: NodeJS.ProcessEnv = process.env,
  deps: DotnetMutationDeps = {},
): number {
  const spawn = deps.spawn ?? defaultSpawn;
  const writeStdout = deps.writeStdout ?? ((chunk: string) => process.stdout.write(chunk));
  const { TOOL_DIR: toolDir, REPORT_DIR: reportDir } = env;
  if (!toolDir || !reportDir) {
    writeStdout("::error::run-dotnet-mutation: TOOL_DIR and REPORT_DIR are required.\n");
    return 1;
  }

  fs.mkdirSync(toolDir, { recursive: true });
  const ensured = ensureStryker(spawn, env, toolDir, env.STRYKER_VERSION || "5.2.0");
  if (ensured !== 0) return ensured;
  if (env.GITHUB_PATH) {
    fs.appendFileSync(env.GITHUB_PATH, `${toolDir}\n`);
  }

  fs.mkdirSync(reportDir, { recursive: true });
  const rc = runStryker(spawn, env, { toolDir, reportDir });
  return judgeRun(rc, env, reportDir, writeStdout);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = runDotnetMutation();
}
