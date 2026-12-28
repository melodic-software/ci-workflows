import { CODEX_FALLBACK_PROVENANCE } from "#automation-core/capabilities/pull-request-review";
import { sha256Hex } from "#automation-core/runtime";

import { isPlainObject } from "./merge-queue.mjs";

export const SHARED_REVIEW =
  "melodic-software/ci-workflows/.github/workflows/review-pull-request.yml@main";
export const PASS_FILE_MEMBER = "review-state.json";
const DOCS_ONLY_SKIP_REASON = "docs-only-low-risk";
const PASS_ONLY = new Set(["pass"]);
export const RELEASE_VERDICTS = new Set([...PASS_ONLY, "escalate"]);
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

function stageRefusal(name, stage, isDependabot, allowed = PASS_ONLY) {
  if (!allowed.has(stage?.verdict)) {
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
  stage?.verdict === "skip" && !stage.provenance && stage.skip_reason === DOCS_ONLY_SKIP_REASON;

const isSkippedOnPurpose = (file) => typeof file?.skipped === "boolean" && file.skipped;

function unseenRefusal({ unseen_files: unseen }) {
  if (!Array.isArray(unseen)) {
    return "the review file does not say which files no reviewer was shown in full";
  }
  const files = unseen.filter((file) => !isSkippedOnPurpose(file));
  if (files.length === 0) return "";
  const more = files.length > 1 ? ` and ${files.length - 1} more` : "";
  return `no reviewer was shown all of '${files[0]?.filename}' (${files[0]?.reason})${more}`;
}

const DIGEST = /^[0-9a-f]{64}$/u;
export const REVIEW_ID = /^([1-9]\d*)\.([1-9]\d*)\.[0-9a-f]{64}$/u;

export function reviewId(state) {
  const snapshot = JSON.stringify({ ...state, comment_digest: undefined });
  return `${state.run_id}.${state.run_attempt}.${sha256Hex(snapshot)}`;
}

function completeStage(stage) {
  if (stageRefusal("review", stage, false, RELEASE_VERDICTS) || stage.provenance) return false;
  const { partitions, findings_count: count } = stage;
  return (
    partitions.every(
      (part) => RELEASE_VERDICTS.has(part.verdict) && Array.isArray(part.findings),
    ) && partitions.reduce((total, part) => total + part.findings.length, 0) === count
  );
}

export function canReleaseReview(state) {
  const { code_review: code, security_review: security } = state;
  return (
    DIGEST.test(state.policy_digest) &&
    ["pass", "skip"].includes(state.held?.specStatus) &&
    typeof state.coverage_complete === "boolean" &&
    state.coverage_complete &&
    Array.isArray(state.unseen_files) &&
    state.unseen_files.length === 0 &&
    completeStage(code) &&
    completeStage(security)
  );
}

export function matchesHeldReview(state, evidence, binding) {
  return Boolean(
    state &&
      !state.released &&
      binding &&
      state.repository === binding.repository &&
      state.pr_number === binding.prNumber &&
      state.head_sha === binding.headSha &&
      state.base_ref === binding.baseRef &&
      state.base_sha === binding.baseSha &&
      state.merge_base === binding.mergeBase &&
      state.policy_digest === binding.policyDigest &&
      state.comment_digest &&
      state.comment_digest === evidence?.commentDigest &&
      reviewId(state) === evidence.review &&
      REVIEW_ID.test(evidence.review) &&
      canReleaseReview(state),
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
    ["schema_version", 2],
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
    (isDependabot ? "" : unseenRefusal(state))
  );
}

export function passFileRefusal(text, expected) {
  const state = parsePassFile(text);
  return state ? reviewStateRefusal(state, expected) : "the review file could not be read";
}
