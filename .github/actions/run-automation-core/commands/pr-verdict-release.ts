import { readFileSync } from "node:fs";

import {
  type HeldReviewLookup,
  isDependabotCarryForwardDisallowed,
  isReviewCoverageComplete,
  type ReducedPipelineVerdicts,
  type ReviewStatePayload,
} from "#automation-core";
import { sha256Hex } from "#automation-core/runtime";
import { MAX_REVIEW_STATE_BYTES } from "#scripts/automation-pr-review-archive.mjs";

import { canReleaseReview, heldReviewRefusal, reviewId } from "../../_review-verdict/pass-file.mjs";
import { asRecord } from "./auto-merge-snapshot.ts";
import { readTrimmedString, writeTextFile } from "./payload.ts";
import { listPartitions, type loadPrVerdictArtifacts } from "./pr-verdict-artifacts.ts";
import { renderVerdictCommentIfRequested } from "./pr-verdict-comment.ts";
import type { StagedIncrementalPlan } from "./pr-verdict-incremental.ts";

const FULL_REVIEW = "all";

type Payload = Readonly<Record<string, unknown>>;

function fullReview(payload: Payload) {
  return (
    payload.stage === FULL_REVIEW &&
    !isDependabotCarryForwardDisallowed(String(payload.dependabotTier ?? ""))
  );
}

type VerdictArtifacts = ReturnType<typeof loadPrVerdictArtifacts>;

function hasReviewerOutput(artifacts: VerdictArtifacts) {
  return Boolean(
    artifacts.specArtifactData ||
      artifacts.classifierArtifactData ||
      Object.values(artifacts.codeVerdictsByPartition).some(Boolean) ||
      Object.values(artifacts.securityVerdictsByPartition).some(Boolean),
  );
}

function releaseRunRefusal(payload: Payload, artifacts: VerdictArtifacts, summary: Payload) {
  if (!fullReview(payload)) return "this run does not cover the whole review";
  if (!readTrimmedString(payload.reviewStateOutFile)) return "the result cannot be stored";
  const isCovered = isReviewCoverageComplete({
    coverageMode: summary.coverage_mode,
    unseenFiles: summary.unseen_files,
  });
  if (!isCovered) return "not every changed file could be shown to a reviewer";
  return hasReviewerOutput(artifacts) ? "a reviewer ran again in this run" : "";
}

export function prepareHeldReview(
  payload: Payload,
  plan: StagedIncrementalPlan | null,
  artifacts: VerdictArtifacts,
  summary: Payload,
): HeldReviewLookup | undefined {
  const replayFlag = asRecord(payload.semanticClassifier)?.replay;
  const replay = typeof replayFlag === "boolean" && replayFlag;
  const state = plan?.heldReview;
  if (!replay && !state) return undefined;
  if (!state) return { refusal: "the plan of this run holds no held review" };
  if (!replay) return { refusal: "this run was not planned as a release" };
  const binding = {
    ...payload,
    mergeBase: payload.mergeBase || plan.mergeBase,
    mergeBaseTree:
      payload.mergeBase && payload.mergeBase !== plan.mergeBase ? undefined : plan.mergeBaseTree,
    partitionIds: listPartitions(summary).map((part) => part.partitionId),
  };
  const refusal =
    releaseRunRefusal(payload, artifacts, summary) ||
    heldReviewRefusal(state, asRecord(payload.ownerRelease)?.held, binding);
  return refusal ? { refusal } : { state };
}

function fitsReleaseArtifact(state: ReviewStatePayload, released: string) {
  const file = { ...state, released, comment_digest: sha256Hex(""), release_offered: true };
  return Buffer.byteLength(JSON.stringify(file)) <= MAX_REVIEW_STATE_BYTES;
}

function withWait(
  state: ReviewStatePayload | undefined,
  waiting: ReducedPipelineVerdicts["waiting"],
  verdicts: NonNullable<ReviewStatePayload["held"]>,
) {
  return state && waiting ? { ...state, waiting: { ...waiting, ...verdicts } } : state;
}

export function publishReviewState(
  payload: Payload,
  reduced: ReducedPipelineVerdicts,
  state: ReviewStatePayload | undefined,
  prior: ReviewStatePayload | null | undefined,
  plan: StagedIncrementalPlan | null,
): { releaseOffered: boolean } {
  const outFile = readTrimmedString(payload.reviewStateOutFile);
  const { pipelineOutcome, specStatus, specProvenance, specBlocking } = reduced;
  const { semanticClassifierOutcome, judgeProvenance } = reduced;
  const proof: Record<string, string> = {};
  const verdicts = {
    specStatus,
    specProvenance,
    specBlocking,
    semanticClassifierOutcome,
    judgeProvenance,
  };
  state = withWait(state, reduced.waiting, verdicts);
  if (state && prior && pipelineOutcome === "pass" && reduced.ownerReleased) {
    proof.released = reviewId(prior);
    if (prior.security_review.skip_reason)
      proof.security_skip_reason = prior.security_review.skip_reason;
    const { run_id, run_attempt } = state;
    state = { ...prior, run_id, run_attempt, released: proof.released };
  } else if (
    state &&
    pipelineOutcome === "hold" &&
    plan?.releasable === true &&
    !reduced.releaseBlocked &&
    fullReview(payload)
  ) {
    const candidate = { ...state, held: verdicts };
    const review = reviewId(candidate);
    if (canReleaseReview(candidate) && fitsReleaseArtifact(candidate, review)) {
      state = candidate;
      proof.review = review;
    }
  }
  const releaseOffered = renderVerdictCommentIfRequested(
    payload,
    reduced,
    String(payload.headSha ?? ""),
    proof,
  );
  if (state && outFile) {
    const comment = proof.review && readTrimmedString(payload.commentOutFile);
    const file: ReviewStatePayload = {
      ...state,
      ...(comment && { comment_digest: sha256Hex(readFileSync(comment, "utf8")) }),
      ...(releaseOffered && { release_offered: true }),
    };
    writeTextFile(outFile, JSON.stringify(file));
  }
  return { releaseOffered };
}
