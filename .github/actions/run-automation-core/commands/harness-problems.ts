/**
 * `report-harness-problems`: surface task or environment problems reported in structured outputs.
 */

import type { CommandExecutionContext, CommandResult } from "./batch.ts";
import { readOptionalPayload } from "./payload.ts";

export const MAX_HARNESS_PROBLEMS = 10;
const MAX_PROBLEM_CHARS = 300;

export function readHarnessProblems(
  output: Readonly<Record<string, unknown>>,
): string[] {
  const raw = output.harness_problems;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item): item is string => typeof item === "string")
    .map((item) =>
      item
        .replace(/[\p{Cc}\p{Cf}]/gu, " ")
        .replace(/\s+/gu, " ")
        .trim()
        .slice(0, MAX_PROBLEM_CHARS),
    )
    .filter((item) => item !== "")
    .slice(0, MAX_HARNESS_PROBLEMS);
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
  const problems = readHarnessProblems(
    readOptionalPayload(ctx.payloadFile, ctx.payload),
  );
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
