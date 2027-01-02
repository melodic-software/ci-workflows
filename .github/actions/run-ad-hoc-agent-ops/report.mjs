import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { maxSubagentsFor } from "#actions/run-automation-core/commands/harness-settings.ts";
import { evaluateAdHocResult, isAdHocPrMode } from "#automation-core/capabilities/ad-hoc";
import { escapeTags, sanitizePlainTitle, sanitizeProseLine } from "#automation-core/presentation";
import { writeGithubOutputs } from "#automation-core/runtime";
import { sanitizeTelemetryHarnessProblems } from "#automation-core/telemetry";
import { readTextNames } from "#automation-core/text-rules";

const RESULT_FILE = "result.json";
const REPORT_FILE = "report.md";
const PUBLISH_OPERATION = "publish";
const MAX_TITLE_LENGTH = 120;
const PLAIN_TITLE = /^[a-z][\p{L}\p{M}\p{N} ,.'!%/():+_-]*$/u;
const TITLE_LINK = /\/\/|\.[a-z]{2,}\/|\b(?:www\.|[a-z][a-z0-9+.-]*:\S|gh-\d|[0-9a-f]{7,40}\b)/iu;
const TITLE_CHECK = path.join(import.meta.dirname, "check-pr-title.sh");

function validatedPrTitle(title, env) {
  if (typeof title !== "string" || title.length > MAX_TITLE_LENGTH) return "";
  if (!PLAIN_TITLE.test(title) || TITLE_LINK.test(title) || sanitizePlainTitle(title) !== title) {
    return "";
  }
  if (env.AD_HOC_OPERATION === PUBLISH_OPERATION && env.VALIDATED_PR_TITLE !== undefined) {
    return env.VALIDATED_PR_TITLE === title ? title : "";
  }
  const check = spawnSync("bash", [TITLE_CHECK], {
    cwd: env.GITHUB_WORKSPACE,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
      RUNNER_TEMP: env.RUNNER_TEMP,
    },
    input: `${title}\n`,
  });
  return check.status === 0 ? title : "";
}

function findArtifact(dirOrFile, accepts) {
  if (!dirOrFile || !existsSync(dirOrFile)) return "";
  if (statSync(dirOrFile).isFile()) return accepts(dirOrFile, true) ? dirOrFile : "";
  const entries = readdirSync(dirOrFile, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    const candidate = path.join(dirOrFile, entry.name);
    if (entry.isFile() && accepts(candidate, false)) return candidate;
  }
  return "";
}

