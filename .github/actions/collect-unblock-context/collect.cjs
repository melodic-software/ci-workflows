"use strict";

const fs = require("node:fs");

const FEEDBACK_ASSOC = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
const MARKER_BOTS = new Set(["github-actions", "melodic-automation-lanes"]);
const FAILING_CONCLUSIONS = new Set([
  "failure",
  "timed_out",
  "action_required",
]);
const JOB_URL_RE = /\/job\/(\d+)(?:[/?#]|$)/u;
const RED_MAIN_REVERT_BRANCH_RE = /^red-main-revert\/[0-9a-f]{7,40}$/u;
const BREAK_GLASS_LABELS = new Set(["break-glass", "auto-revert"]);
const REVIEW_CHECK_NAME_RE =
  /(?:^| \/ )(?:Publish Pipeline Verdict|CI Status|(?:Review Code|Review Security|Verify Spec|Classify Merge Risk) \/ .+)$/u;
const CHECKS_PER_PAGE = 100;
const MAX_CHECK_PAGES = 10;
const MAX_ENRICHED_CHECKS = 5;
const MAX_LOG_BYTES = 65536;
const MIN_ANNOTATION_CHARS_TO_SKIP_LOG = 200;

const PR_UNBLOCK_CONTEXT_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      id state isDraft isCrossRepository headRefOid headRefName baseRefName
      mergeable mergeStateStatus isInMergeQueue
      autoMergeRequest { mergeMethod }
      author { __typename login }
      headRepository { nameWithOwner }
      baseRepository { nameWithOwner }
      labels(first: 50) { pageInfo { hasNextPage } nodes { name } }
      commits(last: 100) { nodes { commit { messageHeadline author { user { login } } } } }
      reviewThreads(first: 100) {
        pageInfo { hasNextPage }
        nodes {
          id isResolved path line
          comments(first: 1) { nodes { author { __typename login } authorAssociation body } }
        }
      }
    }
  }
}`;

function baseBotLogin(login) {
  return String(login || "")
    .replace(/\[bot\]$/iu, "")
    .toLowerCase();
}

function parseConfiguredBots(rawJson) {
  let configuredBots = [];
  try {
    const parsed = JSON.parse(rawJson || "[]");
    if (Array.isArray(parsed)) configuredBots = parsed;
  } catch {
    configuredBots = [];
  }
  return new Set(configuredBots.map(baseBotLogin).filter(Boolean));
}

function isTrustedFeedback({ login, isBot, association, feedbackBots }) {
  return (
    FEEDBACK_ASSOC.has(String(association || "").toUpperCase()) ||
    (Boolean(isBot) && feedbackBots.has(baseBotLogin(login)))
  );
}

function isTrustedMarker(comment) {
  return (
    comment?.user?.type === "Bot" &&
    MARKER_BOTS.has(baseBotLogin(comment?.user?.login))
  );
}

/**
 * Rounds that pushed a commit, for pull requests whose rounds left no comment.
 * The headline is the workflow's `commit-headline`; its number leaves out the
 * rounds of a pull request this one is stacked on.
 */
function countPushedRounds(commitNodes, prNumber) {
  const headline = `fix(unblock): remediate PR #${prNumber} failures`;
  return (commitNodes || []).filter(
    ({ commit }) =>
      MARKER_BOTS.has(baseBotLogin(commit?.author?.user?.login)) &&
      commit.messageHeadline === headline,
  ).length;
}

