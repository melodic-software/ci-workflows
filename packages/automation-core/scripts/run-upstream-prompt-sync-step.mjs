#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { renderPrText } from "#shared/presentation/index.ts";
import { writeGithubOutputs } from "#shared/runtime/index.ts";
import { readTextNames } from "#shared/text-rules/index.ts";

import {
  UPSTREAM_PROMPT_LOCK_FILENAME,
  UPSTREAM_PROMPTS_REPOSITORY,
} from "../src/capabilities/ad-hoc/index.ts";
import {
  checkUpstreamPrompts,
  SHORT_COMMIT_LENGTH,
  syncUpstreamPromptsFromDir,
} from "./sync-upstream-prompts.mjs";

export const DEFAULT_BRANCH = "chore/sync-upstream-prompts";
export const DEFAULT_TITLE = "chore(automation-core): sync upstream agent-prompts snapshots";
export const SOURCE_REPO = UPSTREAM_PROMPTS_REPOSITORY;
export const UPSTREAM_PROMPTS_REL_DIR = "packages/automation-core/prompts/upstream";
export const UPSTREAM_LOCK_REL_PATH = `${UPSTREAM_PROMPTS_REL_DIR}/${UPSTREAM_PROMPT_LOCK_FILENAME}`;

const UNREADABLE_PIN = "unreadable lockfile";
const GIT_DIR_NAME = ".git";
const PARENT_SEGMENT = "..";
const PORCELAIN_STATUS_PREFIX_LENGTH = "XY ".length;
const EXIT_FAILURE = 2;

function requireEnv(env, name) {
  const value = env[name] ?? "";
  if (!value) throw new Error(`${name} is required`);
  return value;
}

export function resolveCleanupDir(workspaceDir, cleanupDir) {
  if (!cleanupDir) return "";
  const root = realpathSync(workspaceDir);
  const target = resolve(root, cleanupDir);
  const [firstSegment] = relative(root, target).split(sep);
  const staysInside = !["", PARENT_SEGMENT, GIT_DIR_NAME].includes(firstSegment);
  const crossesSymlink = existsSync(target) && realpathSync(target) !== target;
  if (isAbsolute(cleanupDir) || !staysInside || crossesSymlink) {
    throw new Error(
      `CLEANUP_SOURCE_DIR must be a relative path inside the workspace, outside ${GIT_DIR_NAME} and free of symlinks (got ${cleanupDir})`,
    );
  }
  return target;
}

function listChangedSnapshotPaths(workspaceDir) {
  const status = execFileSync(
    "git",
    [
      "status",
      "--porcelain",
      "-z",
      "--no-renames",
      "--untracked-files=all",
      "--",
      UPSTREAM_PROMPTS_REL_DIR,
    ],
    { cwd: workspaceDir, encoding: "utf8" },
  );
  return status
    .split("\0")
    .filter(Boolean)
    .map((entry) => entry.slice(PORCELAIN_STATUS_PREFIX_LENGTH));
}

function syncVerifiedSnapshots(sourceDir, targetDir) {
  const lockPath = resolve(targetDir, UPSTREAM_PROMPT_LOCK_FILENAME);
  const previousLockRaw = existsSync(lockPath) ? readFileSync(lockPath, "utf8") : null;
  const initialCheck = checkUpstreamPrompts({ targetDir });
  const previousCommit = initialCheck.lock?.sourceCommit ?? UNREADABLE_PIN;
  syncUpstreamPromptsFromDir({ sourceDir, targetDir });
  const verified = checkUpstreamPrompts({ targetDir });
  if (!verified.ok) {
    throw new Error(`Synced prompt snapshots failed --check: ${verified.errors.join("; ")}`);
  }
  return {
    lockPath,
    previousLockRaw,
    previousLockValid: initialCheck.ok,
    previousCommit,
    sourceCommit: verified.lock.sourceCommit,
  };
}

