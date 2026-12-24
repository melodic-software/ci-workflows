"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { describeApiFailure } = require(
  path.join(__dirname, "..", "_shared", "describe-api-failure.cjs"),
);
const { fileRefusal } = require("./changed-files.cjs");
const {
  DEPENDABOT_ID,
  listPrComments,
  readBasePolicy,
  readStandardsPolicy,
  resolvePolicyInputs,
} = require("./gate.cjs");
const { findListedPath, readPathRules } = require("./merge-paths.cjs");
const { holdReason, labelReason, readPullFacts } = require("./pull-facts.cjs");
const {
  CI_STATUS,
  MERGE_STRATEGIES,
  createMergeOps,
  isApp,
  mergePull,
  skipReason,
} = require("./queue.cjs");

const REPOSITORY = /^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)$/u;
const OWN_MERGE_PATH = /^(?:release\/|version-bump\/|chore\/standards-sync$)/u;
const WORKFLOWS = ".github/workflows/";
// https://docs.github.com/en/rest/commits/commits#compare-two-commits
const MAX_COMPARED_FILES = 300;
const LISTED_PATH_MARKER = "<!-- central-merge-listed-path -->";
const NEXT_STEP = {
  owner: "This file decides who gets access, so the repository owner merges it.",
  session: "A session that did not write it merges it by hand after its reviews pass.",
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

async function read(operation, fn) {
  try {
    return await fn();
  } catch (error) {
    throw new RepositoryFailure(describeApiFailure(operation, error));
  }
}

const isDependabot = (pull) => pull.user?.id === DEPENDABOT_ID;

const listOpenPulls = (github, repo) =>
  github.paginate(github.rest.pulls.list, {
    ...repo,
    state: "open",
    per_page: 100,
  });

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

async function listTargets({ github, core, env }) {
  const { names, failure } = parseRepositories(env.REPOSITORIES, env.OWNER);
  if (failure) {
    core.setFailed(failure);
    return;
  }
  const sessions = env.SESSION_PULL_REQUESTS === "true";
  const include = [];
  for (const repository of names) {
    const [, owner, repo] = REPOSITORY.exec(repository);
    let open;
    try {
      const pulls = await listOpenPulls(github, { owner, repo });
      open = (sessions ? pulls : pulls.filter(isDependabot)).length;
      core.info(`${repository}: ${open} open ${sessions ? "" : "Dependabot "}pull request(s).`);
    } catch (error) {
      core.warning(
        `${repository}: ${describeApiFailure("list pull requests", error)}; its own job tries again.`,
      );
    }
    if (open !== 0) include.push({ repository, name: repo });
  }
  core.setOutput("matrix", JSON.stringify({ include }));
  core.setOutput("has-work", String(include.length > 0));
}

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
  if (policy.failure) return { strategy, failure: policy.failure };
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

function readTrustedIds(actorsFile) {
  try {
    const { actors } = JSON.parse(fs.readFileSync(actorsFile, "utf8"));
    return new Set(actors.map((actor) => actor.id));
  } catch {
    throw new RepositoryFailure("the trusted-actors list could not be read");
  }
}

function selectCandidates({ pulls, policy, sessions }) {
  if (!sessions || policy.failure) return pulls.filter(isDependabot);
  const trusted = readTrustedIds(policy.actorsFile);
  return pulls.filter(
    (pull) =>
      isDependabot(pull) || (trusted.has(pull.user?.id) && !OWN_MERGE_PATH.test(pull.head.ref)),
  );
}

const UNREADABLE_REVIEWS = "its review runs cannot be read";

function readGhFailure(error) {
  const output = String(error.stderr ?? "");
  const status = Number(/\bHTTP (\d{3})\b/u.exec(output)?.[1]);
  return {
    status: status || undefined,
    refused: [401, 403].includes(status) && !/rate limit/iu.test(output),
  };
}

async function createReviewProver({ env, fullName, branch, isPublic }) {
  const token = env.REVIEW_TOKEN || (isPublic ? env.READ_TOKEN : "");
  if (!token) return undefined;
  const load = (file) =>
    import(pathToFileURL(path.join(__dirname, "..", "_review-verdict", file)).href);
  const { createGhClient } = await load("gh-client.mjs");
  const { proveReviewed } = await load("verify-verdict.mjs");
  const gh = createGhClient({
    env: { ...process.env, GH_TOKEN: token },
    stdio: ["ignore", "pipe", "pipe"],
  });
  return (pr, actorsFile) => async () => {
    try {
      return proveReviewed({
        gh,
        repository: fullName,
        pull: {
          number: pr.number,
          headSha: pr.head.sha,
          headRef: pr.head.ref,
          headRepo: pr.head.repo?.full_name,
          createdAt: pr.created_at,
        },
        baseRef: branch,
        trustedActorsFile: actorsFile,
        isDependabot: isDependabot(pr),
      });
    } catch (error) {
      const { status, refused } = readGhFailure(error);
      if (refused) return UNREADABLE_REVIEWS;
      throw Object.assign(new Error("gh failed", { cause: error }), { status });
    }
  };
}

function armedByOther(pr, appSlug) {
  const armer = pr.auto_merge?.enabled_by;
  if (!pr.auto_merge || isApp(armer?.login, appSlug)) return "";
  return isDependabot(pr) && armer?.type === "Bot" ? "" : "someone else turned on its auto-merge";
}

const armedByBot = (pr, appSlug) =>
  isDependabot(pr) && Boolean(pr.auto_merge) && !armedByOther(pr, appSlug);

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

async function judgePaths({ github, repo, branch, rules, pr, facts }) {
  if (rules.failure) return { reason: rules.failure };
  const { changedFiles } = facts;
  const target = { github, repo, branch, headSha: pr.head.sha };
  const changes = await readChanges({ ...target, changedFiles });
  if (changes.failure) return { reason: changes.failure };
  const listed = await findListedPath({ ...target, ...changes, rules });
  if (listed) {
    return {
      listed,
      refused: true,
      reason: `the job never merges a change to ${listed.path}`,
    };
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

async function judgePull({ pr, ...target }) {
  const { github, repo, branch, policy, appSlug, sleep } = target;
  if (policy.failure) return { reason: policy.failure, refused: true };
  const facts = await readPullFacts({ github, repo, pr, sleep });
  const hold = holdReason(facts, { branch, pr }) || armedByOther(pr, appSlug);
  if (hold && !armedByBot(pr, appSlug)) return { reason: hold };
  const held = labelReason(facts);
  if (held) return { reason: held, refused: true };
  const refusal = await gateReason({ pr, ...target });
  if (refusal) return { reason: refusal, refused: true };
  const verdict = await judgePaths({ ...target, pr, facts });
  return hold && !verdict.refused ? { reason: hold } : verdict;
}

async function hasListedPathComment({ github, repo, pr, appSlug }) {
  const comments = await listPrComments({
    github,
    context: { repo },
    pullNumber: pr.number,
  })();
  return comments.some(
    (comment) =>
      comment.user?.login === `${appSlug}[bot]` && comment.body?.startsWith(LISTED_PATH_MARKER),
  );
}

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
  log.notice(`#${number} left alone: ${verdict.reason}.`);
  plan.unreadable ||= verdict.reason.endsWith(UNREADABLE_REVIEWS);
  plan.counts.skipped += 1;
  if (verdict.refused && armedByBot(pr, target.appSlug)) {
    if (dryRun) {
      log.notice(`Dry run: would turn off the auto-merge of #${number}.`);
    }
    plan.disarms.push({ number, headSha });
  }
}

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

async function readTarget({ github, core, env }) {
  const [, owner, name] = REPOSITORY.exec(env.REPOSITORY);
  const repo = { owner, repo: name };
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
  };
}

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
  if (policy.failure) {
    core.warning(
      `${repository}: no pull request can merge: ${isPublic ? policy.failure : "its rules or its Dependabot policy do not allow it"}.`,
    );
  }
  const pulls = selectCandidates({
    pulls: await read("list pull requests", () => listOpenPulls(github, repo)),
    policy,
    sessions: env.SESSION_PULL_REQUESTS === "true",
  });
  if (rules.failure && pulls.length > 0) {
    core.warning(`${repository}: no pull request can merge: ${rules.failure}.`);
  }
  const plan = {
    merges: [],
    comments: [],
    disarms: [],
    workflows: false,
    unreadable: !canProve && pulls.length > 0,
    counts: { queued: 0, skipped: 0, failed: 0 },
  };
  for (const pr of pulls) {
    try {
      await planPull({
        ...target,
        plan,
        pr,
        policy,
        rules,
        prove,
        dryRun,
        sleep,
      });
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
  const writes = plan.merges.length + plan.disarms.length;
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

function createQueueOps(writer) {
  const ops = createMergeOps(writer);
  return { ...ops, armQueue: ops.enqueue };
}

async function mergePlanned({ planned, writer, ...target }) {
  const { github, repo, branch, policy, appSlug, log, sleep } = target;
  const { number, headSha } = planned;
  const { data } = await github.rest.pulls.get({
    ...repo,
    pull_number: number,
  });
  const pr = { ...data, head: { ...data.head, sha: headSha } };
  const verdict = await judgePull({ pr, ...target });
  const reason = verdict.merge
    ? holdReason(await readPullFacts({ github, repo, pr, sleep }), {
        branch,
        pr,
      })
    : verdict.reason;
  if (reason) {
    log.notice(`#${pr.number} left alone after all: ${reason}.`);
    return "skipped";
  }
  return mergePull({
    ops: createQueueOps(writer),
    core: log,
    pr,
    strategy: policy.strategy,
    appSlug,
  });
}

async function disarmPlanned({ planned, writer, github, repo, appSlug, log }) {
  const { data: pr } = await github.rest.pulls.get({
    ...repo,
    pull_number: planned.number,
  });
  if (pr.head.sha !== planned.headSha || !armedByBot(pr, appSlug)) return;
  await createMergeOps(writer).disarm(pr.node_id);
  log.notice(`Turned off the auto-merge of #${pr.number}.`);
}

const listedPathBody = ({ path: file, group }) =>
  `${LISTED_PATH_MARKER}\nThe central merge job leaves this pull request open, because it changes \`${file.replace(/[`\r\n]/gu, "")}\`. ${NEXT_STEP[group]}\n`;

