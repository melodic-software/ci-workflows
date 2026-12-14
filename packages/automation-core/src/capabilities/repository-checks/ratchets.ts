/**
 * Compatibility re-export facade delegating to `policy-ratchets.ts`.
 * New callers should import from `#automation-core` or `./policy-ratchets.ts`.
 */

export {
  DEFAULT_RATCHETS,
  type EvaluatePolicyRatchetsInput,
  evaluateBidiUnicode,
  evaluateCantFailTests,
  evaluateContextBudgets,
  evaluateDeepParentTraversals,
  evaluateDiffMutationReport,
  evaluateFunctionParams,
  evaluateInlineRunLines,
  evaluateInlineScriptLines,
  evaluatePolicyRatchets,
  type PolicyRatchetConfigInput,
  type PolicyRatchetsResult,
  type RatchetViolationFinding,
  type ResolvedPolicyRatchetSettings,
  resolvePolicyRatchetSettings,
} from "./policy-ratchets.ts";
