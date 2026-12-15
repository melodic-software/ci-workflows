"use strict";

const fs = require("node:fs");

const PR_REVIEW_THREADS_QUERY =
  "query($owner: String!, $repo: String!, $number: Int!, $cursor: String) { repository(owner: $owner, name: $repo) { pullRequest(number: $number) { reviewThreads(first: 100, after: $cursor) { pageInfo { hasNextPage endCursor } nodes { id isResolved isOutdated path comments(first: 1) { nodes { body author { __typename login } } } } } } } }";
const MAX_REVIEW_THREAD_PAGES = 20;

const RESOLVE_REVIEW_THREAD_MUTATION = `
  mutation($threadId: ID!) {
    resolveReviewThread(input: { threadId: $threadId }) {
      thread { id isResolved }
    }
  }
`;

async function fetchPrMetadataAndThreads({
  github,
  context,
  core,
  env = process.env,
}) {
  const pullNumber = Number(env.PR_NUMBER);
  const pr = (
    await github.rest.pulls.get({ ...context.repo, pull_number: pullNumber })
  ).data;
  const repoFull = `${context.repo.owner}/${context.repo.repo}`;
  const apiSameRepo = Boolean(
    pr.head?.repo?.full_name === repoFull &&
      pr.base?.repo?.full_name === repoFull &&
      String(pr.head?.repo?.id ?? "") ===
        String(env.GITHUB_REPOSITORY_ID ?? "") &&
      pr.head?.repo?.id === pr.base?.repo?.id,
  );
  const eventSameRepo =
    env.EVENT_HAS_PR !== "true" ||
    (env.EVENT_HEAD_REPO_FULL_NAME === repoFull &&
      String(env.EVENT_HEAD_REPO_ID ?? "") ===
        String(env.GITHUB_REPOSITORY_ID ?? ""));
  core.setOutput("is-same-repo", String(apiSameRepo && eventSameRepo));
  const isDependabot =
    String(pr.user?.login || "").toLowerCase() === "dependabot[bot]";
  core.setOutput("is-dependabot", String(isDependabot));
  fs.writeFileSync(
    env.META_FILE,
    JSON.stringify({
      pullNumber,
      baseSha: pr.base?.sha || "",
      baseRef: pr.base?.ref || "main",
      title: pr.title || "",
      body: pr.body || "",
      commitsCount: pr.commits || 1,
      commitsTruncated: (pr.commits || 0) > 250,
    }),
    "utf8",
  );
  if (isDependabot) {
    const commits = await github.paginate(github.rest.pulls.listCommits, {
      ...context.repo,
      pull_number: pullNumber,
      per_page: 100,
    });
    fs.writeFileSync(
      env.DEPENDABOT_FILE,
      JSON.stringify({
        repository: repoFull,
        pr: {
          authorLogin: pr.user?.login || "",
          authorId: pr.user?.id,
          title: pr.title || "",
          body: pr.body || "",
          headSha: env.HEAD_SHA,
          headRef: pr.head?.ref || "",
        },
        commits: commits.map((c) => ({
          sha: c.sha,
          authorId: c.author?.id,
          authorLogin: c.author?.login || "",
          committerId: c.committer?.id,
          verified: c.commit?.verification?.verified === true,
          verificationReason: c.commit?.verification?.reason || "",
          message: c.commit?.message || "",
        })),
        commitsTruncated: commits.length !== (pr.commits || 0),
      }),
      "utf8",
    );
  }
  core.setOutput(
    "context-artifact",
    `factory-pr-context-${pullNumber}-${env.RUN_ATTEMPT}`,
  );
  core.setOutput(
    "threads-artifact",
    `factory-pr-threads-${pullNumber}-${env.RUN_ATTEMPT}`,
  );
  core.setOutput(
    "shard-artifact-prefix",
    `factory-pr-shard-${pullNumber}-${env.RUN_ATTEMPT}`,
  );
  const rawThreads = [];
  let cursor = null;
  for (let page = 0; page < MAX_REVIEW_THREAD_PAGES; page += 1) {
    const gql = await github.graphql(PR_REVIEW_THREADS_QUERY, {
      owner: context.repo.owner,
      repo: context.repo.repo,
      number: pullNumber,
      cursor,
    });
    const conn = gql?.repository?.pullRequest?.reviewThreads;
    rawThreads.push(...(conn?.nodes || []));
    if (!conn?.pageInfo?.hasNextPage || !conn?.pageInfo?.endCursor) break;
    cursor = conn.pageInfo.endCursor;
  }
  const threads = rawThreads.map((t) => {
    const first = t.comments?.nodes?.[0] || {};
    return {
      id: String(t.id),
      authorLogin: first.author?.login || "",
      authorType: first.author?.__typename || "User",
      body: first.body || "",
      path: t.path || "",
      isOutdated: Boolean(t.isOutdated),
      resolved: Boolean(t.isResolved),
    };
  });
  fs.writeFileSync(env.THREADS_FILE, JSON.stringify({ threads }), "utf8");
}

