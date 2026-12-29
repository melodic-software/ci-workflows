"use strict";

const fs = require("node:fs");
const { mergeActionOptions } = require("../../scripts/merge-action-options.mts");
const {
  CLASS_PATTERN,
  classifyExecutionFile,
  executionUsageFromMessages,
  failedShellCalls,
  FALLBACK_REASONS,
  laneReport,
  readLegLog,
  readMessages,
  recordText,
  runContext,
  runRecordFromMessages,
  stopReasonFromMessages,
} = require("./classify.cjs");

const TOKEN_OUTPUTS = [
  ["input", "input_tokens"],
  ["output", "output_tokens"],
  ["cacheRead", "cache_read_tokens"],
  ["cacheCreation", "cache_creation_tokens"],
];

function emitTelemetryOutputs(
  core,
  runRecord,
  executionUsage,
  { stopReason = null, fallbackReason = "" } = {},
) {
  const usage = { ...executionUsage, ...runRecord.usage };
  if (runRecord.durationMs !== null) {
    core.setOutput("duration_ms", String(runRecord.durationMs));
  }
  if (runRecord.costUsd !== null) {
    core.setOutput("cost_usd", String(runRecord.costUsd));
  }
  for (const [field, output] of TOKEN_OUTPUTS) {
    if (usage[field] !== undefined) {
      core.setOutput(output, String(usage[field]));
    }
  }
  if (stopReason !== null) {
    core.setOutput("stop_reason", stopReason);
  }
  if (fallbackReason !== "") {
    core.setOutput("fallback_reason", fallbackReason);
  }
}

const REPORT_OUTCOME_OPTION_SPECS = [
  { key: "outcome", envVar: "LANE_OUTCOME", defaultValue: "" },
  { key: "execution-file", envVar: "EXECUTION_FILE", defaultValue: "" },
  { key: "log-file", envVar: "LOG_FILE", defaultValue: "" },
  { key: "lane", envVar: "LANE_NAME", defaultValue: "" },
  { key: "step-started-at", envVar: "STEP_STARTED_AT", defaultValue: "" },
  {
    key: "step-timeout-minutes",
    envVar: "STEP_TIMEOUT_MINUTES",
    defaultValue: "",
  },
  {
    key: "require-completion",
    envVar: "REQUIRE_COMPLETION",
    defaultValue: "",
  },
  {
    key: "detect-failed-shell",
    envVar: "DETECT_FAILED_SHELL",
    defaultValue: "",
  },
  {
    key: "failed-shell-min-calls",
    envVar: "FAILED_SHELL_MIN_CALLS",
    defaultValue: "3",
  },
  { key: "completion", envVar: "COMPLETION", defaultValue: "" },
  { key: "completion-class", envVar: "COMPLETION_CLASS", defaultValue: "" },
  { key: "credential", envVar: "CREDENTIAL", defaultValue: "" },
  { key: "fallback-reason", envVar: "FALLBACK_REASON", defaultValue: "" },
  { key: "install-outcome", envVar: "INSTALL_OUTCOME", defaultValue: "" },
  { key: "max-turns", envVar: "MAX_TURNS", defaultValue: "" },
  { key: "lane-id", envVar: "LANE_ID", defaultValue: "" },
  { key: "handoff", envVar: "HANDOFF", defaultValue: "" },
  {
    key: "known-failure-class",
    envVar: "KNOWN_FAILURE_CLASS",
    defaultValue: "",
  },
  {
    key: "parent-traceparent",
    envVar: "PARENT_TRACEPARENT",
    defaultValue: "",
  },
];

function failureHeadline({ failureClass, lane, outcome }) {
  if (failureClass === "rate-limit") {
    const skipped = /review/iu.test(lane) ? "AI review" : lane;
    return (
      `${skipped} skipped: usage limit reached; re-run after it resets ` +
      `(${lane} exited with: ${outcome}, rate-limit). `
    );
  }
  if (failureClass === "max-turns") {
    return (
      `${lane} stopped: turn budget used ` +
      `(${lane} exited with: ${outcome}, max-turns); ` +
      "the work is too big for one run, split it. "
    );
  }
  if (failureClass === "credential-stop") {
    return (
      `${lane} output withheld: the credential scan matched its log or structured output; ` +
      `inspect the run (${lane} exited with: ${outcome}, credential-stop). `
    );
  }
  const signal = /security/iu.test(lane) ? "security" : "code-quality";
  return (
    `${lane} exited with: ${outcome}, ${failureClass} ` +
    `(infrastructure error, not a ${signal} signal, e.g. usage limit, ` +
    "OIDC failure, SDK crash, or is_error result). "
  );
}

