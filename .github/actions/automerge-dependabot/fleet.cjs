// @ts-check
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { setTimeout: wait } = require("node:timers/promises");
/** @type {typeof import("../_shared/describe-api-failure.cjs")} */
const { describeApiFailure } = require(
  path.join(__dirname, "..", "_shared", "describe-api-failure.cjs"),
);
const { fileRefusal } = require("./changed-files.cjs");
const { GATE_STATES, MERGE_OUTCOMES } = require("./constants.cjs");
const {
  failureReason,
  listPrComments,
  readBasePolicy,
  readStandardsPolicy,
  resolvePolicyInputs,
} = require("./gate.cjs");
const { findListedPath, readPathRules } = require("./merge-paths.cjs");
const {
  UNREADABLE_CHECKS,
  checksReason,
  findSettledThreads,
  holdReason,
  isDependabot,
  labelReason,
  readPullFacts,
} = require("./pull-facts.cjs");
const { UNREADABLE_REVIEWS, createReviewProver } = require("./review-prover.cjs");
const {
  CI_STATUS,
  MERGE_STRATEGIES,
  createMergeOps,
  isApp,
  mergePull,
  skipReason,
} = require("./queue.cjs");

/** @import { ActionCore, Failure, FleetEnvironment, GitHubClient, JobClients, JudgeContext, ListedPath, Log, MergeOutcome, MergePlan, MergePolicy, PlannedPull, PullComment, PullFacts, PullRequest, RepositoryRef, RepositoryTarget, StepOptions, Verdict } from "./types.ts" */
/** @typedef {{ planned: PlannedPull, writer: GitHubClient }} PlannedWrite */

const REPOSITORY = /^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)$/u;
const OWN_MERGE_PATH = /^(?:release\/|version-bump\/|chore\/standards-sync$)/u;
const WORKFLOWS = ".github/workflows/";
// https://docs.github.com/en/rest/commits/commits#compare-two-commits
const MAX_COMPARED_FILES = 300;
const LISTED_PATH_MARKER = "<!-- central-merge-listed-path -->";
const NEXT_STEP = {
  owner: "This file decides who gets access, so the repository owner merges it.",
  session: "An agent session merges it by hand after its reviews pass.",
};
const SILENT = Object.freeze({
  debug: () => {},
  info: () => {},
  notice: () => {},
  warn: () => {},
  warning: () => {},
  error: () => {},
});

class RepositoryFailure extends Error {}

/** @template Result @param {string} operation @param {() => Promise<Result>} fn */
async function read(operation, fn) {
  try {
    return await fn();
  } catch (error) {
    throw new RepositoryFailure(describeApiFailure(operation, error));
  }
}

/** @param {GitHubClient} github @param {RepositoryRef} repo */
const listOpenPulls = (github, repo) =>
  github.paginate(github.rest.pulls.list, { ...repo, state: GATE_STATES.OPEN, per_page: 100 });

/** @param {string} fullName @returns {RepositoryRef} */
function parseRepository(fullName) {
  const [, owner, repo] = REPOSITORY.exec(fullName) ?? [];
  if (!owner || !repo) throw new RepositoryFailure("the repository is not one owner/repo name");
  return { owner, repo };
}

/** @param {string} text @param {string} owner */
function parseRepositories(text, owner) {
  const names = String(text ?? "")
    .split(/[\s,]+/u)
    .filter(Boolean);
  if (names.length === 0) return { failure: "The repository list is empty." };
  const invalid = names.find((name) => REPOSITORY.exec(name)?.[1] !== owner);
  return invalid
    ? { failure: `${invalid} is not a repository of ${owner}.` }
    : { names: [...new Set(names)] };
}

