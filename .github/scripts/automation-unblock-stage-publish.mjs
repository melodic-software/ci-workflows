import fs from "node:fs";
import process from "node:process";

import { DEFAULT_MAX_UNBLOCK_ATTEMPTS } from "#automation-core/capabilities/pull-request-unblocking";
import { isTrustedAutomationBotComment } from "#automation-core/code-hosting";

import { mergeHarnessProblems, parseProblemList } from "./automation-harness-problems.mjs";
import { describeOutsideCause } from "./automation-unblock-outside-cause.mjs";
import {
  evaluatePushFailureEscalation,
  FAILED_STATUSES,
  MARKER_HEAD_RE,
  PUSH_FAILURE_MARKER_RE,
  resolveUnblockOutcome,
} from "./automation-unblock-stage-outcome.mjs";

function latestRoundMarker(body, roundMarker, { parseLatestUnblockMarker, ...core }) {
  const { sha, attempt = 0 } = parseLatestUnblockMarker([body]);
  const { attempt: newAttempt = 0 } = parseLatestUnblockMarker([roundMarker]);
  return attempt > newAttempt ? core.formatUnblockRoundMarker(sha, attempt) : roundMarker;
}

function resolveStageOutcomeName(stageStatus, escalationLabel, outsideCause) {
  if (stageStatus === "pass") return "pass";
  if (escalationLabel !== "") return escalationLabel;
  if (outsideCause !== "") return "blocked";
  return stageStatus === "skip" ? "skipped" : "fail";
}

function computeEscalationLabel(status) {
  if (status === "needs-human") return "needs-human";
  if (status === "needs-session" || status === "escalate-max-rounds") return "needs-session";
  return "";
}

function computeStageStatus(status, escalationLabel) {
  if (status === "unblocked") return "pass";
  if (FAILED_STATUSES.has(status)) return "fail";
  return escalationLabel === "" ? "skip" : "hold";
}

function parseStagePublishFlags(env) {
  const resolvedThreadCount = Number.parseInt(env.RESOLVED_THREAD_COUNT, 10);
  const hasPatch = Boolean(env.PATCH_NAME);
  const skippedInMergeQueue = env.SKIPPED_IN_MERGE_QUEUE === "true" && env.PUSHED !== "true";
  const pushFailed = hasPatch && env.PUSHED !== "true" && !skippedInMergeQueue;
  const failureClass = String(env.FAILURE_CLASS || "")
    .trim()
    .toLowerCase();
  const isMaxTurns = env.ELIGIBLE === "true" && failureClass === "max-turns";
  const agentLegFailed =
    env.ELIGIBLE === "true" &&
    env.AGENT_OUTCOME === "failure" &&
    !env.ARTIFACT_NAME &&
    env.PUSHED !== "true" &&
    !pushFailed &&
    !isMaxTurns;
  return {
    prNumber: Number.parseInt(env.PR_NUMBER || "", 10),
    resolvedThreadCount: Number.isFinite(resolvedThreadCount) ? resolvedThreadCount : undefined,
    hasPatch,
    skippedInMergeQueue,
    pushFailed,
    failureClass,
    isMaxTurns,
    agentLegFailed,
    staleBaseVerdict: String(env.STALE_BASE_VERDICT || "").trim(),
    staleBaseCommitSha: String(env.STALE_BASE_COMMIT_SHA || "").trim(),
    staleBaseMessage: String(env.STALE_BASE_MESSAGE || "").trim(),
  };
}

function resolvePublishMarkers({ env, flags, final, existing, isRoundPost, escalationLabel }) {
  const anyFailure = flags.pushFailed || final.closingFailed || flags.agentLegFailed;
  const allowRoundMarker =
    !anyFailure ||
    final.pushFailureCapReached ||
    flags.isMaxTurns ||
    final.outsideCause !== "" ||
    escalationLabel !== "";
  const roundMarker = isRoundPost && allowRoundMarker ? env.MARKER || "" : "";
  const recordedBody = existing?.body ?? "";
  const newFailureHead = MARKER_HEAD_RE.exec(final.pushFailureMarker)?.[1];
  const pushFailureMarkers = (recordedBody.match(PUSH_FAILURE_MARKER_RE) ?? [])
    .filter((marker) => MARKER_HEAD_RE.exec(marker)[1] !== newFailureHead)
    .concat(final.pushFailureMarker || [])
    .join("\n");
  return { roundMarker, recordedBody, pushFailureMarkers };
}

