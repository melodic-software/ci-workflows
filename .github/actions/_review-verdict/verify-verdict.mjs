// @ts-check
import { readFileSync } from "node:fs";
import path from "node:path";

import {
  CI_WORKFLOWS_REPOSITORY,
  FIRST_PARTY_WORKFLOW_REFS,
  REVIEW_CALLER_PATH,
  REVIEW_VERDICT_JOB_NAME,
} from "#automation-core/code-hosting";

import gate from "../automerge-dependabot/gate.cjs";
import { isPlainObject, isPositiveInt } from "./merge-queue.mjs";
import {
  matchesReferencedWorkflow,
  PASS_FILE_MEMBER,
  passFileName,
  passFileRefusal,
  SHARED_REVIEW,
  SHARED_VERIFY,
} from "./pass-file.mjs";
import { mayReview } from "./review-ownership.mjs";
import { formatReviewFailure, resolveVerdictCandidate } from "./review-walkback.mjs";

/** @import * as Verdict from "./types.ts" */
/** @import { WorkflowRun, Job } from "../check-trusted-trigger/types.ts" */

const { DEPENDABOT_ID, DEPENDABOT_REVIEW_TITLE, PULL_REQUEST_REVIEW_TITLE } = gate;
const SHA40_RE = /^[0-9a-f]{40}$/u;
const REPOSITORY_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/u;
const VERIFY_WORKFLOWS = [
  SHARED_VERIFY,
  `${CI_WORKFLOWS_REPOSITORY}/.github/workflows/pr-review-resolve-trigger.yml@${FIRST_PARTY_WORKFLOW_REFS.branch}`,
];
const VERIFY_TRIGGER_CHECKS = [
  "Verify Trigger / Verify Trigger",
  "Resolve Review Trigger / Resolve Dispatch Review",
];

/** @type {Verdict.FlattenFieldPages} */
export function flattenFieldPages(pages, field) {
  if (isPlainObject(pages) && Array.isArray(pages[field])) return pages[field];
  if (!Array.isArray(pages)) return [];
  return pages.flatMap((page) =>
    isPlainObject(page) && Array.isArray(page[field]) ? page[field] : [],
  );
}

/** @type {Verdict.CreateCheckReader} */
function createCheckReader({ gh, repository }, run) {
  /** @type {Verdict.ReviewCheck[] | undefined} */
  let jobs;
  return (name) => {
    jobs ??= flattenFieldPages(
      gh.rest(`repos/${repository}/actions/runs/${run.id}/jobs?per_page=100`, { paginate: true }),
      "jobs",
    ).filter((job) => job.run_id === run.id);
    return (
      jobs
        .filter((job) => job.name === name)
        .sort((a, b) => a.id - b.id)
        .at(-1) ?? null
    );
  };
}

/** @param {string | undefined} actorsFile */
function readTrustedHumans(actorsFile) {
  if (!actorsFile) return [];
  /** @type {Verdict.ActorFile} */
  const doc = JSON.parse(readFileSync(actorsFile, "utf8"));
  return (doc.actors ?? [])
    .filter((a) => a.kind === "human" && isPositiveInt(a.id))
    .map((a) => a.id);
}

/** @param {WorkflowRun} run */
const describeRun = (run) => `${run.event} run (${run.html_url ?? run.id})`;

/** @param {Verdict.Review} review @param {number} runId */
const listRunArtifacts = ({ gh, repository }, runId) =>
  flattenFieldPages(
    gh.rest(`repos/${repository}/actions/runs/${runId}/artifacts?per_page=100`, { paginate: true }),
    "artifacts",
  ).filter((a) => a.workflow_run?.id === runId);

/** @param {Verdict.Review} review @param {WorkflowRun} run @param {Verdict.Artifact[]} artifacts */
function assertPassFile(review, run, artifacts) {
  const { gh, repository, prNumber } = review;
  const name = passFileName(prNumber, run);
  const artifact = artifacts.find((a) => a.name === name && !a.expired);
  const refusal = artifact
    ? passFileRefusal(gh.fetchArtifactFile(repository, artifact.id, PASS_FILE_MEMBER), {
        ...review,
        run,
      })
    : "it has no review file";
  if (refusal) throw new Error(`review run (${run.html_url ?? run.id}): ${refusal}`);
}

/** @param {Verdict.ReviewCheck | null} check @param {WorkflowRun} run @param {string} label */
function assertPassingCheckRun(check, run, label) {
  if (check?.status !== "completed" || check.conclusion !== "success") {
    throw new Error(`${describeRun(run)} lacks passing ${label}`);
  }
}