async function publishPrVerdict({ github, context, core, env = process.env }) {
  const reduced = JSON.parse(env.REDUCED_JSON || "{}");
  let resolvedCount = 0;

  if (env.CTX_RESULT === "success") {
    const autoIds = JSON.parse(env.AUTO_RESOLVE_IDS || "[]");
    for (const threadId of autoIds) {
      if (typeof threadId !== "string" || threadId === "") continue;
      try {
        const res = await github.graphql(RESOLVE_REVIEW_THREAD_MUTATION, {
          threadId,
        });
        if (res?.resolveReviewThread?.thread?.isResolved) resolvedCount += 1;
      } catch (error) {
        core.info(`Could not resolve thread ${threadId}: ${error.message}`);
      }
    }
  }

  const codeVerdict = String(reduced.codeVerdict || "fail");
  const codeProvenance = String(reduced.codeProvenance || "");
  const secVerdict = String(reduced.securityVerdict || "fail");
  const secProvenance = String(reduced.securityProvenance || "");
  const secSkipReason = String(reduced.securitySkipReason || "");
  const specStatus = String(reduced.specStatus || "hold");
  const specProvenance = String(reduced.specProvenance || "");
  const verifyHold = Boolean(reduced.verifyHold);
  const outcome = String(reduced.pipelineOutcome || "fail");
  const reasons = Array.isArray(reduced.failureReasons)
    ? reduced.failureReasons
    : [];
  const holdReasons = Array.isArray(reduced.holdReasons)
    ? reduced.holdReasons
    : [];

  core.setOutput("code-review-verdict", codeVerdict);
  core.setOutput("security-review-verdict", secVerdict);
  core.setOutput("spec-verify-status", specStatus);
  core.setOutput("verify-hold", String(verifyHold));
  core.setOutput("auto-resolved-threads", String(resolvedCount));
  core.setOutput("pipeline-outcome", outcome);

  const stageStatus =
    outcome === "pass" ? "pass" : outcome === "hold" ? "hold" : "fail";
  const summaryFindings = Array.isArray(reduced.findingsSummary)
    ? reduced.findingsSummary
    : [];
  const codeMetric = codeProvenance
    ? `${codeVerdict} (${reduced.codeFindingsCount ?? 0} finding(s), provenance: ${codeProvenance})`
    : `${codeVerdict} (${reduced.codeFindingsCount ?? 0} finding(s))`;
  const secMetric =
    secVerdict === "skip" && secSkipReason
      ? `skip (reason: ${secSkipReason})`
      : secProvenance
        ? `${secVerdict} (${reduced.securityFindingsCount ?? 0} finding(s), provenance: ${secProvenance})`
        : `${secVerdict} (${reduced.securityFindingsCount ?? 0} finding(s))`;
  fs.writeFileSync(
    env.SUMMARY_PAYLOAD,
    JSON.stringify({
      stageId: `factory-pr-pipeline (PR #${env.PR_NUMBER})`,
      status: stageStatus,
      summary:
        reasons.length > 0
          ? reasons.join("; ")
          : holdReasons.length > 0
            ? holdReasons.join("; ")
            : `Pipeline ${outcome} at ${(env.HEAD_SHA || "").slice(0, 7)}`,
      metrics: {
        headSha: (env.HEAD_SHA || "").slice(0, 7),
        diffCoverage: `${env.COVERAGE_MODE || "full"} (${env.SHARD_COUNT || "1"} shard(s))`,
        mergeRisk: `${env.RISK_TIER || "unknown"} (${env.RISK_SCORE || "0"}/100, escalated=${env.RISK_ESC || "false"})`,
        dependabotTier:
          env.DEPENDABOT_TIER && env.DEPENDABOT_TIER !== "not-dependabot"
            ? `${env.DEPENDABOT_TIER}${env.DEPENDABOT_REASONS ? ` (${env.DEPENDABOT_REASONS})` : ""}`
            : "n/a",
        codeReview: codeMetric,
        securityReview: secMetric,
        specVerify: specProvenance
          ? `${specStatus} (verifyHold=${verifyHold}, provenance: ${specProvenance})`
          : `${specStatus} (verifyHold=${verifyHold})`,
        botThreadsResolved: `${resolvedCount} (invariant-protected: ${env.INVARIANT_COUNT || "0"})`,
        pipelineOutcome: outcome,
      },
    }),
    "utf8",
  );

  const prNum = Number(env.PR_NUMBER || "0");
  if (
    Number.isInteger(prNum) &&
    prNum > 0 &&
    env.COMMENT_OUT &&
    fs.existsSync(env.COMMENT_OUT)
  ) {
    try {
      const marker = "<!-- factory-pr-pipeline-verdict -->";
      const comments =
        env.COMMENTS_FILE && fs.existsSync(env.COMMENTS_FILE)
          ? JSON.parse(fs.readFileSync(env.COMMENTS_FILE, "utf8"))
          : await github.paginate(github.rest.issues.listComments, {
              ...context.repo,
              issue_number: prNum,
              per_page: 100,
            });
      const existing = comments.find(
        (c) =>
          c.user?.type === "Bot" &&
          c.user?.login === "github-actions[bot]" &&
          typeof c.body === "string" &&
          c.body.includes(marker),
      );
      const headRef = String(
        env.HEAD_REF || context?.payload?.pull_request?.head?.ref || "",
      );
      if (
        existing ||
        headRef.startsWith("version-bump/") ||
        outcome !== "pass" ||
        summaryFindings.length > 0 ||
        codeProvenance !== "" ||
        secProvenance !== "" ||
        specProvenance !== "" ||
        secSkipReason !== "" ||
        (Array.isArray(reduced.advisoryReasons) &&
          reduced.advisoryReasons.length > 0)
      ) {
        const body = fs.readFileSync(env.COMMENT_OUT, "utf8");
        if (existing) {
          await github.rest.issues.updateComment({
            ...context.repo,
            comment_id: existing.id,
            body,
          });
        } else {
          await github.rest.issues.createComment({
            ...context.repo,
            issue_number: prNum,
            body,
          });
        }
      }
    } catch (error) {
      core.warning(`Could not publish verdict PR comment: ${error.message}`);
    }
  }

  if (reduced.shouldSetFailed || outcome === "fail") {
    core.setFailed(
      reasons.length > 0
        ? `Factory PR Pipeline failed: ${reasons.join("; ")}`
        : "Factory PR Pipeline failed (fail-closed gate triggered).",
    );
  }
}

module.exports = { fetchPrMetadataAndThreads, publishPrVerdict };