function filterUnresolvedThreads(rawThreads, { configuredBots, feedbackBots }) {
  return (rawThreads || [])
    .filter((thread) => {
      if (!thread || thread.isResolved) return false;
      const first = thread.comments?.nodes?.[0];
      return isTrustedFeedback({
        login: first?.author?.login,
        isBot: first?.author?.__typename === "Bot",
        association: first?.authorAssociation,
        feedbackBots,
      });
    })
    .map((thread) => {
      const first = thread.comments?.nodes?.[0];
      const authorLogin = first?.author?.login || "";
      const botLogin = baseBotLogin(authorLogin);
      const authorIsBot = first?.author?.__typename === "Bot";
      return {
        id: thread.id,
        path: thread.path || "",
        line: thread.line || undefined,
        authorLogin,
        authorIsBot,
        autoResolvable:
          authorIsBot &&
          configuredBots.has(botLogin) &&
          !MARKER_BOTS.has(botLogin),
        body: first?.body || "",
      };
    });
}

function decodeLogPayload(data) {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  return "";
}

async function listCheckRuns({ github, repo, core, headSha }) {
  const checkRuns = new Map();
  for (let page = 1; page <= MAX_CHECK_PAGES; page += 1) {
    const { data } = await github.rest.checks.listForRef({
      ...repo,
      ref: headSha,
      per_page: CHECKS_PER_PAGE,
      page,
    });
    const pageRuns = data.check_runs || [];
    for (const run of pageRuns) checkRuns.set(run.id ?? run, run);
    if (pageRuns.length < CHECKS_PER_PAGE) break;
    if (page === MAX_CHECK_PAGES) {
      core.info(`Read the first ${checkRuns.size} check runs of ${headSha}.`);
    }
  }
  return [...checkRuns.values()];
}

async function listWorkflowRunJobs({ github, repo, core, runId }) {
  const jobs = new Map();
  for (let page = 1; page <= MAX_CHECK_PAGES; page += 1) {
    const { data } = await github.rest.actions.listJobsForWorkflowRun({
      ...repo,
      run_id: runId,
      per_page: CHECKS_PER_PAGE,
      page,
    });
    const pageJobs = data.jobs || [];
    for (const job of pageJobs) jobs.set(job.id ?? job, job);
    if (pageJobs.length < CHECKS_PER_PAGE) break;
    if (page === MAX_CHECK_PAGES) {
      core.info(`Read the first ${jobs.size} jobs of workflow run ${runId}.`);
    }
  }
  return [...jobs.values()];
}

function summarizeFailedJobSteps(job) {
  const failedSteps = (job?.steps || [])
    .filter((step) => FAILING_CONCLUSIONS.has(String(step?.conclusion || "")))
    .map((step) => String(step?.name || "").trim())
    .filter(Boolean);
  return failedSteps.length > 0
    ? `Failed steps: ${failedSteps.join(", ")}`
    : "";
}

async function enrichFailingChecks({ rawFailed, github, repo, core, source }) {
  let enrichedCount = 0;
  const failingChecks = [];

  for (const check of rawFailed) {
    let excerpt = String(
      check.output?.summary || check.output?.title || "",
    ).trim();
    let annotations = [];
    let rawLog = "";

    if (!excerpt && enrichedCount < MAX_ENRICHED_CHECKS) {
      const urlMatch = JOB_URL_RE.exec(String(check.details_url || ""));
      const numericId =
        Number.isSafeInteger(Number(check.id)) && Number(check.id) > 0
          ? Number(check.id)
          : null;
      const jobId = urlMatch ? Number.parseInt(urlMatch[1], 10) : numericId;
      const isActionsCheck =
        String(check.app?.slug || "").toLowerCase() === "github-actions";

      if (numericId || (isActionsCheck && jobId)) {
        enrichedCount += 1;
        if (numericId && github.rest.checks?.listAnnotations) {
          try {
            const annRes = await github.rest.checks.listAnnotations({
              ...repo,
              check_run_id: numericId,
              per_page: 25,
            });
            annotations = (
              Array.isArray(annRes.data) ? annRes.data : []
            ).filter(
              (ann) => !isActionsCheck || ann?.annotation_level !== "notice",
            );
          } catch (err) {
            core.info(
              `Check annotations fetch skipped for ${check.name}: ${err.message || err}`,
            );
          }
        }
        const failureChars = annotations
          .filter((ann) => ann?.annotation_level === "failure")
          .reduce((sum, ann) => sum + String(ann.message || "").length, 0);
        if (
          isActionsCheck &&
          failureChars < MIN_ANNOTATION_CHARS_TO_SKIP_LOG &&
          jobId &&
          github.rest.actions?.downloadJobLogsForWorkflowRun
        ) {
          try {
            const logRes =
              await github.rest.actions.downloadJobLogsForWorkflowRun({
                ...repo,
                job_id: jobId,
              });
            rawLog = decodeLogPayload(logRes.data).slice(-MAX_LOG_BYTES);
          } catch (err) {
            core.info(
              `Job log fetch skipped for ${check.name} (job ${jobId}): ${err.message || err}`,
            );
          }
        }
      }
    }

    if (!excerpt && !rawLog && check._fallbackExcerpt) {
      excerpt = check._fallbackExcerpt;
    }

    failingChecks.push({
      name: check.name || "check",
      conclusion: check.conclusion || "failure",
      excerpt,
      ...(source ? { source } : {}),
      ...(annotations.length > 0 ? { annotations } : {}),
      ...(rawLog ? { rawLog } : {}),
    });
  }

  return failingChecks;
}

