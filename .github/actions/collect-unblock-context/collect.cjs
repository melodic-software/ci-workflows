"use strict";

const fs = require("node:fs");
const {
  baseBotLogin,
  createCodexRequestCheck,
  isCodex,
  isTrustedAccount,
  readTrustedList,
} = require("./codex-request.mjs");

const MARKER_BOTS = new Set(["github-actions", "melodic-automation-lanes"]);
const FAILING_CONCLUSIONS = new Set(["failure", "timed_out", "action_required"]);
const JOB_URL_RE = /\/job\/(\d+)(?:[/?#]|$)/u;
const RED_MAIN_REVERT_BRANCH_RE = /^red-main-revert\/[0-9a-f]{7,40}$/u;
const BREAK_GLASS_LABELS = new Set(["break-glass"]);
const REVIEW_CHECK_NAME_RE =
  /(?:^| \/ )(?:Publish Pipeline Verdict|CI Status|(?:Review Code|Review Security|Verify Spec|Assess Merge Risk) \/ .+)$/u;
const CHECKS_PER_PAGE = 100;
const MAX_CHECK_PAGES = 10;
const MAX_ENRICHED_CHECKS = 5;
const MAX_LOG_BYTES = 65536;
const MIN_ANNOTATION_CHARS_TO_SKIP_LOG = 200;

const PR_UNBLOCK_CONTEXT_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    defaultBranchRef { name }
    pullRequest(number: $number) {
      id state isDraft isCrossRepository headRefOid headRefName baseRefName
      mergeable mergeStateStatus isInMergeQueue
      autoMergeRequest { mergeMethod }
      author { __typename login }
      headRepository { nameWithOwner }
      baseRepository { nameWithOwner }
      labels(first: 50) { pageInfo { hasNextPage } nodes { name } }
      commits(last: 100) {
        nodes {
          commit {
            oid
            committedDate
            authoredDate
            messageHeadline
            author { name user { login } }
          }
        }
      }
      reviewThreads(first: 100) {
        pageInfo { hasNextPage }
        nodes {
          id isResolved path line
          comments(first: 1) { nodes { author { __typename login ... on User { databaseId } } authorAssociation body pullRequestReview { submittedAt } } }
        }
      }
    }
  }
}`;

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

function isTrustedFeedback({ id, login, isBot, association, feedbackBots, people = new Set() }) {
  return (
    isTrustedAccount({ id, association }, people) ||
    (Boolean(isBot) && feedbackBots.has(baseBotLogin(login)))
  );
}

function isTrustedMarker(comment) {
  return comment?.user?.type === "Bot" && MARKER_BOTS.has(baseBotLogin(comment?.user?.login));
}

function countPushedRounds(commitNodes, prNumber) {
  const headline = `fix(unblock): remediate PR #${prNumber} failures`;
  return (commitNodes || []).filter(
    ({ commit }) =>
      MARKER_BOTS.has(baseBotLogin(commit?.author?.user?.login)) &&
      commit.messageHeadline === headline,
  ).length;
}

function extractHeadCommitMetadata(commitNodes, headSha, configuredBots = new Set()) {
  const nodes = Array.isArray(commitNodes) ? commitNodes : [];
  const normalizedHead = String(headSha || "")
    .trim()
    .toLowerCase();
  const matched =
    (normalizedHead
      ? nodes.find(
          (entry) =>
            String(entry?.commit?.oid || "")
              .trim()
              .toLowerCase() === normalizedHead,
        )
      : undefined) || nodes[nodes.length - 1];
  const commit = matched?.commit;
  if (!commit) {
    return {
      headCommitTimestamp: "",
      headCommitAuthorLogin: "",
      headCommitAuthorIsBot: false,
    };
  }
  const userLogin = String(commit.author?.user?.login || "").trim();
  const authorName = String(commit.author?.name || "").trim();
  const authorLogin = userLogin || authorName;
  const baseLogin = baseBotLogin(authorLogin);
  const headCommitAuthorIsBot =
    /\[bot\]$/iu.test(authorLogin) ||
    MARKER_BOTS.has(baseLogin) ||
    baseLogin === "dependabot" ||
    baseLogin === "renovate" ||
    configuredBots.has(baseLogin);
  return {
    headCommitTimestamp: String(commit.committedDate || commit.authoredDate || "").trim(),
    headCommitAuthorLogin: authorLogin,
    headCommitAuthorIsBot,
  };
}

