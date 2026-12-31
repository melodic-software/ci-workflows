import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { harnessProblemTexts } from "#automation-core/telemetry";

import { mergeHarnessProblems } from "../../scripts/automation-harness-problems.mjs";
import { parkIssue, removeBuildLabel } from "./park-issue.mjs";
import { resolvePublishEnv } from "./publish-env.mjs";
import { publishReadyWork } from "./ready-work.mjs";
import {
  buildCheckpointComment,
  buildFailureComment,
  buildIssueOutcomeComment,
  buildLabelLeftComment,
  buildRunUrl,
  CHECKPOINT_COMMENT_MARKER,
  HOLD_WORK_STATUS_OPTION,
  INFRA_ESCALATED_COOLDOWN_MS,
  INFRA_ESCALATION_ATTEMPT_THRESHOLD,
  INFRA_FIRST_COOLDOWN_MS,
  isBuildLabelLeft,
  NEEDS_SPEC_WORK_STATUS_OPTION,
  normalizeFailureClass,
  normalizeWorkStatus,
  parseFailureMarkers,
  RATE_LIMIT_COOLDOWN_MS,
} from "./work-status.mjs";

export * from "./work-status.mjs";

function escalationAction(transition, option) {
  if (transition.updated) return `escalated-${option}`;
  if (transition.reason === `already-${option}`) {
    return `escalated-already-${option}`;
  }
  return transition.reason === "transition-error"
    ? "escalated-work-status-error"
    : "escalated-work-status-missing";
}

async function recordWorkFailure({
  issueClient,
  context,
  core,
  env,
  issueNumber,
  failureClass,
  nowMs,
}) {
  const { isTrustedAutomationBotComment, listIssueComments } = await import(
    "#automation-core/code-hosting"
  );
  const comments = await listIssueComments({
    github: issueClient,
    repo: context.repo,
    issueNumber,
  });
  const priorMarkers = parseFailureMarkers(
    comments.filter((c) => isTrustedAutomationBotComment(c)).map((c) => c.body || ""),
  );
  const nonRateLimitMarkers = priorMarkers.filter((m) => m.failureClass !== "rate-limit");
  const priorAttempts = nonRateLimitMarkers.reduce(
    (max, m, idx) => Math.max(max, m.attempt || 0, idx + 1),
    0,
  );
  const attempt = priorAttempts + 1;
  const runUrl = buildRunUrl(context);

  let status = "failed";
  let summary = "";
  let issueAction = "recorded-failure-cooldown";
  let nextAfter = "";
  let targetWorkStatus = "";
  let transition = null;

  if (failureClass === "max-turns") {
    const canResumeCheckpoint =
      Boolean(env.IS_CHECKPOINT === "true" && env.PUSHED === "true") &&
      attempt < INFRA_ESCALATION_ATTEMPT_THRESHOLD;
    if (canResumeCheckpoint) {
      nextAfter = new Date(nowMs + INFRA_FIRST_COOLDOWN_MS).toISOString();
      status = "failed";
      summary = `Work implementation hit maxTurns with a saved WIP checkpoint (attempt ${attempt}); retrying from checkpoint after ${nextAfter}.`;
      issueAction = "recorded-checkpoint-continuation";
    } else {
      targetWorkStatus = NEEDS_SPEC_WORK_STATUS_OPTION;
      transition = await parkIssue({
        github: issueClient,
        context,
        core,
        issueNumber,
        targetOptionName: targetWorkStatus,
      });
      status = "needs-spec";
      summary = `Work implementation exhausted maxTurns budget (attempt ${attempt}); audit turn cap or split issue into smaller work items.`;
      issueAction = escalationAction(transition, targetWorkStatus);
    }
  } else if (failureClass === "rate-limit") {
    nextAfter = new Date(nowMs + RATE_LIMIT_COOLDOWN_MS).toISOString();
    status = "rate-limited";
    summary = `Work implementation hit rate-limit; cooling down until ${nextAfter}.`;
    issueAction = "recorded-rate-limit-cooldown";
  } else {
    const escalates = attempt >= INFRA_ESCALATION_ATTEMPT_THRESHOLD;
    const cooldownMs = escalates ? INFRA_ESCALATED_COOLDOWN_MS : INFRA_FIRST_COOLDOWN_MS;
    nextAfter = new Date(nowMs + cooldownMs).toISOString();
    if (escalates) {
      targetWorkStatus = HOLD_WORK_STATUS_OPTION;
      transition = await parkIssue({
        github: issueClient,
        context,
        core,
        issueNumber,
        targetOptionName: targetWorkStatus,
      });
      status = "needs-human";
      summary = `Work implementation failed (${failureClass}, attempt ${attempt}); escalated to ${HOLD_WORK_STATUS_OPTION}.`;
      issueAction = escalationAction(transition, targetWorkStatus);
    } else {
      summary = `Work implementation failed (${failureClass}, attempt ${attempt}); cooling down until ${nextAfter}.`;
    }
  }

  const { sanitizeInlineText } = await import("#automation-core");
  const body = buildFailureComment({
    failureClass,
    attempt,
    nextAfter,
    slotId: env.SLOT_ID,
    runUrl,
    targetWorkStatus,
    workStatusTransition: transition,
    rejectedReason: sanitizeInlineText(env.PUSH_REJECTED_REASON || ""),
  });
  await issueClient.rest.issues.createComment({ ...context.repo, issue_number: issueNumber, body });
  return { status, summary, issueAction };
}

