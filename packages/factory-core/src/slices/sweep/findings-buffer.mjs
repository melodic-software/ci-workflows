/**
 * Poteto findings-buffer aggregation pass: accumulates recurring scanner smells and
 * emits 1 root-cause lint/architecture fix proposal once occurrences reach threshold,
 * suppressing previously declined `.out-of-scope/` & `SCOPE.md` items.
 */

import { matchOutOfScopeProposal } from "./scope-filter.mjs";

/** @typedef {import("../../shared/policy-types.js").BufferedFindingInput} BufferedFindingInput */
/** @typedef {import("../../shared/policy-types.js").FindingsAggregationResult} FindingsAggregationResult */
/** @typedef {import("../../shared/policy-types.js").RootCauseProposal} RootCauseProposal */
/** @typedef {import("../../shared/policy-types.js").ScopeExclusionEntry} ScopeExclusionEntry */

export const DEFAULT_FINDINGS_BUFFER_THRESHOLD = 3;

/**
 * Aggregate buffered scanner findings into root-cause proposals (`N >= threshold -> 1 proposal`).
 * @param {{
 *   readonly findings: readonly BufferedFindingInput[];
 *   readonly threshold?: number;
 *   readonly scopeEntries?: readonly ScopeExclusionEntry[];
 * }} params
 * @returns {FindingsAggregationResult}
 */
export function aggregateBufferedFindings({
  findings,
  threshold = DEFAULT_FINDINGS_BUFFER_THRESHOLD,
  scopeEntries = [],
}) {
  const safeThreshold = Math.max(1, Math.trunc(threshold));
  /** @type {string[]} */
  const suppressedOutOfScopeIds = [];
  /** @type {Map<string, { ruleId: string; category: string; findings: BufferedFindingInput[] }>} */
  const groups = new Map();

  for (const item of findings) {
    const scopeCheck = matchOutOfScopeProposal(
      { ruleId: item.ruleId, path: item.path, message: item.message },
      scopeEntries,
    );
    if (scopeCheck.excluded) {
      suppressedOutOfScopeIds.push(item.id);
      continue;
    }
    const signature = `${item.category}::${item.ruleId}`;
    let bucket = groups.get(signature);
    if (!bucket) {
      bucket = { ruleId: item.ruleId, category: item.category, findings: [] };
      groups.set(signature, bucket);
    }
    bucket.findings.push(item);
  }

  /** @type {RootCauseProposal[]} */
  const proposals = [];
  /** @type {{ readonly signature: string; readonly count: number; readonly remainingToThreshold: number }[]} */
  const bufferedGroups = [];

  for (const [signature, bucket] of [...groups.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const count = bucket.findings.length;
    if (count >= safeThreshold) {
      const affectedPaths = Object.freeze([
        ...new Set(bucket.findings.map((f) => f.path)),
      ]);
      const findingIds = Object.freeze(bucket.findings.map((f) => f.id));
      proposals.push(
        Object.freeze({
          signature,
          kind: "root-cause-fix",
          ruleId: bucket.ruleId,
          category: bucket.category,
          occurrenceCount: count,
          affectedPaths,
          findingIds,
          proposedAction: `Add root-cause ${bucket.category} ratchet/fix for '${bucket.ruleId}' covering ${affectedPaths.length} path(s) (${count} buffered occurrences)`,
        }),
      );
    } else {
      bufferedGroups.push(
        Object.freeze({
          signature,
          count,
          remainingToThreshold: safeThreshold - count,
        }),
      );
    }
  }

  return Object.freeze({
    proposals: Object.freeze(proposals),
    bufferedGroups: Object.freeze(bufferedGroups),
    suppressedOutOfScopeIds: Object.freeze(suppressedOutOfScopeIds),
    totalInputCount: findings.length,
  });
}
