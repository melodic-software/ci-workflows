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

  const git = (...args: readonly string[]): string | null => {
    const result = spawn("git", args, { cwd, env, encoding: "utf8" });
    return result.status === 0 ? (result.stdout ?? "").trim() : null;
  };

  const gitDir = git("rev-parse", "--absolute-git-dir");
  if (gitDir === null) {
    return fail("find the target's git directory", writeStdout);
  }

  try {
    const sourceIndex = path.join(gitDir, "index");
    const { mtimeNs } = fs.statSync(sourceIndex, { bigint: true });
    const mtimeWholeSeconds = Number(mtimeNs / 1_000_000_000n);
    fs.copyFileSync(sourceIndex, indexFile);
    fs.utimesSync(indexFile, mtimeWholeSeconds, mtimeWholeSeconds);
  } catch {
    return fail("copy the target's git index", writeStdout);
  }

  if (git("add", "-A") === null) {
    return fail("stage the prepared sync tree", writeStdout);
  }

  const baseSha = git("rev-parse", "HEAD");
  if (baseSha === null) {
    return fail("read the target's head commit", writeStdout);
  }

  const baseTree = git("rev-parse", "HEAD^{tree}");
  if (baseTree === null) {
    return fail("read the target's head tree", writeStdout);
  }

  const tree = git("write-tree");
  if (tree === null) {
    return fail("write the prepared sync tree", writeStdout);
  }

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
