"use strict";

const {
  DECISION,
  ISSUE_STATE,
  assertCommitSha,
  decidePromotion,
  parseNeeds,
  planIssue,
} = require("./policy.cjs");
const {
  issueMarker,
  issueTitle,
  issueWording,
  renderDecision,
  renderFailure,
} = require("./render.cjs");
const { moveTag, readPosition } = require("./tag-ref.cjs");
const { run: reportFailure } = require("../report-failure-issue/report.cjs");

const TRACKING_LABEL = "recurring";

async function assess({ github, context, env }) {
  const { TAG: tag, BRANCH: branch } = env;
  const candidate = assertCommitSha(context.sha, "the commit of this run");
  const needs = parseNeeds(env.NEEDS);
  const position = await readPosition({ github, repo: context.repo, tag, branch, candidate });
  return {
    ...needs,
    ...position,
    tag,
    branch,
    candidate,
    decision: decidePromotion({ ...needs, ...position }),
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

async function report({ github, context, core, assessment }) {
  const { tag } = assessment;
  const state = planIssue(assessment);
  core.setOutput("issue-state", state);
  if (state === ISSUE_STATE.none) return;
  const failed = state === ISSUE_STATE.open;
  await reportFailure({
    github,
    context,
    core,
    wording: issueWording(assessment),
    env: {
      ISSUE_KEY: issueTitle(tag),
      ISSUE_MARKER: issueMarker(tag),
      LABELS: TRACKING_LABEL,
      FAILED: String(failed),
      BODY: failed ? renderFailure(assessment) : "",
    },
  });
}

const COMMANDS = Object.freeze({ promote, report });

async function run({ github, context, core, env = process.env }) {
  if (!Object.hasOwn(COMMANDS, env.COMMAND))
    throw new Error(`command must be one of ${Object.keys(COMMANDS).join(", ")}`);
  const assessment = await assess({ github, context, env });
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
    }),
  );
  core.setOutput("decision", decision);
  await COMMANDS[env.COMMAND]({ github, context, core, assessment });
}

module.exports = { run };
