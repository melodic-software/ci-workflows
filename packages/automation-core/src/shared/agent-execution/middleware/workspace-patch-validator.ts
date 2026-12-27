import fs from "node:fs";
import path from "node:path";

import { sha256Hex } from "#shared/runtime/index.ts";

import {
  type CheckoutRepository,
  type GitRunner,
  locateRepository,
  withIsolatedGit,
} from "../isolated-git.ts";
import { holdsCredential, writeIsolatedOutputFile } from "../security.ts";
import type { ExecutionContext, ExecutionMiddleware } from "./types.ts";

// Without it git runs `git status` in every submodule, under the submodule's own configuration. `git add` has no such
// flag, so it leaves submodules out: https://git-scm.com/docs/git-status#Documentation/git-status.txt---ignore-submoduleswhen
const SKIP_SUBMODULE_STATUS = "--ignore-submodules=dirty";
const GITLINK_MODE = "160000 ";

function isAutomationContextPath(filePath: string): boolean {
  const normalized = filePath.replaceAll("\\", "/").replace(/^\.\//u, "");
  return normalized === ".automation-context" || normalized.startsWith(".automation-context/");
}

const UNTRACKED = "??";

function parsePorcelainPaths(statusOutput: string): Map<string, string> {
  const paths = new Map<string, string>();
  for (const line of statusOutput.split(/\r?\n/u)) {
    if (line.length > 3) {
      const entry = line.slice(3).trim();
      if (!paths.has(entry) && !isAutomationContextPath(entry)) {
        paths.set(entry, line.slice(0, 2));
      }
    }
  }
  return paths;
}

function recordReadOnlyChanges(
  ctx: ExecutionContext,
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
  changedAgain: readonly string[],
): void {
  const changed = [...after].filter(([entry]) => !before.has(entry));
  const isLeftover = (code: string) => code === UNTRACKED && !ctx.exportPatchOnSuccess;
  const list = (leftover: boolean) =>
    changed
      .filter(([, code]) => isLeftover(code) === leftover)
      .map(([entry]) => entry)
      .join(", ");
  const violations = [list(false), ...changedAgain].filter((entry) => entry !== "").join(", ");
  const leftovers = list(true);
  if (violations !== "") {
    ctx.workspaceViolations.push(`Read-only stage modified workspace paths: ${violations}`);
  }
  if (leftovers !== "") {
    ctx.extraProblems.push(`Read-only stage left untracked files: ${leftovers}`);
  }
}

type WithGit = <T>(
  startFrom: "head" | "checkout-index",
  use: (git: GitRunner) => Promise<T>,
) => Promise<T>;

function selectGit(
  ctx: ExecutionContext,
  repository: CheckoutRepository | undefined,
): WithGit | undefined {
  const { gitExecutor } = ctx;
  if (gitExecutor !== undefined) {
    return (_startFrom, use) =>
      use((args, options) => gitExecutor(args, ctx.invocation.workingDir, options));
  }
  return repository && ((startFrom, use) => withIsolatedGit(repository, startFrom, use));
}

const readStatus = (git: GitRunner) =>
  git(["status", "--porcelain", "--untracked-files=all", SKIP_SUBMODULE_STATUS]);

const FILE_KIND_AND_EXECUTABLE = fs.constants.S_IFMT | fs.constants.S_IXUSR;

function describeFile(file: Buffer): string {
  try {
    const stats = fs.lstatSync(file);
    const content = stats.isSymbolicLink()
      ? fs.readlinkSync(file)
      : stats.isFile()
        ? fs.readFileSync(file)
        : "";
    return `${stats.mode & FILE_KIND_AND_EXECUTABLE} ${sha256Hex(content)}`;
  } catch {
    return "unreadable";
  }
}

async function describeDirtyFiles(
  git: GitRunner,
  workingDir: string,
  hasHead: boolean,
): Promise<{ readonly ok: boolean; readonly listChangedAgain: () => readonly string[] }> {
  const encoding = "latin1";
  const tracked = await git(
    hasHead
      ? ["diff", SKIP_SUBMODULE_STATUS, "--name-only", "-z", "HEAD"]
      : ["ls-files", "--cached", "-z"],
    { encoding },
  );
  const untracked = await git(["ls-files", "--others", "--exclude-standard", "-z"], {
    encoding,
  });
  if (tracked.exitCode !== 0 || untracked.exitCode !== 0) {
    return { ok: false, listChangedAgain: () => [] };
  }
  const files = [
    ...new Set(
      `${tracked.stdout}\0${untracked.stdout}`
        .split("\0")
        .filter((name) => name !== "" && !isAutomationContextPath(name)),
    ),
  ].map((name) => Buffer.from(name, encoding));
  const describe = (name: Buffer) =>
    describeFile(Buffer.concat([Buffer.from(`${workingDir}${path.sep}`), name]));
  const start = files.map(describe);
  return {
    ok: true,
    listChangedAgain: () => files.filter((name, at) => describe(name) !== start[at]).map(String),
  };
}

async function dropDeletedAndBehindLinksFromIndex(git: GitRunner): Promise<void> {
  const encoding = "latin1";
  const deleted = await git(
    ["diff-files", SKIP_SUBMODULE_STATUS, "--diff-filter=D", "--name-only", "-z"],
    { encoding },
  );
  await git(["update-index", "-z", "--force-remove", "--stdin"], {
    encoding,
    stdin: deleted.stdout,
  });
}

async function addUntrackedFiles(git: GitRunner): Promise<void> {
  const encoding = "latin1";
  await dropDeletedAndBehindLinksFromIndex(git);
  const { exitCode, stdout } = await git(["ls-files", "--stage", "-z"], { encoding });
  if (exitCode !== 0) {
    return;
  }
  const submodules = stdout
    .split("\0")
    .filter((entry) => entry.startsWith(GITLINK_MODE))
    .map((entry) => `:(exclude,literal)${entry.slice(entry.indexOf("\t") + 1)}`);
  await git(["add", "--intent-to-add", "--pathspec-from-file=-", "--pathspec-file-nul"], {
    encoding,
    stdin: [".", ":(exclude).automation-context", ...submodules].join("\0"),
  });
}

async function readPatch(git: GitRunner): Promise<string> {
  const status = await readStatus(git);
  const paths = parsePorcelainPaths(status.stdout);
  if (paths.size === 0) {
    return "";
  }
  if ([...paths.values()].includes(UNTRACKED)) {
    await addUntrackedFiles(git);
  }
  return (await git(["diff", SKIP_SUBMODULE_STATUS, "HEAD"])).stdout;
}

async function exportValidatedPatch(ctx: ExecutionContext, withGit: WithGit): Promise<void> {
  if (ctx.exportPatchOnSuccess !== undefined && !ctx.exportPatchOnSuccess) {
    return;
  }
  const patch = await withGit("head", readPatch);
  if (patch.trim() === "") {
    return;
  }
  if (holdsCredential(patch, ctx.secretsToScrub)) {
    ctx.workspaceViolations.push(
      "Exported workspace patch contained a collected credential value; patch withheld",
    );
    return;
  }
  ctx.patchPath = writeIsolatedOutputFile(
    ctx.outputDir,
    path.join(ctx.outputDir, "changes.patch"),
    patch,
    0o600,
  );
}

export const withWorkspacePatchValidator: ExecutionMiddleware = async (ctx, next) => {
  const { workingDir } = ctx.invocation;
  const repository = fs.existsSync(path.join(workingDir, ".git"))
    ? await locateRepository(workingDir)
    : undefined;
  const withGit = selectGit(ctx, repository);
  if (withGit === undefined) {
    await next();
    return;
  }

  const canMutateFiles = ctx.allowedEffects.some(
    (effect) => effect === "branch-push" || effect === "pull-request-write",
  );
  if (canMutateFiles && ctx.exportPatchOnSuccess !== undefined && !ctx.exportPatchOnSuccess) {
    await next();
    return;
  }
  const before = await withGit("checkout-index", readStatus);
  const hasHead = repository === undefined || repository.head !== undefined;
  const snapshot = canMutateFiles
    ? { ok: true, listChangedAgain: () => [] as readonly string[] }
    : await withGit("checkout-index", (git) => describeDirtyFiles(git, workingDir, hasHead));
  await next();

  if (!canMutateFiles) {
    const fromHead = await withGit("head", readStatus);
    const fromIndex = await withGit("checkout-index", readStatus);
    if (fromHead.exitCode !== 0 || !snapshot.ok) {
      const problems = before.exitCode === 0 ? ctx.workspaceViolations : ctx.extraProblems;
      problems.push("Read-only stage: git could not compare the workspace with its start");
    }
    const after = [fromHead, fromIndex].flatMap(({ stdout }) => [...parsePorcelainPaths(stdout)]);
    recordReadOnlyChanges(
      ctx,
      parsePorcelainPaths(before.stdout),
      new Map(after),
      snapshot.listChangedAgain(),
    );
    return;
  }

  await exportValidatedPatch(ctx, withGit);
};