function readReport(env) {
  const messages = readMessages(env.EXECUTION_FILE ?? "");
  return {
    env,
    messages,
    executionFile: env.EXECUTION_FILE ?? "",
    outcome: env.LANE_OUTCOME ?? "",
    lane: env.LANE_NAME ?? "Claude review",
    laneId: env.LANE_ID ?? "",
    credential: env.CREDENTIAL ?? "",
    fallbackReason: env.FALLBACK_REASON ?? "",
    minShellCalls: env.FAILED_SHELL_MIN_CALLS ?? "",
    completionClass: env.COMPLETION_CLASS || "incomplete",
    runRecord: {
      ...runRecordFromMessages(messages ?? []),
      ...readLegLog(env.LOG_FILE ?? ""),
    },
  };
}

function findOptionProblem(env) {
  const { FALLBACK_REASON: reason = "", FAILED_SHELL_MIN_CALLS: minCalls = "" } = env;
  if (reason !== "" && !FALLBACK_REASONS.includes(reason)) {
    return `fallback-reason must be empty or one of: ${FALLBACK_REASONS.join(", ")}.`;
  }
  if (minCalls !== "" && !/^[1-9]\d{0,5}$/u.test(minCalls)) {
    return "failed-shell-min-calls must be a whole number from 1.";
  }
  return ["", "incomplete", "review-unposted"].includes(env.COMPLETION_CLASS || "")
    ? null
    : "completion-class must be empty, incomplete or review-unposted.";
}

function emitLaneTelemetry(core, { laneId, messages, runRecord, fallbackReason }) {
  const isLane = laneId !== "";
  emitTelemetryOutputs(
    core,
    runRecord,
    isLane ? executionUsageFromMessages(messages ?? []) : null,
    {
      stopReason: isLane ? stopReasonFromMessages(messages) : null,
      fallbackReason: isLane ? fallbackReason : "",
    },
  );
}

function readContext(core, { env, laneId, credential }) {
  const text = (name) => env[name] ?? "";
  const jobId = text("LEG_JOB_ID");
  const context = runContext({
    runId: text("RUN_ID"),
    runAttempt: text("RUN_ATTEMPT"),
    job: text("JOB_ID"),
    jobId,
    laneId,
    credential,
    budgetDir: text("API_BUDGET_DIR"),
    parentTraceparent: text("PARENT_TRACEPARENT"),
  });
  if (jobId !== "" && context.jobId === null) {
    core.warning("job-id is not a job key, so the lane record carries no jobId.");
  }
  return context;
}

function writeRecord(core, report, context, result) {
  const { env, lane, laneId, credential, fallbackReason, outcome } = report;
  const { failureClass = "", recordClass = failureClass, shellFailed = false } = result;
  const { record, missing } = laneReport(report.runRecord, {
    laneId,
    outcome,
    failureClass,
    recordClass,
    shellFailed,
    maxTurns: env.MAX_TURNS ?? "",
    credential,
    fallbackReason,
    handoff: env.HANDOFF ?? "",
    context,
  });
  if (record === null && laneId !== "") {
    core.warning(
      `${lane} wrote no lane record: ${missing.join(" and ")} ` +
        `${missing.length === 1 ? "is" : "are"} empty or invalid.`,
    );
  }
  if (record !== null) core.setOutput("record", JSON.stringify(record));
  const line = recordText(record);
  return { before: line && `${line} `, after: line && ` ${line}` };
}

function setReviewOutputs(core, { failureClass, detail, failed, ran, resetsAt }) {
  if (failureClass !== undefined) {
    core.setOutput("failure_class", failureClass);
    core.setOutput("review_detail", detail);
  }
  if (resetsAt) core.setOutput("resets_at", resetsAt);
  core.setOutput("review_failed", String(failed));
  core.setOutput("review_ran", String(ran));
}

