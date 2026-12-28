import { REVIEW_CALLER_PATH } from "#shared/code-hosting/index.ts";
import { isPlainObject, type MergeRiskTier, SHA_PATTERN } from "#shared/kernel/index.ts";

import {
  BASE_BRANCH_REVIEW_EVENTS,
  buildCanonicalReviewWorkflowRef,
  CARRIED_FORWARD_PROVENANCE_PREFIX,
  type PriorArtifactRecord,
  type PriorReviewRunWorkflowOptions,
  type PriorReviewStateValidationResult,
  type PriorRunVerificationResult,
  type PriorWorkflowRunRecord,
  REVIEW_STATE_SCHEMA_VERSION,
  REVIEW_WORKFLOW_BRANCH,
  REVIEW_WORKFLOW_PATH,
  type ReviewArtifactKind,
  type ReviewRunOrigin,
  type ReviewStatePartition,
  type ReviewStatePayload,
  type ValidatePriorReviewStateParams,
  type VerifyPriorRunParams,
} from "./incremental-review-types.ts";
import { hasPassingActionsCheckRun } from "./review-run-attribution.ts";

export const POLICY_DIGEST_MISMATCH = "review state policy_digest mismatch";

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/iu;
const BASE_BRANCH_EVENT_NAMES: ReadonlySet<string> = new Set(
  Object.values(BASE_BRANCH_REVIEW_EVENTS),
);
const DISPLAY_TITLE_SHA_PATTERN = /\b([0-9a-f]{40})\b/iu;
const REPOSITORY_SLUG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9._-]{1,100}$/u;
export const RISK_TIER_RANK: Readonly<Record<MergeRiskTier, number>> = Object.freeze({
  low: 0,
  medium: 1,
  high: 2,
  critical: 3,
});

const SELF_LOCAL_REVIEW_WORKFLOW_PATHS = new Set([
  `${REVIEW_WORKFLOW_PATH}@${REVIEW_WORKFLOW_BRANCH}`,
  `${REVIEW_WORKFLOW_PATH}@refs/heads/${REVIEW_WORKFLOW_BRANCH}`,
]);

export function buildReviewStateArtifactName(
  prNumber: number,
  runId: number,
  runAttempt: number,
): string {
  return `automation-review-state-${prNumber}-${runId}-${runAttempt}`;
}

export function buildReviewNonPassStateArtifactName(
  prNumber: number,
  runId: number,
  runAttempt: number,
): string {
  return `automation-review-nonpass-state-${prNumber}-${runId}-${runAttempt}`;
}

export function formatCarriedForwardProvenance(originSha: string): string {
  return `${CARRIED_FORWARD_PROVENANCE_PREFIX}${originSha.slice(0, 12).toLowerCase()}`;
}

export function isBaseBranchReviewEvent(event: string | undefined): boolean {
  return BASE_BRANCH_EVENT_NAMES.has(String(event ?? ""));
}

export function classifyReviewRunOrigin(
  run: PriorWorkflowRunRecord,
  baseRef: string,
): ReviewRunOrigin {
  if (run.path !== REVIEW_CALLER_PATH) return "invalid";
  if (run.event === "pull_request" || run.event === "pull_request_target") {
    return "pr-head";
  }
  if (isBaseBranchReviewEvent(run.event) && baseRef !== "" && run.head_branch === baseRef) {
    return "base-branch-trusted";
  }
  return "invalid";
}

export function extractShaFromDisplayTitle(displayTitle: string | null | undefined): string {
  const match = DISPLAY_TITLE_SHA_PATTERN.exec(String(displayTitle ?? ""));
  return match?.[1] ? match[1].toLowerCase() : "";
}

export function filterWorkflowRunCandidates<T extends PriorWorkflowRunRecord>(
  runs: readonly T[],
  prCommitShas: ReadonlySet<string>,
  maxCandidates: number,
): readonly T[] {
  if (maxCandidates <= 0) return Object.freeze([]);
  return Object.freeze(
    runs
      .filter((run) => prCommitShas.has(extractShaFromDisplayTitle(run.display_title)))
      .sort((a, b) => Number(b.id) - Number(a.id))
      .slice(0, maxCandidates),
  );
}

function isValidMergeRiskTier(value: unknown): value is MergeRiskTier {
  return typeof value === "string" && Object.hasOwn(RISK_TIER_RANK, value);
}

function referencesCanonicalReviewWorkflow(
  run: PriorWorkflowRunRecord,
  repository: string,
  workflowsRepository: string | undefined,
): boolean {
  const wfRepo = String(workflowsRepository ?? "").trim();
  if (!REPOSITORY_SLUG_PATTERN.test(wfRepo)) return false;
  const canonicalRefs = new Set([
    buildCanonicalReviewWorkflowRef(wfRepo, REVIEW_WORKFLOW_BRANCH),
    buildCanonicalReviewWorkflowRef(wfRepo, `refs/heads/${REVIEW_WORKFLOW_BRANCH}`),
  ]);
  const refs = Array.isArray(run.referenced_workflows) ? run.referenced_workflows : [];
  const isSelfRepo = repository.toLowerCase() === wfRepo.toLowerCase();
  return refs.some((wf) => {
    const wfPath = String(wf?.path ?? "").trim();
    if (canonicalRefs.has(wfPath)) return true;
    return isSelfRepo && SELF_LOCAL_REVIEW_WORKFLOW_PATHS.has(wfPath);
  });
}

