import { existsSync, readFileSync } from "node:fs";
import process from "node:process";

import { dropSecurityDisclosures } from "#automation-core";
import { MISSING_CHECK_TOOLS_FILE } from "#automation-core/agent-execution";
import {
  disclosesSecurityFinding,
  filtersSecurityDisclosures,
} from "#automation-core/presentation";
import {
  deduplicateHarnessProblems,
  fingerprintHarnessProblem,
  formatHarnessProblemText,
  HARNESS_PROBLEMS_SINK_RELATIVE_PATH,
  type HarnessProblemInput,
  isHarnessProblemInput,
  readHarnessProblemsJsonlFile,
  sanitizeHarnessProblemLine,
  sanitizeHarnessProblemV1,
  sanitizeTelemetryHarnessProblems,
} from "#automation-core/telemetry";
import type { HarnessProblemEntry } from "#automation-core/types";

import type { CommandExecutionContext, CommandResult } from "./batch.ts";
import { readOptionalPayload } from "./payload.ts";

export { sanitizeHarnessProblemLine };

export const MAX_HARNESS_PROBLEMS = 10;
const MAX_ENVIRONMENT_PROBLEM_CHARS = 700;

type RawProblem = string | HarnessProblemInput;

function collectRawProblems(output: Readonly<Record<string, unknown>>): RawProblem[] {
  const result: RawProblem[] = [];
  for (const list of [output.harness_problems, output.harnessProblems]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item === "string" || isHarnessProblemInput(item)) {
        result.push(item);
      }
    }
  }
  return result;
}

export function readHarnessProblems(
  output: Readonly<Record<string, unknown>>,
  maxChars?: number,
): string[] {
  const seen = new Set<string>();
  const problems: string[] = [];
  const unique = deduplicateHarnessProblems(collectRawProblems(output), (summary) =>
    sanitizeHarnessProblemLine(summary, maxChars),
  );
  for (const raw of unique) {
    const cleaned = sanitizeHarnessProblemLine(formatHarnessProblemText(raw), maxChars);
    if (cleaned !== "" && !seen.has(cleaned)) {
      seen.add(cleaned);
      problems.push(cleaned);
      if (problems.length >= MAX_HARNESS_PROBLEMS) {
        break;
      }
    }
  }
  return problems;
}

export function publishableHarnessProblems(
  stage: string,
  problems: readonly HarnessProblemEntry[],
): readonly HarnessProblemEntry[] {
  return filtersSecurityDisclosures(stage)
    ? problems.filter((entry) => !disclosesSecurityFinding(formatHarnessProblemText(entry)))
    : problems;
}

function readSupplementaryRunResultProblems(
  primaryFile: string,
  runResultFile: string,
): readonly RawProblem[] {
  if (runResultFile === "" || runResultFile === primaryFile || !existsSync(runResultFile)) {
    return [];
  }
  try {
    const parsed = JSON.parse(readFileSync(runResultFile, "utf8")) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return [];
    }
    return collectRawProblems(parsed as Readonly<Record<string, unknown>>);
  } catch {
    return [];
  }
}

function readMidRunSinkProblems(workspaceDir: string): readonly RawProblem[] {
  const fromWorkspace = workspaceDir
    ? readHarnessProblemsJsonlFile(workspaceDir, HARNESS_PROBLEMS_SINK_RELATIVE_PATH)
    : [];
  const runnerTemp = (process.env.RUNNER_TEMP ?? "").trim();
  const fromRunnerTemp = runnerTemp
    ? readHarnessProblemsJsonlFile(runnerTemp, MISSING_CHECK_TOOLS_FILE)
    : [];
  return [...fromRunnerTemp, ...fromWorkspace];
}

interface HarnessProblemReport {
  readonly fingerprint: string;
  readonly stage: string;
  readonly category: string;
  readonly subject: string;
  readonly summary: string;
}

export function reportsWithFingerprint(
  stage: string,
  problems: readonly RawProblem[],
): readonly HarnessProblemReport[] {
  const reports = new Map<string, HarnessProblemReport>();
  for (const raw of problems) {
    const problem = typeof raw === "string" ? null : sanitizeHarnessProblemV1(raw);
    const fingerprint = fingerprintHarnessProblem(problem?.subject);
    const [summary] = sanitizeTelemetryHarnessProblems(problem ? [problem.summary] : []) ?? [];
    if (
      problem?.subject === undefined ||
      fingerprint === undefined ||
      summary === undefined ||
      reports.has(fingerprint) ||
      disclosesSecurityFinding(`${problem.subject} ${summary}`)
    ) {
      continue;
    }
    const { category, subject } = problem;
    reports.set(fingerprint, { fingerprint, stage, category, subject, summary });
  }
  return [...reports.values()].slice(0, MAX_HARNESS_PROBLEMS);
}

function escapeMarkdown(text: string): string {
  return text.replace(/[&<>`*_[\]|\\]/gu, (ch) =>
    ch === "&" ? "&amp;" : ch === "<" ? "&lt;" : ch === ">" ? "&gt;" : `\\${ch}`,
  );
}

function handleReportHarnessProblems(ctx: CommandExecutionContext): CommandResult {
  const payload = readOptionalPayload(ctx.payloadFile, ctx.payload);
  const primary = collectRawProblems(payload);
  const runResultFile = (process.env.AUTOMATION_RUN_RESULT_FILE ?? "").trim();
  const supplemental = readSupplementaryRunResultProblems(ctx.payloadFile, runResultFile);
  const hasRunResult = runResultFile !== "" || Array.isArray(payload.harnessProblems);
  const midRunSink = readMidRunSinkProblems(hasRunResult ? "" : ctx.workspaceDir);
  const stage = ctx.stage || "stage";
  const isScan = filtersSecurityDisclosures(stage);
  const reported = [...supplemental, ...primary, ...midRunSink];
  const reports = reportsWithFingerprint(stage, reported);
  const publishable = isScan
    ? dropSecurityDisclosures({
        proposals: [],
        gaps: readHarnessProblems({ harnessProblems: reported }, Number.MAX_SAFE_INTEGER),
      }).publicGaps
    : reported;
  const problems = readHarnessProblems({ harnessProblems: publishable });
  const inFull = readHarnessProblems(
    { harnessProblems: publishable },
    MAX_ENVIRONMENT_PROBLEM_CHARS,
  );
  const summaryLines = [
    `### Environment problems reported by \`${stage}\``,
    "",
    ...inFull.map((problem) => `- ${escapeMarkdown(problem)}`),
    "",
  ];
  const telemetryProblems = sanitizeTelemetryHarnessProblems(problems) ?? [];
  return {
    outputs: {
      "result-json": JSON.stringify({ harnessProblems: problems }),
      "harness-problems": String(problems.length),
      "harness-problems-json": JSON.stringify(telemetryProblems),
      "harness-problem-reports": reports.length === 0 ? "" : JSON.stringify(reports),
      "environment-problems": inFull.length === 0 ? "" : JSON.stringify(inFull),
    },
    summaryMarkdown: inFull.length === 0 ? "" : summaryLines.join("\n"),
    logText: inFull.map((problem) => `Environment problem: ${problem}`).join("\n"),
  };
}

export const HARNESS_PROBLEM_COMMANDS: readonly [
  string,
  (ctx: CommandExecutionContext) => CommandResult,
][] = [["report-harness-problems", handleReportHarnessProblems]];
