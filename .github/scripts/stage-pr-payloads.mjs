import process from "node:process";

import {
  handleDiffSelectPaths,
  handlePrOverlapPayload,
  handlePrPartitionPayload,
  readJson,
} from "./stage-pr-diff-files.mjs";
import {
  handleDependabotTierPayload,
  handleOwnerThreatModel,
  handlePrPlanStages,
  resolveTrustedPrBaseSha,
} from "./stage-pr-policy.mjs";
import { handlePrReducePayload, handlePrVerdictCommentPayload } from "./stage-pr-verdicts.mjs";
import { handleReviewPrompts } from "./stage-review-prompts.mjs";
import { handleSecurityCoverage } from "./stage-security-coverage.mjs";

export { resolveTrustedPrBaseSha };

const PAYLOAD_HANDLERS = {
  "diff-meta-base-sha": (env) => {
    const meta = readJson(env.META_FILE);
    return String(meta.baseSha || "");
  },
  "diff-select-paths": handleDiffSelectPaths,
  "pr-partition-payload": handlePrPartitionPayload,
  "owner-threat-model": handleOwnerThreatModel,
  "review-prompts": handleReviewPrompts,
  "dependabot-tier-payload": handleDependabotTierPayload,
  "security-coverage": handleSecurityCoverage,
  "pr-plan-stages": handlePrPlanStages,
  "pr-reduce-payload": handlePrReducePayload,
  "pr-verdict-comment-payload": handlePrVerdictCommentPayload,
  "pr-overlap-payload": handlePrOverlapPayload,
};

export function runPrPayloadAction(kind, env = process.env) {
  const handler = PAYLOAD_HANDLERS[kind];
  return handler ? handler(env) : null;
}
