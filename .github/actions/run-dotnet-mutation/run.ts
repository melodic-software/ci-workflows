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

function defaultSpawn(
  command: string,
  args: readonly string[],
  options: {
    readonly cwd?: string;
    readonly env: NodeJS.ProcessEnv;
    readonly stdio: "inherit";
  },
): Pick<SpawnSyncReturns<string>, "status"> {
  return spawnSync(command, [...args], {
    ...(options.cwd ? { cwd: options.cwd } : {}),
    env: options.env,
    stdio: options.stdio,
  });
}

function isExecutable(filePath: string): boolean {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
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

export function runDotnetMutation(
  env: NodeJS.ProcessEnv = process.env,
  deps: DotnetMutationDeps = {},
): number {
  const spawn = deps.spawn ?? defaultSpawn;
  const writeStdout =
    deps.writeStdout ?? ((chunk: string) => process.stdout.write(chunk));

  const toolDir = env.TOOL_DIR ?? "";
  const reportDir = env.REPORT_DIR ?? "";
  const strykerVersion = env.STRYKER_VERSION || "5.2.0";
  const workingDirectory = env.STRYKER_WORKING_DIRECTORY || ".";

  if (!toolDir || !reportDir) {
    writeStdout(
      "::error::run-dotnet-mutation: TOOL_DIR and REPORT_DIR are required.\n",
    );
    return 1;
  }

  fs.mkdirSync(toolDir, { recursive: true });
  const strykerBin = path.join(toolDir, "dotnet-stryker");
  if (!isExecutable(strykerBin)) {
    const install = spawn(
      "dotnet",
      [
        "tool",
        "install",
        "dotnet-stryker",
        "--tool-path",
        toolDir,
        "--version",
        strykerVersion,
      ],
      { env, stdio: "inherit" },
    );
    if (install.status !== 0) return install.status ?? 1;
  }

  if (env.GITHUB_PATH) {
    fs.appendFileSync(env.GITHUB_PATH, `${toolDir}\n`);
  }

  fs.mkdirSync(reportDir, { recursive: true });
  const args = [
    "--output",
    reportDir,
    "--reporter",
    "markdown",
    "--reporter",
    "json",
  ];
  if (env.STRYKER_SINCE) args.push(`--since:${env.STRYKER_SINCE}`);
  if (env.STRYKER_SOLUTION) args.push("--solution", env.STRYKER_SOLUTION);
  if (env.STRYKER_PROJECT) args.push("--project", env.STRYKER_PROJECT);

  const runEnv: NodeJS.ProcessEnv = {
    ...env,
    PATH: `${toolDir}${path.delimiter}${env.PATH ?? ""}`,
  };
  const run = spawn(strykerBin, args, {
    cwd: workingDirectory,
    env: runEnv,
    stdio: "inherit",
  });
  const rc = run.status ?? 1;

  const mdReport = findFirstMarkdownFile(reportDir);
  if (mdReport && env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(
      env.GITHUB_STEP_SUMMARY,
      fs.readFileSync(mdReport, "utf8"),
    );
  }

  if (rc !== 0 && env.FAIL_ON_THRESHOLD === "true") {
    return rc;
  }
  if (rc !== 0) {
    writeStdout(
      `::warning::dotnet-stryker exited ${String(rc)} in advisory mode (fail-on-threshold=false).\n`,
    );
  }
  return 0;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  process.exitCode = runDotnetMutation();
}
