import {
  type ReducedPipelineVerdicts,
  type ReducePrPipelineVerdictsParams,
  reducePrPipelineVerdicts,
} from "../src/capabilities/pull-request-review/index.ts";

export const HEAD_SHA = "a".repeat(40);

export type ReviewLane = "code-review" | "security-review";

type CodexFallback = NonNullable<
  ReducePrPipelineVerdictsParams["codexFallback"]
>;

/** Reduces a pull request where only one review lane ran, over one partition. */
export function reduceReviewLane(
  lane: ReviewLane,
  legs: CodexFallback["codeLegOutcomes"],
  { codexFallback, ...overrides }: Partial<ReducePrPipelineVerdictsParams> = {},
): ReducedPipelineVerdicts {
  const isCode = lane === "code-review";
  return reducePrPipelineVerdicts({
    headSha: HEAD_SHA,
    ctxResult: "success",
    stage: lane,
    runCodeReview: isCode,
    runSecurityReview: !isCode,
    runSpecVerify: false,
    specEnabled: false,
    specSkip: true,
    partitions: [{ id: "01", partitionId: "p01" }],
    expectedCoverageMode: "full",
    isSameRepo: true,
    codexFallback: {
      ...codexFallback,
      ...(isCode ? { codeLegOutcomes: legs } : { securityLegOutcomes: legs }),
    },
    ...overrides,
  });
}

export function findingsCountOf(
  lane: ReviewLane,
  result: ReducedPipelineVerdicts,
): number | null {
  return lane === "code-review"
    ? result.codeFindingsCount
    : result.securityFindingsCount;
}