async function upsertCheckpointComment({ issueClient, context, issueNumber, env, failureClass }) {
  const { sanitizeInlineText } = await import("#automation-core");
  const { upsertStickyComment } = await import("#automation-core/code-hosting");
  const body = buildCheckpointComment({
    branch: env.BRANCH || "",
    patchArtifact: env.PATCH_ARTIFACT || "",
    failureClass,
    runId: context?.runId || "",
    runUrl: buildRunUrl(context),
    pushed: env.PUSHED === "true",
    rejectedReason: sanitizeInlineText(env.PUSH_REJECTED_REASON || ""),
  });
  await upsertStickyComment({
    github: issueClient,
    repo: context.repo,
    issueNumber,
    body,
    markers: [CHECKPOINT_COMMENT_MARKER],
  });
}

async function applyIssueOutcome({
  issueClient,
  context,
  env,
  core,
  issueNumber,
  data,
  status,
  summary,
  issueAction,
}) {
  const escalationReason = String(data.escalation_reason || "").trim();
  const verificationCommands = Array.isArray(data.verification_commands)
    ? data.verification_commands
    : [];
  const runUrl = buildRunUrl(context);

  if (status === "already-fixed" && issueNumber !== null) {
    const body = buildIssueOutcomeComment({
      status,
      slotId: env.SLOT_ID,
      summary,
      escalationReason,
      verificationCommands,
      runUrl,
    });
    await issueClient.rest.issues.createComment({
      ...context.repo,
      issue_number: issueNumber,
      body,
    });
    await issueClient.rest.issues.update({
      ...context.repo,
      issue_number: issueNumber,
      state: "closed",
      state_reason: "completed",
    });
    await removeBuildLabel({ github: issueClient, context, core, issueNumber });
    issueAction = "closed-already-fixed";
  } else if (status === "ready" && issueNumber !== null) {
    await removeBuildLabel({ github: issueClient, context, core, issueNumber });
  } else if (status !== "skipped" && issueNumber !== null) {
    const transition = await parkIssue({
      github: issueClient,
      context,
      core,
      issueNumber,
      targetOptionName: HOLD_WORK_STATUS_OPTION,
    });
    if (isBuildLabelLeft(transition)) {
      await issueClient.rest.issues.createComment({
        ...context.repo,
        issue_number: issueNumber,
        body: buildLabelLeftComment({ status, transition }),
      });
    }
    const body = buildIssueOutcomeComment({
      status,
      slotId: env.SLOT_ID,
      summary,
      escalationReason,
      verificationCommands,
      runUrl,
      workStatusTransition: transition,
    });
    await issueClient.rest.issues.createComment({
      ...context.repo,
      issue_number: issueNumber,
      body,
    });
    issueAction = escalationAction(transition, HOLD_WORK_STATUS_OPTION);
  }

  return issueAction;
}

function writeWorkSummary({ env, status, prNumber, summary, effectiveProblemsCount }) {
  if (env.SUMMARY_PAYLOAD) {
    fs.writeFileSync(
      env.SUMMARY_PAYLOAD,
      JSON.stringify({
        stageId: `work-implementation (${env.SLOT_ID || "idle"})`,
        status:
          status === "skipped"
            ? "skip"
            : status === "ready" || status === "already-fixed"
              ? "pass"
              : "hold",
        summary: summary || "Work completed",
        metrics: {
          issue: env.SELECTED_ISSUE ? `#${env.SELECTED_ISSUE}` : "none",
          slot: env.SLOT_ID || "none",
          workStatus: status,
          pr: prNumber ? `#${prNumber}` : "none",
          harnessProblems: effectiveProblemsCount,
        },
      }),
      "utf8",
    );
  }
}

