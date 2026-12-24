import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { promisify } from "node:util";

import { SAFE_BASE_ENV_KEYS } from "./constants.ts";

const execFileAsync = promisify(execFile);

export interface GitResult {
  readonly exitCode: number;
  readonly stdout: string;
}

export type GitRunner = (args: readonly string[]) => Promise<GitResult>;

export interface CheckoutRepository {
  readonly checkout: string;
  readonly objects: string;
  readonly index: string;
  readonly excludes: string;
  readonly head: string | undefined;
  readonly indexAtStart: Buffer | undefined;
}

async function execGit(
  args: readonly string[],
  cwd: string,
  extraEnv: Readonly<Record<string, string | undefined>>,
): Promise<GitResult> {
  const safeEnv = SAFE_BASE_ENV_KEYS.map((key) => [key, process.env[key]]);
  try {
    const { stdout } = await execFileAsync("git", [...args], {
      cwd,
      env: { ...Object.fromEntries(safeEnv), ...extraEnv },
      timeout: 15_000,
      maxBuffer: 64 * 1024 * 1024,
      shell: false,
      encoding: "utf8",
    });
    return { exitCode: 0, stdout };
  } catch {
    return { exitCode: 1, stdout: "" };
  }
}

export async function locateRepository(checkout: string): Promise<CheckoutRepository | undefined> {
  const revParse = (...args: readonly string[]) =>
    execGit(["rev-parse", ...args], checkout, { HOME: process.env.HOME });
  const paths = await revParse(
    "--path-format=absolute",
    ...["objects", "index", "info/exclude"].flatMap((name) => ["--git-path", name]),
  );
  const [objects, index, excludes] = paths.stdout.split("\n");
  if (!(objects && index && excludes)) {
    return undefined;
  }
  const head = (await revParse("--verify", "--quiet", "HEAD")).stdout.trim();
  const indexAtStart = fs.existsSync(index) ? fs.readFileSync(index) : undefined;
  return { checkout, objects, index, excludes, head: head || undefined, indexAtStart };
}

// An agent can write to .git, and git runs what it plants there:
// https://code.claude.com/docs/en/sandbox-reference#git-data-written-inside-the-sandbox
export async function withIsolatedGit<T>(
  { checkout, objects, index, excludes, head, indexAtStart }: CheckoutRepository,
  startFrom: "head" | "checkout-index",
  use: (git: GitRunner) => Promise<T>,
): Promise<T> {
  const gitDir = fs.mkdtempSync(path.join(os.tmpdir(), "isolated-git-"));
  const env = {
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: os.devNull,
    ...(startFrom === "checkout-index" ? { GIT_INDEX_FILE: index, GIT_OPTIONAL_LOCKS: "0" } : {}),
  };
  const git: GitRunner = (args) =>
    execGit(
      [
        `--git-dir=${gitDir}`,
        `--work-tree=${checkout}`,
        ...["-c", "core.bare=false", "-c", `core.hooksPath=${os.devNull}`],
        ...["-c", `core.excludesFile=${excludes}`],
        ...args,
      ],
      checkout,
      env,
    );
  try {
    await execGit(["init", "--quiet", "--bare", "--template=", gitDir], os.tmpdir(), env);
    fs.mkdirSync(path.join(gitDir, "objects", "info"), { recursive: true });
    fs.writeFileSync(path.join(gitDir, "objects", "info", "alternates"), `${objects}\n`);
    if (head !== undefined) {
      await git(["update-ref", "--no-deref", "HEAD", head]);
      if (startFrom === "head") {
        if (indexAtStart !== undefined) {
          fs.writeFileSync(path.join(gitDir, "index"), indexAtStart);
        }
        await git(["read-tree", "--reset", head]);
      }
    }
    return await use(git);
  } finally {
    fs.rmSync(gitDir, { recursive: true, force: true });
  }
}
