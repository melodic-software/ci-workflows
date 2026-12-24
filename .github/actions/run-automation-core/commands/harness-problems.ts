/**
 * `report-harness-problems`: surface task or environment problems reported in
 * structured outputs (`harness_problems`) and/or `run-result.v1.json` (`harnessProblems`).
 */

import { existsSync, readFileSync } from "node:fs";
import process from "node:process";

import { redactShortAndSensitiveTokens } from "#automation-core/runtime";

import type { CommandExecutionContext, CommandResult } from "./batch.ts";
import { readOptionalPayload } from "./payload.ts";

export const MAX_HARNESS_PROBLEMS = 10;
const MAX_PROBLEM_CHARS = 300;

const INVISIBLE_MARK = "\uFEFF";
const SPLIT_TOKEN_RE = /\[REDACTED\][^\s@"'\\[]*(?:\uFEFF[^\s@"'\\]+)+/gu;

/**
 * An invisible character can stand between a word and a token or inside a token, so
 * this redacts with a mark in its place and again without it, then cuts the line.
 */
export function sanitizeHarnessProblemLine(item: string): string {
  const marked = item
    .replace(/[\p{Cf}\p{Variation_Selector}]+/gu, INVISIBLE_MARK)
    .replace(/\p{Cc}/gu, " ");
  const joined = redactShortAndSensitiveTokens(marked)
    .replace(SPLIT_TOKEN_RE, "[REDACTED]")
    .replaceAll(INVISIBLE_MARK, "");
  return redactShortAndSensitiveTokens(joined)
    .replace(/(?<=\w)\[REDACTED\]/gu, " [REDACTED]")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, MAX_PROBLEM_CHARS);
}

function collectRawProblemStrings(output: Readonly<Record<string, unknown>>): string[] {
  return [output.harness_problems, output.harnessProblems]
    .flatMap((list): unknown[] => (Array.isArray(list) ? list : []))
    .filter((item): item is string => typeof item === "string");
}

export function readHarnessProblems(output: Readonly<Record<string, unknown>>): string[] {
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

function readSupplementaryRunResultProblems(primaryFile: string): readonly string[] {
  const runResultFile = (process.env.AUTOMATION_RUN_RESULT_FILE ?? "").trim();
  if (runResultFile === "" || runResultFile === primaryFile || !existsSync(runResultFile)) {
    return [];
  }
  try {
    const parsed = JSON.parse(readFileSync(runResultFile, "utf8")) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return [];
    }
    return readHarnessProblems(parsed as Readonly<Record<string, unknown>>);
  } catch {
    return [];
  }
}

function escapeMarkdown(text: string): string {
  return text.replace(/[&<>`*_[\]|\\]/gu, (ch) =>
    ch === "&" ? "&amp;" : ch === "<" ? "&lt;" : ch === ">" ? "&gt;" : `\\${ch}`,
  );
}

function handleReportHarnessProblems(ctx: CommandExecutionContext): CommandResult {
  const primary = readHarnessProblems(readOptionalPayload(ctx.payloadFile, ctx.payload));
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
    },
    summaryMarkdown: problems.length === 0 ? "" : summaryLines.join("\n"),
  };
}

export const HARNESS_PROBLEM_COMMANDS: readonly [
  string,
  (ctx: CommandExecutionContext) => CommandResult,
][] = [["report-harness-problems", handleReportHarnessProblems]];
