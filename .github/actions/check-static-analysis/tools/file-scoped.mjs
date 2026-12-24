/**
 * Shared diff-scoped ratchet execution helper for file-scoped static-analysis tools
 * (`biome`, `ruff`, `vulture`, `ast-grep`).
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { evaluateStaticAnalysisRatchet } from "#automation-core/checks";
import { globMatchesPath } from "#automation-core/runtime";

import { judgeWithOwnAndBaseConfig } from "./base-config.mjs";
import { repoPrefix, SKIP_DIRS_PATTERN, withBaseContentInPlace } from "./git-snapshots.mjs";

const isExcluded = (exclusions, file) => exclusions.some(({ glob }) => globMatchesPath(glob, file));

/**
 * Changed files that match `filePattern`, still exist and sit outside skipped directories and exclusions,
 * or `null` when the run has no diff.
 * @param {string} rootDir
 * @param {{ readonly changedAll?: readonly string[] | null; readonly exclusions?: readonly import("#automation-core/types").StaticAnalysisExclusion[] }} snapshot
 * @param {RegExp} filePattern
 * @returns {string[] | null}
 */
export function collectChangedMatching(rootDir, { changedAll, exclusions = [] }, filePattern) {
  if (!changedAll) return null;
  return changedAll.filter(
    (p) =>
      !SKIP_DIRS_PATTERN.test(p) &&
      filePattern.test(p) &&
      !isExcluded(exclusions, p) &&
      fs.existsSync(path.join(rootDir, p)),
  );
}

const WHOLE_REPOSITORY = ".";
const MAX_CHANGED_FILES = 1000;

function listChangedTargets({ rootDir, snapshot, fullTargets }) {
  const { changedAll, exclusions = [] } = snapshot;
  if (!fullTargets.includes(WHOLE_REPOSITORY)) {
    const changed = new Set(changedAll);
    return fullTargets.filter((file) => changed.has(file));
  }
  const isRegularFile = (file) =>
    fs.lstatSync(path.join(rootDir, file), { throwIfNoEntry: false })?.isFile();
  return changedAll.filter((file) => !isExcluded(exclusions, file) && isRegularFile(file));
}

const isLink = (rootDir, file) => fs.lstatSync(path.join(rootDir, file)).isSymbolicLink();

function explainFullScan(params) {
  const { rootDir, snapshot, maxFindings = 0, judgesFilesTogether, matchingFiles } = params;
  if (!snapshot.changedAll) return "this run has no base branch to compare with";
  if (snapshot.hasChangedSettings) return "this change edits the settings of the check";
  if (repoPrefix(rootDir) !== "") return "the checked folder is not the root of the repository";
  if (maxFindings > 0) return "the ceiling counts the findings of the whole repository";
  if (snapshot.repoFiles.some((file) => file.includes("\\"))) {
    return "a file name with a backslash cannot be found in the list of changed files";
  }
  const link = matchingFiles.find((file) => isLink(rootDir, file));
  if (link !== undefined) return `${link} is a link to another file, which this change may edit`;
  if (judgesFilesTogether) return "a change in one file can cause a finding in another";
  return snapshot.changedAll.length > MAX_CHANGED_FILES
    ? `this change has more than ${String(MAX_CHANGED_FILES)} files`
    : undefined;
}

function scanChangedFiles({ rootDir, fullTargets, scanDir, clearsFindingsAcrossFiles }, changed) {
  const findings = changed.length === 0 ? [] : scanDir(rootDir, changed);
  if (findings.length === 0 || !clearsFindingsAcrossFiles) return findings;
  const isChanged = new Set(changed);
  return scanDir(rootDir, fullTargets).filter(({ file }) => isChanged.has(file));
}

function enforceOnScope(params) {
  const { tool, rootDir, mode, maxFindings, fullTargets, scanDir } = params;
  const enforce = (findings, scanScope) => ({
    ...evaluateStaticAnalysisRatchet({ tool, findings, maxFindings, mode }),
    scanScope,
  });
  const reason = explainFullScan(params);
  if (reason !== undefined) {
    return enforce(scanDir(rootDir, fullTargets), `checked every file, because ${reason}`);
  }
  const changed = listChangedTargets(params);
  return enforce(
    scanChangedFiles(params, changed),
    `checked only the ${String(changed.length)} changed file(s). A run without a base branch, such as a scheduled one, checks every file`,
  );
}

