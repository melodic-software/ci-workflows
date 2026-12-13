/**
 * `report-harness-problems`: surface the problems an unattended lane reported about its
 * task or environment (`harness_problems` in its structured output) in the step summary.
 */

import { readOptionalPayload } from "./shared.mjs";

export const MAX_HARNESS_PROBLEMS = 10;
const MAX_PROBLEM_CHARS = 300;

/**
 * Read a lane's `harness_problems`, flattened to one line each, capped in count and length.
 * @param {Record<string, unknown>} output
 * @returns {string[]}
 */
export function readHarnessProblems(output) {
  const raw = output.harness_problems;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item) => typeof item === "string")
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

/** @param {string} text */
function escapeMarkdown(text) {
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

/** @param {Record<string, any>} ctx */
function handleReportHarnessProblems(ctx) {
  const problems = readHarnessProblems(
    readOptionalPayload(ctx.payloadFile, ctx.payload),
  );
  const lane = ctx.stage || "lane";
  const summaryLines = [
    `### Harness problems reported by \`${lane}\``,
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

export const HARNESS_PROBLEM_COMMANDS = [
  ["report-harness-problems", handleReportHarnessProblems],
];
