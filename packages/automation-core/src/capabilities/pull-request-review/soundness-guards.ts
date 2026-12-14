/**
 * Self-checking soundness passes (`statechart` and Draft 2020-12 `spec-verify` invariants).
 * Guarantees no summary or verdict can report green while hiding failing checks, gaps,
 * or unproven criteria.
 */

import {
  type PrSnapshotIR,
  type PrVerdict,
  SoundnessViolationError,
  type StageReport,
} from "#shared/kernel/index.ts";

import type { SpecArtifactData } from "./verdict-types.ts";

export { SoundnessViolationError };

const CLEAN_STATES = new Set(["SUCCESS", "SKIPPED", "NEUTRAL"]);

function assertReadySnapshotInvariants(
  snapshot: PrSnapshotIR,
  exitCode: number,
): void {
  if (exitCode !== 0) {
    throw new SoundnessViolationError(
      "ready-exit-code",
      `READY verdict carried non-zero exitCode ${String(exitCode)}`,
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
    assertReadySnapshotInvariants(snapshot, verdict.exitCode as number);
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

function assertSoundPassCriterion(item: {
  readonly status?: unknown;
  readonly proof_command?: unknown;
  readonly evidence?: unknown;
  readonly exit_code?: unknown;
}): void {
  if (item.status !== "pass") {
    throw new SoundnessViolationError(
      "spec-pass-non-pass-criterion",
      `spec-verify verdict 'pass' cannot carry criterion status '${String(item.status)}'`,
    );
  }
  if (
    typeof item.proof_command !== "string" ||
    item.proof_command.trim() === ""
  ) {
    throw new SoundnessViolationError(
      "spec-pass-missing-proof-command",
      "spec-verify 'pass' criterion requires non-empty proof_command",
    );
  }
  if (typeof item.evidence !== "string" || item.evidence.trim() === "") {
    throw new SoundnessViolationError(
      "spec-pass-missing-evidence",
      "spec-verify 'pass' criterion requires non-empty evidence",
    );
  }
  if (item.exit_code !== 0) {
    throw new SoundnessViolationError(
      "spec-pass-nonzero-exit",
      `spec-verify 'pass' criterion carried non-zero exit_code ${String(item.exit_code)}`,
    );
  }
}

/**
 * Enforce Draft 2020-12 `spec-verify` semantics: when `verdict === "pass"`,
 * require `criteria_checked.length >= 1` and ALL checked criteria `status === "pass"`
 * with non-empty `proof_command` + `evidence` and `exit_code === 0`.
 */
export function assertSoundSpecVerifyArtifact(
  artifact: SpecArtifactData,
  expectedHeadSha?: string,
): SpecArtifactData {
  if (expectedHeadSha !== undefined && artifact.head_sha !== expectedHeadSha) {
    throw new SoundnessViolationError(
      "spec-head-sha-mismatch",
      `spec-verify head_sha (${String(artifact.head_sha)}) does not match expected ${expectedHeadSha}`,
    );
  }
  if (artifact.verdict !== "pass") return artifact;
  const criteria = Array.isArray(artifact.criteria_checked)
    ? artifact.criteria_checked
    : [];
  if (criteria.length === 0) {
    throw new SoundnessViolationError(
      "spec-pass-empty-criteria",
      "spec-verify verdict 'pass' requires at least one entry in criteria_checked",
    );
  }
  for (const item of criteria) {
    assertSoundPassCriterion(item);
  }
  return artifact;
}