/**
 * Failed checks of the head commit, with logs for the first few that need one.
 * Jobs that only report a review or other checks come last: the review's
 * verdict comment is in the worker's `context.json` under `comments`.
 */
async function collectFailingChecks({ github, repo, core, headSha, source }) {
  const isReviewCheck = (check) =>
    REVIEW_CHECK_NAME_RE.test(String(check.name || ""));
  const rawFailed = (await listCheckRuns({ github, repo, core, headSha }))
    .filter((check) => FAILING_CONCLUSIONS.has(String(check.conclusion || "")))
    .sort((a, b) => Number(isReviewCheck(a)) - Number(isReviewCheck(b)));
  return await enrichFailingChecks({ rawFailed, github, repo, core, source });
}

/**
 * Fallback reader for `merge_group` failures when PR-head checks have no
 * failures: reads failing check runs on `failedHeadSha` first, and falls back
 * to failed workflow run jobs on `failedRunId`, tagging results with
 * `source: "merge_group"`.
 */
async function collectMergeGroupFailingChecks({
  github,
  repo,
  core,
  headSha,
  failedHeadSha,
  failedRunId,
}) {
  const cleanFailedSha = String(failedHeadSha || "").trim();
  const cleanHeadSha = String(headSha || "").trim();
  if (
    /^[0-9a-f]{7,40}$/iu.test(cleanFailedSha) &&
    cleanFailedSha.toLowerCase() !== cleanHeadSha.toLowerCase()
  ) {
    try {
      const checks = await collectFailingChecks({
        github,
        repo,
        core,
        headSha: cleanFailedSha,
        source: "merge_group",
      });
      if (checks.length > 0) {
        return checks;
      }
    } catch (err) {
      core.info(
        `merge_group check lookup skipped for ${cleanFailedSha}: ${err.message || err}`,
      );
    }
  }

  const cleanRunId = String(failedRunId || "").trim();
  const parsedRunId = /^\d+$/u.test(cleanRunId)
    ? Number(cleanRunId)
    : Number.NaN;
  if (
    Number.isSafeInteger(parsedRunId) &&
    parsedRunId > 0 &&
    github.rest.actions?.listJobsForWorkflowRun
  ) {
    try {
      const isReviewCheck = (check) =>
        REVIEW_CHECK_NAME_RE.test(String(check.name || ""));
      const jobs = await listWorkflowRunJobs({
        github,
        repo,
        core,
        runId: parsedRunId,
      });
      const rawFailed = jobs
        .filter((job) => FAILING_CONCLUSIONS.has(String(job.conclusion || "")))
        .map((job) => ({
          id: job.id,
          name: job.name || "job",
          conclusion: job.conclusion || "failure",
          app: { slug: "github-actions" },
          details_url: job.html_url || "",
          output: { title: "", summary: "" },
          _fallbackExcerpt: summarizeFailedJobSteps(job),
        }))
        .sort((a, b) => Number(isReviewCheck(a)) - Number(isReviewCheck(b)));
      return await enrichFailingChecks({
        rawFailed,
        github,
        repo,
        core,
        source: "merge_group",
      });
    } catch (err) {
      core.info(
        `merge_group job lookup skipped for run ${parsedRunId}: ${err.message || err}`,
      );
    }
  }

  return [];
}

