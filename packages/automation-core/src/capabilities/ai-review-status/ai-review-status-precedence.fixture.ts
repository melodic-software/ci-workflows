import type { ReviewStageVerdictsInput } from "./index.ts";

const SHA_A = "a".repeat(40);
const SHA_MG = "c".repeat(40);

const PASSING_STAGES: ReviewStageVerdictsInput = {
  code: { verdict: "pass", provenance: "claude-code" },
  security: { verdict: "pass", provenance: "claude-code" },
  spec: { verdict: "skip", skipKind: "stage-disabled", blocking: false },
};

export { PASSING_STAGES, SHA_A, SHA_MG };
