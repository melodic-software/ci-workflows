import type { SemanticClassifierOutcome } from "#shared/kernel/index.ts";

import { MERGE_RISK_STAGE, type RefusedStage, recordRefusal } from "./review-wait.ts";
import type { ReviewFindingRecord } from "./verdict-types.ts";

export const SECURITY_WAIT_REASON =
  "security-review waits: this change counts as security-sensitive, the AI provider of its review is down, and the Codex security review of this commit is not known to be clean.";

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
  readonly degradedReasons: string[];
  readonly refusedStages: RefusedStage[];
}): { readonly holds: boolean } {
  const { outcome, released, holdReasons, advisoryReasons } = params;
  if (!outcome || outcome.status === "skip") return { holds: false };
  if (outcome.status === "waiting" && !released) {
    params.degradedReasons.push(outcome.reason);
    recordRefusal(params.refusedStages, MERGE_RISK_STAGE, {
      verdict: outcome.status,
      refusal: outcome.refusal,
    });
    return { holds: false };
  }
  if (outcome.approvedLook) {
    advisoryReasons.push(
      `Visible change, no reason to hold: the check reports that the owner approved this look in ${outcome.approvedLook} (not proven, open it if in doubt)`,
    );
  }
  if (outcome.status === "hold" && !released) {
    holdReasons.push(outcome.reason);
    return { holds: true };
  }
  if (["waiting", "hold", "advisory-hold"].includes(outcome.status)) {
    advisoryReasons.push(`[advisory semantic-classifier] ${outcome.reason}`);
  }
  return { holds: false };
}
