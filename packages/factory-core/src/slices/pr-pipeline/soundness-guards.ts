/**
 * Self-checking soundness passes (`statechart` invariant discipline).
 * Runs inside the pipeline after reduction/policy passes to guarantee that no summary
 * or view layer can ever claim READY or pass while hiding a failing check or gap.
 */

import type {
  PrSnapshotIR,
  PrVerdict,
  StageReport,
} from "../../shared/types.ts";

const CLEAN_STATES = new Set(["SUCCESS", "SKIPPED", "NEUTRAL"]);

export class SoundnessViolationError extends Error {
  readonly invariant: string;
  readonly exitCode: number;

  constructor(invariant: string, message: string) {
    super(`soundness violation [${invariant}]: ${message}`);
    this.name = "SoundnessViolationError";
    this.invariant = invariant;
    this.exitCode = 2;
  }
}

/**
 * Verify that a verdict does not contradict its underlying PR snapshot.
 */
export function assertSoundPrVerdict(
  snapshot: PrSnapshotIR,
  verdict: PrVerdict,
): PrVerdict {
  if (
    verdict.number !== snapshot.number ||
    verdict.headSha !== snapshot.headSha
  ) {
    throw new SoundnessViolationError(
      "subject-binding",
      `verdict (${verdict.number}@${verdict.headSha}) does not match snapshot (${snapshot.number}@${snapshot.headSha})`,
    );
  }
  if (verdict.status === "READY") {
    if ((verdict.exitCode as number) !== 0) {
      throw new SoundnessViolationError(
        "ready-exit-code",
        `READY verdict carried non-zero exitCode ${String(verdict.exitCode)}`,
      );
    }
    if (snapshot.state !== "OPEN" || snapshot.isDraft) {
      throw new SoundnessViolationError(
        "ready-gate",
        "READY verdict cannot hide non-OPEN or draft PR",
      );
    }
    if (snapshot.mergeable !== "MERGEABLE") {
      throw new SoundnessViolationError(
        "ready-mergeable",
        `READY verdict cannot hide mergeable=${snapshot.mergeable}`,
      );
    }
    if (snapshot.unresolvedThreads.length > 0) {
      throw new SoundnessViolationError(
        "ready-threads",
        `READY verdict cannot hide ${snapshot.unresolvedThreads.length} unresolved thread(s)`,
      );
    }
    if (
      snapshot.reviewDecision === "CHANGES_REQUESTED" ||
      snapshot.reviewDecision === "REVIEW_REQUIRED"
    ) {
      throw new SoundnessViolationError(
        "ready-review",
        `READY verdict cannot hide reviewDecision=${snapshot.reviewDecision}`,
      );
    }
    if (snapshot.ownerGatePending) {
      throw new SoundnessViolationError(
        "ready-owner-gate",
        "READY verdict cannot hide pending owner gate",
      );
    }
    const unclean = snapshot.checks.find((c) => !CLEAN_STATES.has(c.state));
    if (unclean) {
      throw new SoundnessViolationError(
        "ready-ci",
        `READY verdict cannot hide non-clean check ${unclean.name} (${unclean.state})`,
      );
    }
  }
  return verdict;
}

/**
 * Verify that a StageReport never reports `pass` while carrying error findings
 * or high-risk findings missing run-proven command output when required.
 */
export function assertSoundStageReport(
  report: StageReport,
  options: { readonly requireRunProvenErrors?: boolean } = {},
): StageReport {
  const findings = report.findings ?? [];
  const errorFindings = findings.filter((f) => f.severity === "error");
  if (report.status === "pass" && errorFindings.length > 0) {
    throw new SoundnessViolationError(
      "pass-hides-errors",
      `stage "${report.stageId}" reported pass with ${errorFindings.length} error finding(s)`,
    );
  }
  if (options.requireRunProvenErrors) {
    const unproven = errorFindings.find(
      (f) => typeof f.proofCommand !== "string" || f.proofCommand.trim() === "",
    );
    if (unproven) {
      throw new SoundnessViolationError(
        "unproven-error-finding",
        `stage "${report.stageId}" emitted error finding without proofCommand: ${unproven.message}`,
      );
    }
  }
  return report;
}