function parseOptionalCooldownMinutes(rawValue) {
  const trimmed = String(rawValue ?? "").trim();
  if (trimmed === "" || !/^\d+$/u.test(trimmed)) return undefined;
  return Number.parseInt(trimmed, 10);
}

function filterUnresolvedThreads(rawThreads, { configuredBots, feedbackBots, people }) {
  return (rawThreads || [])
    .filter((thread) => {
      if (!thread || thread.isResolved) return false;
      const first = thread.comments?.nodes?.[0];
      return isTrustedFeedback({
        id: first?.author?.databaseId,
        login: first?.author?.login,
        isBot: first?.author?.__typename === "Bot",
        association: first?.authorAssociation,
        feedbackBots,
        people,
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
        autoResolvable: authorIsBot && configuredBots.has(botLogin) && !MARKER_BOTS.has(botLogin),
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

async function listPaged({ readPage, onCapped }) {
  const items = new Map();
  for (let page = 1; page <= MAX_CHECK_PAGES; page += 1) {
    const pageItems = await readPage({ per_page: CHECKS_PER_PAGE, page });
    for (const item of pageItems) items.set(item.id ?? item, item);
    if (pageItems.length < CHECKS_PER_PAGE) break;
    if (page === MAX_CHECK_PAGES) onCapped(items.size);
  }
  return [...items.values()];
}

const listCheckRuns = ({ github, repo, core, headSha }) =>
  listPaged({
    readPage: async (paging) => {
      const { data } = await github.rest.checks.listForRef({
        ...repo,
        ref: headSha,
        ...paging,
      });
      return data.check_runs || [];
    },
    onCapped: (count) => core.info(`Read the first ${count} check runs of ${headSha}.`),
  });

const listWorkflowRunJobs = ({ github, repo, core, runId }) =>
  listPaged({
    readPage: async (paging) => {
      const { data } = await github.rest.actions.listJobsForWorkflowRun({
        ...repo,
        run_id: runId,
        ...paging,
      });
      return data.jobs || [];
    },
    onCapped: (count) => core.info(`Read the first ${count} jobs of workflow run ${runId}.`),
  });

const isReviewCheck = ({ name }) => REVIEW_CHECK_NAME_RE.test(String(name || ""));

const selectFailing = (checks) =>
  checks
    .filter(({ conclusion }) => FAILING_CONCLUSIONS.has(String(conclusion || "")))
    .sort((a, b) => Number(isReviewCheck(a)) - Number(isReviewCheck(b)));

function summarizeFailedJobSteps(job) {
  const failedSteps = (job?.steps || [])
    .filter((step) => FAILING_CONCLUSIONS.has(String(step?.conclusion || "")))
    .map((step) => String(step?.name || "").trim())
    .filter(Boolean);
  return failedSteps.length > 0 ? `Failed steps: ${failedSteps.join(", ")}` : "";
}

async function enrichFailingChecks({ rawFailed, github, repo, core, source }) {
  let enrichedCount = 0;
  const failingChecks = [];

  for (const check of rawFailed) {
    const outputSummary = String(check.output?.summary || "").trim();
    const outputTitle = String(check.output?.title || "").trim();
    let excerpt = outputSummary || outputTitle;
    let annotations = [];
    let rawLog = "";

    const needsLogEnrichment = outputSummary === "";
    if (needsLogEnrichment && enrichedCount < MAX_ENRICHED_CHECKS) {
      const urlMatch = JOB_URL_RE.exec(String(check.details_url || ""));
      const numericId =
        Number.isSafeInteger(Number(check.id)) && Number(check.id) > 0 ? Number(check.id) : null;
      const jobId = urlMatch ? Number.parseInt(urlMatch[1], 10) : numericId;
      const isActionsCheck = String(check.app?.slug || "").toLowerCase() === "github-actions";

      if (numericId || (isActionsCheck && jobId)) {
        enrichedCount += 1;
        if (numericId && github.rest.checks?.listAnnotations) {
          try {
            const annRes = await github.rest.checks.listAnnotations({
              ...repo,
              check_run_id: numericId,
              per_page: 25,
            });
            annotations = (Array.isArray(annRes.data) ? annRes.data : []).filter(
              (ann) => !isActionsCheck || ann?.annotation_level !== "notice",
            );
          } catch (err) {
            core.info(`Check annotations fetch skipped for ${check.name}: ${err.message || err}`);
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
            const logRes = await github.rest.actions.downloadJobLogsForWorkflowRun({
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

async function collectFailingChecks({ github, repo, core, headSha, source }) {
  const rawFailed = selectFailing(await listCheckRuns({ github, repo, core, headSha }));
  return await enrichFailingChecks({ rawFailed, github, repo, core, source });
}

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
      core.info(`merge_group check lookup skipped for ${cleanFailedSha}: ${err.message || err}`);
    }
  }

  const cleanRunId = String(failedRunId || "").trim();
  const parsedRunId = /^\d+$/u.test(cleanRunId) ? Number(cleanRunId) : Number.NaN;
  if (
    Number.isSafeInteger(parsedRunId) &&
    parsedRunId > 0 &&
    github.rest.actions?.listJobsForWorkflowRun
  ) {
    try {
      const jobs = await listWorkflowRunJobs({
        github,
        repo,
        core,
        runId: parsedRunId,
      });
      const rawFailed = selectFailing(jobs).map((job) => ({
        id: job.id,
        name: job.name || "job",
        conclusion: job.conclusion,
        app: { slug: "github-actions" },
        details_url: job.html_url || "",
        output: { title: "", summary: "" },
        _fallbackExcerpt: summarizeFailedJobSteps(job),
      }));
      return await enrichFailingChecks({
        rawFailed,
        github,
        repo,
        core,
        source: "merge_group",
      });
    } catch (err) {
      core.info(`merge_group job lookup skipped for run ${parsedRunId}: ${err.message || err}`);
    }
  }

  return [];
}

function selectLatestChangesRequestedReviews(allReviews, feedbackBots, people) {
  const latestByReviewer = new Map();
  for (const review of allReviews || []) {
    if (
      !isTrustedFeedback({
        id: review.user?.id,
        login: review.user?.login,
        isBot: review.user?.type === "Bot",
        association: review.author_association,
        feedbackBots,
        people,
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
      (review) => review.state === "CHANGES_REQUESTED" && String(review.body || "").trim() !== "",
    )
    .slice(-5)
    .map((review) => ({
      severity: "changes-requested",
      message: review.body || "",
    }));
}

function inferPipelineOutcome({ inputPipelineOutcome, failingChecks, reviewFindings }) {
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
    ["active-author-cooldown-minutes", "ACTIVE_AUTHOR_COOLDOWN_MINUTES"],
  ];
  for (const [optKey, envKey] of map) {
    if (
      (merged[envKey] === undefined || merged[envKey] === "") &&
      Object.hasOwn(parsed, optKey) &&
      parsed[optKey] !== undefined &&
      parsed[optKey] !== null
    ) {
      merged[envKey] =
        typeof parsed[optKey] === "string" ? parsed[optKey] : JSON.stringify(parsed[optKey]);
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
      .sort((a, b) => String(b?.completed_at || "").localeCompare(String(a?.completed_at || "")));
    const latest = completed[0];
    if (!latest) return "unknown";
    const conclusion = String(latest.conclusion || "").toLowerCase();
    if (conclusion === "success") return "green";
    if (FAILING_CONCLUSIONS.has(conclusion)) return "red";
    return "unknown";
  } catch (err) {
    core.info(`Base branch CI Status check skipped for ${ref}: ${err.message || err}`);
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
  return hasLabel || RED_MAIN_REVERT_BRANCH_RE.test(String(headRef || "").trim());
}

async function keepRequestedCodexReviews({ threads, reviews, authorLogin, ...source }) {
  if (authorLogin === "dependabot[bot]") return { threads, reviews };
  const refusalOf = createCodexRequestCheck(source);
  const keep = async (items, read) => {
    const kept = [];
    for (const item of items) {
      const { name, login, isBot, submittedAt } = read(item);
      const refusal = isCodex({ login: baseBotLogin(login), isBot })
        ? await refusalOf(submittedAt)
        : "";
      if (refusal) source.core.info(`Left out Codex ${name}: ${refusal}`);
      else kept.push(item);
    }
    return kept;
  };
  return {
    threads: await keep(threads, (thread) => {
      const first = thread?.comments?.nodes?.[0];
      return {
        name: `thread ${thread?.id}`,
        login: thread?.isResolved ? "" : first?.author?.login,
        isBot: first?.author?.__typename === "Bot",
        submittedAt: first?.pullRequestReview?.submittedAt,
      };
    }),
    reviews: await keep(reviews, (review) => ({
      name: `review ${review.id}`,
      login: review.state === "CHANGES_REQUESTED" ? review.user?.login : "",
      isBot: review.user?.type === "Bot",
      submittedAt: review.submitted_at,
    })),
  };
}

async function collectUnblockContext({ github, context, core, env }) {
  const effectiveEnv = resolveCollectEnv(env);
  const prNumber = Number.parseInt(effectiveEnv.PR_NUMBER || "", 10);
  const maxRounds = Number.parseInt(effectiveEnv.MAX_ROUNDS || "3", 10);
  const payloadFile = effectiveEnv.EVAL_PAYLOAD_FILE;

  if (!Number.isInteger(prNumber) || prNumber <= 0) {
    fs.writeFileSync(payloadFile, JSON.stringify({ unblockEnabled: false }), "utf8");
    core.setOutput("head-sha", "");
    core.setOutput("head-ref", "");
    core.setOutput("base-ref", "");
    return;
  }

  if (effectiveEnv.UNBLOCK_ENABLED === "false") {
    fs.writeFileSync(
      payloadFile,
      JSON.stringify({
        unblockEnabled: false,
        failingChecks: [],
        comments: [],
        reviewFindings: [],
        unresolvedThreads: [],
      }),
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

  const defaultBranch = gql.repository?.defaultBranchRef?.name || baseRef;
  if (baseRef !== defaultBranch) {
    core.info(
      `Left pull request ${prNumber} alone: it targets ${baseRef} and not ${defaultBranch}, so it gets no review yet.`,
    );
    fs.writeFileSync(payloadFile, JSON.stringify({ unblockEnabled: false }), "utf8");
    return;
  }

  const configuredBots = parseConfiguredBots(effectiveEnv.REVIEWERS_TRUSTED_BOTS);
  const feedbackBots = new Set([...MARKER_BOTS, ...configuredBots]);
  const trustedList = readTrustedList(effectiveEnv, (message) => core.warning(message));
  const people = trustedList.humans;

  const allComments = await github.paginate(github.rest.issues.listComments, {
    ...context.repo,
    issue_number: prNumber,
    per_page: 100,
  });
  const comments = allComments.filter(isTrustedMarker).map((comment) => ({
    body: comment.body || "",
    authorLogin: comment.user.login,
  }));

  const allReviews = headSha
    ? await github.paginate(github.rest.pulls.listReviews, {
        ...context.repo,
        pull_number: prNumber,
        per_page: 100,
      })
    : [];
  const requested = await keepRequestedCodexReviews({
    threads: pr?.reviewThreads?.nodes || [],
    reviews: allReviews,
    authorLogin,
    github,
    repo: context.repo,
    core,
    prNumber,
    comments: allComments,
    trustedList,
  });
  const unresolvedThreads = filterUnresolvedThreads(requested.threads, {
    configuredBots,
    feedbackBots,
    people,
  });

  const failedHeadSha = String(effectiveEnv.FAILED_HEAD_SHA || "").trim();
  const failedRunId = String(effectiveEnv.FAILED_RUN_ID || "").trim();
  const mergeGroupBaseSha = String(effectiveEnv.MERGE_GROUP_BASE_SHA || "").trim();
  const staleBaseSync = String(effectiveEnv.STALE_BASE_SYNC || "").trim();
  const conflictAction = String(effectiveEnv.CONFLICT_ACTION || "").trim();

  let failingChecks = [];
  const reviewFindings = selectLatestChangesRequestedReviews(
    requested.reviews,
    feedbackBots,
    people,
  );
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
  }

  const pipelineOutcome = inferPipelineOutcome({
    inputPipelineOutcome: effectiveEnv.INPUT_PIPELINE_OUTCOME,
    failingChecks,
    reviewFindings,
  });

  const labels = (pr?.labels?.nodes || []).map((label) => label?.name || "").filter(Boolean);
  const headCommitMeta = extractHeadCommitMetadata(pr?.commits?.nodes, headSha, configuredBots);
  const activeAuthorCooldownMinutes = parseOptionalCooldownMinutes(
    effectiveEnv.ACTIVE_AUTHOR_COOLDOWN_MINUTES,
  );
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
      headCommitTimestamp: headCommitMeta.headCommitTimestamp,
      headCommitAuthorLogin: headCommitMeta.headCommitAuthorLogin,
      headCommitAuthorIsBot: headCommitMeta.headCommitAuthorIsBot,
      ...(activeAuthorCooldownMinutes === undefined ? {} : { activeAuthorCooldownMinutes }),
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
  extractHeadCommitMetadata,
  filterUnresolvedThreads,
  inferPipelineOutcome,
  isBreakGlassPullRequest,
  isTrustedFeedback,
  isTrustedMarker,
  parseConfiguredBots,
  resolveCollectEnv,
  selectLatestChangesRequestedReviews,
});