/** @param {JobClients} options */
async function listTargets({ github, core, env }) {
  const listed = parseRepositories(env.REPOSITORIES, env.OWNER);
  if ("failure" in listed) {
    core.setFailed(failureReason(listed.failure));
    return;
  }
  const sessions = env.SESSION_PULL_REQUESTS === "true";
  const include = [];
  for (const repository of listed.names) {
    const repo = parseRepository(repository);
    let open;
    try {
      const pulls = await listOpenPulls(github, repo);
      open = (sessions ? pulls : pulls.filter(isDependabot)).length;
      core.info(`${repository}: ${open} open ${sessions ? "" : "Dependabot "}pull request(s).`);
    } catch (error) {
      core.warning(
        `${repository}: ${describeApiFailure("list pull requests", error)}; its own job tries again.`,
      );
    }
    if (open !== 0) include.push({ repository, name: repo.repo });
  }
  core.setOutput("matrix", JSON.stringify({ include }));
  core.setOutput("has-work", String(include.length > 0));
}

/**
 * @param {Pick<RepositoryTarget, "github" | "repo" | "branch"> & Pick<StepOptions, "env" | "readStandards">} options
 * @returns {Promise<MergePolicy>}
 */
async function readPolicy({ github, repo, branch, readStandards, env }) {
  const { data: rules } = await read("read branch rules", () =>
    github.request("GET /repos/{owner}/{repo}/rules/branches/{branch}", {
      ...repo,
      branch,
      per_page: 100,
    }),
  );
  const strategy = rules.some((rule) => rule.type === "merge_queue")
    ? MERGE_STRATEGIES.MERGE_QUEUE
    : MERGE_STRATEGIES.DIRECT_SQUASH;
  const requiresCi = rules.some(
    (rule) =>
      rule.type === "required_status_checks" &&
      rule.parameters?.required_status_checks?.some((check) => check.context === CI_STATUS),
  );
  if (!requiresCi) {
    return { strategy, failure: `${branch} does not require ${CI_STATUS}` };
  }
  const policy = await readBasePolicy({
    github,
    context: { repo },
    pr: { base: { sha: branch } },
    env,
    readStandards,
  });
  if ("failure" in policy) return { strategy, failure: failureReason(policy.failure) };
  return {
    strategy,
    actorsFile: policy.actorsFile,
    ...resolvePolicyInputs(
      { publisherAllowlist: "", packageAutoMerge: "true", reviewOnly: "[]" },
      policy.text,
      `${repo.owner}/${repo.repo}`,
    ),
  };
}

/** @param {string | undefined} actorsFile */
function readTrustedIds(actorsFile) {
  try {
    /** @type {{ actors: { id: number }[] }} */
    const { actors } = JSON.parse(fs.readFileSync(actorsFile ?? "", "utf8"));
    return new Set(actors.map((actor) => actor.id));
  } catch {
    throw new RepositoryFailure("the trusted-actors list could not be read");
  }
}

/** @param {{ pulls: PullRequest[], policy: MergePolicy, sessions: boolean }} options */
function selectCandidates({ pulls, policy, sessions }) {
  if (!sessions || "failure" in policy) return pulls.filter(isDependabot);
  const trusted = readTrustedIds(policy.actorsFile);
  return pulls.filter((pull) => {
    if (isDependabot(pull)) return true;
    const isTrusted = pull.user?.id !== undefined && trusted.has(pull.user.id);
    return isTrusted && !OWN_MERGE_PATH.test(pull.head.ref);
  });
}

/** @param {PullRequest} pr @param {string} appSlug */
function armedByOther(pr, appSlug) {
  const armer = pr.auto_merge?.enabled_by;
  if (!pr.auto_merge || isApp(armer?.login, appSlug)) return "";
  return isDependabot(pr) && armer?.type === "Bot" ? "" : "someone else turned on its auto-merge";
}

/** @param {PullRequest} pr @param {string} appSlug */
const armedByBot = (pr, appSlug) =>
  isDependabot(pr) && Boolean(pr.auto_merge) && !armedByOther(pr, appSlug);

/** @param {JudgeContext & { pr: PullRequest, policy: Exclude<MergePolicy, Failure> }} target @returns {Promise<string>} */
function gateReason({ pr, policy, prove, github, repo }) {
  const proveReview = prove(pr, policy.actorsFile);
  return isDependabot(pr)
    ? skipReason({
        prQuery: { github, context: { repo }, pullNumber: pr.number },
        pr,
        inputs: policy.inputs,
        proveReview,
      })
    : proveReview();
}

