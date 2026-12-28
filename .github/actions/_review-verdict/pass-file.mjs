import {
  buildCanonicalReviewWorkflowRef,
  CODEX_FALLBACK_PROVENANCE,
} from "#automation-core/capabilities/pull-request-review";
import {
  CI_WORKFLOWS_REPOSITORY,
  FIRST_PARTY_WORKFLOW_REFS,
  sharedWorkflowPath,
} from "#automation-core/code-hosting";

import { isPlainObject } from "./merge-queue.mjs";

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
const DOCS_ONLY_SKIP_REASON = "docs-only-low-risk";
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
  if (stage?.verdict !== "pass") {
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