function writePublishPayloads({
  env,
  core,
  corePkg,
  flags,
  final,
  existing,
  shouldPost,
  isRoundPost,
}) {
  const escalationLabel = computeEscalationLabel(final.status);
  const { roundMarker, recordedBody, pushFailureMarkers } = resolvePublishMarkers({
    env,
    flags,
    final,
    existing,
    isRoundPost,
    escalationLabel,
  });
  const stageStatus = computeStageStatus(final.status, escalationLabel);
  const round = Number(env.ROUND || "0");
  const maxRounds = Number(env.MAX_ROUNDS || DEFAULT_MAX_UNBLOCK_ATTEMPTS);
  const headSha = (env.NEW_HEAD_SHA || flags.staleBaseCommitSha || env.OLD_HEAD_SHA || "").slice(
    0,
    12,
  );
  const effectivePushed = env.PUSHED === "true" || flags.staleBaseVerdict === "exit-synced";
  fs.writeFileSync(
    env.COMMENT_PAYLOAD,
    JSON.stringify({
      heading: `PR Unblock: ${final.status} (round ${round}/${maxRounds})`,
      outcome: resolveStageOutcomeName(stageStatus, escalationLabel, final.outsideCause),
      status: final.status,
      round,
      maxRounds,
      sha: headSha,
      headSha,
      branch: env.BRANCH || "",
      summary: final.summary,
      verificationCommand: final.verificationCommand,
      escalationReason: final.escalationReason,
      marker: latestRoundMarker(recordedBody, roundMarker, corePkg),
      pushFailureMarker: pushFailureMarkers,
      resolvedThreadCount: flags.resolvedThreadCount,
      outputFile: env.COMMENT_OUT,
    }),
    "utf8",
  );
  fs.writeFileSync(
    env.SUMMARY_PAYLOAD,
    JSON.stringify({
      stageId: `unblock-pull-request (PR #${env.PR_NUMBER || "none"})`,
      status: stageStatus,
      summary: final.summary,
      metrics: {
        unblockStatus: final.status,
        round: `${round}/${maxRounds}`,
        pushed: effectivePushed,
        resolvedThreads: flags.resolvedThreadCount,
        headSha: headSha || "none",
      },
    }),
    "utf8",
  );
  core.setOutput("unblock-status", final.status);
  core.setOutput("unblock-summary", final.summary);
  core.setOutput("should-post", String(shouldPost));
  core.setOutput("round-marker", roundMarker);
  core.setOutput("push-failure-marker", final.pushFailureMarker);
  core.setOutput("existing-comment-id", String(existing?.id ?? ""));
  core.setOutput("needs-human-label", String(escalationLabel === "needs-human"));
  core.setOutput("escalation-label", escalationLabel);
}

export async function stageUnblockPublish({ github, context, core, env = process.env }) {
  const merged = mergeHarnessProblems(env, parseProblemList(env.VERIFY_HARNESS_PROBLEMS_JSON), {
    verifier: true,
  });
  core.setOutput("harness-problems", String(merged.count ?? ""));
  core.setOutput("harness-problems-json", merged.json);
  const flags = parseStagePublishFlags(env);
  const outcome = resolveUnblockOutcome(env, flags);
  const isStaleBaseSilentExit =
    flags.skippedInMergeQueue ||
    flags.staleBaseVerdict === "exit-synced" ||
    flags.staleBaseVerdict === "exit-no-work";
  const isRoundPost = !isStaleBaseSilentExit && env.ELIGIBLE === "true" && Boolean(env.MARKER);
  const isEscalatePost =
    !isStaleBaseSilentExit &&
    !isRoundPost &&
    (env.SHOULD_ESCALATE === "true" || flags.staleBaseVerdict === "escalate-conflict");
  const shouldPost =
    Number.isInteger(flags.prNumber) && flags.prNumber > 0 && (isRoundPost || isEscalatePost);

  const corePkg = await import("#automation-core");
  let comments = [];
  let existing;
  if (shouldPost) {
    comments = await github.paginate(github.rest.issues.listComments, {
      ...context.repo,
      issue_number: flags.prNumber,
      per_page: 100,
    });
    existing = comments.findLast(
      (c) =>
        isTrustedAutomationBotComment(c) &&
        typeof c.body === "string" &&
        corePkg.isUnblockStickyComment(c.body),
    );
  }

  const evaluated = evaluatePushFailureEscalation({ env, outcome, flags, comments });
  const final = evaluated.outsideCause
    ? {
        ...evaluated,
        status: "outside-cause",
        summary: describeOutsideCause(evaluated.outsideCause, evaluated.summary),
      }
    : evaluated;

  writePublishPayloads({ env, core, corePkg, flags, final, existing, shouldPost, isRoundPost });
}