function selectLatestChangesRequestedReviews(allReviews, feedbackBots) {
  const latestByReviewer = new Map();
  for (const review of allReviews || []) {
    if (
      !isTrustedFeedback({
        login: review.user?.login,
        isBot: review.user?.type === "Bot",
        association: review.author_association,
        feedbackBots,
      })
    ) {
      continue;
    }
    const reviewerKey = String(review.user?.id ?? review.user?.login ?? "");
    if (
      reviewerKey &&
      (review.state === "CHANGES_REQUESTED" ||
        review.state === "APPROVED" ||
        review.state === "DISMISSED")
    ) {
      latestByReviewer.set(reviewerKey, review);
    }
  }
  return [...latestByReviewer.values()]
    .filter(
      (review) =>
        review.state === "CHANGES_REQUESTED" &&
        String(review.body || "").trim() !== "",
    )
    .slice(-5)
    .map((review) => ({
      severity: "changes-requested",
      message: review.body || "",
    }));
}

function inferPipelineOutcome({
  inputPipelineOutcome,
  failingChecks,
  reviewFindings,
}) {
  const explicit = String(inputPipelineOutcome || "")
    .trim()
    .toLowerCase();
  if (explicit) return explicit;
  if (failingChecks.some((check) => /pipeline/iu.test(check.name))) {
    return "fail";
  }
  return reviewFindings.length > 0 ? "hold" : "pass";
}

function resolveCollectEnv(env) {
  const merged = { ...env };
  const raw = String(env.OPTIONS_JSON || "").trim();
  if (!raw) return merged;
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("OPTIONS_JSON must be a JSON object");
  }
  const map = [
    ["unblock-enabled", "UNBLOCK_ENABLED"],
    ["reviewers-trusted-bots", "REVIEWERS_TRUSTED_BOTS"],
    ["max-rounds", "MAX_ROUNDS"],
    ["pipeline-outcome", "INPUT_PIPELINE_OUTCOME"],
    ["trigger-event", "TRIGGER_EVENT"],
    ["failed-run-id", "FAILED_RUN_ID"],
    ["failed-head-sha", "FAILED_HEAD_SHA"],
    ["merge-group-base-sha", "MERGE_GROUP_BASE_SHA"],
    ["stale-base-sync", "STALE_BASE_SYNC"],
    ["conflict-action", "CONFLICT_ACTION"],
  ];
  for (const [optKey, envKey] of map) {
    if (
      (merged[envKey] === undefined || merged[envKey] === "") &&
      Object.hasOwn(parsed, optKey) &&
      parsed[optKey] !== undefined &&
      parsed[optKey] !== null
    ) {
      merged[envKey] =
        typeof parsed[optKey] === "string"
          ? parsed[optKey]
          : JSON.stringify(parsed[optKey]);
    }
  }
  return merged;
}

async function collectBaseBranchHealth({ github, repo, core, baseRef }) {
  const ref = String(baseRef || "").trim();
  if (!ref || typeof github?.rest?.checks?.listForRef !== "function") {
    return "unknown";
  }
  try {
    const { data } = await github.rest.checks.listForRef({
      ...repo,
      ref,
      check_name: "CI Status",
      per_page: 5,
    });
    const completed = (data?.check_runs || [])
      .filter((run) => run?.status === "completed")
      .sort((a, b) =>
        String(b?.completed_at || "").localeCompare(
          String(a?.completed_at || ""),
        ),
      );
    const latest = completed[0];
    if (!latest) return "unknown";
    const conclusion = String(latest.conclusion || "").toLowerCase();
    if (conclusion === "success") return "green";
    if (FAILING_CONCLUSIONS.has(conclusion)) return "red";
    return "unknown";
  } catch (err) {
    core.info(
      `Base branch CI Status check skipped for ${ref}: ${err.message || err}`,
    );
    return "unknown";
  }
}

