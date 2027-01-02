"use strict";

const { DECISION } = require("./policy.cjs");

const SHORT_SHA_LENGTH = 7;
const SANDBOX_REPOSITORY = "melodic-software/pr-pipeline-sandbox";
const FAILURE_PATTERN =
  /<!-- canary-failure-sha:([0-9a-f]{40}) run:([1-9]\d{0,14}) attempt:([1-9]\d{0,14}) -->/gu;

const commitLink = (repositoryUrl, sha) =>
  `[\`${sha.slice(0, SHORT_SHA_LENGTH)}\`](${repositoryUrl}/commit/${sha})`;

const issueTitle = (tag) => `Fix the canary that holds back the ${tag} tag`;

const issueSummary = ({ tag, branch }) =>
  `\`${tag}\` is on the newest commit of \`${branch}\` that passes the canary.`;

const issueMotivation = (tag) => `Until then, the users of \`${tag}\` do not get the latest fixes.`;

const issueMarker = (tag) => `stable-tag-canary: ${tag}`;

const failureMarker = ({ sha, runId, runAttempt }) =>
  `<!-- canary-failure-sha:${sha} run:${runId} attempt:${runAttempt} -->`;

const readFailures = (body) =>
  [...String(body ?? "").matchAll(FAILURE_PATTERN)].map(([, sha, runId, runAttempt]) => ({
    sha,
    runId: Number(runId),
    runAttempt: Number(runAttempt),
  }));

const issueWording = ({ tag, candidate, repositoryUrl, failures }) => ({
  run: "Failed run",
  closes: `This issue closes itself when a commit that includes ${failures.map(({ sha }) => commitLink(repositoryUrl, sha)).join(" and ")} passes the canary in a run newer than the failed one, and \`${tag}\` is on it.`,
  closed: `The canary of ${commitLink(repositoryUrl, candidate)} passed, and \`${tag}\` is on that commit now. Passed run`,
});

function renderCause({ decision, canaryPassed, promoted, tag, branch, commit }) {
  if (!canaryPassed) return `The canary of ${commit} did not pass.`;
  if (decision === DECISION.refuse)
    return `The canary of ${commit} passed, but that commit is not on \`${branch}\` or does not descend from \`${tag}\`.`;
  if (promoted && decision === DECISION.promote)
    return `The canary of ${commit} passed and its run reported that it moved \`${tag}\`, but \`${tag}\` is not on that commit.`;
  return `The canary of ${commit} passed, but the job that moves \`${tag}\` did not finish.`;
}

function renderPosition({ tag, tagSha, positionFault, repositoryUrl }) {
  if (positionFault)
    return `Where \`${tag}\` is now is unknown, because this run could not read it: ${positionFault}.`;
  return tagSha
    ? `\`${tag}\` is on ${commitLink(repositoryUrl, tagSha)}.`
    : `\`${tag}\` does not exist yet.`;
}

function renderJob({ job, result, verdict }) {
  const line = `- \`${job}\`: ${result}`;
  if (!verdict) return line;
  const { triggerTrusted, proceed, reason } = verdict;
  return `${line}, but it did not clear this run (trigger-trusted \`${triggerTrusted}\`, proceed \`${proceed}\`, reason \`${reason}\`)`;
}

function renderFix({ tag, branch, failedJobs }) {
  const rejected = failedJobs.some(({ verdict }) => verdict)
    ? " For a run that `verify-trigger` did not clear, remove the cause that its reason names, then let a trusted person re-run all jobs."
    : "";
  return `Fix: open the run below and fix what its first failed job reports, in the sandbox repository when the fault is there.${rejected} Then re-run all jobs, because a re-run of only the failed jobs reads the same sandbox commit again, or merge the fix here: the next commit on \`${branch}\` that passes moves \`${tag}\`.`;
}

function sandboxLink({ sandboxSha, serverUrl }) {
  return sandboxSha ? commitLink(`${serverUrl}/${SANDBOX_REPOSITORY}`, sandboxSha) : "none";
}

function renderFailure(assessment) {
  const { tag, candidate, failedJobs, repositoryUrl, sandboxSha, failures } = assessment;
  const cause = renderCause({ ...assessment, commit: commitLink(repositoryUrl, candidate) });
  return [
    `${cause} ${renderPosition(assessment)}`,
    ...(failedJobs.length ? [failedJobs.map(renderJob).join("\n")] : []),
    ...(sandboxSha ? [`Sandbox commit: ${sandboxLink(assessment)}.`] : []),
    renderFix(assessment),
    `Not a fix: moving \`${tag}\` by hand, removing a canary job, or closing this issue.`,
    failures.map(failureMarker).join("\n"),
  ].join("\n\n");
}

function renderDecision(assessment) {
  const { decision, tag, candidate, tagSha, repositoryUrl } = assessment;
  const link = (sha) => (sha ? commitLink(repositoryUrl, sha) : "none");
  return [
    "## Stable tag",
    "",
    "| Tag | Decision | Candidate | Tag before | Sandbox |",
    "| --- | --- | --- | --- | --- |",
    `| \`${tag}\` | \`${decision}\` | ${link(candidate)} | ${link(tagSha)} | ${sandboxLink(assessment)} |`,
    "",
  ].join("\n");
}

module.exports = {
  SANDBOX_REPOSITORY,
  issueMotivation,
  issueSummary,
  issueMarker,
  issueTitle,
  issueWording,
  readFailures,
  renderDecision,
  renderFailure,
};
