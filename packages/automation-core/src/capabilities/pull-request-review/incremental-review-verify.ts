/**
 * Pure zero-trust verification for prior passing PR review runs and self-bound state artifacts.
 * Zero Node builtins, zero I/O.
 */

import { isPlainObject, type MergeRiskTier, SHA_PATTERN } from "#shared/kernel/index.ts";

import {
  CANONICAL_REVIEW_WORKFLOW_REF,
  CARRIED_FORWARD_PROVENANCE_PREFIX,
  type PriorCheckRunRecord,
  type PriorReviewStateValidationResult,
  type PriorRunVerificationResult,
  type PriorWorkflowRunRecord,
  REVIEW_CALLER_PATH,
  REVIEW_STATE_SCHEMA_VERSION,
  type ReviewStatePartition,
  type ReviewStatePayload,
  type ValidatePriorReviewStateParams,
  type VerifyPriorRunParams,
} from "./incremental-review-types.ts";

/** Rejection reason when only the review policy changed since the prior review. */
export const POLICY_DIGEST_MISMATCH = "review state policy_digest mismatch";

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/iu;
export const RISK_TIER_RANK: Readonly<Record<MergeRiskTier, number>> = Object.freeze({
  low: 0,
  medium: 1,
  high: 2,
  critical: 3,
});

const SELF_REPO_FULL_NAME = "melodic-software/ci-workflows";
const CANONICAL_REVIEW_WORKFLOW_REFS = new Set([
  CANONICAL_REVIEW_WORKFLOW_REF,
  "melodic-software/ci-workflows/.github/workflows/review-pull-request.yml@refs/heads/main",
]);
const SELF_REVIEW_WORKFLOW_PATHS = new Set([
  ...CANONICAL_REVIEW_WORKFLOW_REFS,
  ".github/workflows/review-pull-request.yml@main",
  ".github/workflows/review-pull-request.yml@refs/heads/main",
]);

/** Build the canonical workflow-run-scoped review state artifact name. */
export function buildReviewStateArtifactName(
  prNumber: number,
  runId: number,
  runAttempt: number,
): string {
  return `automation-review-state-${prNumber}-${runId}-${runAttempt}`;
}

/** Build explicit carried-forward provenance bound to the 12-hex origin SHA. */
export function formatCarriedForwardProvenance(originSha: string): string {
  return `${CARRIED_FORWARD_PROVENANCE_PREFIX}${originSha.slice(0, 12).toLowerCase()}`;
}

function isValidMergeRiskTier(value: unknown): value is MergeRiskTier {
  return typeof value === "string" && Object.hasOwn(RISK_TIER_RANK, value);
}

function referencesCanonicalReviewWorkflow(
  run: PriorWorkflowRunRecord,
  repository: string,
): boolean {
  const refs = Array.isArray(run.referenced_workflows) ? run.referenced_workflows : [];
  const isSelfRepo = repository.toLowerCase() === SELF_REPO_FULL_NAME;
  return refs.some((wf) => {
    const wfPath = String(wf?.path ?? "").trim();
    if (CANONICAL_REVIEW_WORKFLOW_REFS.has(wfPath)) return true;
    return isSelfRepo && SELF_REVIEW_WORKFLOW_PATHS.has(wfPath);
  });
}

function hasPassingActionsCheckRun(
  checkRuns: readonly PriorCheckRunRecord[],
  runId: number,
  headSha: string,
): boolean {
  const runToken = `/actions/runs/${runId}`;
  return checkRuns.some((cr) => {
    if (cr?.app?.slug !== "github-actions" || cr.conclusion !== "success") {
      return false;
    }
    if (cr.head_sha && cr.head_sha.toLowerCase() !== headSha.toLowerCase()) {
      return false;
    }
    const url = `${String(cr.details_url ?? "")} ${String(cr.html_url ?? "")}`;
    return url.includes(runToken);
  });
}

function runMatchesPullRequest(run: PriorWorkflowRunRecord, prNumber: number): boolean {
  if (!Array.isArray(run.pull_requests) || run.pull_requests.length === 0) {
    return true;
  }
  return run.pull_requests.some((pr) => Number(pr?.number) === prNumber);
}

function isReviewWorkflowRun(run: PriorWorkflowRunRecord, baseRef: string): boolean {
  if (run.path !== REVIEW_CALLER_PATH) return false;
  return run.event === "workflow_dispatch"
    ? baseRef !== "" && run.head_branch === baseRef
    : run.event === "pull_request" || run.event === "pull_request_target";
}

function checkPriorRunIdentity(
  run: PriorWorkflowRunRecord,
  repository: string,
  prNumber: number,
  baseRef: string,
): string {
  if (!run || !Number.isInteger(run.id) || run.id <= 0) {
    return "prior workflow run missing valid id";
  }
  if (!Number.isInteger(run.run_attempt) || run.run_attempt < 1) {
    return "prior workflow run missing valid run_attempt";
  }
  if (run.status !== "completed" || run.conclusion !== "success") {
    return "prior workflow run did not conclude with success";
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
  if (!isReviewWorkflowRun(run, baseRef)) {
    return "prior workflow run is not a run of the review workflow";
  }
  if (!referencesCanonicalReviewWorkflow(run, repository)) {
    return "prior workflow run does not pin canonical review-pull-request.yml@main";
  }
  return "";
}

/** Whether a listed run can be a prior review of this pull request, before any per-run API call. */
export function isPriorReviewRunCandidate(
  run: PriorWorkflowRunRecord,
  repository: string,
  prNumber: number,
  baseRef: string,
): boolean {
  return checkPriorRunIdentity(run, repository, prNumber, baseRef) === "";
}

/** Verify that a candidate prior workflow run and its review-state artifact are authentic. */
export function verifyPriorReviewRun(params: VerifyPriorRunParams): PriorRunVerificationResult {
  const { repository, prNumber, baseRef, run, checkRuns, artifacts } = params;
  const fail = (reason: string): PriorRunVerificationResult =>
    Object.freeze({ valid: false, reason, artifactName: "", artifactId: null });

  const idError = checkPriorRunIdentity(run, repository, prNumber, baseRef);
  if (idError !== "") return fail(idError);

  const headSha = String(run.head_sha ?? "").trim();
  if (!hasPassingActionsCheckRun(checkRuns, run.id, headSha)) {
    return fail("no passing github-actions check-run verified for prior run");
  }
  const expectedName = buildReviewStateArtifactName(prNumber, run.id, run.run_attempt);
  const artifact = artifacts.find((entry) => entry?.name === expectedName && !entry?.expired);
  if (!artifact || typeof artifact.id !== "number" || artifact.id <= 0) {
    return fail(`missing non-expired artifact ${expectedName}`);
  }
  return Object.freeze({
    valid: true,
    reason: "verified",
    artifactName: expectedName,
    artifactId: artifact.id,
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

function isValidStageSnapshot(raw: unknown): boolean {
  if (!isPlainObject(raw)) return false;
  return (
    typeof raw.verdict === "string" &&
    typeof raw.provenance === "string" &&
    typeof raw.findings_count === "number" &&
    Number.isInteger(raw.findings_count) &&
    raw.findings_count >= 0 &&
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
  if (params.expectedHeadSha !== "" && rec.head_sha !== params.expectedHeadSha) {
    return "review state head_sha is not the commit of its run";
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

/** Validate self-bound fields and policy/merge-base digests of a downloaded review state artifact. */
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
