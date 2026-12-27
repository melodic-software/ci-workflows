import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { sanitizeTelemetryHarnessProblems } from "#automation-core/telemetry";

import {
  buildCheckpointComment,
  buildFailureComment,
  buildIssueOutcomeComment,
  buildRunUrl,
  CHECKPOINT_COMMENT_MARKER,
  HOLD_WORK_STATUS_OPTION,
  INFRA_ESCALATED_COOLDOWN_MS,
  INFRA_ESCALATION_ATTEMPT_THRESHOLD,
  INFRA_FIRST_COOLDOWN_MS,
  NEEDS_SPEC_WORK_STATUS_OPTION,
  normalizeFailureClass,
  normalizeWorkStatus,
  parseFailureMarkers,
  RATE_LIMIT_COOLDOWN_MS,
  safeTransitionWorkStatus,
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
      transition = await safeTransitionWorkStatus({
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
      transition = await safeTransitionWorkStatus({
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
  await issueClient.rest.issues.createComment({
    ...context.repo,
    issue_number: issueNumber,
    body,
  });
  return { status, summary, issueAction };
}

function resolvePublishEnv(rawEnv) {
  const merged = { ...rawEnv };
  const raw = String(rawEnv.OPTIONS_JSON || "").trim();
  if (!raw) return merged;
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("OPTIONS_JSON must be a JSON object");
  }
  const map = [
    ["selected-issue", "SELECTED_ISSUE"],
    ["slot-id", "SLOT_ID"],
    ["artifact-name", "ARTIFACT_NAME"],
    ["output-dir", "OUTPUT_DIR"],
    ["pushed", "PUSHED"],
    ["branch", "BRANCH"],
    ["default-branch", "DEFAULT_BRANCH"],
    ["normalized-body-file", "NORMALIZED_BODY_FILE"],
    ["summary-payload", "SUMMARY_PAYLOAD"],
    ["resolve-outcome", "RESOLVE_OUTCOME"],
    ["resolve-failure-class", "RESOLVE_FAILURE_CLASS"],
    ["push-work-result", "PUSH_WORK_RESULT"],
    ["push-rejected-reason", "PUSH_REJECTED_REASON"],
    ["patch-kind", "PATCH_KIND"],
    ["patch-artifact", "PATCH_ARTIFACT"],
    ["wip-branch-sha", "WIP_BRANCH_SHA"],
    ["harness-problems", "HARNESS_PROBLEMS"],
    ["harness-problems-json", "HARNESS_PROBLEMS_JSON"],
  ];
  for (const [optKey, envKey] of map) {
    if (
      (merged[envKey] === undefined || merged[envKey] === "") &&
      Object.hasOwn(parsed, optKey) &&
      parsed[optKey] !== undefined &&
      parsed[optKey] !== null
    ) {
      merged[envKey] = String(parsed[optKey]);
    }
  }
  return merged;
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

  const issueRaw = String(env.SELECTED_ISSUE || "").trim();
  const parsedIssue = Number.parseInt(issueRaw, 10);
  const issueNumber =
    /^[1-9][0-9]*$/u.test(issueRaw) && Number.isSafeInteger(parsedIssue) ? parsedIssue : null;

  const pushWorkFailed = String(env.PUSH_WORK_RESULT || "").trim() === "failure";
  const resolveOutcome = String(env.RESOLVE_OUTCOME || "").trim();
  const isCheckpoint = String(env.PATCH_KIND || "").trim() === "checkpoint";
  const filePath = env.ARTIFACT_NAME ? path.join(env.OUTPUT_DIR || "", env.ARTIFACT_NAME) : "";
  const hasArtifact = Boolean(filePath && fs.existsSync(filePath));

  if (hasArtifact && !pushWorkFailed && !isCheckpoint && resolveOutcome !== "failure") {
    const data = JSON.parse(fs.readFileSync(filePath, "utf8"));
    status = normalizeWorkStatus(data.status);
    if (Array.isArray(data.harness_problems)) {
      harnessProblems = data.harness_problems.filter(
        (p) => typeof p === "string" && p.trim() !== "",
      );
    }
    const rawSummary = String(data.summary || "").trim();
    summary = rawSummary;
    const escalationReason = String(data.escalation_reason || "").trim();
    const verificationCommands = Array.isArray(data.verification_commands)
      ? data.verification_commands
      : [];
    const runUrl = buildRunUrl(context);

    if (status === "ready") {
      const wipSha = String(env.WIP_BRANCH_SHA || "").trim();
      let branchHeadValid = true;
      if (
        wipSha &&
        String(env.PUSH_WORK_RESULT || "").trim() === "skipped" &&
        env.PUSHED === "true" &&
        env.BRANCH &&
        typeof prClient.rest?.git?.getRef === "function"
      ) {
        try {
          const refRes = await prClient.rest.git.getRef({
            ...context.repo,
            ref: `heads/${env.BRANCH}`,
          });
          branchHeadValid = String(refRes?.data?.object?.sha || "").trim() === wipSha;
        } catch (error) {
          if (error?.status === 404) {
            branchHeadValid = false;
          } else {
            throw error;
          }
        }
      }
      if (env.PUSHED !== "true" || !env.BRANCH || !branchHeadValid) {
        status = "needs-human";
        const missingPatchSummary = rawSummary
          ? `Work stage reported ready without an applicable exported patch. ${rawSummary}`
          : "Work stage reported ready without an applicable exported patch";
        summary = branchHeadValid
          ? missingPatchSummary
          : "Verified WIP branch head changed before PR publication";
      } else {
        const bodyFile = env.NORMALIZED_BODY_FILE || "";
        if (!bodyFile || !fs.existsSync(bodyFile)) {
          throw new Error(
            "Normalized PR body file missing; run-automation-core normalize-pr-body must precede publish.",
          );
        }
        const safeBody = fs.readFileSync(bodyFile, "utf8");
        const { ensureOpenPullRequest, sanitizePlainTitle } = await import("#automation-core");
        const { number } = await ensureOpenPullRequest({
          github: prClient,
          repo: context.repo,
          head: env.BRANCH,
          base: env.DEFAULT_BRANCH || "main",
          title:
            sanitizePlainTitle(String(data.pr_title || "")) ||
            `feat: resolve issue #${env.SELECTED_ISSUE}`,
          body: safeBody,
        });
        prNumber = String(number);
        issueAction = "pr-opened";
      }
    }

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
      issueAction = "closed-already-fixed";
    } else if (
      status !== "ready" &&
      status !== "already-fixed" &&
      status !== "skipped" &&
      issueNumber !== null
    ) {
      const transition = await safeTransitionWorkStatus({
        github: issueClient,
        context,
        core,
        issueNumber,
        targetOptionName: HOLD_WORK_STATUS_OPTION,
      });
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
  } else if (issueNumber !== null && (pushWorkFailed || resolveOutcome !== "skipped")) {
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
      await upsertCheckpointComment({
        issueClient,
        context,
        issueNumber,
        env,
        failureClass,
      });
    }
    status = recorded.status;
    summary = recorded.summary;
    issueAction = recorded.issueAction;
  }

  const upstreamList = [];
  if (env.HARNESS_PROBLEMS_JSON) {
    try {
      const parsed = JSON.parse(env.HARNESS_PROBLEMS_JSON);
      if (Array.isArray(parsed)) {
        upstreamList.push(...parsed);
      }
    } catch {}
  }
  const mergedSanitized =
    sanitizeTelemetryHarnessProblems([...upstreamList, ...harnessProblems]) ?? [];
  const dedupedProblems = [...new Set(mergedSanitized)];
  const parsedUpstreamCount = Number.parseInt(String(env.HARNESS_PROBLEMS ?? ""), 10);
  const effectiveProblemsCount = Math.max(
    dedupedProblems.length,
    Number.isFinite(parsedUpstreamCount) && parsedUpstreamCount > 0 ? parsedUpstreamCount : 0,
  );
  harnessProblems = dedupedProblems;
  const harnessProblemsJson =
    dedupedProblems.length === 0 ? "" : JSON.stringify(dedupedProblems.slice(0, 5));

  core.setOutput("work-status", status);
  core.setOutput("pr-number", prNumber);
  core.setOutput("harness-problems", String(effectiveProblemsCount));
  core.setOutput("harness-problems-json", harnessProblemsJson);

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
          harnessProblems: harnessProblems.length,
        },
      }),
      "utf8",
    );
  }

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
