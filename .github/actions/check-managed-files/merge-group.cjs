"use strict";

// A merge_group payload carries no pull request, so the guard maps the group to the ones it holds:
// https://docs.github.com/en/webhooks/webhook-events-and-payloads#merge_group

const { execFileSync } = require("node:child_process");
const { DEPENDABOT_USER_ID } = require("#automation-core/code-hosting");
const { createRetry, ReadError } = require("./retry.cjs");
const { FILE_LIST_CAP, pullFiles: listPullFiles, writePathList } = require("./pull-files.cjs");
const { dependabotMode, verifySyncCommits } = require("./sync-commits.cjs");

const QUEUE_REF = /^(?:refs\/heads\/)?gh-readonly-queue\/.+\/pr-([0-9]+)-[0-9a-f]{40}$/u;
const MAX_GROUP_PULLS = 50;

function selectMode(pr) {
  const author = pr.user?.login ?? "";
  const headRepo = pr.head?.repo?.full_name ?? "";
  const baseRepo = pr.base?.repo?.full_name ?? "";
  let mode = "hand-edit";
  if (
    author === "melodic-standards-sync[bot]" &&
    pr.head?.ref === "chore/standards-sync" &&
    headRepo !== "" &&
    headRepo === baseRepo
  ) {
    mode = "sync";
  }
  if (author === "dependabot[bot]" && pr.user?.id === DEPENDABOT_USER_ID) {
    mode = "dependabot";
  }
  return mode;
}

class GroupError extends Error {}

async function getPull({ github, owner, repo, withRetry }, number) {
  const { data } = await withRetry(
    () => github.rest.pulls.get({ owner, repo, pull_number: number }),
    `could not read pull request #${number}`,
  );
  return data;
}

async function groupPulls(args, number, target) {
  const pulls = [await getPull(args, number)];
  for (;;) {
    const top = pulls.at(-1);
    const base = top.base?.ref;
    if (base === target) return pulls.reverse();
    if (pulls.length >= MAX_GROUP_PULLS) {
      throw new GroupError(
        `the pull requests below #${pulls[0].number} never reach ${target} within ${MAX_GROUP_PULLS} pull requests`,
      );
    }
    const { data: below } = await args.withRetry(
      () =>
        args.github.rest.pulls.list({
          owner: args.owner,
          repo: args.repo,
          state: "open",
          head: `${args.owner}:${base}`,
          per_page: 100,
        }),
      `could not find the pull request below #${top.number}`,
    );
    if (below.length !== 1) {
      throw new GroupError(
        `pull request #${top.number} targets ${base}, not ${target}, and ${below.length} open pull requests come from ${base}`,
      );
    }
    if (pulls.some((pr) => pr.number === below[0].number)) {
      throw new GroupError(
        `pull request #${below[0].number} appears twice below #${pulls[0].number}`,
      );
    }
    pulls.push(await getPull(args, below[0].number));
  }
}

async function pullFiles(args, number) {
  const listed = await listPullFiles(args, number);
  if (listed.count >= FILE_LIST_CAP) {
    throw new GroupError(
      `pull request #${number} lists ${listed.count} files, the API cap, so the list may be incomplete`,
    );
  }
  return listed;
}

function groupDiff({ workspace, baseSha, headSha }) {
  try {
    const out = execFileSync(
      "git",
      ["diff", "--name-only", "-z", "--no-renames", `${baseSha}...${headSha}`],
      { cwd: workspace, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    return out.split("\0").filter(Boolean);
  } catch (error) {
    throw new GroupError(
      `could not diff the merge group ${baseSha}...${headSha}: ${error.message}`,
    );
  }
}

function readQueuedPull(headRef) {
  const match = QUEUE_REF.exec(headRef ?? "");
  if (!match) {
    throw new GroupError(
      `cannot read a pull request number from the merge-group head ref '${headRef ?? ""}'`,
    );
  }
  return Number(match[1]);
}

async function checkPull(args, pr) {
  const files = await pullFiles(args, pr.number);
  const commitArgs = { ...args, pullNumber: pr.number, headSha: pr.head?.sha };
  const selected = selectMode(pr);
  const mode = selected === "dependabot" ? await dependabotMode(commitArgs) : selected;
  args.core.info(`#${pr.number}: managed-files-guard mode ${mode}`);
  return { number: pr.number, files, mode, commitArgs };
}

// Why: null means the commit check already reported its own failure.
async function resolveMode(args, pulls, problems) {
  const checked = [];
  for (const pr of pulls) {
    const pull = await checkPull(args, pr);
    checked.push(pull);
    if (pull.mode !== "sync") continue;
    if (pulls.length > 1) {
      problems.push(
        `sync pull request #${pr.number} shares its merge group with other pull requests; a sync pull request must be queued alone`,
      );
    } else if (!(await verifySyncCommits(pull.commitArgs))) {
      return null;
    }
  }

  const covered = new Set(checked.flatMap(({ files }) => files.paths));
  for (const file of groupDiff(args)) {
    if (!covered.has(file)) {
      problems.push(`${file} changes in the merge group but in none of its pull requests`);
    }
  }
  if (problems.length > 0) return null;
  if (checked.some(({ mode }) => mode === "sync")) return "sync";
  const handEdited = checked.filter(({ mode }) => mode === "hand-edit");
  for (const { number, files } of handEdited) writePathList(args.pathsDir, number, files);
  return handEdited.length === 0 ? "skip" : "hand-edit";
}

async function resolveMergeGroup(input) {
  const { core, headRef, baseRef } = input;
  const withRetry = createRetry({
    sleep: input.sleep,
    now: input.now,
    log: (message) => core.warning(message),
  });
  const args = { ...input, withRetry };
  const problems = [];
  try {
    const target = (baseRef ?? "").replace(/^refs\/heads\//u, "");
    const pulls = await groupPulls(args, readQueuedPull(headRef), target);
    core.info(
      `Merge group holds pull request(s) ${pulls.map((pr) => `#${pr.number}`).join(", ")}.`,
    );
    const mode = await resolveMode(args, pulls, problems);
    if (problems.length === 0) return mode;
  } catch (error) {
    if (!(error instanceof GroupError || error instanceof ReadError)) {
      throw error;
    }
    problems.push(error.message);
  }
  for (const problem of problems) core.error(problem);
  core.setFailed(
    `Cannot verify the merge group's managed files (${problems.length} problem(s) above).`,
  );
  return null;
}

module.exports = { resolveMergeGroup, selectMode };
