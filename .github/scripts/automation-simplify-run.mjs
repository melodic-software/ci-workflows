import process from "node:process";

import { isRefusedByPublisher } from "#automation-core/code-hosting";
import { compareCodeUnits } from "#automation-core/types";

import {
  hasOpenLanePullRequest,
  listFilenames,
  publishLanePullRequest,
  splitTargets,
  writeJson,
} from "./automation-periodic-lane.mjs";
import {
  collectPendingBatchCommits,
  readLatestSimplifyCheckpoint,
} from "./automation-simplify-checkpoint.mjs";
import { isPrivateRepoWithoutReadToken, withBoundedRetry } from "./automation-work-queue.mjs";

const COMMIT_FILES_PER_PAGE = 100;
const COMMIT_FILES_MAX_PAGES = 3;
const PR_FILES_MAX_PAGES = 5;
const SIMPLIFY_STICKY_MARKER = "<!-- automation-simplify-code -->";

function computeElapsedHours(lastTimestampIso, nowMs) {
  const lastMs = lastTimestampIso ? Date.parse(lastTimestampIso) : Number.NaN;
  if (!Number.isFinite(lastMs) || lastMs > nowMs) return 0;
  return Math.floor((nowMs - lastMs) / 3_600_000);
}

async function preparePrSimplifyContext({ github, repo, prNumber, explicitHeadSha }) {
  const prRes = await withBoundedRetry(() =>
    github.rest.pulls.get({ ...repo, pull_number: prNumber }),
  );
  const pr = prRes.data;
  const repoFull = `${repo.owner}/${repo.repo}`;
  const sameRepo = pr.head?.repo?.full_name === repoFull && pr.base?.repo?.full_name === repoFull;
  if (!sameRepo) {
    throw new Error(`PR #${prNumber} originates from a fork; skipping.`);
  }
  const changedFiles = [];
  for (let page = 1; page <= PR_FILES_MAX_PAGES; page += 1) {
    const filesRes = await withBoundedRetry(() =>
      github.rest.pulls.listFiles({
        ...repo,
        pull_number: prNumber,
        per_page: COMMIT_FILES_PER_PAGE,
        page,
      }),
    );
    const batch = filesRes.data || [];
    changedFiles.push(...listFilenames(batch));
    if (batch.length < COMMIT_FILES_PER_PAGE) break;
  }
  const headSha = explicitHeadSha || String(pr.head?.sha || "").trim();
  return {
    baseBranch: String(pr.base?.ref || "main"),
    targetBranch: String(pr.head?.ref || ""),
    headSha,
    commits: [{ sha: headSha, title: String(pr.title || `PR #${prNumber}`) }],
    changedFiles: [...new Set(changedFiles)].sort(compareCodeUnits),
    changedFilesTruncated: changedFiles.length >= PR_FILES_MAX_PAGES * COMMIT_FILES_PER_PAGE,
    mergesSinceLastRun: 1,
    commitsSinceLastRun: 1,
    hoursSinceLastRun: 0,
    hasPriorRun: true,
    hasOpenSimplifyPr: false,
  };
}

async function listCommitFiles({ github, repo, sha }) {
  const names = [];
  for (let page = 1; page <= COMMIT_FILES_MAX_PAGES; page += 1) {
    const detail = await withBoundedRetry(() =>
      github.rest.repos.getCommit({ ...repo, ref: sha, per_page: COMMIT_FILES_PER_PAGE, page }),
    );
    const files = Array.isArray(detail.data?.files) ? detail.data.files : [];
    names.push(...listFilenames(files));
    if (files.length < COMMIT_FILES_PER_PAGE) return { names, isTruncated: false };
  }
  return { names, isTruncated: true };
}

async function prepareBatchSimplifyContext({
  github,
  context,
  core,
  baseBranch,
  explicitHeadSha,
  privateBrokerless,
  now,
}) {
  const checkpoint = await readLatestSimplifyCheckpoint({
    github,
    context,
    core,
    baseBranch,
    now,
  });
  const pending = await collectPendingBatchCommits({
    github,
    repo: context.repo,
    baseBranch,
    checkpoint,
    withRetry: withBoundedRetry,
  });
  const headSha = explicitHeadSha || pending.headSha;
  const windowCommits = pending.contextCommits;
  const changedFiles = new Set();
  let changedFilesTruncated = pending.totalPendingCount > windowCommits.length;
  const batchSize = 6;
  for (let i = 0; i < windowCommits.length; i += batchSize) {
    const batch = windowCommits.slice(i, i + batchSize);
    await Promise.all(
      batch.map(async ({ sha }) => {
        const { names, isTruncated } = await listCommitFiles({ github, repo: context.repo, sha });
        for (const name of names) changedFiles.add(name);
        changedFilesTruncated ||= isTruncated;
      }),
    );
  }
  const hasOpenSimplifyPr = await hasOpenLanePullRequest({
    github,
    context,
    core,
    branch: "chore/simplify-batch",
    privateBrokerless,
  });
  return {
    baseBranch,
    targetBranch: "chore/simplify-batch",
    headSha,
    commits: windowCommits,
    changedFiles: [...changedFiles].sort(compareCodeUnits),
    changedFilesTruncated,
    mergesSinceLastRun: pending.totalPendingCount,
    commitsSinceLastRun: pending.totalPendingCount,
    hoursSinceLastRun: computeElapsedHours(
      pending.lastTimestampIso || pending.oldestPendingTimestampIso,
      now(),
    ),
    hasPriorRun: pending.lastTimestampIso !== "",
    hasOpenSimplifyPr,
  };
}