async function applyPlan({ github, writer, core, env, readStandards, createProver, sleep }) {
  const target = await readTarget({ github, core, env });
  const { repo, log } = target;
  writer.log = SILENT;
  const plan = JSON.parse(fs.readFileSync(env.PLAN_FILE, "utf8"));
  const { counts } = plan;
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
  const rules =
    plan.merges.length > 0 ? await readRules({ target, env, readStandards, createProver }) : {};
  for (const planned of plan.merges) {
    await attempt(planned.number, async () => {
      const outcome = await mergePlanned({
        ...target,
        ...rules,
        planned,
        writer,
        sleep,
      });
      counts[outcome] += 1;
    });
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
  await reportCounts({
    core,
    repository: env.REPOSITORY,
    counts,
    dryRun: false,
  });
  return counts;
}

function withOptions(env) {
  const options = JSON.parse(env.OPTIONS_JSON || "{}");
  return {
    ...env,
    APP_SLUG: options["app-slug"],
    DRY_RUN: String(options["dry-run"]),
    SESSION_PULL_REQUESTS: String(options["session-pull-requests"]),
  };
}

const wait = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

async function reportFailure({ core, env }, action) {
  try {
    return await action();
  } catch (error) {
    core.setFailed(
      `${env.REPOSITORY}: ${error instanceof RepositoryFailure ? error.message : `stopped on an unexpected ${error?.name ?? "error"}`}.`,
    );
    return undefined;
  }
}

const withDefaults =
  (step) =>
  ({
    readStandards = readStandardsPolicy,
    createProver = createReviewProver,
    sleep = wait,
    ...options
  }) =>
    reportFailure(options, () => step({ readStandards, createProver, sleep, ...options }));

const runEvaluation = withDefaults(planRepository);
const runPlan = withDefaults(applyPlan);

async function runOperation({ getOctokit, env, ...options }) {
  const { OPERATION, WRITE_TOKEN } = env;
  const operation = {
    list: listTargets,
    evaluate: runEvaluation,
    merge: runPlan,
  }[OPERATION];
  const writer = WRITE_TOKEN ? getOctokit(WRITE_TOKEN) : undefined;
  return operation({ ...options, writer, env: withOptions(env) });
}

module.exports = { runOperation };
