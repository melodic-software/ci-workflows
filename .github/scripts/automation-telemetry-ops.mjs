import fs from "node:fs";
import process from "node:process";

import {
  AI_WORKFLOW_STAGE_PATTERN,
  collectOtelMetricsByRunId,
} from "./automation-telemetry-otel.mjs";
import { isPrivateRepoWithoutReadToken, withBoundedRetry } from "./automation-work-queue.mjs";

const MAX_RUN_PAGES = 5;
const MAX_PR_PAGES = 5;
const PAGE_SIZE = 100;

const REVERT_OR_HOTFIX_TITLE_PATTERN = /^(?:revert|hotfix)\b/iu;
const FIXUP_TITLE_PATTERN = /^(?:fixup!|squash!)\s/iu;
const REGRESSION_LABEL_PATTERN = /^(?:hotfix|revert|regression|incident)$/iu;
const UNBLOCK_STAGE_PATTERN = /(?:^|[-_])unblock(?:[-_]|$)/iu;

function toStageId(run) {
  const pathStr = String(run?.path || "");
  const stem =
    pathStr
      .split("/")
      .pop()
      ?.replace(/\.ya?ml$/iu, "") || "";
  return (
    stem ||
    String(run?.name || "workflow")
      .toLowerCase()
      .replace(/\s+/gu, "-")
  );
}

function toSampleStatus(conclusion) {
  const normalized = String(conclusion || "")
    .trim()
    .toLowerCase();
  if (normalized === "success") return "pass";
  if (normalized === "skipped" || normalized === "neutral") return "skip";
  if (normalized === "action_required") return "hold";
  return "fail";
}

function isSameRepoWorkflowRun(run, repoSlug) {
  const headRepoName = String(run?.head_repository?.full_name || "")
    .trim()
    .toLowerCase();
  if (headRepoName !== "") {
    if (headRepoName !== repoSlug) return false;
  } else if (String(run?.event || "").toLowerCase() === "pull_request") {
    return false;
  }
  if (
    run?.repository?.id != null &&
    run?.head_repository?.id != null &&
    run.repository.id !== run.head_repository.id
  ) {
    return false;
  }
  return true;
}

function durationBetweenMs(startIso, endIso) {
  const start = Date.parse(startIso || "");
  const end = Date.parse(endIso || "");
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return 0;
  return end - start;
}

function collectMergedPulls(prs, windowStartMs, mergedPulls) {
  let reachedOlder = false;
  for (const pr of prs) {
    const updatedMs = Date.parse(pr?.updated_at || "");
    if (Number.isFinite(updatedMs) && updatedMs < windowStartMs) {
      reachedOlder = true;
      continue;
    }
    if (!pr?.merged_at) continue;
    const mergedMs = Date.parse(pr.merged_at);
    if (!Number.isFinite(mergedMs) || mergedMs < windowStartMs) continue;
    mergedPulls.push({ pr, mergedMs });
  }
  return reachedOlder;
}

async function fetchClosedPullsInWindow({ github, context, windowStartMs }) {
  if (typeof github?.rest?.pulls?.list !== "function") return [];
  const mergedPulls = [];
  for (let page = 1; page <= MAX_PR_PAGES; page += 1) {
    const res = await withBoundedRetry(() =>
      github.rest.pulls.list({
        ...context.repo,
        state: "closed",
        sort: "updated",
        direction: "desc",
        per_page: PAGE_SIZE,
        page,
      }),
    );
    const prs = res?.data || [];
    const reachedOlder = collectMergedPulls(prs, windowStartMs, mergedPulls);
    if (reachedOlder || prs.length < PAGE_SIZE) break;
  }
  return mergedPulls.sort((a, b) => a.mergedMs - b.mergedMs);
}

function collectCompletedRuns(runs, windowStartMs, completed) {
  for (const run of runs) {
    if (!run || String(run.status || "").toLowerCase() !== "completed") {
      continue;
    }
    const updatedMs = Date.parse(run.updated_at || run.created_at || "");
    if (Number.isFinite(updatedMs) && updatedMs < windowStartMs) continue;
    completed.push({
      run,
      sortMs: Number.isFinite(updatedMs) ? updatedMs : 0,
    });
  }
}

async function fetchCompletedRunsInWindow({ github, context, windowStartMs, windowStartIso }) {
  if (typeof github?.rest?.actions?.listWorkflowRunsForRepo !== "function") {
    return [];
  }
  const completed = [];
  for (let page = 1; page <= MAX_RUN_PAGES; page += 1) {
    const res = await withBoundedRetry(() =>
      github.rest.actions.listWorkflowRunsForRepo({
        ...context.repo,
        per_page: PAGE_SIZE,
        page,
        created: `>=${windowStartIso.slice(0, 10)}`,
      }),
    );
    const runs = res?.data?.workflow_runs || [];
    collectCompletedRuns(runs, windowStartMs, completed);
    if (runs.length < PAGE_SIZE) break;
  }
  return completed.sort(
    (a, b) => a.sortMs - b.sortMs || Number(a.run.id || 0) - Number(b.run.id || 0),
  );
}