/** Drop the files the publisher refuses, without widening a request that named only those. */
function selectPublishableFiles({ requestedTargets, targets, changedFiles }) {
  const publishable =
    requestedTargets.length > 0 && targets.length === 0
      ? []
      : changedFiles.filter((file) => !isRefusedByPublisher(file));
  return {
    changedFiles: publishable.length === 0 ? targets : publishable,
    restrictedOmitted:
      requestedTargets.length + changedFiles.length - targets.length - publishable.length,
  };
}

/** Collect lifecycle-agnostic simplification targets and change window. */
export async function prepareSimplifyContext({
  github,
  context,
  core,
  env = process.env,
  now = () => Date.now(),
}) {
  const prRaw = String(env.PR_NUMBER || "").trim();
  const prNumber = /^[1-9][0-9]*$/u.test(prRaw) ? Number(prRaw) : 0;
  const baseBranch = String(env.BASE_BRANCH || "main").trim() || "main";
  const explicitHeadSha = String(env.HEAD_SHA || "").trim();
  const requestedTargets = splitTargets(env.TARGETS);
  const targets = requestedTargets.filter((target) => !isRefusedByPublisher(target));
  const scope = String(env.SCOPE || "").trim();
  const privateBrokerless = await isPrivateRepoWithoutReadToken({
    github,
    context,
    env,
  });
  if (prNumber > 0 && privateBrokerless) {
    throw new Error(
      "Private repositories require broker-url and broker-audience to read pull requests because simplify-code workflow permissions omit pull-requests: read.",
    );
  }
  const state =
    prNumber > 0
      ? await preparePrSimplifyContext({
          github,
          repo: context.repo,
          prNumber,
          explicitHeadSha,
        })
      : await prepareBatchSimplifyContext({
          github,
          context,
          core,
          baseBranch,
          explicitHeadSha,
          privateBrokerless,
          now,
        });
  const { changedFiles, restrictedOmitted } = selectPublishableFiles({
    requestedTargets,
    targets,
    changedFiles: state.changedFiles,
  });
  core?.info?.(
    `Left out ${restrictedOmitted} target or changed file(s) the publisher refuses to change.`,
  );
  const artifactName = `automation-simplify-context-${env.RUN_ID}-${env.RUN_ATTEMPT}`;
  writeJson(env.CONTEXT_FILE, {
    kind: "code-simplification",
    pr_number: prNumber > 0 ? prNumber : null,
    base_branch: state.baseBranch,
    head_sha: state.headSha,
    scope: scope || null,
    targets,
    commits: state.commits,
    changed_files: changedFiles,
    changed_files_truncated: state.changedFilesTruncated,
    restricted_files_omitted: restrictedOmitted,
  });
  writeJson(env.PLAN_PAYLOAD_FILE, {
    mode: "plan",
    prNumber,
    explicitHeadSha,
    targets,
    scope,
    manualDispatch: env.EVENT_NAME === "workflow_dispatch",
    mergesSinceLastRun: state.mergesSinceLastRun,
    commitsSinceLastRun: state.commitsSinceLastRun,
    hoursSinceLastRun: state.hoursSinceLastRun,
    hasPriorRun: state.hasPriorRun,
    hasOpenSimplifyPr: state.hasOpenSimplifyPr,
    changedFiles,
  });
  core.setOutput("head-sha", state.headSha);
  core.setOutput("base-branch", state.baseBranch);
  core.setOutput("target-branch", state.targetBranch);
  core.setOutput("artifact-name", artifactName);
}

const SIMPLIFY_LANE = {
  publication: "PR branch creation",
  branch: "",
  title: "chore(simplify): simplify recent changes",
  emptyBody: "No related issue: periodic code simplification.",
  marker: SIMPLIFY_STICKY_MARKER,
};

function readCheckpointStatus(env, outcome) {
  if (env.PUSHED === "true" || outcome === "changes-proposed") return "opened";
  if (outcome === "clean") return "clean";
  return env.FAILURE_CLASS === "max-turns" ? "max-turns" : "failed";
}

function writeCheckpoint(env) {
  const outcome = String(env.SIMPLIFY_OUTCOME || "").toLowerCase();
  const isUnpushedDryRun =
    env.HAS_WRITE_TOKEN === "false" && outcome === "changes-proposed" && env.PUSHED !== "true";
  const hasHead = /^[0-9a-f]{40}$/u.test(env.HEAD_SHA || "");
  if (isUnpushedDryRun || !env.CHECKPOINT_FILE || !hasHead) return "";
  writeJson(env.CHECKPOINT_FILE, {
    headSha: env.HEAD_SHA,
    status: readCheckpointStatus(env, outcome),
    recordedAt: new Date().toISOString(),
  });
  return env.CHECKPOINT_FILE;
}

/** Open/reuse batch simplify PR or update sticky `<!-- automation-simplify-code -->` PR comment. */
export async function publishSimplifyResult({ github, context, core, env = process.env }) {
  const prRaw = String(env.PR_NUMBER || "").trim();
  const prNumber = await publishLanePullRequest({
    github,
    repo: context.repo,
    core,
    env,
    prNumber: /^[1-9][0-9]*$/u.test(prRaw) ? prRaw : "",
    lane: SIMPLIFY_LANE,
  });
  core.setOutput("checkpoint-path", prRaw ? "" : writeCheckpoint(env));
  core.setOutput("pr-number", prNumber);
}
