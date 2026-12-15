/**
 * Pure deterministic PR stack watcher reducer built on `@melodic-software/automation-core`'s `watch-pr` primitives.
 * Enforces tier-major blocker precedence, owner-gate isolation, and `hadPreviousPassingCi` regression tracking.
 * Zero I/O.
 */

import {
  evaluateStackFrontier,
  type PrSnapshotIR,
  type PrVerdict,
  parseGitHubPrSnapshot,
} from "@melodic-software/automation-core";
import { prepareRawPrSnapshotPayload } from "../../shared/pr-normalization.ts";
import type { WatchPrState, WatchPrTransition } from "../../shared/types.ts";

/**
 * Determine whether a verdict represents CI regression after previously passing CI.
 */
export function isCiRegression(verdict: PrVerdict): boolean {
  return (
    verdict.status === "BLOCKED" &&
    verdict.tier === "ci" &&
    Boolean(verdict.hadPreviousPassingCi)
  );
}

/**
 * Determine whether a verdict is waiting strictly on an isolated owner approval gate.
 */
export function isOwnerGateIsolated(verdict: PrVerdict): boolean {
  return (
    verdict.status === "WAITING" &&
    Boolean(verdict.ownerGatePending) &&
    verdict.pendingChecks.length === 0
  );
}

/**
 * Normalize an array of raw or parsed PR snapshots into `PrSnapshotIR[]`.
 */
export function normalizePrSnapshots(
  rawOrParsed: readonly (PrSnapshotIR | Record<string, unknown>)[],
): readonly PrSnapshotIR[] {
  return Object.freeze(
    rawOrParsed.map((item) => {
      if (
        item !== null &&
        typeof item === "object" &&
        "unresolvedThreads" in item &&
        "ownerGatePending" in item
      ) {
        return item as PrSnapshotIR;
      }
      return parseGitHubPrSnapshot(
        item !== null && typeof item === "object"
          ? prepareRawPrSnapshotPayload(item as Record<string, unknown>)
          : item,
      );
    }),
  );
}

/**
 * Pure deterministic reducer step: `(previousState, snapshots, observedAt) -> WatchPrState`.
 */
export function reduceWatchPrState(
  previousState: WatchPrState | null | undefined,
  snapshots: readonly (PrSnapshotIR | Record<string, unknown>)[],
  observedAt: string,
): WatchPrState {
  const normalized = normalizePrSnapshots(snapshots);
  const frontier = evaluateStackFrontier(normalized);
  const prevByPr = new Map(
    (previousState?.frontier.verdicts ?? []).map((v) => [v.number, v.status]),
  );

  const ciRegressions: number[] = [];
  const ownerGatePendingPrs: number[] = [];
  const transitions: WatchPrTransition[] = [];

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
    schemaVersion: 1 as const,
    sequence: (previousState?.sequence ?? 0) + 1,
    observedAt,
    frontier,
    ciRegressions: Object.freeze(ciRegressions),
    ownerGatePendingPrs: Object.freeze(ownerGatePendingPrs),
    transitions: Object.freeze(transitions),
    terminal,
  });
}
