import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";

import {
  buildRefusedAdHocResult,
  isFailedAdHocRun,
  OPEN_PULL_REQUEST,
  renderAdHocRunSummary,
} from "#automation-core/capabilities/ad-hoc";
import { writeGithubOutputs, writeStepSummary } from "#automation-core/runtime";
import {
  MAX_ENVIRONMENT_PROBLEM_CHARS,
  sanitizeHarnessProblemLine,
} from "#automation-core/telemetry";
import workflowCommands from "#scripts/workflow-commands";

import { buildPatchRecoverySteps } from "../publish-agent-output/patch-recovery.mjs";
import {
  annotateEnvironmentProblems,
  readEnvironmentProblems,
} from "../report-agent-leftovers/environment-problems.mjs";

const PLANNED_ON_SCHEDULE = /^(?:open-pr-limit-reached|provider-disabled|stage-disabled)\b/u;
const BUDGET_PAUSED =
  "ci-budget-paused: private CI is outside the primary budget tier. Fix: wait for the primary tier to return. Not a fix: switching to readonly.";
const STAGE_DISABLED =
  "stage-disabled: automation.json turns the ad-hoc agent off. Fix: turn it on after owner review.";
const UNKNOWN_EVENT =
  "event-not-supported: the ad hoc agent starts by hand or on a schedule. Fix: start it that way.";
const NO_RESULT = "The run stored no result. Read the log of the job that failed.";

function findRefusal(trigger, preparation, claim, agent) {
  if (trigger.result === "skipped") return BUDGET_PAUSED;
  if (trigger.result !== "success") return "";
  if (trigger.outputs.proceed !== "true") {
    return `trigger-refused: ${trigger.outputs.reason}. Fix: start the run as a person whom the trigger policy trusts.`;
  }
  if (preparation.result === "skipped") return UNKNOWN_EVENT;
  if (preparation.result !== "success") return "";
  if (preparation.outputs["skip-reason"]) return preparation.outputs["skip-reason"];
  if (!preparation.outputs["should-run"]) return STAGE_DISABLED;
  return claim?.outputs.refusal || agent?.outputs["claim-refusal"] || "";
}

function describeOutcome(outcome, published) {
  const state = OPEN_PULL_REQUEST[outcome];
  if (state) {
    return `Draft pull request #${published["pr-number"]} is open, ${state}. Read its text first.`;
  }
  return published["publish-blocked-reason"] || (outcome === "failed" ? NO_RESULT : "");
}

function storeRefusal(reason, env) {
  const reportDir = path.join(env.RUNNER_TEMP ?? tmpdir(), "ad-hoc-refusal");
  const result = buildRefusedAdHocResult({
    capability: env.CAPABILITY ?? "",
    mode: env.MODE ?? "",
    reason,
  });
  mkdirSync(reportDir, { recursive: true });
  writeFileSync(path.join(reportDir, "result.json"), `${JSON.stringify(result, null, 2)}\n`);
  return reportDir;
}

function judgeRun(results, env) {
  const refusal = findRefusal(
    results["verify-trigger"],
    results["resolve-ad-hoc"],
    results["request-issue-claim"],
    results["run-ad-hoc-agent"],
  );
  if (refusal) {
    const isPlanned = env.EVENT_NAME === "schedule" && PLANNED_ON_SCHEDULE.test(refusal);
    return {
      outcome: "refused",
      message: refusal,
      reason: refusal,
      level: isPlanned ? "notice" : "error",
    };
  }
  const published = results["publish-ad-hoc-result"].outputs;
  const outcome = published.outcome || "failed";
  const publishBlockedReason = published["publish-blocked-reason"] ?? "";
  const isFailed = isFailedAdHocRun({ outcome, publishBlockedReason });
  const openLevel = outcome === "changes-unverified" ? "warning" : "";
  return {
    outcome,
    message: describeOutcome(outcome, published),
    reason: publishBlockedReason,
    level: isFailed ? "error" : openLevel,
  };
}

function readStoredReport(dir) {
  const read = (name) => {
    const file = path.join(dir, name);
    return existsSync(file) ? readFileSync(file, "utf8") : "";
  };
  try {
    return { result: JSON.parse(read("result.json") || "null"), markdown: read("report.md") };
  } catch {
    return { result: null, markdown: "" };
  }
}

function findPullRequest(number, env) {
  if (!/^[1-9]\d*$/u.test(number ?? "")) return null;
  const server = env.GITHUB_SERVER_URL || "https://github.com";
  return { number, url: `${server}/${env.GITHUB_REPOSITORY}/pull/${number}` };
}

function collectEnvironmentProblems(agent, result) {
  const reported = readEnvironmentProblems(agent["environment-problems"]);
  if (reported.length > 0) return reported;
  return (result?.harnessProblems ?? [])
    .map((problem) => sanitizeHarnessProblemLine(problem, MAX_ENVIRONMENT_PROBLEM_CHARS))
    .filter(Boolean);
}

export async function runReportOutcome({ env = process.env } = {}) {
  const results = JSON.parse(env.RESULTS_JSON);
  const { outcome, message, reason, level } = judgeRun(results, env);
  const outputsOf = (job) => results[job]?.outputs ?? {};
  const published = outputsOf("publish-ad-hoc-result");
  const agent = outputsOf("run-ad-hoc-agent");
  const isPushed = outputsOf("push-ad-hoc-draft").pushed === "true";
  const { result, markdown } = readStoredReport(env.STORED_REPORT_DIR ?? "");
  const environmentProblems = collectEnvironmentProblems(agent, result);
  const title = `Ad-hoc run: ${outcome}`;
  if (level) {
    process.stdout.write(
      `::${level} title=${workflowCommands.escapeProperty(title)}::${workflowCommands.escapeData(message)}\n`,
    );
  }
  process.stdout.write(annotateEnvironmentProblems(environmentProblems));
  await writeStepSummary(
    renderAdHocRunSummary({
      outcome,
      mode: env.MODE ?? "",
      reason,
      result,
      pullRequest: findPullRequest(published["pr-number"], env),
      isPushed,
      reportUrl: published["report-url"] ?? "",
      environmentProblems,
      safeReportMarkdown: markdown,
      recoveryMarkdown: buildPatchRecoverySteps({
        repository: env.GITHUB_REPOSITORY,
        runId: env.GITHUB_RUN_ID,
        artifactName: agent["patch-artifact"],
        isPushed,
      }),
    }),
    env.GITHUB_STEP_SUMMARY ?? "",
  );
  const isRefused = outcome === "refused";
  writeGithubOutputs(
    {
      outcome,
      "refusal-reason": isRefused ? message : "",
      "is-planned-refusal": String(isRefused && level === "notice"),
      "report-dir": isRefused ? storeRefusal(message, env) : "",
    },
    env.GITHUB_OUTPUT ?? "",
  );
  return { outcome, isFailed: level === "error" };
}
