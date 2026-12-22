/**
 * `report-harness-problems`: surface task or environment problems reported in
 * structured outputs (`harness_problems`) and/or `run-result.v1.json` (`harnessProblems`).
 */

import { existsSync, readFileSync } from "node:fs";
import process from "node:process";

import type { CommandExecutionContext, CommandResult } from "./batch.ts";
import { readOptionalPayload } from "./payload.ts";

export const MAX_HARNESS_PROBLEMS = 10;
const MAX_PROBLEM_CHARS = 300;
const SENSITIVE_PROBLEM_TOKEN_RE =
  /\b(?:gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{12,}|sk-[A-Za-z0-9_-]{8,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|Bearer\s+[A-Za-z0-9._-]{8,})\b/gu;

export function sanitizeHarnessProblemLine(item: string): string {
  return item
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(SENSITIVE_PROBLEM_TOKEN_RE, "[REDACTED]")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, MAX_PROBLEM_CHARS);
}

function collectRawProblemStrings(
  output: Readonly<Record<string, unknown>>,
): string[] {
  const candidates: unknown[] = [];
  if (Array.isArray(output.harness_problems)) {
    candidates.push(...output.harness_problems);
  }
  if (Array.isArray(output.harnessProblems)) {
    candidates.push(...output.harnessProblems);
  }
  return candidates.filter((item): item is string => typeof item === "string");
}

export function readHarnessProblems(
  output: Readonly<Record<string, unknown>>,
): string[] {
  const seen = new Set<string>();
  const problems: string[] = [];
  for (const raw of collectRawProblemStrings(output)) {
    const cleaned = sanitizeHarnessProblemLine(raw);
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

export function sanitizeTelemetryHarnessProblems(
  raw: unknown,
): readonly string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const problems = readHarnessProblems({ harnessProblems: raw });
  return problems.length > 0 ? problems : undefined;
}

function readSupplementaryRunResultProblems(
  primaryFile: string,
): readonly string[] {
  const runResultFile = (process.env.AUTOMATION_RUN_RESULT_FILE ?? "").trim();
  if (
    runResultFile === "" ||
    runResultFile === primaryFile ||
    !existsSync(runResultFile)
  ) {
    return [];
  }
  try {
    const parsed = JSON.parse(readFileSync(runResultFile, "utf8")) as unknown;
    if (
      parsed === null ||
      typeof parsed !== "object" ||
      Array.isArray(parsed)
    ) {
      return [];
    }
    return readHarnessProblems(parsed as Readonly<Record<string, unknown>>);
  } catch {
    return [];
  }
}

function escapeMarkdown(text: string): string {
  return text.replace(/[&<>`*_[\]|\\]/gu, (ch) =>
    ch === "&"
      ? "&amp;"
      : ch === "<"
        ? "&lt;"
        : ch === ">"
          ? "&gt;"
          : `\\${ch}`,
  );
}

function handleReportHarnessProblems(
  ctx: CommandExecutionContext,
): CommandResult {
  const primary = readHarnessProblems(
    readOptionalPayload(ctx.payloadFile, ctx.payload),
  );
  const supplemental = readSupplementaryRunResultProblems(ctx.payloadFile);
  const problems = readHarnessProblems({
    harnessProblems: [...primary, ...supplemental],
  });
  const stage = ctx.stage || "stage";
  const summaryLines = [
    `### Harness problems reported by \`${stage}\``,
    "",
    ...problems.map((problem) => `- ${escapeMarkdown(problem)}`),
    "",
  ];
  return {
    outputs: {
      "result-json": JSON.stringify({ harnessProblems: problems }),
      "harness-problems": String(problems.length),
      "harness-problems-json": JSON.stringify(problems),
    },
    summaryMarkdown: problems.length === 0 ? "" : summaryLines.join("\n"),
  };
}

export const HARNESS_PROBLEM_COMMANDS: readonly [
  string,
  (ctx: CommandExecutionContext) => CommandResult,
][] = [["report-harness-problems", handleReportHarnessProblems]];
