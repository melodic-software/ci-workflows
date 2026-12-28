import type { ReducedPipelineVerdicts, ReviewStatePayload } from "#automation-core";
import { sha256Hex } from "#automation-core/runtime";

import { canReleaseReview, matchesHeldReview, reviewId } from "../../_review-verdict/pass-file.mjs";
import { asRecord } from "./auto-merge-snapshot.ts";
import { readTrimmedString, writeTextFile } from "./payload.ts";
import type { loadPrVerdictArtifacts } from "./pr-verdict-artifacts.ts";
import { renderVerdictCommentIfRequested } from "./pr-verdict-comment.ts";
import type { StagedIncrementalPlan } from "./pr-verdict-incremental.ts";

const FULL_REVIEW = "all";
const CUT_MARKER = "(cut)";

type Payload = Readonly<Record<string, unknown>>;

export function prepareHeldReview(
  payload: Payload,
  plan: StagedIncrementalPlan | null,
  artifacts: ReturnType<typeof loadPrVerdictArtifacts>,
) {
  const evidence = asRecord(payload.ownerRelease)?.held;
  const digest = asRecord(payload.semanticClassifier)?.replayPolicyDigest;
  if (digest === undefined && plan?.heldReview === undefined) return undefined;
  const state = plan?.heldReview;
  if (
    !state ||
    !digest ||
    digest !== plan.policyDigest ||
    !readTrimmedString(payload.reviewStateOutFile) ||
    artifacts.specArtifactData ||
    artifacts.classifierArtifactData ||
    Object.values(artifacts.codeVerdictsByPartition).some(Boolean) ||
    Object.values(artifacts.securityVerdictsByPartition).some(Boolean) ||
    payload.stage !== FULL_REVIEW ||
    (payload.dependabotTier && payload.dependabotTier !== "not-dependabot")
  ) {
    return null;
  }
  const binding = {
    ...payload,
    baseSha: payload.baseSha || plan.baseSha,
    mergeBase: payload.mergeBase || plan.mergeBase,
    policyDigest: payload.policyDigest || plan.policyDigest,
  };
  return matchesHeldReview(state, evidence, binding) ? state : null;
}

export function publishReviewState(
  payload: Payload,
  reduced: ReducedPipelineVerdicts,
  headSha: string,
  state: ReviewStatePayload | undefined,
  prior: ReviewStatePayload | null | undefined,
) {
  const outFile = readTrimmedString(payload.reviewStateOutFile);
  const { pipelineOutcome, specStatus, specProvenance } = reduced;
  const { semanticClassifierOutcome, judgeProvenance } = reduced;
  const proof: Record<string, string> = {};
  if (state && prior && pipelineOutcome === "pass" && reduced.ownerReleased) {
    proof.released = reviewId(prior);
    const { run_id, run_attempt } = state;
    state = { ...prior, run_id, run_attempt, released: proof.released };
  } else if (
    state &&
    pipelineOutcome === "hold" &&
    !reduced.releaseBlocked &&
    payload.stage === FULL_REVIEW
  ) {
    const candidate = {
      ...state,
      held: { specStatus, specProvenance, semanticClassifierOutcome, judgeProvenance },
    };
    if (canReleaseReview(candidate)) {
      state = candidate;
      proof.review = reviewId(candidate);
    }
  }
  const body = renderVerdictCommentIfRequested(payload, reduced, headSha, proof);
  if (state && outFile) {
    if (proof.review && body && !body.includes(CUT_MARKER)) {
      state = { ...state, comment_digest: sha256Hex(body) };
    }
    writeTextFile(outFile, JSON.stringify(state, null, 2));
  }
}