/** @type {Verdict.RunOrder} */
function startedAfter(run, other) {
  const own = Date.parse(run.run_started_at ?? "");
  const others = Date.parse(other.run_started_at ?? "");
  return own === others || Number.isNaN(own) || Number.isNaN(others)
    ? run.id > other.id
    : own > others;
}

/** @param {Verdict.Review} review @param {WorkflowRun} run @param {Verdict.CheckReader} readCheck */
function assertStartedByTrustedPerson({ humans }, run, readCheck) {
  const isTrusted = [run.actor, run.triggering_actor].every(
    (actor) => actor?.type === "User" && humans.includes(actor.id),
  );
  if (!isTrusted) throw new Error(`${describeRun(run)} was triggered by an untrusted actor`);
  const checks = VERIFY_TRIGGER_CHECKS.map(readCheck);
  const passed = checks.find((check) => check?.conclusion === "success");
  assertPassingCheckRun(passed ?? null, run, "Verify Trigger check");
}

/** @param {Verdict.Review} review @param {WorkflowRun} run */
function isProvenOnMain(review, run) {
  const artifacts = listRunArtifacts(review, run.id);
  if (!mayReview({ run, artifacts, prNumber: review.prNumber })) return false;
  if (run.status !== "completed" || run.conclusion !== "success") {
    throw new Error(
      `${describeRun(run)} did not succeed (status=${run.status}, conclusion=${run.conclusion})`,
    );
  }
  const readCheck = createCheckReader(review, run);
  if (run.event === "workflow_dispatch") assertStartedByTrustedPerson(review, run, readCheck);
  assertPassingCheckRun(readCheck(REVIEW_VERDICT_JOB_NAME), run, "verdict check");
  assertPassFile(review, run, artifacts);
  return true;
}

/** @param {Verdict.Review} review @param {WorkflowRun} run */
function reviewsAfterChecks({ isDependabot, headSha }, run) {
  if (run.display_title === DEPENDABOT_REVIEW_TITLE + headSha) {
    return isDependabot && run.actor?.id === DEPENDABOT_ID;
  }
  return !isDependabot && run.display_title === PULL_REQUEST_REVIEW_TITLE + headSha;
}

/** @param {Verdict.Review} review @param {(run: WorkflowRun) => boolean} isNewer */
function hasProofOnMain(review, isNewer) {
  const { gh, repository, isDependabot, reviewedSince } = review;
  const branch = review.baseRef || "main";
  const since = reviewedSince ? `&created=${encodeURIComponent(`>=${reviewedSince}`)}` : "";
  /** @param {string} event @param {string} [filter] */
  const listRuns = (event, filter = "") =>
    flattenFieldPages(
      gh.rest(
        `repos/${repository}/actions/workflows/${path.basename(REVIEW_CALLER_PATH)}/runs?event=${event}${filter}&branch=${encodeURIComponent(branch)}${since}&per_page=100`,
        { paginate: true },
      ),
      "workflow_runs",
    ).filter((run) => run.event === event);
  return [
    ...listRuns("workflow_dispatch"),
    ...listRuns("workflow_run", isDependabot ? "&actor=dependabot%5Bbot%5D" : ""),
  ]
    .filter(
      (run) =>
        run.path === REVIEW_CALLER_PATH &&
        run.head_branch === branch &&
        run.head_repository?.full_name === repository &&
        isPositiveInt(run.id) &&
        isNewer(run) &&
        matchesReferencedWorkflow(run, SHARED_REVIEW) &&
        (run.event === "workflow_run"
          ? reviewsAfterChecks(review, run)
          : VERIFY_WORKFLOWS.some((ref) => matchesReferencedWorkflow(run, ref))),
    )
    .sort((a, b) => (startedAfter(a, b) ? -1 : 1))
    .some((run) => isProvenOnMain(review, run));
}

/** @param {Verdict.Review} review */
function listOwnReviews({ gh, repository, prNumber, headSha, headRef }) {
  const page = gh.rest(
    `repos/${repository}/actions/workflows/${path.basename(REVIEW_CALLER_PATH)}/runs?head_sha=${headSha}&per_page=100`,
  );
  return (page.workflow_runs ?? [])
    .filter(
      (run) =>
        run.path === REVIEW_CALLER_PATH &&
        run.head_sha === headSha &&
        run.head_repository?.full_name === repository &&
        run.head_branch === headRef &&
        (run.event === "pull_request" || run.event === "pull_request_target") &&
        ((run.pull_requests ?? []).length === 0 ||
          (run.pull_requests ?? []).some((pull) => pull.number === prNumber)) &&
        matchesReferencedWorkflow(run, SHARED_REVIEW) &&
        run.conclusion !== "skipped",
    )
    .sort((a, b) => (startedAfter(a, b) ? 1 : -1));
}

