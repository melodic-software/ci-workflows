import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

export interface PreparedTreeDeps {
  readonly spawn?: (
    command: string,
    args: readonly string[],
    options: {
      readonly cwd?: string;
      readonly env: NodeJS.ProcessEnv;
      readonly encoding: "utf8";
    },
  ) => Pick<SpawnSyncReturns<string>, "status" | "stdout" | "stderr">;
  readonly writeStdout?: (chunk: string) => void;
  readonly cwd?: string;
}

function defaultSpawn(
  command: string,
  args: readonly string[],
  options: {
    readonly cwd?: string;
    readonly env: NodeJS.ProcessEnv;
    readonly encoding: "utf8";
  },
): Pick<SpawnSyncReturns<string>, "status" | "stdout" | "stderr"> {
  return spawnSync(command, [...args], {
    ...(options.cwd ? { cwd: options.cwd } : {}),
    env: options.env,
    encoding: options.encoding,
  });
}

function fail(action: string, writeStdout: (chunk: string) => void): number {
  writeStdout(
    `::error::Could not ${action}; git's output names target paths, so it stays out of this public log.\n`,
  );
  return 1;
}

export function buildSyncPreparedTree(
  env: NodeJS.ProcessEnv = process.env,
  deps: PreparedTreeDeps = {},
): number {
  const spawn = deps.spawn ?? defaultSpawn;
  const writeStdout =
    deps.writeStdout ?? ((chunk: string) => process.stdout.write(chunk));
  const cwd = deps.cwd ?? process.cwd();
  const indexFile = env.GIT_INDEX_FILE ?? "";

  if (!indexFile) {
    return fail("locate the throwaway index file", writeStdout);
  }

  const gitDirRes = spawn("git", ["rev-parse", "--absolute-git-dir"], {
    cwd,
    env,
    encoding: "utf8",
  });
  if (gitDirRes.status !== 0) {
    return fail("find the target's git directory", writeStdout);
  }
  const gitDir = (gitDirRes.stdout ?? "").trim();

  try {
    fs.copyFileSync(path.join(gitDir, "index"), indexFile);
  } catch {
    return fail("copy the target's git index", writeStdout);
  }

  const addRes = spawn("git", ["add", "-A"], { cwd, env, encoding: "utf8" });
  if (addRes.status !== 0) {
    return fail("stage the prepared sync tree", writeStdout);
  }

  const baseShaRes = spawn("git", ["rev-parse", "HEAD"], {
    cwd,
    env,
    encoding: "utf8",
  });
  if (baseShaRes.status !== 0) {
    return fail("read the target's head commit", writeStdout);
  }
  const baseSha = (baseShaRes.stdout ?? "").trim();

  const baseTreeRes = spawn("git", ["rev-parse", "HEAD^{tree}"], {
    cwd,
    env,
    encoding: "utf8",
  });
  if (baseTreeRes.status !== 0) {
    return fail("read the target's head tree", writeStdout);
  }
  const baseTree = (baseTreeRes.stdout ?? "").trim();

  const treeRes = spawn("git", ["write-tree"], { cwd, env, encoding: "utf8" });
  if (treeRes.status !== 0) {
    return fail("write the prepared sync tree", writeStdout);
  }
  const tree = (treeRes.stdout ?? "").trim();

  if (env.GITHUB_OUTPUT) {
    fs.appendFileSync(
      env.GITHUB_OUTPUT,
      `base-sha=${baseSha}\nbase-tree=${baseTree}\ntree=${tree}\n`,
    );
  }
  return 0;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  process.exitCode = buildSyncPreparedTree();
}
