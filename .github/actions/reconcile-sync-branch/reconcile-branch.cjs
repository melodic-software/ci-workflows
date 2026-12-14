"use strict";

const path = require("node:path");
const { describeApiFailure } = require(
  path.join(__dirname, "..", "_shared", "describe-api-failure.cjs"),
);

async function reconcileSyncBranch({ github, core, env = process.env }) {
  try {
    await reconcile({ github, core, env });
  } catch (error) {
    core.setFailed(
      `Reconciling the sync branch stopped: ${describeApiFailure("a GitHub API call", error)}; nothing more was closed or deleted.`,
    );
  }
}

async function reconcile({ github, core, env }) {
  const owner = env.OWNER;
  const repo = env.REPO;
  const branch = env.BRANCH;
  const target = `${owner}/${repo}:${branch}`;
  core.setOutput("branch-operation", "kept");

  let updateRules;
  try {
    const { data: rules } = await github.request(
      "GET /repos/{owner}/{repo}/rules/branches/{branch}",
      { owner, repo, branch },
    );
    updateRules = rules.filter((rule) => rule.type === "update");
  } catch (error) {
    core.warning(
      `Could not read the rules on ${target}; updating the branch in place: ${describeApiFailure("read branch rules", error)}.`,
    );
    return;
  }
  if (updateRules.length === 0) return;
  const shas = ["BASE_SHA", "BASE_TREE", "PREPARED_TREE"];
  const malformed = shas.filter(
    (name) => !/^[0-9a-f]{40}$/u.test(env[name] ?? ""),
  );
  if (malformed.length > 0) {
    core.setFailed(
      `${malformed.join(", ")} for ${target} is not a commit or tree id; nothing was closed or deleted.`,
    );
    return;
  }
  const ruleNames = updateRules
    .map((rule) => `${rule.ruleset_source} ruleset ${rule.ruleset_id}`)
    .join(", ");

  let head;
  try {
    ({
      data: { commit: head },
    } = await github.rest.repos.getBranch({ owner, repo, branch }));
  } catch (error) {
    if (error.status === 404) return;
    throw error;
  }
  const preparedTree = env.PREPARED_TREE;
  const unchanged =
    preparedTree !== env.BASE_TREE &&
    head.commit.tree.sha === preparedTree &&
    head.parents.length === 1 &&
    head.parents[0].sha === env.BASE_SHA;
  if (unchanged) {
    core.info(`${target} already holds this sync; leaving it alone.`);
    return;
  }

  const { data: pulls } = await github.rest.pulls.list({
    owner,
    repo,
    state: "open",
    head: `${owner}:${branch}`,
    per_page: 100,
  });
  const syncPulls = pulls.filter(
    (pull) => pull.head?.repo?.full_name === `${owner}/${repo}`,
  );
  try {
    await github.rest.git.deleteRef({ owner, repo, ref: `heads/${branch}` });
  } catch (error) {
    core.setFailed(
      `Could not delete ${target}, which ${ruleNames} refuses this token any update of; no PR was closed: ${describeApiFailure("delete branch", error)}.`,
    );
    return;
  }
  const closed = [];
  for (const pull of syncPulls) {
    try {
      await github.rest.pulls.update({
        owner,
        repo,
        pull_number: pull.number,
        state: "closed",
      });
    } catch (error) {
      core.warning(
        `Could not confirm #${pull.number} closed after deleting its head branch: ${describeApiFailure("close pull request", error)}.`,
      );
    }
    closed.push(`#${pull.number}`);
  }
  const closedNote = closed.length > 0 ? `, closing ${closed.join(", ")},` : "";
  const operation = preparedTree === env.BASE_TREE ? "closed" : "replaced";
  core.setOutput("branch-operation", operation);
  const next =
    operation === "replaced"
      ? "for the PR step to create afresh"
      : "and no new PR opens, since the default branch already holds this sync";
  const message = `${operation === "replaced" ? "Replaced" : "Closed"} ${target}: ${ruleNames} refuses this token any update of it, so it was deleted${closedNote} ${next}.`;
  core.info(message);
  await core.summary.addRaw(`${message}\n`).write();
}

module.exports = { reconcileSyncBranch };