export function renderUpstreamSyncPrBody(
  { previousCommit, sourceCommit, changedPrompts },
  textRules,
) {
  const promptLines =
    changedPrompts.length > 0
      ? ["- Changed prompt files:", ...changedPrompts.map((path) => `  - \`${path}\``)]
      : ["- Repaired invalid lockfile metadata (vendored prompt files already matched upstream)."];
  const summary = [
    `Synchronizes the vendored prompt snapshots with \`${SOURCE_REPO}@${sourceCommit}\`.`,
    "",
    `- \`${UPSTREAM_LOCK_REL_PATH}\`: \`${previousCommit}\` -> \`${sourceCommit}\`.`,
    ...promptLines,
  ];
  return `${renderPrText(
    {
      summary: summary.join("\n"),
      verification: "- `verify:upstream-prompts` (`sync-upstream-prompts.mjs --check`): passed.",
    },
    textRules,
  )}\n`;
}

function writePrBodyFile(bodyPath, details, textRules) {
  mkdirSync(dirname(bodyPath), { recursive: true });
  writeFileSync(bodyPath, renderUpstreamSyncPrBody(details, textRules), "utf8");
}

function readStepConfig(env) {
  const workspaceDir = resolve(env.WORKSPACE_DIR ?? process.cwd());
  return {
    workspaceDir,
    sourceDir: resolve(workspaceDir, requireEnv(env, "SOURCE_DIR")),
    targetDir: resolve(workspaceDir, UPSTREAM_PROMPTS_REL_DIR),
    cleanupDir: resolveCleanupDir(workspaceDir, env.CLEANUP_SOURCE_DIR ?? ""),
    bodyPath: requireEnv(env, "PR_BODY_PATH"),
    isDryRun: env.DRY_RUN === "true",
    outputPath: env.GITHUB_OUTPUT ?? "",
  };
}

export function runUpstreamPromptSyncStep(env = process.env) {
  const config = readStepConfig(env);
  const { lockPath, previousLockRaw, previousLockValid, previousCommit, sourceCommit } =
    syncVerifiedSnapshots(config.sourceDir, config.targetDir);
  if (config.cleanupDir) rmSync(config.cleanupDir, { recursive: true, force: true });

  const changedPaths = listChangedSnapshotPaths(config.workspaceDir);
  const changedPrompts = changedPaths.filter((path) => path !== UPSTREAM_LOCK_REL_PATH);
  const hasLockRepair = !previousLockValid && changedPaths.length > 0;
  const hasDrift = changedPrompts.length > 0 || hasLockRepair;
  if (!hasDrift && changedPaths.length > 0 && previousLockRaw !== null) {
    writeFileSync(lockPath, previousLockRaw, "utf8");
  }
  const shortCommit = sourceCommit.slice(0, SHORT_COMMIT_LENGTH);
  const driftOutputs = {
    drifted: String(hasDrift),
    "source-commit": sourceCommit,
    "short-commit": shortCommit,
  };
  if (!hasDrift || config.isDryRun) {
    writeGithubOutputs(driftOutputs, config.outputPath);
    process.stdout.write(
      hasDrift
        ? `Drift detected against ${SOURCE_REPO}@${shortCommit} (dry-run=true); skipping PR creation:\n${changedPaths.join("\n")}\n`
        : `No upstream prompt content drift detected against ${SOURCE_REPO}@${shortCommit}.\n`,
    );
    return 0;
  }

  writePrBodyFile(
    config.bodyPath,
    { previousCommit, sourceCommit, changedPrompts },
    readTextNames(env.STANDARDS_DIR),
  );
  writeGithubOutputs(
    {
      ...driftOutputs,
      branch: DEFAULT_BRANCH,
      title: DEFAULT_TITLE,
      "commit-message": `${DEFAULT_TITLE} (${shortCommit})`,
      "body-path": config.bodyPath,
    },
    config.outputPath,
  );
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = runUpstreamPromptSyncStep();
  } catch (error) {
    process.stderr.write(`::error::${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = EXIT_FAILURE;
  }
}