function readReviewedHeadSha(run: PriorWorkflowRunRecord, origin: ReviewRunOrigin): string {
  return origin === "base-branch-trusted"
    ? extractShaFromDisplayTitle(run.display_title)
    : String(run.head_sha ?? "").trim();
}

function runMatchesPullRequest(run: PriorWorkflowRunRecord, prNumber: number): boolean {
  if (!Array.isArray(run.pull_requests) || run.pull_requests.length === 0) {
    return true;
  }
  return run.pull_requests.some((pr) => Number(pr?.number) === prNumber);
}

function checkPriorRunIdentity(
  run: PriorWorkflowRunRecord,
  repository: string,
  prNumber: number,
  baseRef: string,
  workflowsRepository: string | undefined,
): string {
  if (!run || !Number.isInteger(run.id) || run.id <= 0) {
    return "prior workflow run missing valid id";
  }
  if (!Number.isInteger(run.run_attempt) || run.run_attempt < 1) {
    return "prior workflow run missing valid run_attempt";
  }
  if (
    run.status !== "completed" ||
    (run.conclusion !== "success" && run.conclusion !== "failure")
  ) {
    return "prior workflow run did not complete with success or failure";
  }
  if (!SHA_PATTERN.test(String(run.head_sha ?? "").trim())) {
    return "prior workflow run missing valid head_sha";
  }
  if (run.repository?.full_name !== repository || run.head_repository?.full_name !== repository) {
    return "prior workflow run repository mismatch";
  }
  if (!runMatchesPullRequest(run, prNumber)) {
    return "prior workflow run does not belong to pull request";
  }
  if (classifyReviewRunOrigin(run, baseRef) === "invalid") {
    return "prior workflow run is not a run of the review workflow";
  }
  if (!referencesCanonicalReviewWorkflow(run, repository, workflowsRepository)) {
    return "prior workflow run does not pin canonical review-pull-request.yml@main";
  }
  return "";
}

export function isPriorReviewRunCandidate(
  run: PriorWorkflowRunRecord,
  repository: string,
  prNumber: number,
  baseRef: string,
  options?: PriorReviewRunWorkflowOptions,
): boolean {
  return (
    checkPriorRunIdentity(run, repository, prNumber, baseRef, options?.workflowsRepository) === ""
  );
}

function resolveReviewArtifact(params: {
  readonly run: PriorWorkflowRunRecord;
  readonly prNumber: number;
  readonly artifacts: readonly PriorArtifactRecord[];
}): {
  readonly kind: ReviewArtifactKind;
  readonly name: string;
  readonly artifact: PriorArtifactRecord | undefined;
} {
  const { run, prNumber, artifacts } = params;
  const find = (name: string) => artifacts.find((entry) => entry?.name === name && !entry?.expired);
  const passName = buildReviewStateArtifactName(prNumber, run.id, run.run_attempt);
  const nonPassName = buildReviewNonPassStateArtifactName(prNumber, run.id, run.run_attempt);
  const nonPass = {
    kind: "non-pass-state",
    name: nonPassName,
    artifact: find(nonPassName),
  } as const;
  if (run.conclusion !== "success") return nonPass;
  const pass = { kind: "pass-state", name: passName, artifact: find(passName) } as const;
  return pass.artifact || !nonPass.artifact ? pass : nonPass;
}

/** Whether only the Resolve PR Context check run, and not any check run, proves the run. */
export function needsResolveContextCheck(params: {
  readonly run: PriorWorkflowRunRecord;
  readonly prNumber: number;
  readonly baseRef: string;
  readonly artifacts: readonly PriorArtifactRecord[];
}): boolean {
  return (
    classifyReviewRunOrigin(params.run, params.baseRef) === "base-branch-trusted" ||
    resolveReviewArtifact(params).kind === "non-pass-state"
  );
}

