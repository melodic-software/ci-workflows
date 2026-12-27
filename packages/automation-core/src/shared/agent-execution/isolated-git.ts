import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { promisify } from "node:util";

import { SAFE_BASE_ENV_KEYS } from "./constants.ts";

const execFileAsync = promisify(execFile);

interface GitResult {
  readonly exitCode: number;
  readonly stdout: string;
}

// A path is bytes, not always UTF-8. latin1 maps each byte to one character and back:
// https://nodejs.org/api/buffer.html#buffers-and-character-encodings
export interface GitOptions {
  readonly encoding?: "utf8" | "latin1";
  readonly stdin?: string;
}

export type GitRunner = (args: readonly string[], options?: GitOptions) => Promise<GitResult>;

export interface CheckoutRepository {
  readonly checkout: string;
  readonly commonDir: string;
  readonly gitDir: string;
  readonly objects: string;
  readonly index: string;
  readonly excludes: string;
  readonly head: string | undefined;
  readonly indexAtStart: { readonly content: Buffer; readonly writtenAt: Date } | undefined;
}

async function execGit(
  args: readonly string[],
  cwd: string,
  extraEnv: Readonly<Record<string, string | undefined>>,
  { encoding = "utf8", stdin = "" }: GitOptions = {},
): Promise<GitResult> {
  const safeEnv = SAFE_BASE_ENV_KEYS.map((key) => [key, process.env[key]]);
  try {
    const run = execFileAsync("git", [...args], {
      cwd,
      env: { ...Object.fromEntries(safeEnv), ...extraEnv },
      timeout: 15_000,
      maxBuffer: 64 * 1024 * 1024,
      shell: false,
      encoding,
    });
    run.child.stdin?.on("error", () => {});
    run.child.stdin?.end(stdin, encoding);
    const { stdout } = await run;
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
    "--git-common-dir",
    "--absolute-git-dir",
    ...["objects", "index", "info/exclude"].flatMap((name) => ["--git-path", name]),
  );
  const [commonDir, gitDir, objects, index, excludes] = paths.stdout.split("\n");
  if (!(commonDir && gitDir && objects && index && excludes)) {
    return undefined;
  }
  const head = (await revParse("--verify", "--quiet", "HEAD")).stdout.trim();
  const indexAtStart = fs.existsSync(index)
    ? { content: fs.readFileSync(index), writtenAt: fs.statSync(index).mtime }
    : undefined;
  return {
    checkout,
    commonDir,
    gitDir,
    objects,
    index,
    excludes,
    head: head || undefined,
    indexAtStart,
  };
}

// Git compares the content of files that changed in the second its index was written, so the copy keeps that time:
// https://git-scm.com/docs/racy-git
async function restoreIndex(
  git: GitRunner,
  gitDir: string,
  { head, indexAtStart }: CheckoutRepository,
): Promise<boolean> {
  const readHead = async () => (await git(["read-tree", "--reset", head ?? "HEAD"])).exitCode === 0;
  const index = path.join(gitDir, "index");
  if (indexAtStart !== undefined) {
    fs.writeFileSync(index, indexAtStart.content);
    fs.utimesSync(index, indexAtStart.writtenAt, indexAtStart.writtenAt);
  }
  if (await readHead()) {
    return true;
  }
  fs.rmSync(index, { force: true });
  return await readHead();
}

function sizeOfFile(file: string): number | undefined {
  try {
    const stats = fs.lstatSync(file);
    return stats.isFile() ? stats.size : undefined;
  } catch {
    return undefined;
  }
}

async function leaveOutPlaceholders(
  git: GitRunner,
  gitDir: string,
  { checkout, excludes }: CheckoutRepository,
): Promise<void> {
  if (sizeOfFile(excludes) === undefined) {
    return;
  }
  const listed = await git([
    ...["ls-files", "--others", "--ignored", "-z"],
    `--exclude-from=${excludes}`,
  ]);
  const patterns = listed.stdout
    .split("\0")
    .filter((name) => !/[\r\n]/u.test(name) && sizeOfFile(path.join(checkout, name)) === 0)
    .map((name) => `/${name.replaceAll(/[\\*?[\] ]/gu, "\\$&")}\n`);
  fs.mkdirSync(path.join(gitDir, "info"), { recursive: true });
  fs.writeFileSync(path.join(gitDir, "info", "exclude"), patterns.join(""));
}

const failingGit: GitRunner = async () => ({ exitCode: 1, stdout: "" });

// An agent can write to .git, and git runs what it plants there:
// https://code.claude.com/docs/en/sandbox-reference#git-data-written-inside-the-sandbox
export async function withIsolatedGit<T>(
  repository: CheckoutRepository,
  startFrom: "head" | "checkout-index" | "fresh-index",
  use: (git: GitRunner) => Promise<T>,
): Promise<T> {
  const { checkout, objects, index, head } = repository;
  const gitDir = fs.mkdtempSync(path.join(os.tmpdir(), "isolated-git-"));
  const env = {
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: os.devNull,
    ...(startFrom === "checkout-index" ? { GIT_INDEX_FILE: index, GIT_OPTIONAL_LOCKS: "0" } : {}),
  };
  const git: GitRunner = (args, options) =>
    execGit(
      [
        `--git-dir=${gitDir}`,
        `--work-tree=${checkout}`,
        ...["-c", "core.bare=false", "-c", `core.hooksPath=${os.devNull}`],
        ...["-c", `core.excludesFile=${os.devNull}`],
        ...args,
      ],
      checkout,
      env,
      options,
    );
  try {
    await execGit(["init", "--quiet", "--bare", "--template=", gitDir], os.tmpdir(), env);
    fs.mkdirSync(path.join(gitDir, "objects", "info"), { recursive: true });
    fs.writeFileSync(path.join(gitDir, "objects", "info", "alternates"), `${objects}\n`);
    if (head !== undefined) {
      const { exitCode } = await git(["update-ref", "--no-deref", "HEAD", head]);
      if (exitCode !== 0) {
        return await use(failingGit);
      }
      if (startFrom === "fresh-index") {
        const read = await git(["read-tree", "HEAD"]);
        return await use(read.exitCode === 0 ? git : failingGit);
      }
      if (startFrom === "head" && !(await restoreIndex(git, gitDir, repository))) {
        return await use(failingGit);
      }
    }
    await leaveOutPlaceholders(git, gitDir, repository);
    return await use(git);
  } finally {
    fs.rmSync(gitDir, { recursive: true, force: true });
  }
}
