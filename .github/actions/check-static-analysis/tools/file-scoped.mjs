/**
 * Shared diff-scoped ratchet execution helper for file-scoped static-analysis tools
 * (`biome`, `ruff`, `vulture`).
 */

import fs from "node:fs";
import path from "node:path";

import { evaluateStaticAnalysisRatchet } from "../../../../packages/factory-core/src/slices/checks/index.mjs";
import { SKIP_DIRS_PATTERN, stageBaseSnapshots } from "./git-snapshots.mjs";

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
    const { tmpDir, staged } = stageBaseSnapshots(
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
