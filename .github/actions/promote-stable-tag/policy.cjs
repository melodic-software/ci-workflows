"use strict";

const PROMOTION_JOB = "promote-stable-tag";
const SANDBOX_JOB = "resolve-sandbox";
const TRIGGER_JOB = "verify-trigger";
const JOB_ID_PATTERN = /^[A-Za-z_][\w-]*$/u;
const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/u;
const REASON_PATTERN = /^[a-z]+(?:-[a-z]+)*$/u;
const MISSING = "missing";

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
  unknown: "unknown",
});

const DECISION = Object.freeze({
  promote: "promote",
  current: "current",
  freeze: "freeze",
  superseded: "superseded",
  refuse: "refuse",
  unknown: "unknown",
});

const ISSUE_STATE = Object.freeze({ open: "open", close: "close", none: "none" });

function assertCommitSha(value, name) {
  if (!COMMIT_SHA_PATTERN.test(value ?? "")) throw new Error(`${name} is not a full commit SHA`);
  return value;
}

function parseVerdict(outputs) {
  const flag = (value) => (value === "true" || value === "false" ? value : MISSING);
  const { "trigger-trusted": triggerTrusted, proceed, reason } = outputs ?? {};
  return {
    triggerTrusted: flag(triggerTrusted),
    proceed: flag(proceed),
    reason: REASON_PATTERN.test(reason ?? "") ? reason : MISSING,
  };
}

function findRejection(trigger) {
  if (!trigger) return [{ job: TRIGGER_JOB, result: MISSING }];
  if (trigger.result !== JOB_RESULT.success) return [];
  const verdict = parseVerdict(trigger.outputs);
  if (verdict.triggerTrusted === "true" && verdict.proceed === "true") return [];
  return [{ job: TRIGGER_JOB, result: trigger.result, verdict }];
}

function parseNeeds(text) {
  const needs = new Map(Object.entries(JSON.parse(text)));
  for (const [job, { result }] of needs) {
    if (!JOB_ID_PATTERN.test(job)) throw new Error("needs names a job that is not a job id");
    if (!Object.hasOwn(JOB_RESULT, result)) throw new Error(`job ${job} has an unknown result`);
  }
  if ([...needs.keys()].every((job) => job === PROMOTION_JOB))
    throw new Error("needs names no canary job");
  const failedJobs = [
    ...[...needs]
      .filter(([, { result }]) => result !== JOB_RESULT.success)
      .map(([job, { result }]) => ({ job, result })),
    ...findRejection(needs.get(TRIGGER_JOB)),
  ];
  const sandboxSha = needs.get(SANDBOX_JOB)?.outputs?.sha;
  return {
    failedJobs,
    canaryPassed: failedJobs.every(({ job }) => job === PROMOTION_JOB),
    promoted: needs.get(PROMOTION_JOB)?.outputs?.promoted === "true",
    sandboxSha: COMMIT_SHA_PATTERN.test(sandboxSha ?? "") ? sandboxSha : null,
  };
}

/** Whether a comparison with a commit as its base says that the head has that commit. */
const includesBase = (relation) =>
  relation === TAG_RELATION.ahead || relation === TAG_RELATION.identical;

function decidePromotion({ canaryPassed, onBranch, tagRelation }) {
  if (!Object.hasOwn(TAG_RELATION, tagRelation))
    throw new Error(`unknown tag relation ${JSON.stringify(tagRelation)}`);
  if (tagRelation === TAG_RELATION.unknown) return DECISION.unknown;
  if (tagRelation === TAG_RELATION.behind) return DECISION.superseded;
  if (!canaryPassed) return DECISION.freeze;
  if (!onBranch || tagRelation === TAG_RELATION.diverged) return DECISION.refuse;
  return tagRelation === TAG_RELATION.identical ? DECISION.current : DECISION.promote;
}

/** `close` still needs `coversFailures` for the failures that the issue records. */
function planIssue({ decision, failedJobs }) {
  if (decision === DECISION.superseded) return ISSUE_STATE.none;
  if (failedJobs.length > 0) return ISSUE_STATE.open;
  if (decision === DECISION.unknown) return ISSUE_STATE.none;
  return decision === DECISION.current ? ISSUE_STATE.close : ISSUE_STATE.open;
}

const isNewerRun = (run, other) =>
  run.runId > other.runId || (run.runId === other.runId && run.runAttempt > other.runAttempt);

/**
 * Whether a pass of the candidate in `passedRun` settles every failure. Each
 * entry of `recorded` holds a failure and the relation of the candidate to its
 * commit. A re-run of only the report job repeats the results of an older
 * canary, so a pass of the failing commit itself counts only from a newer run.
 */
const coversFailures = ({ passedRun, recorded }) =>
  recorded.length > 0 &&
  recorded.every(
    ({ failure, relation }) =>
      relation === TAG_RELATION.ahead ||
      (relation === TAG_RELATION.identical && isNewerRun(passedRun, failure)),
  );

/**
 * Failures that a pass must cover before the issue may close. A commit that
 * another one includes is dropped, a commit of unknown ancestry is kept, and
 * a commit that failed in several runs keeps the newest of them.
 */
function mergeFailures({ current, recorded }) {
  const failuresWhere = (matches) =>
    recorded.filter(({ relation }) => matches(relation)).map(({ failure }) => failure);
  const kept = failuresWhere((relation) => !includesBase(relation));
  if (recorded.some(({ relation }) => relation === TAG_RELATION.behind)) return kept;
  const newest = failuresWhere((relation) => relation === TAG_RELATION.identical).reduce(
    (latest, failure) => (isNewerRun(failure, latest) ? failure : latest),
    current,
  );
  return [...kept, newest];
}

module.exports = {
  DECISION,
  ISSUE_STATE,
  JOB_RESULT,
  PROMOTION_JOB,
  SANDBOX_JOB,
  TAG_RELATION,
  TRIGGER_JOB,
  assertCommitSha,
  coversFailures,
  decidePromotion,
  includesBase,
  mergeFailures,
  parseNeeds,
  planIssue,
};
