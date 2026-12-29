import type { SemanticClassifierOutcome } from "#shared/kernel/index.ts";

import type { ReviewFindingRecord } from "./verdict-types.ts";

export const SECURITY_HOLD_REASON =
  "security-review held: this change counts as security-sensitive, the review stopped at a usage or credit limit, and Codex gave no clean security review of this commit or may have made a security finding on it. Re-run all jobs of this run once the limit has reset or credit is available.";

export const SECURITY_REVIEW_OFF_REASON =
  "security-review held: this change counts as security-sensitive, the security review is switched off or was not planned, and this run read no clean Codex security review of this commit. Switch the review on and re-run all jobs of this run. If this change edits the workflow that calls the review, start the review by hand from the default branch instead.";

const BLOCKING_SEVERITIES = new Set(["error", "critical"]);

export function hasBlockingFinding(findings: readonly ReviewFindingRecord[]): boolean {
  return findings.some((finding) =>
    BLOCKING_SEVERITIES.has(
      String(finding?.severity ?? "")
        .trim()
        .toLowerCase(),
    ),
  );
}

export function routeSemanticClassifierOutcome(params: {
  readonly outcome: SemanticClassifierOutcome | undefined;
  readonly released: boolean;
  readonly holdReasons: string[];
  readonly advisoryReasons: string[];
}): { readonly holds: boolean } {
  const { outcome, released, holdReasons, advisoryReasons } = params;
  if (!outcome || outcome.status === "skip") return { holds: false };
  if (outcome.status === "hold" && !released) {
    holdReasons.push(outcome.reason);
    return { holds: true };
  }
  if (outcome.status === "hold" || outcome.status === "advisory-hold") {
    advisoryReasons.push(`[advisory semantic-classifier] ${outcome.reason}`);
  } else if (outcome.breakGlassApplied) {
    advisoryReasons.push(`[break-glass semantic-classifier] ${outcome.reason}`);
  }
  return { holds: false };
}
