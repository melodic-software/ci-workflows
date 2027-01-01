import fs from "node:fs";

import {
  findLatestTrustedStickyComment,
  listIssueComments,
  upsertIssueComment,
} from "#automation-core/code-hosting";
import { renderStageStepSummary } from "#automation-core/presentation";
import { describeOutage, describeUnreviewed } from "#automation-core/types";

import {
  formatProvenanceSuffix,
  PIPELINE_OUTCOME,
  resolveReviewStageStatus,
  TRUSTED_VERDICT_MARKERS,
  withReviewHoldRecord,
} from "./automation-pr-review-holds.mjs";

const RESOLVE_REVIEW_THREAD_MUTATION = `
  mutation($threadId: ID!) {
    resolveReviewThread(input: { threadId: $threadId }) {
      thread { id isResolved }
    }
  }
`;

export async function resolveBotThreads(github, core, env) {
  let resolvedCount = 0;

  if (env.CTX_RESULT === "success") {
    const autoIds = JSON.parse(env.AUTO_RESOLVE_IDS || "[]");
    for (const threadId of autoIds) {
      if (typeof threadId !== "string" || threadId === "") continue;
      try {
        const res = await github.graphql(RESOLVE_REVIEW_THREAD_MUTATION, { threadId });
        if (res?.resolveReviewThread?.thread?.isResolved) resolvedCount += 1;
      } catch (error) {
        core.info(`Could not resolve thread ${threadId}: ${error.message}`);
      }
    }
  }
  return resolvedCount;
}

export function publishReviewOutputs(core, reduced, resolvedCount) {
  const codeVerdict = String(reduced.codeVerdict || "fail");
  const codeProvenance = String(reduced.codeProvenance || "");
  const secVerdict = String(reduced.securityVerdict || "fail");
  const secProvenance = String(reduced.securityProvenance || "");
  const secSkipReason = String(reduced.securitySkipReason || "");
  const specStatus = String(reduced.specStatus || "hold");
  const specProvenance = String(reduced.specProvenance || "");
  const verifyHold = Boolean(reduced.verifyHold);
  const outcome = String(reduced.pipelineOutcome || "fail");
  const reasons = Array.isArray(reduced.failureReasons) ? reduced.failureReasons : [];
  const holdReasons = Array.isArray(reduced.holdReasons) ? reduced.holdReasons : [];

  core.setOutput("code-review-verdict", codeVerdict);
  core.setOutput("security-review-verdict", secVerdict);
  core.setOutput("spec-verify-status", specStatus);
  core.setOutput("verify-hold", String(verifyHold));
  core.setOutput("auto-resolved-threads", String(resolvedCount));
  core.setOutput("pipeline-outcome", outcome);

  const codeMetric = `${codeVerdict} (${reduced.codeFindingsCount ?? "unknown"} finding(s)${formatProvenanceSuffix(codeProvenance)})`;
  const secMetric =
    secVerdict === "skip" && secSkipReason
      ? `skip (reason: ${secSkipReason})`
      : `${secVerdict} (${reduced.securityFindingsCount ?? "unknown"} finding(s)${formatProvenanceSuffix(secProvenance)})`;
  const specMetric = `${specStatus} (verifyHold=${verifyHold}${formatProvenanceSuffix(specProvenance)})`;
  return {
    outcome,
    reasons,
    holdReasons,
    waiting: reduced.waiting,
    resolvedCount,
    codeProvenance,
    secProvenance,
    specProvenance,
    secSkipReason,
    codeMetric,
    secMetric,
    specMetric,
  };
}

export function writeReviewSummary(env, verdict) {
  const { outcome, reasons, holdReasons, resolvedCount, waiting } = verdict;
  const stageStatus = resolveReviewStageStatus(outcome);
  const summaryInput = {
    stageId: `review-pull-request (PR #${env.PR_NUMBER})`,
    status: stageStatus,
    summary:
      reasons.length > 0
        ? reasons.join("; ")
        : holdReasons.length > 0
          ? holdReasons.join("; ")
          : waiting
            ? describeUnreviewed(describeOutage(waiting))
            : `Review ${outcome} at ${(env.HEAD_SHA || "").slice(0, 7)}`,
    metrics: {
      ...reviewContextMetrics(env),
      codeReview: verdict.codeMetric,
      securityReview: verdict.secMetric,
      specVerify: verdict.specMetric,
      botThreadsResolved: `${resolvedCount} (invariant-protected: ${env.INVARIANT_COUNT || ""})`,
      pipelineOutcome: outcome,
    },
  };
  if (env.SUMMARY_PAYLOAD) {
    fs.writeFileSync(env.SUMMARY_PAYLOAD, JSON.stringify(summaryInput), "utf8");
  }
  if (env.WRITE_STEP_SUMMARY === "true" && env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `${renderStageStepSummary(summaryInput)}\n`, "utf8");
  }
}

function reviewContextMetrics(env) {
  return {
    headSha: (env.HEAD_SHA || "").slice(0, 7),
    diffCoverage: `${env.COVERAGE_MODE || "full"} (${env.PARTITION_COUNT || "1"} partition(s))`,
    mergeRisk: `${env.RISK_TIER || "unknown"} (${env.RISK_SCORE || "0"}/100, escalated=${env.RISK_ESC || "false"})`,
    dependabotTier:
      env.DEPENDABOT_TIER && env.DEPENDABOT_TIER !== "not-dependabot"
        ? `${env.DEPENDABOT_TIER}${env.DEPENDABOT_REASONS ? ` (${env.DEPENDABOT_REASONS})` : ""}`
        : "n/a",
  };
}

export async function publishVerdictComment({ target, context, env, reduced, verdict, hold }) {
  const { github, core, prNum } = target;
  const { outcome, codeProvenance, secProvenance, specProvenance, secSkipReason } = verdict;
  const summaryFindings = Array.isArray(reduced.findingsSummary) ? reduced.findingsSummary : [];
  let loadedComments = null;
  if (env.COMMENT_OUT && fs.existsSync(env.COMMENT_OUT)) {
    try {
      const comments =
        env.COMMENTS_FILE && fs.existsSync(env.COMMENTS_FILE)
          ? JSON.parse(fs.readFileSync(env.COMMENTS_FILE, "utf8"))
          : await listIssueComments({ github, repo: context.repo, issueNumber: prNum });
      loadedComments = comments;
      const existing = findLatestTrustedStickyComment({
        comments,
        markers: TRUSTED_VERDICT_MARKERS,
      });
      const headRef = String(env.HEAD_REF || context?.payload?.pull_request?.head?.ref || "");
      if (
        existing ||
        headRef.startsWith("version-bump/") ||
        outcome !== PIPELINE_OUTCOME.PASS ||
        summaryFindings.length > 0 ||
        codeProvenance !== "" ||
        secProvenance !== "" ||
        specProvenance !== "" ||
        secSkipReason !== "" ||
        reduced.hasUnseenFileLines ||
        reduced.codexAdvisory ||
        (Array.isArray(reduced.advisoryReasons) && reduced.advisoryReasons.length > 0)
      ) {
        const body = withReviewHoldRecord({
          body: fs.readFileSync(env.COMMENT_OUT, "utf8"),
          previousBody: existing?.body,
          hold,
        });
        await upsertIssueComment({
          github,
          repo: context.repo,
          issueNumber: prNum,
          body,
          existingCommentId: existing?.id ?? null,
          tolerateNotFound: true,
          tolerateForbidden: true,
        });
      }
    } catch (err) {
      core.warning(`Could not post PR verdict comment on #${prNum}: ${err.message}`);
    }
  }
  return loadedComments;
}
