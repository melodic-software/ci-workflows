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
import { SKIP_DIRS_PATTERN, withBaseContentInPlace } from "./git-snapshots.mjs";

const leavesOut = ({ glob, rule }, { file, code }) =>
  (rule === undefined || rule === code) && globMatchesPath(glob, file);

const isExcluded = (exclusions, file) =>
  exclusions.some((exclusion) => leavesOut(exclusion, { file }));

/**
 * Changed files that match `filePattern`, still exist and sit outside skipped directories and exclusions,
 * or `null` when the run has no diff.
 * @param {string} rootDir
 * @param {{ readonly changedAll?: readonly string[] | null; readonly exclusions?: readonly import("#automation-core/types").StaticAnalysisExclusion[] }} snapshot
 * @param {RegExp} filePattern
 * @returns {string[] | null}
 */
export function collectChangedMatching(
  rootDir,
  { changedAll, exclusions = [] },
  filePattern,
) {
  if (!changedAll) return null;
  return changedAll.filter(
    (p) =>
      !SKIP_DIRS_PATTERN.test(p) &&
      filePattern.test(p) &&
      !isExcluded(exclusions, p) &&
      fs.existsSync(path.join(rootDir, p)),
  );
}

/**
 * Execute a file-scoped static-analysis tool with diff-scoped auto-mode optimization
 * and base-ref snapshot comparison.
 * @param {{
 *   readonly tool: "biome" | "ruff" | "vulture" | "ast-grep";
 *   readonly rootDir: string;
 *   readonly mode: "auto" | "enforcing" | "advisory";
 *   readonly maxFindings: number | undefined;
 *   readonly snapshot: { readonly resolvedBaseRef: string; readonly diffBaseRef?: string; readonly renames: ReadonlyMap<string, string>; readonly repoFiles: readonly string[]; readonly changedAll: readonly string[] | null; readonly exclusions?: readonly import("#automation-core/types").StaticAnalysisExclusion[] };
 *   readonly filePattern: RegExp;
 *   readonly emptyMessage: string;
 *   readonly resolveFullTargets?: (matchingFiles: string[]) => string[];
 *   readonly scanDir: (cwd: string, targets: readonly string[], base?: { readonly ref: string; readonly pathOf: (file: string) => string }) => any[];
 * }} params
 */
export function runFileScopedRatchet(params) {
  const {
    filePattern,
    snapshot,
    resolveFullTargets = (files) => files,
  } = params;
  const { exclusions = [] } = snapshot;
  const toolFiles = snapshot.repoFiles.filter(
    (p) => filePattern.test(p) && fs.existsSync(path.join(params.rootDir, p)),
  );
  const matchingFiles = toolFiles.filter((p) => !isExcluded(exclusions, p));
  const leftOut = exclusions.map((exclusion) => ({
    exclusion,
    files: new Set(toolFiles.filter((file) => leavesOut(exclusion, { file }))),
  }));
  const fullTargets =
    toolFiles.length === 0 ? [] : resolveFullTargets(matchingFiles);
  const scanDir = (cwd, targets, base) => {
    const findings = params.scanDir(cwd, targets, base);
    const ignoredFiles = listIgnoredFiles(cwd, [
      ...new Set(findings.map(({ file }) => file)),
    ]);
    return findings.filter((finding) => {
      const { file } = finding;
      if (ignoredFiles.has(file)) return false;
      const matching = leftOut.filter(({ exclusion }) =>
        leavesOut(exclusion, finding),
      );
      for (const { files } of matching) files.add(file);
      return matching.length === 0;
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
    exclusions: leftOut.map(({ exclusion, files }) => ({
      ...exclusion,
      fileCount: files.size,
    })),
  };
}

const LITERAL_PATH_PREFIX = "./";

function listIgnoredFiles(rootDir, files) {
  if (files.length === 0) return new Set();
  const { status, stdout } = spawnSync(
    "git",
    ["check-ignore", "--stdin", "-z"],
    {
      cwd: rootDir,
      input: files.map((file) => `${LITERAL_PATH_PREFIX}${file}`).join("\0"),
      encoding: "utf8",
      maxBuffer: Number.POSITIVE_INFINITY,
    },
  );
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
        return isExpected
          ? findings.filter((item) => !isUnusedSuppression(item))
          : findings;
      },
    });
  });
}

function evaluateFiles({
  tool,
  rootDir,
  mode,
  maxFindings,
  snapshot,
  filePattern,
  emptyMessage,
  matchingFiles,
  fullTargets,
  scanDir,
}) {
  if (matchingFiles.length === 0 && fullTargets.length === 0) {
    return evaluateStaticAnalysisRatchet({
      tool,
      findings: [],
      mode,
      skippedReason: emptyMessage,
    });
  }

  const changedMatching = collectChangedMatching(
    rootDir,
    snapshot,
    filePattern,
  );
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
        staged.length > 0
          ? scanDir(rootDir, staged, { ref: diffBaseRef, pathOf })
          : [],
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
