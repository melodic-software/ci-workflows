import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

export interface InstallDepsOptions {
  readonly spawn?: (
    command: string,
    args: readonly string[],
    options: { readonly env: NodeJS.ProcessEnv; readonly stdio: "inherit" },
  ) => Pick<SpawnSyncReturns<string>, "status">;
  readonly existsSync?: (targetPath: string) => boolean;
  readonly writeStdout?: (chunk: string) => void;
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

const NPM_FETCH_RETRY_ARGS =
  "--fetch-retries=8 --fetch-retry-mintimeout=1000 --fetch-retry-maxtimeout=60000".split(
    " ",
  );

export function installWorkflowNamingDeps(
  env: NodeJS.ProcessEnv = process.env,
  deps: InstallDepsOptions = {},
): number {
  const spawn = deps.spawn ?? defaultSpawn;
  const existsSync = deps.existsSync ?? fs.existsSync;
  const writeStdout =
    deps.writeStdout ?? ((chunk: string) => process.stdout.write(chunk));

  const standardsRoot = env.STANDARDS_ROOT ?? "";
  const component = path.join(
    standardsRoot,
    "components",
    "github-actions-conventions",
  );
  if (!existsSync(path.join(component, "naming-lint.mjs"))) {
    writeStdout(
      "::error::naming-lint.mjs is missing from melodic-software/standards at the pinned ref; pin a ref that ships components/github-actions-conventions.\n",
    );
    return 1;
  }

  const install = spawn(
    "npm",
    [
      "ci",
      "--prefix",
      component,
      "--omit=dev",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      ...NPM_FETCH_RETRY_ARGS,
    ],
    { env, stdio: "inherit" },
  );
  return install.status ?? 1;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  process.exitCode = installWorkflowNamingDeps();
}
