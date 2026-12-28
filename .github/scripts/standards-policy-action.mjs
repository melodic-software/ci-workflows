import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import workflowCommands from "./workflow-commands.cjs";

const { escapeData, escapeProperty } = workflowCommands;

const VALID_MODES = new Set(["advisory", "enforcing"]);
const MAX_BUFFER = 64 * 1024 * 1024;
const DEFAULT_BLOCKING = (finding) => finding.severity !== "warning";

function parseMode(raw) {
  const value = String(raw).trim();
  if (VALID_MODES.has(value)) return value;
  throw new Error(`mode must be advisory or enforcing, got "${value}"`);
}

function parseJsonReport(stdout) {
  try {
    const parsed = JSON.parse(stdout);
    if (Array.isArray(parsed?.findings)) return parsed;
    return undefined;
  } catch {
    return undefined;
  }
}

const onOneLine = (text) =>
  String(text ?? "")
    .trim()
    .replaceAll(/\s*[\r\n]+\s*/gu, " ");

function formatDetail(message, remediation) {
  if (!remediation) return message;
  return remediation.startsWith("Fix:")
    ? `${message} ${remediation}`
    : `${message} Fix: ${remediation}`;
}

function buildParsedResult({ checker, check, parsed, status, stderr, error, isBlockingFinding }) {
  const notes = Array.isArray(parsed.notes) ? parsed.notes : [];
  const failedWithoutBlocking =
    (status !== 0 || parsed.ok === false) && !parsed.findings.some(isBlockingFinding);
  if (!failedWithoutBlocking) {
    return { check, findings: parsed.findings, stats: parsed.stats, notes };
  }
  const detail = (stderr || String(error || "")).trim();
  const reason = detail ? ` (${detail})` : "";
  return {
    check,
    findings: parsed.findings,
    stats: parsed.stats,
    notes,
    problem: `${checker} exited ${String(status)} with ok=${String(parsed.ok)} and no blocking findings${reason}.`,
  };
}

function invokeChecker({
  check,
  checker,
  buildArgs,
  isBlockingFinding,
  standardsRoot,
  targetRoot,
}) {
  const checkerPath = path.join(standardsRoot, checker);
  if (!fs.existsSync(checkerPath)) {
    return {
      check,
      findings: [],
      notes: [],
      problem: `${checker} is missing from the standards checkout, so this check did not run. Fix: re-run the job if the download failed, else restore the file in melodic-software/standards. Not a fix: removing the check.`,
    };
  }
  const { stdout, stderr, error, status } = spawnSync(
    process.execPath,
    [checkerPath, ...buildArgs(targetRoot)],
    { encoding: "utf8", maxBuffer: MAX_BUFFER },
  );
  const parsed = parseJsonReport(stdout);
  if (parsed !== undefined) {
    return buildParsedResult({ checker, check, parsed, status, stderr, error, isBlockingFinding });
  }
  return {
    check,
    findings: [],
    notes: [],
    problem: (stderr || String(error || `exit ${status}`)).trim(),
  };
}

function formatFindingLine(check, { file, line, rule, message, remediation }) {
  const location = line === undefined ? file : `${file}:${String(line)}`;
  return onOneLine(`- ${location}: ${rule ?? check}: ${formatDetail(message, remediation)}`);
}

function describeResult(result, formatPassedDetail) {
  const { check, findings, problem, stats, notes = [] } = result;
  const noteLines = notes.map((note) => onOneLine(`${check}: ${note}`));
  const findingLines = findings.map((finding) => formatFindingLine(check, finding));
  if (problem !== undefined) {
    return [onOneLine(`${check}: ${problem}`), ...noteLines, ...findingLines];
  }
  if (findings.length === 0) {
    const detail = formatPassedDetail ? formatPassedDetail(stats) : "";
    return [`${check}: passed${detail}`, ...noteLines];
  }
  return [`${check}: ${String(findings.length)} finding(s)`, ...noteLines, ...findingLines];
}

function annotationLevel(mode, finding, isBlockingFinding) {
  if (mode !== "enforcing") return "warning";
  return isBlockingFinding(finding) ? "error" : "warning";
}

function emitAnnotations(result, mode, isBlockingFinding) {
  const { check, findings, notes = [], problem } = result;
  for (const note of notes) {
    process.stdout.write(
      `::notice title=${escapeProperty(check)}::${escapeData(onOneLine(note))}\n`,
    );
  }
  if (problem !== undefined) {
    const level = mode === "enforcing" ? "error" : "warning";
    process.stdout.write(
      `::${level} title=${escapeProperty(check)}::${escapeData(onOneLine(problem))}\n`,
    );
  }
  for (const finding of findings) {
    const { file, line, rule, message, remediation } = finding;
    const level = annotationLevel(mode, finding, isBlockingFinding);
    const location = [
      ...(file ? [`file=${escapeProperty(file)}`] : []),
      ...(line ? [`line=${String(line)}`] : []),
      `title=${escapeProperty(`${check} ${rule ?? ""}`.trim())}`,
    ].join(",");
    process.stdout.write(
      `::${level} ${location}::${escapeData(onOneLine(formatDetail(message, remediation)))}\n`,
    );
  }
}

export function createStandardsPolicyAction({
  check,
  title,
  checker,
  buildArgs,
  formatPassedDetail,
  isBlockingFinding = DEFAULT_BLOCKING,
}) {
  function run({ standardsRoot, targetRoot = ".", mode = "advisory" }) {
    const parsedMode = parseMode(mode);
    const resolvedStandards = String(standardsRoot ?? "").trim();
    const result =
      resolvedStandards && fs.existsSync(resolvedStandards)
        ? invokeChecker({
            check,
            checker,
            buildArgs,
            isBlockingFinding,
            standardsRoot: resolvedStandards,
            targetRoot: path.resolve(targetRoot),
          })
        : {
            check: "standards-checkout",
            findings: [],
            notes: [],
            problem: "standards checkout path is missing or unavailable",
          };
    const hasBlocking = result.findings.some(isBlockingFinding);
    const isClean = !hasBlocking && result.problem === undefined;
    return { mode: parsedMode, ok: isClean || parsedMode === "advisory", result };
  }

  function main(env = process.env) {
    const report = run({
      standardsRoot: env.STANDARDS_ROOT,
      targetRoot: env.TARGET_ROOT || ".",
      mode: env.MODE || "advisory",
    });
    const lines = describeResult(report.result, formatPassedDetail);
    process.stdout.write(`${lines.join("\n")}\n`);
    emitAnnotations(report.result, report.mode, isBlockingFinding);
    if (env.GITHUB_STEP_SUMMARY) {
      fs.appendFileSync(
        env.GITHUB_STEP_SUMMARY,
        `### ${title} (${report.mode})\n\`\`\`text\n${lines.join("\n")}\n\`\`\`\n`,
        "utf8",
      );
    }
    return report.ok ? 0 : 1;
  }

  function runCli() {
    try {
      process.exitCode = main();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stdout.write(`::error title=${escapeProperty(title)}::${escapeData(message)}\n`);
      process.exitCode = 1;
    }
  }

  return { run, main, runCli };
}
