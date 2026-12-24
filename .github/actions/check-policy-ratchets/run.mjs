import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync } from "node:fs";
import path from "node:path";
import process from "node:process";

import { summarizePolicyRatchets } from "#automation-core/checks";

import { withoutCommands, writeError, writeLog } from "../check-static-analysis/tools/step-log.mjs";
import { qualifyBaseRef } from "./base-ref.mjs";

const ENGINE = "components/policy-ratchets/check-policy-ratchets.mjs";
const MAX_REPORT_BYTES = 128 * 1024 * 1024;

function locateEngine(standardsDir) {
  const root = String(standardsDir ?? "").trim();
  const file = path.resolve(root, ENGINE);
  if (root && existsSync(file)) return file;
  throw new Error(
    `the engine cannot be read: ${root ? `${file} does not exist` : "STANDARDS_DIR is not set"}. Fix: re-run the job if the standards download failed, else restore ${ENGINE} in melodic-software/standards. Not a fix: switching the check off.`,
  );
}

function engineArguments(env) {
  const options = {
    "--root": env.GITHUB_WORKSPACE || process.cwd(),
    "--config": env.AUTOMATION_CONFIG_PATH,
    "--base-ref": qualifyBaseRef(env.BASE_REF),
    "--mode": env.POLICY_RATCHETS_MODE,
    "--mutation-report": env.MUTATION_REPORT_PATH,
  };
  return [
    "--json",
    ...Object.entries(options)
      .filter(([, value]) => value)
      .flat(),
  ];
}

function parseReport(stdout) {
  try {
    return JSON.parse(stdout);
  } catch {
    return undefined;
  }
}

function isReportOf(status, report) {
  return (
    Array.isArray(report?.blockingFindings) &&
    Array.isArray(report.advisoryFindings) &&
    typeof report.configSource === "string" &&
    typeof report.mode === "string" &&
    typeof report.filesScanned === "number" &&
    typeof report.mutationReport?.status === "string" &&
    report.ok === (report.blockingFindings.length === 0) &&
    status === (report.ok ? 0 : 1)
  );
}

function runEngine(env) {
  const { status, signal, error, stdout } = spawnSync(
    process.execPath,
    [locateEngine(env.STANDARDS_DIR), ...engineArguments(env)],
    {
      encoding: "utf8",
      env,
      maxBuffer: MAX_REPORT_BYTES,
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  const report = parseReport(stdout);
  if (isReportOf(status, report)) return report;
  const cause = error?.message ?? signal ?? `exit code ${String(status)}`;
  throw new Error(
    `the engine ended without a valid report (${cause}), so nothing counts as checked. Fix: correct what it names above; if it names no file or setting of this repository, repair ${ENGINE} in melodic-software/standards. Not a fix: switching the check off.`,
  );
}

function appendToFile(file, text) {
  if (file) appendFileSync(file, `${text}\n`, "utf8");
}

function formatLocation({ file, line }) {
  return line ? `${file}:${String(line)}` : file;
}

function formatFinding(finding) {
  return `${formatLocation(finding)}: [${finding.rule}] ${finding.message}`;
}

function listAdvisoryFindings(findings) {
  if (findings.length === 0) return "";
  const byAdvice = Map.groupBy(findings, ({ rule, message }) => `[${rule}] ${message}`);
  const lines = [...byAdvice].flatMap(([advice, found]) => [
    advice,
    ...found.map((finding) => `- ${formatLocation(finding)}`),
  ]);
  return [
    "",
    `#### Advisory findings: ${String(findings.length)}`,
    "",
    "```text",
    ...lines.map(withoutCommands),
    "```",
  ].join("\n");
}

function writeReport(report, hasBase) {
  for (const finding of report.blockingFindings) {
    writeError(`[error] ${formatFinding(finding)}`);
  }
  for (const finding of report.advisoryFindings) {
    writeLog(`[advisory] ${formatFinding(finding)}`);
  }
  if (report.configWarning) {
    writeLog(`::warning::policy-ratchets: ${report.configWarning}`);
  }
  const scope = hasBase ? ", blocking on findings under these or the head settings" : "";
  writeLog(`policy-ratchets: ratchet settings from ${report.configSource}${scope}`);
  writeLog(
    `policy-ratchets (${report.mode}): ${String(report.blockingFindings.length)} blocking, ${String(report.advisoryFindings.length)} advisory.`,
  );
}

function checkPolicyRatchets(env) {
  const report = runEngine(env);
  const { summaryMarkdown } = summarizePolicyRatchets({
    configPath: report.configSource,
    filesCount: report.filesScanned,
    mode: report.mode,
    buckets: report,
    mutationReport: report.mutationReport,
  });
  appendToFile(
    env.GITHUB_STEP_SUMMARY,
    `${summaryMarkdown}\n${listAdvisoryFindings(report.advisoryFindings)}`,
  );
  appendToFile(
    env.GITHUB_OUTPUT,
    `config-source=${report.configSource.replaceAll(/[\r\n]+/gu, " ")}`,
  );
  writeReport(report, Boolean(env.BASE_REF));
  return report.ok;
}

let isPassing = false;
try {
  isPassing = checkPolicyRatchets(process.env);
} catch (error) {
  writeError(`::error::policy-ratchets: ${error.message}`);
}
appendToFile(process.env.GITHUB_OUTPUT, `outcome=${isPassing ? "success" : "failure"}`);
process.exitCode = isPassing ? 0 : 1;
