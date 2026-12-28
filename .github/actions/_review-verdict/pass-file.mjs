import {
  buildCanonicalReviewWorkflowRef,
  CODEX_FALLBACK_PROVENANCE,
  DOCS_ONLY_LOW_RISK_REASON,
  REVIEW_STATE_SCHEMA_VERSION,
  unseenRefusal,
} from "#automation-core/capabilities/pull-request-review";
import {
  CI_WORKFLOWS_REPOSITORY,
  FIRST_PARTY_WORKFLOW_REFS,
  sharedWorkflowPath,
} from "#automation-core/code-hosting";
import { sha256Hex } from "#automation-core/runtime";

import { isPlainObject, isPositiveInt } from "./merge-queue.mjs";

export const SHARED_REVIEW = buildCanonicalReviewWorkflowRef(CI_WORKFLOWS_REPOSITORY);
export const SHARED_VERIFY = `${CI_WORKFLOWS_REPOSITORY}/.github/workflows/verify-trigger.yml@${FIRST_PARTY_WORKFLOW_REFS.branch}`;

export function matchesReferencedWorkflow(run, requiredRef) {
  if (!requiredRef) return true;
  const refs = Array.isArray(run.referenced_workflows) ? run.referenced_workflows : [];
  if (/@[0-9a-f]{40}$/iu.test(requiredRef)) {
    return refs.some((workflow) => workflow?.path === requiredRef);
  }
  const repository = requiredRef.split("/", 2).join("/");
  const expected = sharedWorkflowPath(requiredRef, repository);
  if (!expected) return false;
  return refs.some(
    (workflow) => sharedWorkflowPath(workflow?.path, repository, workflow?.ref) === expected,
  );
}

export const PASS_FILE_MEMBER = "review-state.json";
const PASS = "pass";
const SKIP = "skip";
const ESCALATE = "escalate";
const SHA = /^[0-9a-f]{40}$/u;
export const CARRIED_FORWARD_RE = /^carried-forward:[0-9a-f]{12}$/u;
const RELEASE_VERDICTS = new Set([PASS, ESCALATE]);
export const asksOwner = (code, security) => code === ESCALATE || security === ESCALATE;
const STAGE_REVIEWERS = new Set(["", CODEX_FALLBACK_PROVENANCE]);
const PARTITION_REVIEWERS = new Set([
  "primary",
  "fallback",
  "subscription",
  "api-key",
  CODEX_FALLBACK_PROVENANCE,
]);

export const passFileName = (prNumber, run) =>
  `automation-review-state-${prNumber}-${run.id}-${run.run_attempt ?? 1}`;

function parsePassFile(text) {
  try {
    const state = JSON.parse(text);
    return isPlainObject(state) ? state : null;
  } catch {
    return null;
  }
}

function stageRefusal(name, stage, isDependabot) {
  if (stage?.verdict !== PASS) {
    return `the ${name} verdict is '${String(stage?.verdict ?? "missing")}'`;
  }
  if (isDependabot && stage.findings_count !== 0) return `the ${name} has findings`;
  const mayReview = (reviewers, source) =>
    reviewers.has(source) && !(isDependabot && source === CODEX_FALLBACK_PROVENANCE);
  const partitions = Array.isArray(stage.partitions) ? stage.partitions : [];
  const others = [
    ...[stage.provenance].filter((source) => !mayReview(STAGE_REVIEWERS, source)),
    ...(partitions.length > 0 ? partitions : [null])
      .map((partition) => partition?.provenance)
      .filter((source) => !mayReview(PARTITION_REVIEWERS, source)),
  ];
  return others.length > 0
    ? `the ${name} pass came from '${String(others[0] || "unknown")}' and not from a reviewer of this run`
    : "";
}

export const skippedAsDocsOnly = (stage) =>
  stage?.verdict === SKIP && !stage.provenance && stage.skip_reason === DOCS_ONLY_LOW_RISK_REASON;

const DIGEST = /^[0-9a-f]{64}$/u;
export const REVIEW_ID = /^([1-9]\d*)\.([1-9]\d*)\.[0-9a-f]{64}$/u;

export function reviewId(state) {
  const snapshot = JSON.stringify({
    ...state,
    comment_digest: undefined,
    base_sha: undefined,
    policy_digest: undefined,
  });
  return `${state.run_id}.${state.run_attempt}.${sha256Hex(snapshot)}`;
}

export function validReleasedVerdict(verdict, provenance, count, docsOnly = false) {
  if (docsOnly) return verdict === SKIP && !provenance && count === 0;
  if (CARRIED_FORWARD_RE.test(provenance)) return verdict === PASS && count === 0;
  return (
    RELEASE_VERDICTS.has(verdict) &&
    STAGE_REVIEWERS.has(provenance) &&
    Number.isSafeInteger(count) &&
    count >= 0
  );
}

