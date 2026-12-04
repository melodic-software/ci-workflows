import type {
  UnblockEligibilityResult,
  UnblockPromptContext,
  UnblockRoundMarkerParseResult,
} from "../../shared/policy-types.js";

export declare const DEFAULT_UNBLOCK_MAX_ROUNDS: 3;
export declare const UNBLOCK_PROMPT_MAX_BYTES: 2800;

export declare function formatUnblockRoundMarker(params: {
  readonly round: number;
  readonly headSha: string;
}): string;

export declare function parseUnblockRoundMarkers(
  comments: readonly (string | { readonly body?: unknown })[] | undefined,
): UnblockRoundMarkerParseResult;

export declare function evaluateUnblockEligibility(input: {
  readonly unblockEnabled: boolean;
  readonly maxRounds?: number;
  readonly headSha: string;
  readonly prState?: string;
  readonly isDraft?: boolean;
  readonly isFork?: boolean;
  readonly isCrossRepository?: boolean;
  readonly headRepoFullName?: string;
  readonly baseRepoFullName?: string;
  readonly labels?: readonly (string | { readonly name?: string })[];
  readonly labelsTruncated?: boolean;
  readonly ciStatusFailed?: boolean;
  readonly pipelineOutcome?: string;
  readonly unresolvedThreadCount?: number;
  readonly priorUnblockRounds?: number;
  readonly attemptedHeadShas?: readonly string[];
  readonly comments?: readonly (string | { readonly body?: unknown })[];
}): UnblockEligibilityResult;

export declare function buildUnblockPrompt(
  context: UnblockPromptContext,
): string;