/** @param {Pick<RepositoryTarget, "github" | "repo" | "branch"> & { headSha: string, changedFiles: number }} target */
async function readChanges({ github, repo, branch, headSha, changedFiles }) {
  const { data } = await github.rest.repos.compareCommitsWithBasehead({
    ...repo,
    basehead: `${branch}...${headSha}`,
    per_page: 1,
  });
  const { files = [], merge_base_commit: base } = data;
  return files.length === changedFiles && files.length < MAX_COMPARED_FILES
    ? { files, mergeBase: base.sha }
    : { failure: "its list of changed files is incomplete" };
}

/** @param {JudgeContext & { pr: PullRequest, facts: PullFacts }} target @returns {Promise<Verdict>} */
async function judgePaths({ github, repo, branch, rules, pr, facts }) {
  if ("failure" in rules) return { reason: failureReason(rules.failure) };
  const { changedFiles } = facts;
  const target = { github, repo, branch, headSha: pr.head.sha };
  const changes = await readChanges({ ...target, changedFiles });
  if ("failure" in changes) return { reason: failureReason(changes.failure) };
  const listed = await findListedPath({ ...target, ...changes, rules });
  if (listed) {
    return { listed, refused: true, reason: `the job never merges a change to ${listed.path}` };
  }
  const refusal = isDependabot(pr) && fileRefusal(pr.head.ref, changes.files);
  if (refusal) return { reason: refusal, refused: true };
  return {
    merge: true,
    workflows: changes.files.some((file) =>
      [file.filename, file.previous_filename].some((name) => name?.startsWith(WORKFLOWS)),
    ),
  };
}

/** @param {JudgeContext & { pr: PullRequest }} target @returns {Promise<Verdict>} */
async function judgePull({ pr, ...target }) {
  const { github, repo, branch, policy, appSlug, sleep, uncheckedPulls } = target;
  if ("failure" in policy) return { reason: failureReason(policy.failure), refused: true };
  const facts = await readPullFacts({ github, repo, pr, sleep });
  const armed = armedByOther(pr, appSlug);
  const hold = holdReason(facts, { branch, pr }) || armed;
  const settledThreads = armed ? 0 : findSettledThreads(facts, { branch, pr }).length;
  if (hold && settledThreads === 0 && !armedByBot(pr, appSlug)) return { reason: hold };
  const held = labelReason(facts);
  if (held) return { reason: held, refused: true };
  const refusal = await gateReason({ pr, ...target, policy });
  if (refusal) return { reason: refusal, refused: true };
  const verdict = await judgePaths({ ...target, pr, facts });
  if (!hold || verdict.refused) return verdict;
  if (!verdict.merge || settledThreads === 0) return { reason: hold };
  const unchecked = await checksReason({ github, repo, headSha: pr.head.sha });
  if (unchecked === UNREADABLE_CHECKS) uncheckedPulls.add(pr.number);
  return unchecked ? { reason: `${hold} and ${unchecked}` } : { reason: hold, settledThreads };
}

/** @param {Pick<RepositoryTarget, "github" | "repo" | "appSlug"> & { pr: PullRequest }} target */
async function hasListedPathComment({ github, repo, pr, appSlug }) {
  /** @type {PullComment[]} */
  const comments = await listPrComments({ github, context: { repo }, pullNumber: pr.number })();
  return comments.some(
    (comment) =>
      comment.user?.login === `${appSlug}[bot]` && comment.body?.startsWith(LISTED_PATH_MARKER),
  );
}

