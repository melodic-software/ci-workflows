import fs from "node:fs";

import { STATIC_ANALYSIS_TOOLS } from "#automation-core/checks";

import { writeError, writeLog } from "./step-log.mjs";

function toolOutcome(result) {
  if (!result || result.skipped) return "skipped";
  if (result.errorMessage) return "not-judged";
  return result.ok ? "success" : "failure";
}

export function writeGitHubOutputs(batch) {
  if (!process.env.GITHUB_OUTPUT) return;
  const lines = STATIC_ANALYSIS_TOOLS.map(
    (tool) => `${tool}-outcome=${toolOutcome(batch.resultsByTool[tool])}`,
  );
  fs.appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join("\n")}\n`, "utf8");
}

const MAX_ADVISORY_LINES = 25;

function writeKeptLimits(tool, { ok, keptFromBase = [] }, baseRef) {
  const advice = ok
    ? ""
    : ` If this change does not loosen it, ${baseRef} was tightened later: update this branch from ${baseRef}.`;
  for (const limit of keptFromBase) {
    writeError(
      `[notice] ${tool}: ${limit}. A change is held to the stricter limit of its base branch, ${baseRef}.${advice}`,
    );
  }
}

function writeExclusions(tool, exclusions) {
  for (const { glob, rule, reason, fileCount } of exclusions) {
    const subject = rule === undefined ? "" : `${JSON.stringify(rule)} in `;
    writeLog(
      `${tool}: left out ${subject}${String(fileCount)} file(s) that match ${JSON.stringify(glob)}, because ${JSON.stringify(reason)}`,
    );
  }
}

function writeToolBatchSummary(tool, result) {
  if (process.env.GITHUB_STEP_SUMMARY && result.summaryMarkdown) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${result.summaryMarkdown}\n`, "utf8");
  }
  if (result.errorMessage) {
    writeError(`[error] ${tool}: ${result.errorMessage}`);
  }
  for (const item of result.blockingFindings) {
    const loc = item.line ? `:${String(item.line)}` : "";
    writeError(`[error] ${item.file}${loc}: [${item.code}] ${item.message}`);
  }
  for (const line of result.remedy) {
    writeError(`${tool}: ${line}`);
  }
  for (const item of result.advisoryFindings.slice(0, MAX_ADVISORY_LINES)) {
    const loc = item.line ? `:${String(item.line)}` : "";
    writeLog(`[advisory] ${item.file}${loc}: [${item.code}] ${item.message}`);
  }
  const hiddenAdvisories = result.advisoryFindings.length - MAX_ADVISORY_LINES;
  if (hiddenAdvisories > 0) {
    writeLog(`${tool}: ${String(hiddenAdvisories)} more advisory finding(s) not shown`);
  }
  if (result.scanScope) {
    writeLog(`${tool}: ${result.scanScope}.`);
  }
  const skipped = result.skipped ? "skipped: " : "";
  writeLog(`${tool} (${result.mode}): ${skipped}${result.report.summary}.`);
}

export function writeBatchSummaries(batch) {
  for (const tool of batch.orderedTools) {
    const result = batch.resultsByTool[tool];
    writeKeptLimits(tool, result, batch.snapshot.baseRef);
    writeExclusions(tool, result.exclusions ?? []);
    writeToolBatchSummary(tool, result);
  }
}