function recoveryTime({
  isDefaultBranch,
  sortMs,
  stageId,
  headBranch,
  run,
  status,
  openFailureStartByKey,
}) {
  let recoveryTimeMs;
  if (isDefaultBranch && sortMs > 0) {
    const recoveryKey = `${stageId}::${headBranch || run.event || "default"}`;
    if (status === "fail" && !openFailureStartByKey.has(recoveryKey)) {
      openFailureStartByKey.set(recoveryKey, sortMs);
    } else if (status === "pass" && openFailureStartByKey.has(recoveryKey)) {
      recoveryTimeMs = Math.max(0, sortMs - openFailureStartByKey.get(recoveryKey));
      openFailureStartByKey.delete(recoveryKey);
    }
  }

  return recoveryTimeMs;
}

function countFixups({
  isUnblockStage,
  runAttempt,
  isDefaultBranch,
  headBranch,
  headSha,
  stageId,
  lastFailedShaByBranchStage,
  status,
}) {
  let fixupCommitCount = !isUnblockStage && runAttempt > 1 ? runAttempt - 1 : 0;
  if (!isDefaultBranch && headBranch !== "" && headSha !== "") {
    const branchKey = `${stageId}::${headBranch}`;
    const priorFailedSha = lastFailedShaByBranchStage.get(branchKey);
    if (priorFailedSha && priorFailedSha !== headSha) {
      fixupCommitCount += 1;
      lastFailedShaByBranchStage.delete(branchKey);
    }
    if (status === "fail") {
      lastFailedShaByBranchStage.set(branchKey, headSha);
    }
  }

  return fixupCommitCount;
}

function runUsage(otelMetrics) {
  return {
    costUsd: otelMetrics?.costUsd ?? 0,
    inputTokens: otelMetrics?.inputTokens ?? 0,
    outputTokens: otelMetrics?.outputTokens ?? 0,
    cacheReadTokens: otelMetrics?.cacheReadTokens ?? 0,
    ...(otelMetrics?.harnessProblems?.length
      ? { harnessProblems: otelMetrics.harnessProblems }
      : {}),
    ...(otelMetrics?.harnessProblemsCount
      ? { harnessProblemsCount: otelMetrics.harnessProblemsCount }
      : {}),
  };
}

function buildSingleRunSample({
  run,
  sortMs,
  baseBranches,
  windowEndIso,
  openFailureStartByKey,
  lastFailedShaByBranchStage,
  otelMetricsByRunId,
}) {
  const stageId = toStageId(run);
  const status = toSampleStatus(run.conclusion);
  const headBranch = String(run.head_branch || "").trim();
  const headSha = String(run.head_sha || "").trim();
  const isDefaultBranch =
    (headBranch !== "" && baseBranches.has(headBranch)) || run.event === "merge_group";
  const isUnblockStage = UNBLOCK_STAGE_PATTERN.test(stageId);
  const unblockAttempt = isUnblockStage && status !== "skip";
  const runAttempt = Number.isInteger(run.run_attempt) && run.run_attempt > 0 ? run.run_attempt : 1;

  const runState = { isDefaultBranch, stageId, headBranch, status };
  const recoveryTimeMs = recoveryTime({ ...runState, sortMs, run, openFailureStartByKey });
  const fixupCommitCount = countFixups({
    ...runState,
    isUnblockStage,
    runAttempt,
    headSha,
    lastFailedShaByBranchStage,
  });

  const durationMs = durationBetweenMs(run.run_started_at || run.created_at, run.updated_at);
  const failureClass =
    String(run.conclusion || "").toLowerCase() === "timed_out" ? "timeout" : undefined;
  const otelMetrics = otelMetricsByRunId?.get(String(run.id));
  return {
    runId: String(run.id),
    stageId,
    status,
    durationMs,
    ...runUsage(otelMetrics),
    ...(unblockAttempt ? { unblockAttempt: true } : {}),
    ...(fixupCommitCount > 0 ? { fixupCommitCount } : {}),
    ...(recoveryTimeMs === undefined ? {} : { recoveryTimeMs }),
    ...(failureClass ? { failureClass, stopReason: "timeout" } : {}),
    timestampIso: String(run.updated_at || run.created_at || windowEndIso),
  };
}

