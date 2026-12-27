"use strict";

const { DECISION } = require("./policy.cjs");

const SHORT_SHA_LENGTH = 7;

const commitLink = (repositoryUrl, sha) =>
  `[\`${sha.slice(0, SHORT_SHA_LENGTH)}\`](${repositoryUrl}/commit/${sha})`;

const issueTitle = (tag) => `Fix the canary that holds back the ${tag} tag`;

const issueMarker = (tag) => `stable-tag-canary: ${tag}`;

const issueWording = ({ tag, candidate, repositoryUrl }) => ({
  run: "Failed run",
  closes: `This issue closes itself when a later commit passes the canary and moves \`${tag}\`.`,
  closed: `The canary of ${commitLink(repositoryUrl, candidate)} passed, and \`${tag}\` is on that commit now. Passed run`,
});

function renderCause({ decision, tag, branch, commit }) {
  if (decision === DECISION.freeze) return `The canary of ${commit} did not pass.`;
  if (decision === DECISION.refuse)
    return `The canary of ${commit} passed, but that commit is not on \`${branch}\` or does not descend from \`${tag}\`.`;
  return `The canary of ${commit} passed, but the job that moves \`${tag}\` did not finish.`;
}

function renderFailure({ decision, tag, branch, candidate, tagSha, failedJobs, repositoryUrl }) {
  const cause = renderCause({
    decision,
    tag,
    branch,
    commit: commitLink(repositoryUrl, candidate),
  });
  const position = tagSha
    ? `\`${tag}\` is on ${commitLink(repositoryUrl, tagSha)}.`
    : `\`${tag}\` does not exist yet.`;
  return [
    `${cause} ${position}`,
    ...(failedJobs.length
      ? [failedJobs.map(({ job, result }) => `- \`${job}\`: ${result}`).join("\n")]
      : []),
    `Fix: open the run below and fix what its first failed job reports, in the sandbox repository when the fault is there. Then re-run it, or merge the fix here: the next commit on \`${branch}\` that passes moves \`${tag}\`.`,
    `Not a fix: moving \`${tag}\` by hand, removing a canary job, or closing this issue.`,
  ].join("\n\n");
}

function renderDecision({ decision, tag, candidate, tagSha, repositoryUrl }) {
  const link = (sha) => (sha ? commitLink(repositoryUrl, sha) : "none");
  return [
    "## Stable tag",
    "",
    "| Tag | Decision | Candidate | Tag before |",
    "| --- | --- | --- | --- |",
    `| \`${tag}\` | \`${decision}\` | ${link(candidate)} | ${link(tagSha)} |`,
    "",
  ].join("\n");
}

module.exports = { issueMarker, issueTitle, issueWording, renderDecision, renderFailure };