export const PUBLISH_VERDICT_STEP = "Publish PR verdict";

/** @param {Job} step */
function stepNeverRan(step) {
  return step.status === "queued" || step.conclusion === "skipped";
}

/** @param {Verdict.Artifact[]} artifacts */
function hasReviewOrVerdictArtifact(artifacts) {
  return artifacts.some((a) => {
    const name = String(a.name ?? "");
    return (
      name.startsWith("automation-review-state-") ||
      name.startsWith("automation-otel-review-") ||
      name.startsWith("automation-structured-output-")
    );
  });
}

/** @param {Verdict.Review} review @returns {Verdict.Published} */
const createOutcomeReader = (review) => (run, verdictCheck) => {
  if (hasReviewOrVerdictArtifact(listRunArtifacts(review, run.id))) return true;
  if (verdictCheck?.conclusion !== "cancelled") return false;
  if (!Array.isArray(verdictCheck.steps)) return true;
  if (verdictCheck.steps.length === 0) return false;
  const publishStep = verdictCheck.steps.find((step) => step.name === PUBLISH_VERDICT_STEP);
  return !publishStep || !stepNeverRan(publishStep);
};

/** @param {Verdict.Review} review */
function assertReviewed(review) {
  const { headSha, prNumber } = review;
  const ownReviews = listOwnReviews(review);
  const latest = ownReviews.at(-1);
  if (!latest) {
    if (hasProofOnMain(review, () => true)) return;
    throw new Error(`${headSha}: no passing trusted review run found for PR #${prNumber}`);
  }
  const resolved = resolveVerdictCandidate({
    latestCheckRun: (run) => createCheckReader(review, run)(REVIEW_VERDICT_JOB_NAME),
    hasPublishedOutcome: createOutcomeReader(review),
    latest,
    nonSkipped: ownReviews,
    isAfter: startedAfter,
  });
  const { kind, run, verdictCheck } = resolved;
  if (hasProofOnMain(review, (other) => kind === "verdictless" || startedAfter(other, run))) return;
  const isPassed = verdictCheck?.status === "completed" && verdictCheck.conclusion === "success";
  if (kind !== "verdict" || !isPassed) {
    throw new Error(
      formatReviewFailure({ headSha, verdictCheckName: REVIEW_VERDICT_JOB_NAME, resolved }),
    );
  }
  assertPassFile(review, run, listRunArtifacts(review, run.id));
}

/** @param {Pick<Verdict.Proof, "pull" | "repository">} params */
function assertOwnPullRequest({ pull, repository }) {
  if (!isPositiveInt(pull.number)) {
    throw new Error(`pull request number '${pull.number}' is not a positive integer`);
  }
  if (pull.headRepo !== repository) {
    throw new Error(`head repository '${pull.headRepo}' does not match '${repository}' (fork PR)`);
  }
  if (!SHA40_RE.test(pull.headSha)) {
    throw new Error(`head SHA '${pull.headSha}' is not a 40-hex commit SHA`);
  }
}

/** @type {Verdict.MarkFailure} */
const markFailure =
  (read) =>
  (...args) => {
    try {
      return read(...args);
    } catch (error) {
      throw Object.assign(/** @type {object} */ (error), { readFailure: true });
    }
  };

/**
 * Return why this commit has no proven review, or an empty string. The proof is the review file of
 * the newest run that reviewed the commit against the default branch. A failed read throws. With
 * `isDependabot`, only passes without a finding count.
 * @param {Verdict.Proof} params
 */
export function proveReviewed({
  gh,
  repository = "",
  pull,
  baseRef,
  trustedActorsFile,
  isDependabot,
}) {
  if (!REPOSITORY_RE.test(repository)) throw new Error(`invalid repository '${repository}'`);
  try {
    assertOwnPullRequest({ pull, repository });
    assertReviewed({
      gh: { rest: markFailure(gh.rest), fetchArtifactFile: markFailure(gh.fetchArtifactFile) },
      repository,
      prNumber: pull.number,
      headSha: pull.headSha,
      headRef: pull.headRef,
      reviewedSince: pull.createdAt,
      baseRef: baseRef.replace(/^refs\/heads\//u, ""),
      humans: readTrustedHumans(trustedActorsFile),
      isDependabot,
    });
    return "";
  } catch (cause) {
    const error = /** @type {Error & { readFailure?: boolean }} */ (cause);
    if (error.readFailure) throw error;
    return error.message;
  }
}
