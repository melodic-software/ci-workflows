import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import {
  ensureOpenPullRequest,
  isRestrictedPath,
  upsertStickyComment,
} from "#automation-core/code-hosting";
import {
  collectPendingBatchCommits,
  readLatestSimplifyCheckpoint,
} from "./automation-simplify-checkpoint.mjs";
import {
  isPrivateRepoWithoutReadToken,
  withBoundedRetry,
} from "./automation-work-queue.mjs";

const COMMIT_FILES_PER_PAGE = 100;
const COMMIT_FILES_MAX_PAGES = 3;
const PR_FILES_MAX_PAGES = 5;
const SIMPLIFY_STICKY_MARKER = "<!-- automation-simplify-code -->";

function splitTargets(raw) {
  return String(raw || "")
    .split(/[\r\n,]+/u)
    .map((v) => v.trim())
    .filter(Boolean);
}

function writeJson(file, value) {
  if (!file) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function computeElapsedHours(lastTimestampIso, nowMs) {
  const lastMs = lastTimestampIso ? Date.parse(lastTimestampIso) : Number.NaN;
  if (!Number.isFinite(lastMs) || lastMs > nowMs) return 0;
  return Math.floor((nowMs - lastMs) / 3_600_000);
}

async function preparePrSimplifyContext({
  github,
  repo,
  prNumber,
  explicitHeadSha,
}) {
  const prRes = await withBoundedRetry(() =>
    github.rest.pulls.get({ ...repo, pull_number: prNumber }),
  );
  const pr = prRes.data;
  const repoFull = `${repo.owner}/${repo.repo}`;
  const sameRepo =
    pr.head?.repo?.full_name === repoFull &&
    pr.base?.repo?.full_name === repoFull;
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
    for (const file of batch) {
      if (typeof file?.filename === "string" && file.filename !== "") {
        changedFiles.push(file.filename);
      }
    }
    if (batch.length < COMMIT_FILES_PER_PAGE) break;
  }
  const headSha = explicitHeadSha || String(pr.head?.sha || "").trim();
  return {
    baseBranch: String(pr.base?.ref || "main"),
    targetBranch: String(pr.head?.ref || ""),
    headSha,
    commits: [{ sha: headSha, title: String(pr.title || `PR #${prNumber}`) }],
    changedFiles: [...new Set(changedFiles)].sort(),
    changedFilesTruncated:
      changedFiles.length >= PR_FILES_MAX_PAGES * COMMIT_FILES_PER_PAGE,
    mergesSinceLastRun: 1,
    commitsSinceLastRun: 1,
    hoursSinceLastRun: 0,
    hasPriorRun: true,
    hasOpenSimplifyPr: false,
  };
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
  let collectedViaCompare = false;
  if (
    windowCommits.length > 0 &&
    headSha &&
    typeof github.rest?.repos?.compareCommitsWithBasehead === "function"
  ) {
    const compareBase = checkpoint?.commitSha || "";
    if (compareBase && compareBase !== headSha) {
      try {
        const compared = await withBoundedRetry(() =>
          github.rest.repos.compareCommitsWithBasehead({
            ...context.repo,
            basehead: `${compareBase}...${headSha}`,
            per_page: 1,
          }),
        );
        const files = Array.isArray(compared.data?.files)
          ? compared.data.files
          : [];
        for (const file of files) {
          if (typeof file?.filename === "string" && file.filename !== "") {
            changedFiles.add(file.filename);
          }
        }
        if (files.length >= 300) {
          changedFilesTruncated = true;
        }
        collectedViaCompare = true;
      } catch {
        collectedViaCompare = false;
      }
    }
  }
  if (!collectedViaCompare && windowCommits.length > 0) {
    const batchSize = 6;
    for (let i = 0; i < windowCommits.length; i += batchSize) {
      const batch = windowCommits.slice(i, i + batchSize);
      await Promise.all(
        batch.map(async (entry) => {
          for (let page = 1; page <= COMMIT_FILES_MAX_PAGES; page += 1) {
            const detail = await withBoundedRetry(() =>
              github.rest.repos.getCommit({
                ...context.repo,
                ref: entry.sha,
                per_page: COMMIT_FILES_PER_PAGE,
                page,
              }),
            );
            const files = Array.isArray(detail.data?.files)
              ? detail.data.files
              : [];
            for (const file of files) {
              if (typeof file?.filename === "string" && file.filename !== "") {
                changedFiles.add(file.filename);
              }
            }
            if (files.length < COMMIT_FILES_PER_PAGE) break;
            if (page === COMMIT_FILES_MAX_PAGES) changedFilesTruncated = true;
          }
        }),
      );
    }
  }
  let hasOpenSimplifyPr = false;
  if (privateBrokerless) {
    core?.info?.(
      "Skipping open chore/simplify-batch PR check on private repository because OIDC broker inputs were omitted (workflow permissions omit pull-requests: read).",
    );
  } else {
    const openPrs = await withBoundedRetry(() =>
      github.rest.pulls.list({
        ...context.repo,
        state: "open",
        head: `${context.repo.owner}:chore/simplify-batch`,
        per_page: 1,
      }),
    );
    hasOpenSimplifyPr = openPrs.data.length > 0;
  }
  return {
    baseBranch,
    targetBranch: "chore/simplify-batch",
    headSha,
    commits: windowCommits,
    changedFiles: [...changedFiles].sort(),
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
      : changedFiles.filter((file) => !isRestrictedPath(file));
  return {
    changedFiles: publishable.length === 0 ? targets : publishable,
    restrictedOmitted:
      requestedTargets.length +
      changedFiles.length -
      targets.length -
      publishable.length,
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
  const targets = requestedTargets.filter(
    (target) => !isRestrictedPath(target),
  );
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

/** Open/reuse batch simplify PR or update sticky `<!-- automation-simplify-code -->` PR comment. */
export async function publishSimplifyResult({
  github,
  context,
  core,
  env = process.env,
}) {
  const prRaw = String(env.PR_NUMBER || "").trim();
  let prNumber = /^[1-9][0-9]*$/u.test(prRaw) ? prRaw : "";
  const pushed = env.PUSHED === "true";
  const canPublishWithToken = env.HAS_WRITE_TOKEN !== "false";
  const branch = String(env.TARGET_BRANCH || "").trim();
  const baseBranch = String(env.BASE_BRANCH || "main").trim() || "main";
  const body =
    env.PR_BODY_FILE && fs.existsSync(env.PR_BODY_FILE)
      ? fs.readFileSync(env.PR_BODY_FILE, "utf8")
      : "";
  const sticky =
    env.STICKY_COMMENT_FILE && fs.existsSync(env.STICKY_COMMENT_FILE)
      ? fs.readFileSync(env.STICKY_COMMENT_FILE, "utf8")
      : "";

  if (!canPublishWithToken) {
    core?.info?.(
      "Skipping PR branch creation and sticky comment publication because OIDC broker inputs were omitted (workflow permissions are read-only contents: read).",
    );
  } else {
    if (!prNumber && pushed && branch) {
      const pr = await ensureOpenPullRequest({
        github,
        repo: context.repo,
        head: branch,
        base: baseBranch,
        title: "chore(simplify): simplify recent changes",
        body: body || "No related issue: periodic code simplification.",
        retry: withBoundedRetry,
      });
      prNumber = String(pr.number);
    }

    if (prNumber && sticky) {
      await upsertStickyComment({
        github,
        repo: context.repo,
        issueNumber: Number(prNumber),
        body: sticky,
        markers: [SIMPLIFY_STICKY_MARKER],
      });
    }
  }
  let checkpointPath = "";
  const outcome = String(env.SIMPLIFY_OUTCOME || "").toLowerCase();
  const skipUnpushedDryRunCheckpoint =
    !canPublishWithToken && outcome === "changes-proposed" && !pushed;
  if (
    !prRaw &&
    !skipUnpushedDryRunCheckpoint &&
    env.CHECKPOINT_FILE &&
    /^[0-9a-f]{40}$/u.test(env.HEAD_SHA || "")
  ) {
    const status =
      pushed || outcome === "changes-proposed"
        ? "opened"
        : outcome === "clean"
          ? "clean"
          : env.FAILURE_CLASS === "max-turns"
            ? "max-turns"
            : "failed";
    writeJson(env.CHECKPOINT_FILE, {
      headSha: String(env.HEAD_SHA).trim().toLowerCase(),
      status,
      recordedAt: new Date().toISOString(),
    });
    checkpointPath = env.CHECKPOINT_FILE;
  }
  core.setOutput("checkpoint-path", checkpointPath);
  core.setOutput("pr-number", prNumber);
}