/** @param {JudgeContext & { plan: MergePlan, pr: PullRequest, dryRun: boolean, log: Log }} options */
async function planPull({ plan, pr, dryRun, log, ...target }) {
  const verdict = await judgePull({ pr, ...target });
  const { number } = pr;
  const headSha = pr.head.sha;
  if (verdict.merge) {
    log.notice(
      `${dryRun ? "Dry run: would merge" : "Decided to merge"} #${number} at ${headSha} (${target.policy.strategy}).`,
    );
    plan.merges.push({ number, headSha });
    plan.workflows ||= verdict.workflows;
    return;
  }
  if (verdict.listed && !(await hasListedPathComment({ pr, ...target }))) {
    plan.comments.push({ number, ...verdict.listed });
  }
  if (verdict.settledThreads) {
    log.notice(
      `${dryRun ? "Dry run: would close" : "Decided to close"} ${verdict.settledThreads} outdated bot thread(s) of #${number}.`,
    );
    plan.closes.push({ number, headSha });
  }
  const reason = failureReason(verdict.reason);
  log.notice(`#${number} left alone: ${reason}.`);
  plan.unreadable ||= reason.endsWith(UNREADABLE_REVIEWS);
  plan.counts.skipped += 1;
  if (verdict.refused && armedByBot(pr, target.appSlug)) {
    if (dryRun) {
      log.notice(`Dry run: would turn off the auto-merge of #${number}.`);
    }
    plan.disarms.push({ number, headSha });
  }
}

/** @param {{ core: ActionCore, repository: string, counts: MergePlan["counts"], dryRun: boolean }} report */
async function reportCounts({ core, repository, counts, dryRun }) {
  const { queued, skipped, failed } = counts;
  core.info(
    `${repository}: ${queued} ${dryRun ? "would merge" : "merged or queued"}, ${skipped} left alone, ${failed} failed.`,
  );
  await core.summary
    .addRaw(
      `| Repository${dryRun ? " (dry run)" : ""} | ${dryRun ? "Would merge" : "Merged or queued"} | Left alone | Failed |\n| --- | --- | --- | --- |\n`,
    )
    .addRaw(`| ${repository} | ${queued} | ${skipped} | ${failed} |\n`)
    .write();
  if (failed > 0) {
    core.setFailed(`${repository}: ${failed} pull request(s) could not be handled.`);
  }
}

/** @param {ActionCore} core @param {RepositoryTarget} target */
function warnOfUncheckedPulls(core, { uncheckedPulls }) {
  if (uncheckedPulls.size === 0) return;
  core.warning(
    `Outdated bot threads of ${uncheckedPulls.size} pull request(s) stay open: the checks of their commits cannot be read.`,
  );
}

/** @param {JobClients} options @returns {Promise<RepositoryTarget>} */
async function readTarget({ github, core, env }) {
  const repo = parseRepository(env.REPOSITORY);
  // Octokit prints the path of a failed request, which holds a pull request number:
  // https://github.com/octokit/plugin-request-log.js/blob/main/src/index.ts
  github.log = SILENT;
  const { data: about } = await read("read the repository", () => github.rest.repos.get(repo));
  const isPublic = about.visibility === "public";
  return {
    github,
    repo,
    fullName: about.full_name,
    branch: about.default_branch,
    isPublic,
    log: isPublic ? core : SILENT,
    appSlug: env.APP_SLUG,
    uncheckedPulls: new Set(),
  };
}

/** @param {{ target: RepositoryTarget } & Pick<StepOptions, "env" | "readStandards" | "createProver">} options */
async function readRules({ target, env, readStandards, createProver }) {
  const { github, repo, branch } = target;
  const policy = await readPolicy({ github, repo, branch, readStandards, env });
  const rules = await read("read the path list", () => readPathRules(target));
  const prove = await createProver({ env, ...target });
  return {
    policy,
    rules,
    prove: prove ?? (() => async () => UNREADABLE_REVIEWS),
    canProve: Boolean(prove),
  };
}

