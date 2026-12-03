/**
 * Pure deterministic PR stack watcher reducer built on `@factory/core`'s `watch-pr` primitives.
 * Enforces tier-major blocker precedence, owner-gate isolation, and `hadPreviousPassingCi` regression tracking.
 * Zero I/O.
 */

import {
  evaluateStackFrontier,
  parseGitHubPrSnapshot,
} from "../../../../factory-core/src/index.mjs";

/** @typedef {import("../../shared/types.js").WatchPrState} WatchPrState */
/** @typedef {import("../../shared/types.js").WatchPrTransition} WatchPrTransition */
/** @typedef {import("../../../../factory-core/src/index.js").PrSnapshotIR} PrSnapshotIR */
/** @typedef {import("../../../../factory-core/src/index.js").PrVerdict} PrVerdict */

/**
 * Determine whether a verdict represents CI regression after previously passing CI.
 * @param {PrVerdict} verdict
 * @returns {boolean}
 */
export function isCiRegression(verdict) {
  return (
    verdict.status === "BLOCKED" &&
    verdict.tier === "ci" &&
    verdict.hadPreviousPassingCi === true
  );
}

/**
 * Determine whether a verdict is waiting strictly on an isolated owner approval gate.
 * @param {PrVerdict} verdict
 * @returns {boolean}
 */
export function isOwnerGateIsolated(verdict) {
  return (
    verdict.status === "WAITING" &&
    verdict.ownerGatePending === true &&
    verdict.pendingChecks.length === 0
  );
}

/**
 * Normalize an array of raw or parsed PR snapshots into `PrSnapshotIR[]`.
 * @param {readonly (PrSnapshotIR | Record<string, unknown>)[]} rawOrParsed
 * @returns {readonly PrSnapshotIR[]}
 */
export function normalizePrSnapshots(rawOrParsed) {
  return Object.freeze(
    rawOrParsed.map((item) => {
      if (
        item !== null &&
        typeof item === "object" &&
        "unresolvedThreads" in item &&
        "ownerGatePending" in item
      ) {
        return /** @type {PrSnapshotIR} */ (item);
      }
      return parseGitHubPrSnapshot(item);
    }),
  );
}

/**
 * Pure deterministic reducer step: `(previousState, snapshots, observedAt) -> WatchPrState`.
 * @param {WatchPrState | null | undefined} previousState
 * @param {readonly (PrSnapshotIR | Record<string, unknown>)[]} snapshots
 * @param {string} observedAt
 * @returns {WatchPrState}
 */
export function reduceWatchPrState(previousState, snapshots, observedAt) {
  const normalized = normalizePrSnapshots(snapshots);
  const frontier = evaluateStackFrontier(normalized);
  const prevByPr = new Map(
    (previousState?.frontier.verdicts ?? []).map((v) => [v.number, v.status]),
  );

  /** @type {number[]} */
  const ciRegressions = [];
  /** @type {number[]} */
  const ownerGatePendingPrs = [];
  /** @type {WatchPrTransition[]} */
  const transitions = [];

  for (const verdict of frontier.verdicts) {
    if (isCiRegression(verdict)) {
      ciRegressions.push(verdict.number);
    }
    if (verdict.status === "WAITING" && verdict.ownerGatePending) {
      ownerGatePendingPrs.push(verdict.number);
    }
    const previousStatus = prevByPr.get(verdict.number) ?? null;
    if (previousStatus !== verdict.status) {
      transitions.push(
        Object.freeze({
          prNumber: verdict.number,
          previousStatus,
          nextStatus: verdict.status,
          ciRegressed: isCiRegression(verdict),
          ownerGateIsolated: isOwnerGateIsolated(verdict),
        }),
      );
    }
  }

  const terminal =
    frontier.verdicts.length > 0 &&
    frontier.verdicts.every((v) => v.status !== "WAITING");

  return Object.freeze({
    schemaVersion: 1,
    sequence: (previousState?.sequence ?? 0) + 1,
    observedAt,
    frontier,
    ciRegressions: Object.freeze(ciRegressions),
    ownerGatePendingPrs: Object.freeze(ownerGatePendingPrs),
    transitions: Object.freeze(transitions),
    terminal,
  });
}
