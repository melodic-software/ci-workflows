import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";

import {
  AD_HOC_RESULT_SCHEMA_VERSION,
  isFailedAdHocRun,
} from "#automation-core/capabilities/ad-hoc";
import { sanitizeProseLine } from "#automation-core/presentation";
import { writeGithubOutputs, writeStepSummary } from "#automation-core/runtime";
import workflowCommands from "#scripts/workflow-commands";

const PLANNED_ON_SCHEDULE = /^(?:open-pr-limit-reached|stage-disabled)\b/u;
const BUDGET_PAUSED =
  "ci-budget-paused: private CI is outside the primary budget tier. Fix: wait for the primary tier to return. Not a fix: switching to readonly.";
const STAGE_DISABLED =
  "stage-disabled: automation.json turns the ad-hoc agent off. Fix: turn it on after owner review.";
const UNKNOWN_EVENT =
  "event-not-supported: the on-demand agent starts by hand or on a schedule. Fix: start it that way.";
const NO_RESULT = "The run stored no result. Read the log of the job that failed.";
const OPEN_DRAFT = {
  "changes-unfinished": "but the task is not finished",
  "changes-unverified": "but not every check passed",
};

function findRefusal(trigger, preparation) {
  if (trigger.result === "skipped") return BUDGET_PAUSED;
  if (trigger.result !== "success") return "";
  if (trigger.outputs.proceed !== "true") {
    return `trigger-refused: ${trigger.outputs.reason}. Fix: start the run as a person whom the trigger policy trusts.`;
  }
  if (preparation.result === "skipped") return UNKNOWN_EVENT;
  if (preparation.result !== "success") return "";
  if (preparation.outputs["skip-reason"]) return preparation.outputs["skip-reason"];
  return preparation.outputs["should-run"] ? "" : STAGE_DISABLED;
}

function describeOutcome(outcome, published) {
  const gap = OPEN_DRAFT[outcome];
  if (gap) {
    return `Draft pull request #${published["pr-number"]} is open, ${gap}. Its text says what is missing.`;
  }
  return published["publish-blocked-reason"] || (outcome === "failed" ? NO_RESULT : "");
}

function storeRefusal(reason, env) {
  const reportDir = path.join(env.RUNNER_TEMP ?? tmpdir(), "ad-hoc-refusal");
  const result = {
    schemaVersion: AD_HOC_RESULT_SCHEMA_VERSION,
    capability: env.CAPABILITY ?? "",
    mode: env.MODE ?? "",
    outcome: "refused",
    shouldPublishPr: false,
    publishBlockedReason: reason,
    publishNextStep: "Remove this cause, then start the run again.",
  };
  mkdirSync(reportDir, { recursive: true });
  writeFileSync(path.join(reportDir, "result.json"), `${JSON.stringify(result, null, 2)}\n`);
  return reportDir;
}

function judgeRun(env) {
  const results = JSON.parse(env.RESULTS_JSON);
  const refusal = findRefusal(results["verify-trigger"], results["resolve-ad-hoc"]);
  if (refusal) {
    const isPlanned = env.EVENT_NAME === "schedule" && PLANNED_ON_SCHEDULE.test(refusal);
    return { outcome: "refused", message: refusal, level: isPlanned ? "notice" : "error" };
  }
  const published = results["publish-ad-hoc-result"].outputs;
  const outcome = published.outcome || "failed";
  const publishBlockedReason = published["publish-blocked-reason"] ?? "";
  const isFailed = isFailedAdHocRun({ outcome, publishBlockedReason });
  const openLevel = outcome === "changes-unverified" ? "warning" : "";
  return {
    outcome,
    message: describeOutcome(outcome, published),
    level: isFailed ? "error" : openLevel,
  };
}

export async function runReportOutcome({ env = process.env } = {}) {
  const { outcome, message, level } = judgeRun(env);
  const title = `Ad-hoc run: ${outcome}`;
  if (level) {
    process.stdout.write(
      `::${level} title=${workflowCommands.escapeProperty(title)}::${workflowCommands.escapeData(message)}\n`,
    );
  }
  await writeStepSummary(
    [`## ${title}`, sanitizeProseLine(message)].join("\n\n").trim(),
    env.GITHUB_STEP_SUMMARY ?? "",
  );
  const isRefused = outcome === "refused";
  writeGithubOutputs(
    {
      outcome,
      "refusal-reason": isRefused ? message : "",
      "report-dir": isRefused ? storeRefusal(message, env) : "",
    },
    env.GITHUB_OUTPUT ?? "",
  );
  return { outcome, isFailed: level === "error" };
}