/** @param {StepOptions} options */
async function planRepository({ github, core, env, readStandards, createProver, sleep }) {
  const repository = env.REPOSITORY;
  const dryRun = env.DRY_RUN !== "false";
  const target = await readTarget({ github, core, env });
  const { repo, isPublic, log } = target;
  const { policy, rules, prove, canProve } = await readRules({
    target,
    env,
    readStandards,
    createProver,
  });
  if ("failure" in policy) {
    core.warning(
      `${repository}: no pull request can merge: ${isPublic ? failureReason(policy.failure) : "its rules or its Dependabot policy do not allow it"}.`,
    );
  }
  const pulls = selectCandidates({
    pulls: await read("list pull requests", () => listOpenPulls(github, repo)),
    policy,
    sessions: env.SESSION_PULL_REQUESTS === "true",
  });
  if ("failure" in rules && pulls.length > 0) {
    core.warning(`${repository}: no pull request can merge: ${failureReason(rules.failure)}.`);
  }
  /** @type {MergePlan} */
  const plan = {
    merges: [],
    comments: [],
    disarms: [],
    closes: [],
    workflows: false,
    unreadable: !canProve && pulls.length > 0,
    counts: { queued: 0, skipped: 0, failed: 0 },
  };
  for (const pr of pulls) {
    try {
      await planPull({ ...target, plan, pr, policy, rules, prove, dryRun, sleep });
    } catch (error) {
      log.warning(`#${pr.number}: ${describeApiFailure("a GitHub API call", error)}.`);
      plan.counts.failed += 1;
    }
  }
  if (plan.unreadable) {
    core.warning(
      `${repository}: no pull request that needs a review can merge: ${UNREADABLE_REVIEWS}.`,
    );
  }
  warnOfUncheckedPulls(core, target);
  const writes = plan.merges.length + plan.disarms.length + plan.closes.length;
  const hasWork = writes + plan.comments.length > 0;
  if (dryRun || !hasWork) {
    const counts = { ...plan.counts, queued: plan.merges.length };
    await reportCounts({ core, repository, counts, dryRun });
    return plan;
  }
  fs.writeFileSync(env.PLAN_FILE, JSON.stringify(plan));
  core.setOutput("has-work", "true");
  core.setOutput("writes-contents", String(writes > 0));
  core.setOutput("has-workflow-changes", String(plan.workflows));
  return plan;
}

/** @param {Pick<PlannedWrite, "planned"> & Pick<RepositoryTarget, "github" | "repo">} options @returns {Promise<PullRequest>} */
async function readPlanned({ planned, github, repo }) {
  const { data } = await github.rest.pulls.get({ ...repo, pull_number: planned.number });
  return { ...data, head: { ...data.head, sha: planned.headSha } };
}

/** @param {JudgeContext & PlannedWrite & { log: Log }} options @returns {Promise<MergeOutcome>} */
async function mergePlanned({ planned, writer, ...target }) {
  const { github, repo, branch, policy, appSlug, log, sleep } = target;
  const pr = await readPlanned({ planned, github, repo });
  const verdict = await judgePull({ pr, ...target });
  const reason = verdict.merge
    ? holdReason(await readPullFacts({ github, repo, pr, sleep }), { branch, pr })
    : failureReason(verdict.reason);
  if (reason) {
    log.notice(`#${pr.number} left alone after all: ${reason}.`);
    return MERGE_OUTCOMES.SKIPPED;
  }
  return mergePull({
    ops: createMergeOps(writer),
    core: log,
    pr,
    strategy: policy.strategy,
    appSlug,
  });
}

/** @param {JudgeContext & PlannedWrite & { log: Log }} options */
async function closePlanned({ planned, writer, ...target }) {
  const { github, repo, branch, log, sleep } = target;
  const pr = await readPlanned({ planned, github, repo });
  const { settledThreads } = await judgePull({ pr, ...target });
  const facts = await readPullFacts({ github, repo, pr, sleep });
  const threads = settledThreads ? findSettledThreads(facts, { branch, pr }) : [];
  for (const id of threads) {
    await createMergeOps(writer).closeThread(id);
    log.info(`Closed review thread ${id} of #${pr.number}.`);
  }
  log.notice(`Closed ${threads.length} outdated bot thread(s) of #${pr.number}.`);
}

/** @param {RepositoryTarget & PlannedWrite} options */
async function disarmPlanned({ planned, writer, github, repo, appSlug, log }) {
  const { data: pr } = await github.rest.pulls.get({ ...repo, pull_number: planned.number });
  if (pr.head.sha !== planned.headSha || !armedByBot(pr, appSlug)) return;
  await createMergeOps(writer).disarm(pr.node_id);
  log.notice(`Turned off the auto-merge of #${pr.number}.`);
}

