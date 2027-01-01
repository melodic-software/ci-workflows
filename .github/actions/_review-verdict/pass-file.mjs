// @ts-check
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

/** @import { Attempt, ExpectedReview, ReviewFile, Stage, HeldBinding, HeldEvidence } from "./types.ts" */
/** @import { PriorWorkflowRunRecord, ReviewStatePartition } from "#automation-core/capabilities/pull-request-review" */
/** @import { ReviewRun } from "../automerge-dependabot/types.ts" */

export const SHARED_REVIEW = buildCanonicalReviewWorkflowRef(CI_WORKFLOWS_REPOSITORY);
export const SHARED_VERIFY = `${CI_WORKFLOWS_REPOSITORY}/.github/workflows/verify-trigger.yml@${FIRST_PARTY_WORKFLOW_REFS.branch}`;

/** @param {Pick<ReviewRun, "referenced_workflows">} run @param {string} requiredRef */
export function matchesReferencedWorkflow(run, requiredRef) {
  if (!requiredRef) return true;
  /** @type {PriorWorkflowRunRecord["referenced_workflows"]} */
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
const CARRIED_FORWARD_RE = /^carried-forward:[0-9a-f]{12}$/u;
/** @type {ReadonlySet<Stage["verdict"]>} */
const RELEASE_VERDICTS = new Set([PASS, ESCALATE]);
/** @param {Stage["verdict"]} code @param {Stage["verdict"]} security */
export const asksOwner = (code, security) => code === ESCALATE || security === ESCALATE;
/** @param {ReviewFile} state */
const isHeldForOwner = ({ code_review: code, security_review: security, held }) =>
  asksOwner(code?.verdict, security?.verdict) || held?.semanticClassifierOutcome?.status === "hold";
/** @type {ReadonlySet<Stage["provenance"]>} */
const STAGE_REVIEWERS = new Set(["", CODEX_FALLBACK_PROVENANCE]);
const PARTITION_REVIEWERS = new Set([
  "primary",
  "fallback",
  "subscription",
  "api-key",
  CODEX_FALLBACK_PROVENANCE,
]);

/** @param {number} prNumber @param {Attempt} run */
export const passFileName = (prNumber, run) =>
  `automation-review-state-${prNumber}-${run.id}-${run.run_attempt ?? 1}`;

/** @param {string} text */
function parsePassFile(text) {
  try {
    /** @type {ReviewFile | null} */
    const state = JSON.parse(text);
    return isPlainObject(state) ? state : null;
  } catch {
    return null;
  }
}

/**
 * @param {string} name
 * @param {Stage | undefined} stage
 * @param {boolean | undefined} isDependabot
 */
function stageRefusal(name, stage, isDependabot) {
  if (stage?.verdict !== PASS) {
    return `the ${name} verdict is '${String(stage?.verdict ?? "missing")}'`;
  }
  if (isDependabot && stage.findings_count !== 0) return `the ${name} has findings`;
  /** @param {ReadonlySet<string | undefined>} reviewers @param {string | undefined} source */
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

/** @param {Stage | undefined} stage */
const skippedAsDocsOnly = (stage) =>
  stage?.verdict === SKIP && !stage.provenance && stage.skip_reason === DOCS_ONLY_LOW_RISK_REASON;

const DIGEST = /^[0-9a-f]{64}$/u;
const REVIEW_ID = /^([1-9]\d*)\.([1-9]\d*)\.[0-9a-f]{64}$/u;

/** @param {ReviewFile} state */
export function reviewId(state) {
  const snapshot = JSON.stringify({
    ...state,
    comment_digest: undefined,
    base_sha: undefined,
    policy_digest: undefined,
  });
  return `${state.run_id}.${state.run_attempt}.${sha256Hex(snapshot)}`;
}

/**
 * @param {Stage["verdict"]} verdict
 * @param {Stage["provenance"]} provenance
 * @param {Stage["findings_count"]} count
 * @param {boolean} [docsOnly]
 */
function validReleasedVerdict(verdict, provenance, count, docsOnly = false) {
  if (docsOnly) return verdict === SKIP && !provenance && count === 0;
  if (CARRIED_FORWARD_RE.test(String(provenance))) return verdict === PASS && count === 0;
  return (
    RELEASE_VERDICTS.has(verdict) &&
    STAGE_REVIEWERS.has(provenance) &&
    Number.isSafeInteger(count) &&
    typeof count === "number" &&
    count >= 0
  );
}

/** @param {ReviewStatePartition} part @param {boolean} docsOnly */
function validPartition(part, docsOnly) {
  if (!Array.isArray(part?.findings)) return false;
  if (docsOnly) return part.verdict === SKIP && part.findings.length === 0;
  if (CARRIED_FORWARD_RE.test(part.provenance)) {
    return part.verdict === PASS && part.findings.length === 0;
  }
  return PARTITION_REVIEWERS.has(part.provenance) && RELEASE_VERDICTS.has(part.verdict);
}

/** @param {Stage | undefined} stage @param {ReadonlySet<string>} ids @param {boolean} [docsOnly] */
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

/** @param {ReviewFile["held"]} held */
function releasableSpec(held) {
  if ([PASS, SKIP].includes(held?.specStatus ?? "")) return true;
  return (
    typeof held?.specBlocking === "boolean" &&
    !held.specBlocking &&
    ["hold", "fail"].includes(held.specStatus)
  );
}

/** @param {ReviewFile} state @param {readonly string[]} [expectedIds] */
export function canReleaseReview(state, expectedIds) {
  const { code_review: code, security_review: security } = state;
  if (!Array.isArray(code?.partitions)) return false;
  const partitionIds = expectedIds ?? code.partitions.map((part) => part?.partition_id);
  const ids = new Set(partitionIds);
  return (
    state.schema_version === REVIEW_STATE_SCHEMA_VERSION &&
    isPositiveInt(state.run_id) &&
    isPositiveInt(state.run_attempt) &&
    SHA.test(String(state.merge_base)) &&
    releasableSpec(state.held) &&
    typeof state.coverage_complete === "boolean" &&
    state.coverage_complete &&
    !unseenRefusal(state.unseen_files) &&
    isHeldForOwner(state) &&
    ids.size > 0 &&
    ids.size === partitionIds.length &&
    [...ids].every((id) => typeof id === "string" && id.trim()) &&
    completeStage(code, ids) &&
    completeStage(security, ids, skippedAsDocsOnly(security))
  );
}

/** @param {ReviewFile} state @param {HeldBinding} binding */
const sameMergeBase = (state, binding) =>
  state.merge_base === binding.mergeBase ||
  (SHA.test(String(binding.mergeBaseTree)) && state.merge_base_tree === binding.mergeBaseTree);

/**
 * Why a release may not reuse this held review, or an empty string.
 * @param {ReviewFile} state @param {unknown} rawEvidence @param {HeldBinding} binding
 */
export function heldReviewRefusal(state, rawEvidence, binding) {
  const evidence = /** @type {HeldEvidence | null | undefined} */ (rawEvidence);
  /** @type {[boolean, string][]} */
  const conditions = [
    [!state.released, "it was already released"],
    [
      state.repository === binding.repository && state.pr_number === binding.prNumber,
      "it belongs to another pull request",
    ],
    [state.head_sha === binding.headSha, "the head commit changed"],
    [state.base_ref === binding.baseRef, "the base branch changed"],
    [sameMergeBase(state, binding), "the merge base changed"],
    [
      DIGEST.test(String(state.comment_digest)) && state.comment_digest === evidence?.commentDigest,
      "the review comment differs from the one that was published with it",
    ],
    [
      state.run_id === evidence?.runId,
      "the newest hold of this commit comes from another review run",
    ],
    [
      canReleaseReview(state, binding.partitionIds),
      "its verdicts or partitions do not allow a release",
    ],
  ];
  return conditions.find(([holds]) => !holds)?.[1] ?? "";
}

/** @param {ReviewFile} state @param {boolean | undefined} isDependabot */
function releasedReviewRefusal({ released, ...state }, isDependabot) {
  const match = REVIEW_ID.exec(String(released));
  if (
    match &&
    !isDependabot &&
    DIGEST.test(String(state.comment_digest)) &&
    canReleaseReview(state)
  ) {
    const original = { ...state, run_id: Number(match[1]), run_attempt: Number(match[2]) };
    if (reviewId(original) === released) return "";
  }
  return "the release does not match a completed held review";
}

/**
 * Why this review state does not prove both reviews of the pull request, or an empty string.
 * `isDependabot` also refuses findings, a skipped review and Codex, whose number of findings can be
 * unknown, and accepts changes that no reviewer was shown in full.
 * @param {ReviewFile} state
 * @param {ExpectedReview} expected
 */
export function reviewStateRefusal(state, { repository, run, prNumber, isDependabot, ...pull }) {
  /** @type {[keyof ReviewFile, string | number][]} */
  const fields = [
    ["schema_version", REVIEW_STATE_SCHEMA_VERSION],
    ["repository", repository],
    ["pr_number", prNumber],
    ["run_id", run.id],
    ["run_attempt", run.run_attempt ?? 1],
    ["head_sha", pull.headSha],
    ["base_ref", pull.baseRef],
  ];
  for (const [field, expected] of fields) {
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

/** @param {string} text @param {ExpectedReview} expected */
export function passFileRefusal(text, expected) {
  const state = parsePassFile(text);
  return state ? reviewStateRefusal(state, expected) : "the review file could not be read";
}