function isBreakGlassPullRequest({ labels, headRef }) {
  const hasLabel = (labels || []).some((label) =>
    BREAK_GLASS_LABELS.has(
      String(label || "")
        .trim()
        .toLowerCase(),
    ),
  );
  return (
    hasLabel || RED_MAIN_REVERT_BRANCH_RE.test(String(headRef || "").trim())
  );
}

async function collectUnblockContext({ github, context, core, env }) {
  const effectiveEnv = resolveCollectEnv(env);
  const prNumber = Number.parseInt(effectiveEnv.PR_NUMBER || "", 10);
  const maxRounds = Number.parseInt(effectiveEnv.MAX_ROUNDS || "3", 10);
  const payloadFile = effectiveEnv.EVAL_PAYLOAD_FILE;

  if (!Number.isInteger(prNumber) || prNumber <= 0) {
    fs.writeFileSync(
      payloadFile,
      JSON.stringify({ unblockEnabled: false }),
      "utf8",
    );
    core.setOutput("head-sha", "");
    core.setOutput("head-ref", "");
    core.setOutput("base-ref", "");
    return;
  }

  const gql = await github.graphql(PR_UNBLOCK_CONTEXT_QUERY, {
    owner: context.repo.owner,
    repo: context.repo.repo,
    number: prNumber,
  });
  const pr = gql.repository?.pullRequest;
  const prNodeId = String(pr?.id || "").trim();
  const isInMergeQueue = Boolean(pr?.isInMergeQueue);
  const rawAutoMergeMethod = String(pr?.autoMergeRequest?.mergeMethod || "")
    .trim()
    .toUpperCase();
  const autoMergeRequest = pr?.autoMergeRequest
    ? {
        enabled: true,
        mergeMethod:
          rawAutoMergeMethod === "SQUASH" ||
          rawAutoMergeMethod === "MERGE" ||
          rawAutoMergeMethod === "REBASE"
            ? rawAutoMergeMethod
            : "",
      }
    : null;
  const headSha = pr?.headRefOid || "";
  const headRef = pr?.headRefName || "";
  const baseRef = pr?.baseRefName || "";
  const rawAuthorLogin = String(pr?.author?.login || "").trim();
  const authorIsBot = pr?.author?.__typename === "Bot";
  const authorLogin =
    authorIsBot && rawAuthorLogin && !/\[bot\]$/iu.test(rawAuthorLogin)
      ? `${rawAuthorLogin}[bot]`
      : rawAuthorLogin;
  core.setOutput("head-sha", headSha);
  core.setOutput("head-ref", headRef);
  core.setOutput("base-ref", baseRef);

  const configuredBots = parseConfiguredBots(
    effectiveEnv.REVIEWERS_TRUSTED_BOTS,
  );
  const feedbackBots = new Set([...MARKER_BOTS, ...configuredBots]);

  const allComments = await github.paginate(github.rest.issues.listComments, {
    ...context.repo,
    issue_number: prNumber,
    per_page: 100,
  });
  const comments = allComments.filter(isTrustedMarker).map((comment) => ({
    body: comment.body || "",
    authorLogin: comment.user.login,
  }));

  const unresolvedThreads = filterUnresolvedThreads(pr?.reviewThreads?.nodes, {
    configuredBots,
    feedbackBots,
  });

  const failedHeadSha = String(effectiveEnv.FAILED_HEAD_SHA || "").trim();
  const failedRunId = String(effectiveEnv.FAILED_RUN_ID || "").trim();
  const mergeGroupBaseSha = String(
    effectiveEnv.MERGE_GROUP_BASE_SHA || "",
  ).trim();
  const staleBaseSync = String(effectiveEnv.STALE_BASE_SYNC || "").trim();
  const conflictAction = String(effectiveEnv.CONFLICT_ACTION || "").trim();

  let failingChecks = [];
  let reviewFindings = [];
  if (headSha) {
    failingChecks = await collectFailingChecks({
      github,
      repo: context.repo,
      core,
      headSha,
    });
    if (failingChecks.length === 0 && (failedHeadSha || failedRunId)) {
      failingChecks = await collectMergeGroupFailingChecks({
        github,
        repo: context.repo,
        core,
        headSha,
        failedHeadSha,
        failedRunId,
      });
    }
    const allReviews = await github.paginate(github.rest.pulls.listReviews, {
      ...context.repo,
      pull_number: prNumber,
      per_page: 100,
    });
    reviewFindings = selectLatestChangesRequestedReviews(
      allReviews,
      feedbackBots,
    );
  }

  const pipelineOutcome = inferPipelineOutcome({
    inputPipelineOutcome: effectiveEnv.INPUT_PIPELINE_OUTCOME,
    failingChecks,
    reviewFindings,
  });

  const labels = (pr?.labels?.nodes || [])
    .map((label) => label?.name || "")
    .filter(Boolean);
  const baseBranchHealth = await collectBaseBranchHealth({
    github,
    repo: context.repo,
    core,
    baseRef,
  });
  const isBreakGlassPr = isBreakGlassPullRequest({ labels, headRef });

  fs.writeFileSync(
    payloadFile,
    JSON.stringify({
      unblockEnabled: effectiveEnv.UNBLOCK_ENABLED === "true",
      maxRounds: Number.isInteger(maxRounds) ? maxRounds : 3,
      pushedUnblockRounds: countPushedRounds(pr?.commits?.nodes, prNumber),
      prNumber,
      prNodeId,
      headSha,
      headRef,
      baseRef,
      baseBranchHealth,
      isBreakGlassPr,
      mergeable: pr?.mergeable || "UNKNOWN",
      mergeStateStatus: pr?.mergeStateStatus || "UNKNOWN",
      isInMergeQueue,
      autoMergeRequest,
      triggerEvent: effectiveEnv.TRIGGER_EVENT || "",
      failedRunId,
      failedHeadSha,
      mergeGroupBaseSha,
      staleBaseSync,
      conflictAction,
      prState: pr?.state || "",
      authorLogin,
      authorIsBot,
      isDraft: Boolean(pr?.isDraft),
      isCrossRepository: Boolean(pr?.isCrossRepository),
      headRepoFullName: pr?.headRepository?.nameWithOwner || "",
      baseRepoFullName: pr?.baseRepository?.nameWithOwner || "",
      labels,
      labelsTruncated: Boolean(pr?.labels?.pageInfo?.hasNextPage),
      ciStatusFailed: failingChecks.length > 0,
      pipelineOutcome,
      unresolvedThreadCount: unresolvedThreads.length,
      configuredReviewerBots: [...configuredBots],
      failingChecks,
      reviewFindings,
      unresolvedThreads,
      comments,
    }),
    "utf8",
  );
}

module.exports = Object.freeze({
  PR_UNBLOCK_CONTEXT_QUERY,
  baseBotLogin,
  collectBaseBranchHealth,
  collectFailingChecks,
  collectMergeGroupFailingChecks,
  collectUnblockContext,
  countPushedRounds,
  decodeLogPayload,
  filterUnresolvedThreads,
  inferPipelineOutcome,
  isBreakGlassPullRequest,
  isTrustedFeedback,
  isTrustedMarker,
  parseConfiguredBots,
  resolveCollectEnv,
  selectLatestChangesRequestedReviews,
});