function validPartition(part, docsOnly) {
  if (!Array.isArray(part?.findings)) return false;
  if (docsOnly) return part.verdict === SKIP && part.findings.length === 0;
  if (CARRIED_FORWARD_RE.test(part.provenance)) {
    return part.verdict === PASS && part.findings.length === 0;
  }
  return PARTITION_REVIEWERS.has(part.provenance) && RELEASE_VERDICTS.has(part.verdict);
}

function completeStage(stage, ids, docsOnly = false) {
  if (
    !stage ||
    !validReleasedVerdict(stage.verdict, stage.provenance, stage.findings_count, docsOnly)
  )
    return false;
  const { partitions } = stage;
  if (!Array.isArray(partitions) || partitions.length !== ids.size) return false;
  const remaining = new Set(ids);
  let count = 0;
  for (const part of partitions) {
    if (!validPartition(part, docsOnly) || !remaining.delete(part.partition_id)) return false;
    count += part.findings.length;
  }
  return count === stage.findings_count;
}

function releasableSpec(held) {
  if ([PASS, SKIP].includes(held?.specStatus)) return true;
  return (
    typeof held?.specBlocking === "boolean" &&
    !held.specBlocking &&
    ["hold", "fail"].includes(held.specStatus)
  );
}

export function canReleaseReview(state, expectedIds) {
  const { code_review: code, security_review: security } = state;
  if (!Array.isArray(code?.partitions)) return false;
  const partitionIds = expectedIds ?? code.partitions.map((part) => part?.partition_id);
  const ids = new Set(partitionIds);
  return (
    state.schema_version === REVIEW_STATE_SCHEMA_VERSION &&
    isPositiveInt(state.run_id) &&
    isPositiveInt(state.run_attempt) &&
    SHA.test(state.merge_base) &&
    releasableSpec(state.held) &&
    typeof state.coverage_complete === "boolean" &&
    state.coverage_complete &&
    !unseenRefusal(state.unseen_files) &&
    asksOwner(code.verdict, security?.verdict) &&
    ids.size > 0 &&
    ids.size === partitionIds.length &&
    [...ids].every((id) => typeof id === "string" && id.trim()) &&
    completeStage(code, ids) &&
    completeStage(security, ids, skippedAsDocsOnly(security))
  );
}

export function matchesHeldReview(state, evidence, binding) {
  return Boolean(
    state &&
      !state.released &&
      state.repository === binding.repository &&
      state.pr_number === binding.prNumber &&
      state.head_sha === binding.headSha &&
      state.base_ref === binding.baseRef &&
      (state.merge_base === binding.mergeBase ||
        (SHA.test(binding.mergeBaseTree) && state.merge_base_tree === binding.mergeBaseTree)) &&
      DIGEST.test(state.comment_digest) &&
      state.comment_digest === evidence?.commentDigest &&
      reviewId(state) === evidence.review &&
      canReleaseReview(state, binding.partitionIds),
  );
}

function releasedReviewRefusal({ released, ...state }, isDependabot) {
  const match = REVIEW_ID.exec(released);
  if (match && !isDependabot && DIGEST.test(state.comment_digest) && canReleaseReview(state)) {
    const original = { ...state, run_id: Number(match[1]), run_attempt: Number(match[2]) };
    if (reviewId(original) === released) return "";
  }
  return "the release does not match a completed held review";
}

/**
 * Why this review state does not prove both reviews of the pull request, or an empty string.
 * `isDependabot` also refuses findings, a skipped review and Codex, whose number of findings can be
 * unknown, and accepts changes that no reviewer was shown in full.
 */
export function reviewStateRefusal(state, { repository, run, prNumber, isDependabot, ...pull }) {
  for (const [field, expected] of [
    ["schema_version", REVIEW_STATE_SCHEMA_VERSION],
    ["repository", repository],
    ["pr_number", prNumber],
    ["run_id", run.id],
    ["run_attempt", run.run_attempt ?? 1],
    ["head_sha", pull.headSha],
    ["base_ref", pull.baseRef],
  ]) {
    if (state[field] !== expected) {
      return `the review file names ${field} '${String(state[field] ?? "")}' instead of '${expected}'`;
    }
  }
  if (state.held || state.released !== undefined) return releasedReviewRefusal(state, isDependabot);
  return (
    stageRefusal("code review", state.code_review, isDependabot) ||
    (!isDependabot && skippedAsDocsOnly(state.security_review)
      ? ""
      : stageRefusal("security review", state.security_review, isDependabot)) ||
    (isDependabot ? "" : unseenRefusal(state.unseen_files))
  );
}

export function passFileRefusal(text, expected) {
  const state = parsePassFile(text);
  return state ? reviewStateRefusal(state, expected) : "the review file could not be read";
}
