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
  return spawnSync(command, [...args], { env: options.env, stdio: options.stdio });
}

const DOWNLOAD_FAILED =
  "::error::The GraphQL schema of GitHub could not be downloaded as recorded; the line above says why. Fix: after a network error run the job again. If it fails again, change url and sha256 in .github/actions/check-graphql-operations/schema.json of ci-workflows together. Not a fix: changing only one of them.\n";

export function downloadSchema(
  directory: string,
  env: NodeJS.ProcessEnv,
  { spawn = defaultSpawn, actionDir = ACTION_DIR }: GraphqlRunDeps = {},
): string | undefined {
  const { url, sha256 } = JSON.parse(
    fs.readFileSync(path.join(actionDir, "schema.json"), "utf8"),
  ) as { url: string; sha256: string };
  const schema = path.join(directory, "schema.graphql");
  const { status } = spawn(
    "bash",
    [path.join(actionDir, "..", "_shared", "download-verified.sh")],
    { env: { ...env, URL: url, SHA256: sha256, OUTPUT: schema }, stdio: "inherit" },
  );
  if (status === 0) return schema;
  process.stdout.write(DOWNLOAD_FAILED);
  return undefined;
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
  const workDir = fs.mkdtempSync(path.join(tempBase, "check-graphql-operations."));

  try {
    for (const file of [
      path.join(repoRoot, "package.json"),
      path.join(repoRoot, "package-lock.json"),
      path.join(actionDir, "check.cjs"),
    ]) {
      fs.copyFileSync(file, path.join(workDir, path.basename(file)));
    }

    const install = spawn(
      "npm",
      ["ci", "--prefix", workDir, "--ignore-scripts", "--no-audit", "--no-fund", "--include=dev"],
      { env, stdio: "inherit" },
    );
    if (install.status !== 0) return install.status ?? 1;
    const schema = downloadSchema(workDir, env, { spawn, actionDir });
    if (schema === undefined) return 1;

    const paths = (env.PATHS ?? "").split(/\s+/u).filter(Boolean);
    const args = [path.join(workDir, "check.cjs"), "--root", env.ROOT ?? ".", "--schema", schema];
    if (env.ALLOWLIST) {
      args.push("--allowlist", env.ALLOWLIST);
    }
    args.push(...paths);

    const check = spawn(nodePath, args, { env, stdio: "inherit" });
    return check.status ?? 1;
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = runCheckGraphqlOperations();
}
