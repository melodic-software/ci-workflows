"use strict";

const {
  DECISION,
  ISSUE_STATE,
  TAG_RELATION,
  assertCommitSha,
  coversFailures,
  decidePromotion,
  mergeFailures,
  parseNeeds,
  planIssue,
} = require("./policy.cjs");
const {
  issueMarker,
  issueMotivation,
  issueSummary,
  issueTitle,
  issueWording,
  readFailures,
  renderDecision,
  renderFailure,
} = require("./render.cjs");
const { moveTag, readPosition, relate } = require("./tag-ref.cjs");
const { describeApiFailure } = require("../_shared/describe-api-failure.cjs");
const {
  findMarked,
  markerFor,
  run: reportFailure,
  trackFirst,
} = require("../report-failure-issue/report.cjs");

const TRACKING_LABEL = "recurring";
const MAX_FAULT_LENGTH = 200;

function describeFault(tag, error) {
  if (Number.isInteger(error?.status)) return describeApiFailure(`the read of ${tag}`, error);
  return String(error?.message ?? error)
    .split("\n", 1)[0]
    .slice(0, MAX_FAULT_LENGTH);
}

function readRunIdentity({ runId, runAttempt }) {
  for (const [name, value] of Object.entries({ runId, runAttempt }))
    if (!Number.isSafeInteger(value) || value < 1)
      throw new Error(`${name} of this run is not a positive integer`);
  return { runId, runAttempt };
}

async function readPositionOrFault(query) {
  try {
    return await readPosition(query);
  } catch (error) {
    return {
      tagSha: null,
      tagRelation: TAG_RELATION.unknown,
      onBranch: false,
      positionFault: describeFault(query.tag, error),
    };
  }
}

async function assess({ github, context, env, read }) {
  const { TAG: tag, BRANCH: branch } = env;
  const candidate = assertCommitSha(context.sha, "the commit of this run");
  const needs = parseNeeds(env.NEEDS);
  const position = await read({ github, repo: context.repo, tag, branch, candidate });
  return {
    ...needs,
    ...position,
    tag,
    branch,
    candidate,
    decision: decidePromotion({ ...needs, ...position }),
    serverUrl: context.serverUrl,
    repositoryUrl: `${context.serverUrl}/${context.repo.owner}/${context.repo.repo}`,
  };
}

async function promote({ github, context, core, assessment }) {
  const { decision, tag, branch, tagSha, tagRelation, candidate } = assessment;
  await core.summary.addRaw(renderDecision(assessment)).write();
  core.setOutput("promoted", "false");
  if (decision === DECISION.promote) {
    await moveTag({ github, repo: context.repo, tag, tagSha, candidate });
    core.setOutput("promoted", "true");
  } else if (decision !== DECISION.current && decision !== DECISION.superseded) {
    core.setFailed(
      `${tag} did not move (${decision}): its relation to ${candidate} is ${tagRelation}. Fix: run this only for a commit on ${branch} that descends from ${tag} and passed the canary.`,
    );
  }
}

async function settleIssue({ github, context, core, assessment }) {
  const { tag, candidate, positionFault } = assessment;
  const thisRun = readRunIdentity(context);
  const planned = planIssue(assessment);
  if (planned === ISSUE_STATE.none) {
    if (positionFault) core.warning(`The tracking issue stays as it is: ${positionFault}.`);
    return { state: planned };
  }
  const markerId = issueMarker(tag);
  const issue = trackFirst({
    core,
    markerId,
    issues: await findMarked(github, context.repo, markerFor(markerId)),
  });
  const recorded = await Promise.all(
    readFailures(issue?.body).map(async (failure) => ({
      failure,
      relation: await relate({ github, repo: context.repo, base: failure.sha, head: candidate }),
    })),
  );
  if (planned === ISSUE_STATE.open) {
    const current = { sha: candidate, ...thisRun };
    return { state: planned, issue, failures: mergeFailures({ current, recorded }) };
  }
  if (!issue) return { state: ISSUE_STATE.none };
  if (coversFailures({ passedRun: thisRun, recorded }))
    return { state: planned, issue, failures: recorded.map(({ failure }) => failure) };
  const unconfirmed = recorded.map(
    ({ failure: { sha, runId, runAttempt }, relation }) =>
      `${sha}: ${relation}, failed in run ${runId} attempt ${runAttempt}`,
  );
  core.warning(
    `#${issue.number} stays open: ${candidate} passed in run ${thisRun.runId} attempt ${thisRun.runAttempt}, but that does not settle every failure of that issue (${unconfirmed.join("; ") || "none recorded"}). Fix: start a new run on ${assessment.branch}, on a commit that includes each failing commit.`,
  );
  return { state: ISSUE_STATE.none };
}

async function report({ github, context, core, assessment, env }) {
  const { tag } = assessment;
  const { state, issue, failures } = await settleIssue({ github, context, core, assessment });
  core.setOutput("issue-state", state);
  if (state === ISSUE_STATE.none) return;
  const failed = state === ISSUE_STATE.open;
  await reportFailure({
    github,
    context,
    core,
    issue: issue ?? null,
    wording: issueWording({ ...assessment, failures }),
    env: {
      ISSUE_KEY: issueTitle(tag),
      ISSUE_MARKER: issueMarker(tag),
      MARKER_ONLY: "true",
      LABELS: TRACKING_LABEL,
      FAILED: String(failed),
      ISSUE_SUMMARY: issueSummary(assessment),
      ISSUE_MOTIVATION: issueMotivation(assessment.tag),
      BODY: failed ? renderFailure({ ...assessment, failures }) : "",
      STANDARDS_DIR: env.STANDARDS_DIR,
    },
  });
}

const COMMANDS = Object.freeze({
  promote: { act: promote, read: readPosition },
  report: { act: report, read: readPositionOrFault },
});

async function run({ github, context, core, env = process.env }) {
  if (!Object.hasOwn(COMMANDS, env.COMMAND))
    throw new Error(`command must be one of ${Object.keys(COMMANDS).join(", ")}`);
  const { act, read } = COMMANDS[env.COMMAND];
  const assessment = await assess({ github, context, env, read });
  const { decision, tag, candidate, tagSha, tagRelation, onBranch, failedJobs } = assessment;
  core.info(
    JSON.stringify({
      event: `stable-tag.${env.COMMAND}`,
      decision,
      tag,
      candidate,
      tagSha,
      tagRelation,
      onBranch,
      failedJobs,
      sandboxSha: assessment.sandboxSha,
      positionFault: assessment.positionFault,
    }),
  );
  core.setOutput("decision", decision);
  await act({ github, context, core, assessment, env });
}

module.exports = { run };
