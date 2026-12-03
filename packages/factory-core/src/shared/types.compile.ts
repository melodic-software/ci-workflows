import type {
  AgentAdapter,
  BlockedPr,
  CiClean,
  PrVerdict,
  ReadyPr,
} from "./types.js";

const validReady: ReadyPr = {
  status: "READY",
  exitCode: 0,
  number: 42,
  headSha: "0123456789abcdef0123456789abcdef01234567",
  proof: {
    mergeability: "clear",
    threads: [],
    ci: {
      status: "clean",
      checks: [{ name: "CI Status", kind: "check", state: "SUCCESS" }],
    },
    gate: {
      state: "OPEN",
      isDraft: false,
      ownerGatePending: false,
      reviewDecision: "APPROVED",
    },
  },
};

export const checkedVerdict: PrVerdict = validReady;

export const badCiClean: CiClean = {
  status: "clean",
  checks: [
    {
      name: "CI Status",
      kind: "check",
      // @ts-expect-error FAILURE is forbidden inside CiClean
      state: "FAILURE",
    },
  ],
};

export const badPendingCiClean: CiClean = {
  status: "clean",
  checks: [
    {
      name: "CI Status",
      kind: "check",
      // @ts-expect-error PENDING is forbidden inside CiClean
      state: "PENDING",
    },
  ],
};

export const badReadyExitCode: ReadyPr = {
  ...validReady,
  // @ts-expect-error READY must carry exitCode 0
  exitCode: 4,
};

// @ts-expect-error proof is required to construct ReadyPr
export const unprovenReady: ReadyPr = {
  status: "READY",
  exitCode: 0,
  number: 7,
  headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
};

export const badReadyReviewDecision: ReadyPr = {
  ...validReady,
  proof: {
    ...validReady.proof,
    gate: {
      ...validReady.proof.gate,
      // @ts-expect-error CHANGES_REQUESTED is excluded from ReadyPr proof
      reviewDecision: "CHANGES_REQUESTED",
    },
  },
};

export const badReadyReviewRequired: ReadyPr = {
  ...validReady,
  proof: {
    ...validReady.proof,
    gate: {
      ...validReady.proof.gate,
      // @ts-expect-error REVIEW_REQUIRED is excluded from ReadyPr proof
      reviewDecision: "REVIEW_REQUIRED",
    },
  },
};

export const badReadyThreads: ReadyPr = {
  ...validReady,
  proof: {
    ...validReady.proof,
    // @ts-expect-error threads must be an empty tuple on ReadyPr
    threads: [{ id: "t1", resolved: false, outdated: false }],
  },
};

export const badBlockedExitCode: BlockedPr = {
  status: "BLOCKED",
  // @ts-expect-error BLOCKED must carry a non-zero exit code (2 | 3 | 4 | 5)
  exitCode: 0,
  number: 9,
  headSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  tier: "ci",
  reasons: ["CI Status failed"],
  hadPreviousPassingCi: true,
};

// @ts-expect-error speculative provider ids are excluded by contract
export const unsupportedProvider: AgentAdapter["providerId"] =
  "speculative-provider";