export function runFileScopedRatchet(params) {
  const { filePattern, snapshot, resolveFullTargets = (files) => files } = params;
  const { exclusions = [] } = snapshot;
  const toolFiles = snapshot.repoFiles.filter(
    (p) => filePattern.test(p) && fs.existsSync(path.join(params.rootDir, p)),
  );
  const excludedFiles = new Set(toolFiles.filter((p) => isExcluded(exclusions, p)));
  const matchingFiles = toolFiles.filter((p) => !excludedFiles.has(p));
  const fullTargets = toolFiles.length === 0 ? [] : resolveFullTargets(matchingFiles);
  const scanDir = (cwd, targets, base) => {
    const findings = params.scanDir(cwd, targets, base);
    const ignoredFiles = listIgnoredFiles(cwd, [...new Set(findings.map(({ file }) => file))]);
    return findings.filter(({ file }) => {
      if (ignoredFiles.has(file)) return false;
      if (!isExcluded(exclusions, file)) return true;
      excludedFiles.add(file);
      return false;
    });
  };
  const result = evaluateFiles({
    ...params,
    matchingFiles,
    fullTargets,
    scanDir,
  });
  return {
    ...result,
    exclusions: exclusions.map((exclusion) => ({
      ...exclusion,
      fileCount: [...excludedFiles].filter((p) => isExcluded([exclusion], p)).length,
    })),
  };
}

const LITERAL_PATH_PREFIX = "./";

function listIgnoredFiles(rootDir, files) {
  if (files.length === 0) return new Set();
  const { status, stdout } = spawnSync("git", ["check-ignore", "--stdin", "-z"], {
    cwd: rootDir,
    input: files.map((file) => `${LITERAL_PATH_PREFIX}${file}`).join("\0"),
    encoding: "utf8",
    maxBuffer: Number.POSITIVE_INFINITY,
  });
  const ignored = status === 0 ? stdout.split("\0") : [];
  return new Set(ignored.map((file) => file.slice(LITERAL_PATH_PREFIX.length)));
}

export function runConfiguredFileScopedRatchet(ctx, tool) {
  const { isUnusedSuppression, scanDir } = tool;
  return judgeWithOwnAndBaseConfig(ctx, tool, (judged) => {
    const isExpected = judged.hasBaseConfig && isUnusedSuppression;
    return runFileScopedRatchet({
      ...tool,
      rootDir: judged.rootDir,
      mode: judged.mode,
      maxFindings: judged.maxFindings,
      snapshot: judged.snapshot,
      scanDir: (cwd, targets, base) => {
        const findings = scanDir(cwd, targets, judged, base);
        return isExpected ? findings.filter((item) => !isUnusedSuppression(item)) : findings;
      },
    });
  });
}

function evaluateFiles(params) {
  const { tool, rootDir, mode, maxFindings, snapshot, matchingFiles, fullTargets } = params;
  if (matchingFiles.length === 0 && fullTargets.length === 0) {
    return evaluateStaticAnalysisRatchet({
      tool,
      findings: [],
      mode,
      skippedReason: params.emptyMessage,
    });
  }
  if (mode === "enforcing") return enforceOnScope(params);

  const { scanDir } = params;
  const changedMatching = collectChangedMatching(rootDir, snapshot, params.filePattern);
  const useDiffScopedScan =
    mode === "auto" && maxFindings === undefined && changedMatching !== null;

  if (useDiffScopedScan && changedMatching.length === 0) {
    return evaluateStaticAnalysisRatchet({
      tool,
      findings: [],
      baseFindings: [],
      changedFiles: [],
      mode,
    });
  }

  const headTargets = useDiffScopedScan ? changedMatching : fullTargets;
  const headFindings = scanDir(rootDir, headTargets);

  let baseFindings;
  const diffBaseRef = snapshot.diffBaseRef ?? snapshot.resolvedBaseRef;
  if (mode === "auto" && changedMatching && diffBaseRef) {
    baseFindings = withBaseContentInPlace(
      rootDir,
      diffBaseRef,
      changedMatching,
      snapshot.renames,
      (staged, pathOf) =>
        staged.length > 0 ? scanDir(rootDir, staged, { ref: diffBaseRef, pathOf }) : [],
    );
  }

  return evaluateStaticAnalysisRatchet({
    tool,
    findings: headFindings,
    ...(baseFindings === undefined ? {} : { baseFindings }),
    ...(changedMatching ? { changedFiles: changedMatching } : {}),
    ...(maxFindings === undefined ? {} : { maxFindings }),
    mode,
  });
}