/** @param {ListedPath} listed */
const listedPathBody = ({ path: file, group }) =>
  `${LISTED_PATH_MARKER}\nThe central merge job leaves this pull request open, because it changes \`${file.replace(/[`\r\n]/gu, "")}\`. ${NEXT_STEP[group]}\n`;

/** @param {StepOptions} options */
async function applyPlan({ github, writer, core, env, readStandards, createProver, sleep }) {
  const target = await readTarget({ github, core, env });
  const { repo, log } = target;
  if (!writer) throw new RepositoryFailure("no write token was given");
  writer.log = SILENT;
  /** @type {MergePlan} */
  const plan = JSON.parse(fs.readFileSync(env.PLAN_FILE, "utf8"));
  const { counts } = plan;
  /** @param {number} number @param {() => Promise<unknown>} action */
  const attempt = async (number, action) => {
    try {
      await action();
    } catch (error) {
      log.warning(`#${number}: ${describeApiFailure("a GitHub API call", error)}.`);
      counts.failed += 1;
    }
  };
  for (const planned of plan.disarms) {
    await attempt(planned.number, () => disarmPlanned({ ...target, planned, writer }));
  }
  if (plan.merges.length + plan.closes.length > 0) {
    const rules = await readRules({ target, env, readStandards, createProver });
    for (const planned of plan.merges) {
      await attempt(planned.number, async () => {
        const outcome = await mergePlanned({ ...target, ...rules, planned, writer, sleep });
        counts[outcome] += 1;
      });
    }
    for (const planned of plan.closes) {
      await attempt(planned.number, () =>
        closePlanned({ ...target, ...rules, planned, writer, sleep }),
      );
    }
  }
  for (const comment of plan.comments) {
    await attempt(comment.number, () =>
      writer.rest.issues.createComment({
        ...repo,
        issue_number: comment.number,
        body: listedPathBody(comment),
      }),
    );
  }
  warnOfUncheckedPulls(core, target);
  await reportCounts({ core, repository: env.REPOSITORY, counts, dryRun: false });
  return counts;
}

/** @param {FleetEnvironment} env @returns {FleetEnvironment} */
function withOptions(env) {
  const options = JSON.parse(env.OPTIONS_JSON || "{}");
  return {
    ...env,
    APP_SLUG: options["app-slug"],
    DRY_RUN: String(options["dry-run"]),
    SESSION_PULL_REQUESTS: String(options["session-pull-requests"]),
  };
}

/** @template Result @param {JobClients} options @param {() => Promise<Result>} action */
async function reportFailure({ core, env }, action) {
  try {
    return await action();
  } catch (error) {
    const kind = error instanceof Error ? error.name : "error";
    core.setFailed(
      `${env.REPOSITORY}: ${error instanceof RepositoryFailure ? error.message : `stopped on an unexpected ${kind}`}.`,
    );
    return undefined;
  }
}

/** @template Result @param {(options: StepOptions) => Promise<Result>} step */
const withDefaults =
  (step) =>
  /** @param {JobClients & Partial<StepOptions>} options */
  ({
    readStandards = readStandardsPolicy,
    createProver = createReviewProver,
    sleep = wait,
    ...options
  }) =>
    reportFailure(options, () => step({ readStandards, createProver, sleep, ...options }));

const runEvaluation = withDefaults(planRepository);
const runPlan = withDefaults(applyPlan);

/** @param {Omit<JobClients, "writer"> & { getOctokit: (token: string) => GitHubClient }} options */
async function runOperation({ getOctokit, env, ...options }) {
  const { OPERATION, WRITE_TOKEN } = env;
  const operation = { list: listTargets, evaluate: runEvaluation, merge: runPlan }[OPERATION];
  const writer = WRITE_TOKEN ? getOctokit(WRITE_TOKEN) : undefined;
  return operation({ ...options, writer, env: withOptions(env) });
}

module.exports = { runOperation };