function reportSkipped(core, report, context) {
  const recordClass = "skipped-validation";
  const { before } = writeRecord(core, report, context, { recordClass });
  core.warning(
    `${report.lane} concluded: ${report.outcome}, skipped-validation, with no ` +
      "execution evidence: the action skipped itself before running " +
      "(workflow-validation skip: the caller's workflow file must " +
      `match the default branch's copy). ${before}Nothing was reviewed.`,
  );
  const detail = "(no execution file was produced)";
  setReviewOutputs(core, { failureClass: recordClass, detail, failed: false, ran: false });
}

function reportIncomplete(core, report, context) {
  const { env, lane, outcome, completionClass } = report;
  const { after } = writeRecord(core, report, context, { recordClass: completionClass });
  core.error(
    `${lane} concluded: ${outcome}, ${completionClass}, no completed ` +
      `review was found: ${env.COMPLETION || "the completion check reported nothing"}.${after}`,
  );
  const detail = "(no completed review was found)";
  setReviewOutputs(core, { failureClass: completionClass, detail, failed: true, ran: false });
}

function reportCompleted(core, report, context) {
  const { env, lane, messages, minShellCalls } = report;
  const minCalls = minShellCalls === "" ? undefined : Number(minShellCalls);
  const failedShell = env.DETECT_FAILED_SHELL === "true" ? failedShellCalls(messages, minCalls) : 0;
  const { before } = writeRecord(core, report, context, { shellFailed: failedShell > 0 });
  if (failedShell > 0) {
    core.warning(
      `${lane} completed, shell-failed: all ` +
        `${failedShell} allowed Bash call(s) failed, so the review ran ` +
        `with no working shell. ${before}Findings (if any) are in the PR comments.`,
    );
  } else {
    core.notice(`${lane} completed. ${before}Findings (if any) are in the PR comments.`);
  }
  setReviewOutputs(core, { failed: false, ran: true });
}

function reportFailed(core, report, context, now) {
  const { env, executionFile, lane, laneId, outcome, runRecord } = report;
  const startedAt = Number(env.STEP_STARTED_AT || Number.NaN);
  const budgetMinutes = Number(env.STEP_TIMEOUT_MINUTES || Number.NaN);
  const classified = classifyExecutionFile(executionFile, {
    timedOut: now() / 1000 - startedAt >= budgetMinutes * 60,
    installFailed: env.INSTALL_OUTCOME === "failure",
  });
  const { reviewDetail: detail } = classified;
  const known = (env.KNOWN_FAILURE_CLASS ?? "").trim();
  const failureClass = CLASS_PATTERN.test(known) ? known : classified.failureClass;

  const { before } = writeRecord(core, report, context, { failureClass });
  const annotate = laneId !== "" && env.HANDOFF === "true" ? core.notice : core.error;
  annotate(
    `${failureHeadline({ failureClass, lane, outcome })}${before}Last SDK result: ${detail}`,
  );
  const resetsAt = failureClass === "rate-limit" ? runRecord.resetsAt : null;
  setReviewOutputs(core, { failureClass, detail, failed: true, ran: false, resetsAt });
}

function reportLaneOutcome({ core, env: rawEnv = process.env, now = Date.now }) {
  const env = mergeActionOptions({
    env: rawEnv,
    specs: REPORT_OUTCOME_OPTION_SPECS,
  });
  const problem = findOptionProblem(env);
  if (problem !== null) {
    core.setFailed(problem);
    return;
  }
  const report = readReport(env);
  emitLaneTelemetry(core, report);
  const context = readContext(core, report);
  const { executionFile, outcome } = report;
  if (outcome !== "success") {
    reportFailed(core, report, context, now);
  } else if (executionFile === "" || !fs.existsSync(executionFile)) {
    reportSkipped(core, report, context);
  } else if (env.REQUIRE_COMPLETION === "true" && env.COMPLETION !== "complete") {
    reportIncomplete(core, report, context);
  } else {
    reportCompleted(core, report, context);
  }
}

module.exports = {
  reportLaneOutcome,
};
