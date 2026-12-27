"use strict";

const PROMOTION_JOB = "promote-stable-tag";
const JOB_ID_PATTERN = /^[A-Za-z_][\w-]*$/u;
const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/u;

const JOB_RESULT = Object.freeze({
  success: "success",
  failure: "failure",
  cancelled: "cancelled",
  skipped: "skipped",
});

const TAG_RELATION = Object.freeze({
  absent: "absent",
  ahead: "ahead",
  identical: "identical",
  behind: "behind",
  diverged: "diverged",
});

const DECISION = Object.freeze({
  promote: "promote",
  current: "current",
  freeze: "freeze",
  superseded: "superseded",
  refuse: "refuse",
});

const ISSUE_STATE = Object.freeze({ open: "open", close: "close", none: "none" });

function assertCommitSha(value, name) {
  if (!COMMIT_SHA_PATTERN.test(value ?? "")) throw new Error(`${name} is not a full commit SHA`);
  return value;
}

function parseNeeds(text) {
  const jobs = Object.entries(JSON.parse(text));
  for (const [job, { result }] of jobs) {
    if (!JOB_ID_PATTERN.test(job)) throw new Error("needs names a job that is not a job id");
    if (!Object.hasOwn(JOB_RESULT, result)) throw new Error(`job ${job} has an unknown result`);
  }
  const canary = jobs.filter(([job]) => job !== PROMOTION_JOB);
  if (canary.length === 0) throw new Error("needs names no canary job");
  const promotion = Object.fromEntries(jobs)[PROMOTION_JOB];
  return {
    failedJobs: jobs
      .filter(([, { result }]) => result !== JOB_RESULT.success)
      .map(([job, { result }]) => ({ job, result })),
    canaryPassed: canary.every(([, { result }]) => result === JOB_RESULT.success),
    promotionResult: promotion?.result ?? JOB_RESULT.skipped,
    promoted: promotion?.outputs?.promoted === "true",
  };
}

function decidePromotion({ canaryPassed, onBranch, tagRelation }) {
  if (!Object.hasOwn(TAG_RELATION, tagRelation))
    throw new Error(`unknown tag relation ${JSON.stringify(tagRelation)}`);
  if (tagRelation === TAG_RELATION.behind) return DECISION.superseded;
  if (!canaryPassed) return DECISION.freeze;
  if (!onBranch || tagRelation === TAG_RELATION.diverged) return DECISION.refuse;
  return tagRelation === TAG_RELATION.identical ? DECISION.current : DECISION.promote;
}

function planIssue({ decision, promotionResult, promoted }) {
  if (promoted) return ISSUE_STATE.close;
  if (decision === DECISION.superseded) return ISSUE_STATE.none;
  if (decision === DECISION.current && promotionResult === JOB_RESULT.success)
    return ISSUE_STATE.none;
  return ISSUE_STATE.open;
}

module.exports = {
  DECISION,
  ISSUE_STATE,
  JOB_RESULT,
  PROMOTION_JOB,
  TAG_RELATION,
  assertCommitSha,
  decidePromotion,
  parseNeeds,
  planIssue,
};
