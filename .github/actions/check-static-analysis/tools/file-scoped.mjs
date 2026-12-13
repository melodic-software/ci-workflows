/**
 * Shared diff-scoped ratchet execution helper for file-scoped static-analysis tools
 * (`biome`, `ruff`, `vulture`).
 */

import fs from "node:fs";
import path from "node:path";

import { evaluateStaticAnalysisRatchet } from "#factory-core/checks";
import { SKIP_DIRS_PATTERN, stageBaseMirror } from "./git-snapshots.mjs";

/**
 * Map a `configPath` inside `rootDir` onto its copy under the scan `cwd` (the base mirror),
 * so config-relative globs resolve against the files being scanned.
 * @param {string} configPath
 * @param {string} rootDir
 * @param {string} cwd
 * @returns {string}
 */
export function rebaseConfigPath(configPath, rootDir, cwd) {
  if (!configPath || cwd === rootDir) return configPath;
  const rel = path.relative(rootDir, configPath);
  if (rel.startsWith("..") || path.isAbsolute(rel)) return configPath;
  const mirrored = path.join(cwd, rel);
  return fs.existsSync(mirrored) ? mirrored : configPath;
}

/**
 * Execute a file-scoped static-analysis tool with diff-scoped auto-mode optimization
 * and base-ref snapshot comparison.
 * @param {{
 *   readonly tool: "biome" | "ruff" | "vulture";
 *   readonly rootDir: string;
 *   readonly mode: "auto" | "enforcing" | "advisory";
 *   readonly maxFindings: number | undefined;
 *   readonly snapshot: { readonly resolvedBaseRef: string; readonly repoFiles: readonly string[]; readonly changedAll: readonly string[] | null };
 *   readonly filePattern: RegExp;
 *   readonly emptyMessage: string;
 *   readonly resolveFullTargets?: (matchingFiles: string[]) => string[];
 *   readonly scanDir: (cwd: string, targets: readonly string[]) => any[];
 * }} params
 */
export function runFileScopedRatchet({
  tool,
  rootDir,
  mode,
  maxFindings,
  snapshot,
  filePattern,
  emptyMessage,
  resolveFullTargets,
  scanDir,
}) {
  const matchingFiles = snapshot.repoFiles.filter((p) => filePattern.test(p));
  if (matchingFiles.length === 0) {
    return evaluateStaticAnalysisRatchet({
      tool,
      findings: [],
      mode,
      skippedReason: emptyMessage,
    });
  }

  const changedMatching = snapshot.changedAll
    ? snapshot.changedAll.filter(
        (p) =>
          !SKIP_DIRS_PATTERN.test(p) &&
          filePattern.test(p) &&
          fs.existsSync(path.join(rootDir, p)),
      )
    : null;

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

  const headTargets = useDiffScopedScan
    ? changedMatching
    : resolveFullTargets
      ? resolveFullTargets(matchingFiles)
      : matchingFiles;

  const headFindings = scanDir(rootDir, headTargets);
  let baseFindings;
  if (changedMatching && snapshot.resolvedBaseRef) {
    const { tmpDir, staged } = stageBaseMirror(
      rootDir,
      snapshot.resolvedBaseRef,
      changedMatching,
    );
    try {
      baseFindings = staged.length > 0 ? scanDir(tmpDir, staged) : [];
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  return evaluateStaticAnalysisRatchet({
    tool,
    findings: headFindings,
    ...(baseFindings !== undefined ? { baseFindings } : {}),
    ...(changedMatching ? { changedFiles: changedMatching } : {}),
    ...(maxFindings !== undefined ? { maxFindings } : {}),
    mode,
  });
}
