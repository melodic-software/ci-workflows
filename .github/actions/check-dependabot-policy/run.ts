import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

const ACTION_DIR = path.dirname(fileURLToPath(import.meta.url));

export interface DependabotRunDeps {
  readonly spawn?: (
    command: string,
    args: readonly string[],
    options: {
      readonly env: NodeJS.ProcessEnv;
      readonly encoding: "utf8";
      readonly stdio?: "inherit" | "pipe";
    },
  ) => Pick<SpawnSyncReturns<string>, "status" | "stdout" | "stderr">;
  readonly existsSync?: (targetPath: string) => boolean;
  readonly writeStderr?: (chunk: string) => void;
  readonly actionDir?: string;
  readonly nodePath?: string;
}

function defaultSpawn(
  command: string,
  args: readonly string[],
  options: {
    readonly env: NodeJS.ProcessEnv;
    readonly encoding: "utf8";
    readonly stdio?: "inherit" | "pipe";
  },
): Pick<SpawnSyncReturns<string>, "status" | "stdout" | "stderr"> {
  return spawnSync(command, [...args], {
    env: options.env,
    encoding: options.encoding,
    stdio: options.stdio ?? "inherit",
  });
}

export function runDependabotPolicy(
  env: NodeJS.ProcessEnv = process.env,
  deps: DependabotRunDeps = {},
): number {
  const spawn = deps.spawn ?? defaultSpawn;
  const existsSync = deps.existsSync ?? fs.existsSync;
  const writeStderr =
    deps.writeStderr ?? ((chunk: string) => process.stderr.write(chunk));
  const actionDir = deps.actionDir ?? ACTION_DIR;
  const nodePath = deps.nodePath ?? process.execPath;

  const policyResult = spawn("bash", [path.join(actionDir, "policy.sh")], {
    env,
    encoding: "utf8",
    stdio: "pipe",
  });
  if (policyResult.stderr) writeStderr(policyResult.stderr);
  if (policyResult.status !== 0) return 2;

  const policy = (policyResult.stdout ?? "").trim();
  const standardsDir = path.dirname(path.dirname(path.dirname(policy)));
  const analyzer = path.join(
    standardsDir,
    "components",
    "dependabot-policy",
    "dependabot-policy.mjs",
  );
  if (!existsSync(analyzer)) {
    writeStderr(
      "::error::standards checkout missing components/dependabot-policy/dependabot-policy.mjs\n",
    );
    return 2;
  }

  for (const component of ["runner-policy", "dependabot-policy"]) {
    const install = spawn(
      "npm",
      [
        "ci",
        "--prefix",
        path.join(standardsDir, "components", component),
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
      ],
      { env, encoding: "utf8", stdio: "inherit" },
    );
    if (install.status !== 0) return install.status ?? 1;
  }

  const run = spawn(
    nodePath,
    [
      analyzer,
      "--root",
      env.ROOT ?? ".",
      "--policy",
      policy,
      "--config",
      env.CONFIG ?? ".github/dependabot-policy.json",
      "--dependabot",
      env.DEPENDABOT ?? ".github/dependabot.yml",
    ],
    { env, encoding: "utf8", stdio: "inherit" },
  );
  return run.status ?? 1;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  process.exitCode = runDependabotPolicy();
}
