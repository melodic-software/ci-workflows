import type { EvaluateMergeRiskPolicyInput, RiskPolicyTier } from "./index.ts";

const HEAD_SHA = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";

const TRUSTED_OWNER = Object.freeze({
  isSameRepo: true,
  authorLogin: "org-owner",
  authorId: 101,
  trustedOwnerIds: [101],
});

interface EmpiricalCase {
  readonly id: string;
  readonly expectedTier: RiskPolicyTier;
  readonly expectedHold: boolean;
  readonly input: EvaluateMergeRiskPolicyInput;
}

export { type EmpiricalCase, HEAD_SHA, TRUSTED_OWNER };
