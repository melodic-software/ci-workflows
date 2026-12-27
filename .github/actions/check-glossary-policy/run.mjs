import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import workflowCommands from "../../scripts/workflow-commands.cjs";

const { escapeData, escapeProperty } = workflowCommands;

const VALID_MODES = new Set(["advisory", "enforcing"]);
const MAX_BUFFER = 64 * 1024 * 1024;
const CHECK = "glossary-policy";
const CHECKER = "components/glossary-policy/check-glossaries.mjs";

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

function checkGlossaries(standardsRoot, targetRoot) {
  const checker = path.join(standardsRoot, CHECKER);
  if (!fs.existsSync(checker)) {
    return {
      check: CHECK,
      findings: [],
      problem: `${CHECKER} is missing from the standards checkout, so this check did not run. Fix: re-run the job if the download failed, else restore the file in melodic-software/standards. Not a fix: removing the check.`,
    };
  }
  const { stdout, stderr, error, status } = spawnSync(
    process.execPath,
    [checker, "--repo", targetRoot, "--json"],
    { encoding: "utf8", maxBuffer: MAX_BUFFER },
  );
  const parsed = parseJsonReport(stdout);
  if (parsed !== undefined) {
    return {
      check: CHECK,
      findings: parsed.findings,
      stats: parsed.stats,
    };
  }
  return {
    check: CHECK,
    findings: [],
    problem: (stderr || String(error || `exit ${status}`)).trim(),
  };
}

export function runGlossaryPolicy({ standardsRoot, targetRoot = ".", mode = "advisory" }) {
  const parsedMode = parseMode(mode);
  const resolvedStandards = String(standardsRoot ?? "").trim();
  const result =
    resolvedStandards && fs.existsSync(resolvedStandards)
      ? checkGlossaries(resolvedStandards, path.resolve(targetRoot))
      : {
          check: "standards-checkout",
          findings: [],
          problem: "standards checkout path is missing or unavailable",
        };
  const isClean = result.findings.length === 0 && result.problem === undefined;
  return { mode: parsedMode, ok: isClean || parsedMode === "advisory", result };
}

const onOneLine = (text) =>
  String(text ?? "")
    .trim()
    .replaceAll(/\s*[\r\n]+\s*/gu, " ");

const formatDetail = (message, remediation) =>
  remediation ? `${message} Fix: ${remediation}` : message;

function describeResult({ check, findings, problem, stats }) {
  if (problem !== undefined) return [onOneLine(`${check}: ${problem}`)];
  if (findings.length === 0) {
    const detail =
      typeof stats?.glossaryCount === "number"
        ? ` (${String(stats.glossaryCount)} glossary file(s), ${String(stats.termCount ?? 0)} term(s))`
        : "";
    return [`${check}: passed${detail}`];
  }
  return [
    `${check}: ${String(findings.length)} finding(s)`,
    ...findings.map(({ file, line, rule, message, remediation }) =>
      onOneLine(
        `- ${file}${line === undefined ? "" : `:${String(line)}`}: ${rule ?? check}: ${formatDetail(message, remediation)}`,
      ),
    ),
  ];
}

function emitAnnotations({ check, findings, problem }, level) {
  if (problem !== undefined) {
    process.stdout.write(
      `::${level} title=${escapeProperty(check)}::${escapeData(onOneLine(problem))}\n`,
    );
    return;
  }
  for (const { file, line, rule, message, remediation } of findings) {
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

export function main(env = process.env) {
  const report = runGlossaryPolicy({
    standardsRoot: env.STANDARDS_ROOT,
    targetRoot: env.TARGET_ROOT || ".",
    mode: env.MODE || "advisory",
  });
  const level = report.mode === "enforcing" ? "error" : "warning";
  const lines = describeResult(report.result);
  process.stdout.write(`${lines.join("\n")}\n`);
  emitAnnotations(report.result, level);
  if (env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(
      env.GITHUB_STEP_SUMMARY,
      `### Glossary policy (${report.mode})\n\`\`\`text\n${lines.join("\n")}\n\`\`\`\n`,
      "utf8",
    );
  }
  return report.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    process.exitCode = main();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stdout.write(`::error title=Glossary policy::${escapeData(message)}\n`);
    process.exitCode = 1;
  }
}
