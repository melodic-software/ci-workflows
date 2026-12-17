import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

const ACTION_DIR = path.dirname(fileURLToPath(import.meta.url));

export interface GraphqlRunDeps {
  readonly spawn?: (
    command: string,
    args: readonly string[],
    options: { readonly env: NodeJS.ProcessEnv; readonly stdio: "inherit" },
  ) => Pick<SpawnSyncReturns<string>, "status">;
  readonly actionDir?: string;
  readonly nodePath?: string;
}

function defaultSpawn(
  command: string,
  args: readonly string[],
  options: { readonly env: NodeJS.ProcessEnv; readonly stdio: "inherit" },
): Pick<SpawnSyncReturns<string>, "status"> {
  return spawnSync(command, [...args], {
    env: options.env,
    stdio: options.stdio,
  });
}

export function runCheckGraphqlOperations(
  env: NodeJS.ProcessEnv = process.env,
  deps: GraphqlRunDeps = {},
): number {
  const spawn = deps.spawn ?? defaultSpawn;
  const actionDir = deps.actionDir ?? ACTION_DIR;
  const nodePath = deps.nodePath ?? process.execPath;
  const repoRoot = path.resolve(actionDir, "..", "..", "..");
  const tempBase = env.RUNNER_TEMP?.trim() || os.tmpdir();
  fs.mkdirSync(tempBase, { recursive: true });
  const workDir = fs.mkdtempSync(
    path.join(tempBase, "check-graphql-operations."),
  );

  try {
    fs.copyFileSync(
      path.join(repoRoot, "package.json"),
      path.join(workDir, "package.json"),
    );
    fs.copyFileSync(
      path.join(repoRoot, "package-lock.json"),
      path.join(workDir, "package-lock.json"),
    );
    fs.copyFileSync(
      path.join(actionDir, "check.cjs"),
      path.join(workDir, "check.cjs"),
    );

    const install = spawn(
      "npm",
      [
        "ci",
        "--prefix",
        workDir,
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        "--include=dev",
      ],
      { env, stdio: "inherit" },
    );
    if (install.status !== 0) return install.status ?? 1;

    const paths = (env.PATHS ?? "")
      .split(/\s+/u)
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
    const args = [
      path.join(workDir, "check.cjs"),
      "--root",
      env.ROOT ?? ".",
      "--schema",
      path.join(repoRoot, "schemas", "github", "schema.docs.graphql.gz"),
    ];
    if (env.ALLOWLIST && env.ALLOWLIST.length > 0) {
      args.push("--allowlist", env.ALLOWLIST);
    }
    args.push(...paths);

    const check = spawn(nodePath, args, { env, stdio: "inherit" });
    return check.status ?? 1;
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  process.exitCode = runCheckGraphqlOperations();
}