function buildWorkflowRunSamples({
  completedRuns,
  baseBranches,
  windowEndIso,
  otelMetricsByRunId,
}) {
  const samples = [];
  const openFailureStartByKey = new Map();
  const lastFailedShaByBranchStage = new Map();
  for (const { run, sortMs } of completedRuns) {
    samples.push(
      buildSingleRunSample({
        run,
        sortMs,
        baseBranches,
        windowEndIso,
        openFailureStartByKey,
        lastFailedShaByBranchStage,
        otelMetricsByRunId,
      }),
    );
  }
  return samples;
}

function buildMergedPullSamples(mergedPulls) {
  const samples = [];
  for (const { pr } of mergedPulls) {
    const title = String(pr.title || "").trim();
    const hasRegressionLabel = (pr.labels || []).some((l) =>
      REGRESSION_LABEL_PATTERN.test(String(typeof l === "string" ? l : l?.name || "").trim()),
    );
    const isRevertOrHotfix = REVERT_OR_HOTFIX_TITLE_PATTERN.test(title) || hasRegressionLabel;
    const leadTimeMs = durationBetweenMs(pr.created_at, pr.merged_at);
    const fixupCommitCount = FIXUP_TITLE_PATTERN.test(title) ? 1 : 0;
    samples.push({
      runId: `pr-${pr.number}`,
      stageId: "merge-pull-request",
      status: "pass",
      durationMs: 0,
      costUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      mergedDeployment: true,
      leadTimeMs,
      ...(isRevertOrHotfix ? { recoveryTimeMs: leadTimeMs } : {}),
      ...(fixupCommitCount > 0 ? { fixupCommitCount } : {}),
      timestampIso: String(pr.merged_at),
    });
  }
  return samples;
}

export async function collectTelemetryRuns({
  github,
  context,
  core,
  env = process.env,
  now = () => Date.now(),
}) {
  const nowMs = now();
  const parsedDays = Number.parseInt(String(env.LOOKBACK_DAYS || "14"), 10);
  const lookbackDays =
    Number.isInteger(parsedDays) && parsedDays > 0 ? Math.min(90, parsedDays) : 14;
  const windowStartMs = nowMs - lookbackDays * 86_400_000;
  const windowStartIso = new Date(windowStartMs).toISOString();
  const windowEndIso = new Date(nowMs).toISOString();

  const privateBrokerless = await isPrivateRepoWithoutReadToken({
    github,
    context,
    env,
  });
  if (privateBrokerless) {
    core?.info?.(
      "Skipping merged PR collection on private repository because OIDC broker inputs were omitted (workflow permissions omit pull-requests: read).",
    );
  }
  const mergedPulls = privateBrokerless
    ? []
    : await fetchClosedPullsInWindow({
        github,
        context,
        windowStartMs,
      });
  const baseBranches = new Set([String(env.DEFAULT_BRANCH || "main").trim() || "main"]);
  for (const { pr } of mergedPulls) {
    const baseRef = String(pr?.base?.ref || "").trim();
    if (baseRef) baseBranches.add(baseRef);
  }
  const repoSlug = `${context.repo.owner}/${context.repo.repo}`.toLowerCase();
  const completedRuns = await fetchCompletedRunsInWindow({
    github,
    context,
    windowStartMs,
    windowStartIso,
  });
  const eligibleAiRuns = completedRuns
    .map(({ run }) => run)
    .filter(
      (run) =>
        isSameRepoWorkflowRun(run, repoSlug) &&
        toSampleStatus(run.conclusion) !== "skip" &&
        AI_WORKFLOW_STAGE_PATTERN.test(toStageId(run)),
    );
  const { byRunId: otelMetricsByRunId, stats: otelEnrichment } = await collectOtelMetricsByRunId({
    github,
    context,
    core,
    eligibleRuns: eligibleAiRuns,
  });
  const runSamples = buildWorkflowRunSamples({
    completedRuns,
    baseBranches,
    windowEndIso,
    otelMetricsByRunId,
  });
  const prSamples = buildMergedPullSamples(mergedPulls);
  const samples = [...runSamples, ...prSamples];

  const outputFile = String(env.SUMMARY_OUTPUT_FILE || "").trim();
  const payload = {
    repository: `${context.repo.owner}/${context.repo.repo}`,
    lookbackDays,
    windowStartIso,
    windowEndIso,
    generatedAt: windowEndIso,
    samples,
    otelEnrichment,
    ...(outputFile ? { outputFile } : {}),
  };
  if (!env.PAYLOAD_FILE) {
    throw new Error("PAYLOAD_FILE is required.");
  }
  fs.writeFileSync(env.PAYLOAD_FILE, JSON.stringify(payload), "utf8");
  core?.setOutput?.("artifact-name", `telemetry-summary-${env.RUN_ID}-${env.RUN_ATTEMPT}`);
}
