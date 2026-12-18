"use strict";

const fs = require("node:fs");
const {
  mergeActionOptions,
} = require("../../scripts/merge-action-options.mts");
const {
  CLASS_PATTERN,
  classifyExecutionFile,
  failedShellCalls,
  FALLBACK_REASONS,
  laneReport,
  readExecutionUsage,
  readLegLog,
  readMessages,
  readRunRecord,
  readStopReason,
  recordText,
  runContext,
} = require("./classify.cjs");

function emitTelemetryOutputs(
  core,
  runRecord,
  executionUsage,
  { stopReason = null, fallbackReason = "" } = {},
) {
  const telemetryUsage =
    runRecord.usage || executionUsage
      ? {
          input: runRecord.usage?.input ?? executionUsage?.input,
          output: runRecord.usage?.output ?? executionUsage?.output,
          cacheRead: runRecord.usage?.cacheRead ?? executionUsage?.cacheRead,
          cacheCreation:
            runRecord.usage?.cacheCreation ?? executionUsage?.cacheCreation,
        }
      : null;
  if (runRecord.durationMs !== null) {
    core.setOutput("duration_ms", String(runRecord.durationMs));
  }
  if (runRecord.costUsd !== null) {
    core.setOutput("cost_usd", String(runRecord.costUsd));
  }
  if (telemetryUsage?.input !== undefined) {
    core.setOutput("input_tokens", String(telemetryUsage.input));
  }
  if (telemetryUsage?.output !== undefined) {
    core.setOutput("output_tokens", String(telemetryUsage.output));
  }
  if (telemetryUsage?.cacheRead !== undefined) {
    core.setOutput("cache_read_tokens", String(telemetryUsage.cacheRead));
  }
  if (telemetryUsage?.cacheCreation !== undefined) {
    core.setOutput(
      "cache_creation_tokens",
      String(telemetryUsage.cacheCreation),
    );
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

function reportLaneOutcome({
  core,
  env: rawEnv = process.env,
  now = Date.now,
}) {
  const env = mergeActionOptions({
    env: rawEnv,
    specs: REPORT_OUTCOME_OPTION_SPECS,
  });
  const fallbackReason = env.FALLBACK_REASON ?? "";
  if (fallbackReason !== "" && !FALLBACK_REASONS.includes(fallbackReason)) {
    core.setFailed(
      `fallback-reason must be empty or one of: ${FALLBACK_REASONS.join(", ")}.`,
    );
    return;
  }
  const minShellCalls = env.FAILED_SHELL_MIN_CALLS ?? "";
  if (minShellCalls !== "" && !/^[1-9]\d{0,5}$/u.test(minShellCalls)) {
    core.setFailed("failed-shell-min-calls must be a whole number from 1.");
    return;
  }
  const completionClass = env.COMPLETION_CLASS || "incomplete";
  if (!["incomplete", "review-unposted"].includes(completionClass)) {
    core.setFailed(
      "completion-class must be empty, incomplete or review-unposted.",
    );
    return;
  }

  const outcome = env.LANE_OUTCOME ?? "";
  const lane = env.LANE_NAME ?? "Claude review";
  const executionFile = env.EXECUTION_FILE ?? "";
  const runRecord = {
    ...readRunRecord(executionFile),
    ...readLegLog(env.LOG_FILE ?? ""),
  };
  const laneId = env.LANE_ID ?? "";
  const credential = env.CREDENTIAL ?? "";
  const executionUsage =
    laneId !== "" ? readExecutionUsage(executionFile) : null;
  const stopReason = laneId !== "" ? readStopReason(executionFile) : null;
  emitTelemetryOutputs(core, runRecord, executionUsage, {
    stopReason,
    fallbackReason: laneId !== "" ? fallbackReason : "",
  });

  const runCtx = runContext({
    runId: env.RUN_ID ?? "",
    runAttempt: env.RUN_ATTEMPT ?? "",
    job: env.JOB_ID ?? "",
    jobId: env.LEG_JOB_ID ?? "",
    laneId,
    credential,
    budgetDir: env.API_BUDGET_DIR ?? "",
    parentTraceparent: env.PARENT_TRACEPARENT ?? "",
  });
  if ((env.LEG_JOB_ID ?? "") !== "" && runCtx.jobId === null) {
    core.warning(
      "job-id is not a job key, so the lane record carries no jobId.",
    );
  }

  const report = (
    stepOutcome,
    failureClass = "",
    recordClass = failureClass,
    { shellFailed = false } = {},
  ) => {
    const { record, missing } = laneReport(runRecord, {
      laneId,
      outcome: stepOutcome,
      failureClass,
      recordClass,
      shellFailed,
      maxTurns: env.MAX_TURNS ?? "",
      credential,
      fallbackReason,
      handoff: env.HANDOFF ?? "",
      context: runCtx,
    });
    if (record === null && laneId !== "") {
      core.warning(
        `${lane} wrote no lane record: ${missing.join(" and ")} ` +
          `${missing.length === 1 ? "is" : "are"} empty or invalid.`,
      );
    }
    if (record !== null) core.setOutput("record", JSON.stringify(record));
    const line = recordText(record);
    return {
      before: line === "" ? "" : `${line} `,
      after: line === "" ? "" : ` ${line}`,
    };
  };

  if (outcome === "success") {
    if (executionFile !== "" && fs.existsSync(executionFile)) {
      const completion = env.COMPLETION ?? "";
      if (env.REQUIRE_COMPLETION === "true" && completion !== "complete") {
        const { after } = report(outcome, "", completionClass);
        core.error(
          `${lane} concluded: ${outcome}, ${completionClass}, no completed ` +
            `review was found: ${completion || "the completion check reported nothing"}.${after}`,
        );
        core.setOutput("failure_class", completionClass);
        core.setOutput("review_detail", "(no completed review was found)");
        core.setOutput("review_failed", "true");
        core.setOutput("review_ran", "false");
        return;
      }
      const failedShell =
        env.DETECT_FAILED_SHELL === "true"
          ? failedShellCalls(
              readMessages(executionFile),
              minShellCalls === "" ? undefined : Number(minShellCalls),
            )
          : 0;
      if (failedShell > 0) {
        const { before } = report(outcome, "", "", { shellFailed: true });
        core.warning(
          `${lane} completed, shell-failed: all ` +
            `${failedShell} allowed Bash call(s) failed, so the review ran ` +
            `with no working shell. ${before}Findings (if any) are in the PR comments.`,
        );
      } else {
        const { before } = report(outcome);
        core.notice(
          `${lane} completed. ${before}Findings (if any) are in the PR comments.`,
        );
      }
      core.setOutput("review_failed", "false");
      core.setOutput("review_ran", "true");
      return;
    }
    const { before } = report(outcome, "", "skipped-validation");
    core.warning(
      `${lane} concluded: ${outcome}, skipped-validation, with no ` +
        "execution evidence: the action skipped itself before running " +
        "(workflow-validation skip: the caller's workflow file must " +
        `match the default branch's copy). ${before}Nothing was reviewed.`,
    );
    core.setOutput("failure_class", "skipped-validation");
    core.setOutput("review_detail", "(no execution file was produced)");
    core.setOutput("review_failed", "false");
    core.setOutput("review_ran", "false");
    return;
  }

  const startedAt = Number(env.STEP_STARTED_AT || Number.NaN);
  const budgetMinutes = Number(env.STEP_TIMEOUT_MINUTES || Number.NaN);
  const timedOut = now() / 1000 - startedAt >= budgetMinutes * 60;
  const classified = classifyExecutionFile(executionFile, {
    timedOut,
    maxTurns: env.MAX_TURNS ?? "",
    installFailed: env.INSTALL_OUTCOME === "failure",
  });
  const { reviewDetail } = classified;
  const known = (env.KNOWN_FAILURE_CLASS ?? "").trim();
  const failureClass = CLASS_PATTERN.test(known)
    ? known
    : classified.failureClass;

  const signal = /security/iu.test(lane) ? "security" : "code-quality";
  const { before } = report(outcome, failureClass);
  const skipped = /review/iu.test(lane) ? "AI review" : lane;
  const annotate =
    laneId !== "" && env.HANDOFF === "true" ? core.notice : core.error;
  annotate(
    failureClass === "rate-limit"
      ? `${skipped} skipped: usage limit reached; re-run after it resets ` +
          `(${lane} exited with: ${outcome}, rate-limit). ` +
          `${before}Last SDK result: ${reviewDetail}`
      : failureClass === "max-turns"
        ? `${lane} stopped: turn budget used ` +
          `(${lane} exited with: ${outcome}, max-turns); ` +
          "the work is too big for one run, split it. " +
          `${before}Last SDK result: ${reviewDetail}`
        : failureClass === "credential-stop"
          ? `${lane} output withheld: the credential scan matched its log or structured output; ` +
            `inspect the run (${lane} exited with: ${outcome}, credential-stop). ` +
            `${before}Last SDK result: ${reviewDetail}`
          : `${lane} exited with: ${outcome}, ${failureClass} ` +
            `(infrastructure error, not a ${signal} signal, e.g. usage limit, ` +
            "OIDC failure, SDK crash, or is_error result). " +
            `${before}Last SDK result: ${reviewDetail}`,
  );

  core.setOutput("failure_class", failureClass);
  core.setOutput("review_detail", reviewDetail);
  if (failureClass === "rate-limit" && runRecord.resetsAt) {
    core.setOutput("resets_at", runRecord.resetsAt);
  }
  core.setOutput("review_failed", "true");
  core.setOutput("review_ran", "false");
}

module.exports = {
  reportLaneOutcome,
};