function readStructuredOutput(outputPath) {
  const file = findArtifact(outputPath, (file, explicit) => explicit || file.endsWith(".json"));
  if (!file) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function parseExcludePathsJson(raw) {
  if (!raw?.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function resolvePushStatus(env, mode) {
  if (!isAdHocPrMode(mode) || !env.PUSHED) return "not-applicable";
  if (env.PUSHED === "true") {
    const operation = (env.AD_HOC_OPERATION ?? "evaluate").trim();
    const mintSkipped = (env.MINT_SKIP_STATUS ?? "").trim() !== "";
    if (operation !== PUBLISH_OPERATION || mintSkipped) return "pr-mint-skipped";
    return "pushed";
  }
  if (env.PUSH_RESULT === "failure" || env.PUSH_RESULT === "cancelled") return "failed";
  return "not-pushed";
}

function writeReportArtifacts({ reportDir, evaluation, patchFile, env }) {
  mkdirSync(reportDir, { recursive: true });
  writeFileSync(
    path.join(reportDir, RESULT_FILE),
    `${JSON.stringify(evaluation.resultJson, null, 2)}\n`,
  );
  writeFileSync(path.join(reportDir, REPORT_FILE), evaluation.reportMarkdown);
  if (patchFile !== "" && env.PUSHED === "true") {
    copyFileSync(patchFile, path.join(reportDir, "changes.patch"));
  }
}

const TASK_RESULTS = { failed: "failure", "changes-unfinished": "failure", skipped: "skipped" };

function buildBaseOutputs(evaluation, reportDir, title) {
  const taskResult = TASK_RESULTS[evaluation.outcome] ?? "success";
  const sanitizedProblems = sanitizeTelemetryHarnessProblems(evaluation.harnessProblems) ?? [];
  return {
    outcome: evaluation.outcome,
    "task-result": taskResult,
    "should-publish": String(evaluation.shouldPublishPr),
    "pr-title": title,
    "publish-blocked-reason": evaluation.publishBlockedReason,
    "harness-problems-count": String(evaluation.harnessProblems.length),
    "harness-problems-json":
      sanitizedProblems.length === 0 ? "" : JSON.stringify(sanitizedProblems),
    "report-dir": reportDir,
  };
}

export function recordPublishFailure({ reportDir, evaluation, env, error }) {
  const detail = error instanceof Error ? error.message : String(error);
  const partialPr = error && typeof error === "object" ? error.pr : null;
  const partialOutputs = partialPr?.number
    ? { "pr-number": partialPr.number, "pr-url": partialPr.url || "" }
    : {};
  const partialFields = partialPr?.number
    ? { prNumber: partialPr.number, prUrl: partialPr.url || "" }
    : {};
  const failedReason = `PR creation failed: ${detail}`;
  const failedResult = {
    ...evaluation.resultJson,
    outcome: "failed",
    shouldPublishPr: false,
    publishBlockedReason: failedReason,
    publishNextStep: partialPr?.number
      ? `Check pull request #${partialPr.number}, which may be closed, then start the run again.`
      : "Open the pull request from the pushed branch, or start the run again.",
    ...partialFields,
  };
  writeFileSync(path.join(reportDir, RESULT_FILE), `${JSON.stringify(failedResult, null, 2)}\n`);
  appendFileSync(
    path.join(reportDir, REPORT_FILE),
    `\n> **Publish Error:** ${escapeTags(sanitizeProseLine(failedReason))}\n`,
  );
  if (env.GITHUB_OUTPUT) {
    writeGithubOutputs(
      {
        outcome: "failed",
        "task-result": "failure",
        "should-publish": "false",
        "publish-blocked-reason": failedReason,
        ...partialOutputs,
      },
      env.GITHUB_OUTPUT,
    );
  }
}

export function evaluateReport({ env, capability, mode, hold }) {
  const stagingDir = (name) => path.join(env.RUNNER_TEMP ?? tmpdir(), name);
  const patchFile = findArtifact(
    env.PATCH_PATH ?? stagingDir("ad-hoc-patch"),
    (file) => statSync(file).size > 0,
  );
  const patchText = patchFile ? readFileSync(patchFile, "utf8") : "";
  const reportDir = (env.REPORT_DIR ?? stagingDir("ad-hoc-report")).trim();

  const rawOutput = readStructuredOutput(
    env.STRUCTURED_OUTPUT_PATH ?? stagingDir("ad-hoc-structured"),
  );
  const textRules = readTextNames(env.STANDARDS_DIR);
  const result = evaluateAdHocResult({
    textRules,
    capability,
    mode,
    hold,
    rawOutput,
    hasNonEmptyPatch: patchFile !== "",
    patchText,
    excludePaths: parseExcludePathsJson(env.EXCLUDE_PATHS_JSON),
    agentOutcome: (env.AGENT_OUTCOME ?? "failure").trim(),
    failureClass: (env.AGENT_FAILURE_CLASS ?? "").trim(),
    maxTurns: (env.AGENT_MAX_TURNS ?? "").trim(),
    maxSubagents: maxSubagentsFor("claude-code", env.AGENT_HARNESS_SETTINGS),
    pushStatus: resolvePushStatus(env, mode),
    ...(patchFile && env.PUSH_RESULT !== "failure"
      ? { omission: env.PUSH_REJECTED_REASON }
      : { rejectedReason: env.PUSH_REJECTED_REASON }),
  });

  const branch = env.PUSHED === "true" ? (env.TARGET_BRANCH ?? "") : "";
  const title = result.shouldPublishPr ? validatedPrTitle(rawOutput?.pr_title, env) : "";
  const evaluation = { ...result, resultJson: { ...result.resultJson, branch, title } };
  writeReportArtifacts({ reportDir, evaluation, patchFile, env });
  const baseOutputs = buildBaseOutputs(evaluation, reportDir, title);
  if (env.GITHUB_OUTPUT) {
    writeGithubOutputs(baseOutputs, env.GITHUB_OUTPUT);
  }

  return { evaluation, baseOutputs, reportDir, textRules };
}
