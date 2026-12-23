/**
 * Self-checking soundness passes (stage-report and `spec-verify` invariants).
 * Guarantees no stage report or `spec-verify` verdict can report green while hiding
 * error findings or failing, missing, or unproven criteria.
 */

import {
  SoundnessViolationError,
  type StageReport,
} from "#shared/kernel/index.ts";

import type { SpecArtifactData } from "./verdict-types.ts";

export { SoundnessViolationError };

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
 * Enforce `spec-verify` semantics: when `verdict === "pass"`,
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