function readPublishState(env) {
  const issueRaw = String(env.SELECTED_ISSUE || "").trim();
  const parsedIssue = Number.parseInt(issueRaw, 10);
  const issueNumber =
    /^[1-9][0-9]*$/u.test(issueRaw) && Number.isSafeInteger(parsedIssue) ? parsedIssue : null;

  const pushWorkFailed = String(env.PUSH_WORK_RESULT || "").trim() === "failure";
  const resolveOutcome = String(env.RESOLVE_OUTCOME || "").trim();
  const isCheckpoint = String(env.PATCH_KIND || "").trim() === "checkpoint";
  const filePath = env.ARTIFACT_NAME ? path.join(env.OUTPUT_DIR || "", env.ARTIFACT_NAME) : "";
  const hasArtifact = Boolean(filePath && fs.existsSync(filePath));

  return { issueNumber, pushWorkFailed, resolveOutcome, isCheckpoint, filePath, hasArtifact };
}

async function publishFailure({
  pushWorkFailed,
  isCheckpoint,
  env,
  issueClient,
  context,
  core,
  issueNumber,
  now,
}) {
  const failureClass =
    pushWorkFailed && !isCheckpoint
      ? "push-work"
      : normalizeFailureClass(env.RESOLVE_FAILURE_CLASS);
  const recorded = await recordWorkFailure({
    issueClient,
    context,
    core,
    env: { ...env, IS_CHECKPOINT: String(isCheckpoint) },
    issueNumber,
    failureClass,
    nowMs: now(),
  });
  if (isCheckpoint && (env.PUSHED === "true" || Boolean(env.PATCH_ARTIFACT))) {
    await upsertCheckpointComment({ issueClient, context, issueNumber, env, failureClass });
  }
  return recorded;
}

export async function publishWork({
  github,
  issueGithub,
  context,
  core,
  env: rawEnv = process.env,
  now = () => Date.now(),
}) {
  const env = resolvePublishEnv(rawEnv);
  const prClient = github;
  const issueClient = issueGithub || github;

  let status = "skipped";
  let prNumber = "";
  let summary = "No work executed";
  let issueAction = "none";
  let harnessProblems = [];

  const { issueNumber, pushWorkFailed, resolveOutcome, isCheckpoint, filePath, hasArtifact } =
    readPublishState(env);
  if (hasArtifact && !pushWorkFailed && !isCheckpoint && resolveOutcome !== "failure") {
    const data = JSON.parse(fs.readFileSync(filePath, "utf8"));
    status = normalizeWorkStatus(data.status);
    harnessProblems = harnessProblemTexts(data.harness_problems);
    summary = String(data.summary || "").trim();
    if (status === "ready") {
      ({ status, prNumber, summary, issueAction } = await publishReadyWork({
        prClient,
        context,
        env,
        data,
        rawSummary: summary,
      }));
    }
    issueAction = await applyIssueOutcome({
      issueClient,
      context,
      env,
      core,
      issueNumber,
      data,
      status,
      summary,
      issueAction,
    });
  } else if (issueNumber !== null && (pushWorkFailed || resolveOutcome !== "skipped")) {
    const recorded = await publishFailure({
      pushWorkFailed,
      isCheckpoint,
      env,
      issueClient,
      context,
      core,
      issueNumber,
      now,
    });
    status = recorded.status;
    summary = recorded.summary;
    issueAction = recorded.issueAction;
  }

  const merged = mergeHarnessProblems(env, harnessProblems);
  harnessProblems = merged.problems;
  const effectiveProblemsCount = merged.count;

  core.setOutput("work-status", status);
  core.setOutput("pr-number", prNumber);
  core.setOutput("harness-problems", String(effectiveProblemsCount ?? ""));
  core.setOutput("harness-problems-json", merged.json);

  writeWorkSummary({ env, status, prNumber, summary, effectiveProblemsCount });
  return { status, prNumber, summary, issueAction, harnessProblems };
}

export async function publishWorkFromAction({
  github,
  getOctokit,
  context,
  core,
  env = process.env,
}) {
  const issueToken = String(env.ISSUE_TOKEN || "").trim();
  const issueGithub = issueToken ? getOctokit(issueToken) : github;
  return await publishWork({ github, issueGithub, context, core, env });
}