export function verifyPriorReviewRun(params: VerifyPriorRunParams): PriorRunVerificationResult {
  const { repository, prNumber, baseRef, workflowsRepository, run } = params;
  const fail = (reason: string): PriorRunVerificationResult =>
    Object.freeze({
      valid: false,
      reason,
      artifactName: "",
      artifactId: null,
      artifactKind: null,
      reviewedHeadSha: "",
    });

  const idError = checkPriorRunIdentity(run, repository, prNumber, baseRef, workflowsRepository);
  if (idError !== "") return fail(idError);

  const origin = classifyReviewRunOrigin(run, baseRef);
  const { kind: artifactKind, name: expectedName, artifact } = resolveReviewArtifact(params);
  const requireResolveContextName = needsResolveContextCheck(params);

  const reviewedHeadSha = readReviewedHeadSha(run, origin);
  if (!SHA_PATTERN.test(reviewedHeadSha)) {
    return fail("prior base-branch run title does not name the reviewed commit");
  }
  if (!hasPassingActionsCheckRun(params, requireResolveContextName)) {
    return fail(
      requireResolveContextName
        ? "no passing github-actions Resolve PR Context / Resolve check-run verified for prior run attempt"
        : "no passing github-actions check-run verified for prior run attempt",
    );
  }
  if (!artifact || typeof artifact.id !== "number" || artifact.id <= 0) {
    return fail(`missing non-expired artifact ${expectedName}`);
  }
  return Object.freeze({
    valid: true,
    reason: "verified",
    artifactName: expectedName,
    artifactId: artifact.id,
    artifactKind,
    reviewedHeadSha,
  });
}

function isValidPartitionEntry(entry: unknown): entry is ReviewStatePartition {
  if (!isPlainObject(entry)) return false;
  return (
    typeof entry.partition_id === "string" &&
    entry.partition_id.trim() !== "" &&
    typeof entry.content_hash === "string" &&
    SHA256_HEX_PATTERN.test(entry.content_hash) &&
    Array.isArray(entry.files) &&
    entry.files.every((f) => typeof f === "string" && f.length > 0) &&
    typeof entry.verdict === "string" &&
    typeof entry.provenance === "string" &&
    Array.isArray(entry.findings)
  );
}

function isValidFindingsCount(value: unknown): boolean {
  return value === null || (typeof value === "number" && Number.isInteger(value) && value >= 0);
}

function isValidStageSnapshot(raw: unknown): boolean {
  if (!isPlainObject(raw)) return false;
  return (
    typeof raw.verdict === "string" &&
    typeof raw.provenance === "string" &&
    isValidFindingsCount(raw.findings_count) &&
    Array.isArray(raw.partitions) &&
    raw.partitions.every(isValidPartitionEntry)
  );
}

function validateStateIdentityBindings(
  rec: Record<string, unknown>,
  params: ValidatePriorReviewStateParams,
): string {
  if (rec.schema_version !== REVIEW_STATE_SCHEMA_VERSION) {
    return "unsupported review state schema_version";
  }
  if (rec.repository !== params.repository) {
    return "review state repository mismatch";
  }
  if (rec.pr_number !== params.prNumber) {
    return "review state pr_number mismatch";
  }
  if (rec.run_id !== params.expectedRunId || rec.run_attempt !== params.expectedRunAttempt) {
    return "review state run_id or run_attempt mismatch";
  }
  if (!SHA_PATTERN.test(params.expectedHeadSha) || rec.head_sha !== params.expectedHeadSha) {
    return "review state head_sha is not the commit that its run reviewed";
  }
  if (rec.base_ref !== params.baseRef) {
    return "review state base_ref mismatch";
  }
  if (rec.merge_base !== params.mergeBase) {
    return "review state merge_base changed (branch rebased or base moved)";
  }
  if (rec.policy_digest !== params.currentPolicyDigest) {
    return POLICY_DIGEST_MISMATCH;
  }
  return "";
}

function hasValidStateShas(rec: Record<string, unknown>): boolean {
  return (
    SHA_PATTERN.test(String(rec.base_sha ?? "")) &&
    SHA_PATTERN.test(String(rec.merge_base ?? "")) &&
    SHA_PATTERN.test(String(rec.head_sha ?? "")) &&
    SHA_PATTERN.test(String(rec.origin_security_reviewed_sha ?? ""))
  );
}

export function validatePriorReviewState(
  params: ValidatePriorReviewStateParams,
): PriorReviewStateValidationResult {
  const fail = (reason: string): PriorReviewStateValidationResult =>
    Object.freeze({ valid: false, reason, state: null });

  if (!isPlainObject(params.state)) {
    return fail("review state payload is not an object");
  }
  const rec = params.state;
  const bindingError = validateStateIdentityBindings(rec, params);
  if (bindingError !== "") return fail(bindingError);
  if (!hasValidStateShas(rec)) {
    return fail("review state contains malformed commit SHA");
  }
  if (typeof rec.round !== "number" || !Number.isInteger(rec.round) || rec.round < 1) {
    return fail("review state round must be a positive integer");
  }
  if (!isValidMergeRiskTier(rec.merge_risk_tier)) {
    return fail("review state merge_risk_tier is invalid");
  }
  if (!isValidStageSnapshot(rec.code_review) || !isValidStageSnapshot(rec.security_review)) {
    return fail("review state stage snapshot is invalid");
  }
  return Object.freeze({
    valid: true,
    reason: "valid",
    state: rec as unknown as ReviewStatePayload,
  });
}
