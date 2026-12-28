import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { MODEL_BY_LEVEL } from "#actions/run-automation-core/commands/shared.ts";

export const JUDGE_PROMPT = path.join(import.meta.dirname, "judge.md");
export const JUDGE_SCHEMA = path.join(import.meta.dirname, "judge.schema.json");

const SINGLE_SHOT_TOOLS = Object.freeze([]);

export function createJudgeWorkspace(workRoot) {
  const dir = path.join(workRoot, "judge");
  fs.mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "--quiet", dir]);
  return dir;
}

export function judgeSettings(promptPath) {
  return {
    stage: "eval-review-pipeline",
    model: MODEL_BY_LEVEL.balanced,
    effort: "medium",
    maxTurns: 5,
    timeoutMs: 5 * 60_000,
    tools: SINGLE_SHOT_TOOLS,
    allowedTools: [],
    disallowedTools: ["Read", "Grep", "Glob", "Edit", "Write", "Bash", "WebFetch", "WebSearch"],
    promptPath,
    schemaPath: JUDGE_SCHEMA,
  };
}

export function buildJudgePrompt(defect, findings) {
  const { path: file, lineStart, lineEnd, summary, secondSummary } = defect;
  const data = {
    defect: { path: file, lineStart, lineEnd, summary, secondSummary },
    findings: findings.map((finding, index) => ({
      index,
      path: finding.path,
      line: finding.line,
      message: finding.message,
      fix: finding.suggestion ?? finding.remediation,
    })),
  };
  return `${fs.readFileSync(JUDGE_PROMPT, "utf8")}\n${JSON.stringify(data, null, 2)}\n`;
}

function coversEachFinding(matches, count) {
  const indexes = matches.map(({ index }) => index).sort((a, b) => a - b);
  return indexes.length === count && indexes.every((index, i) => index === i);
}

export async function judgeFindings({ defect, findings, workingDir, promptPath, invoke }) {
  fs.mkdirSync(path.dirname(promptPath), { recursive: true });
  fs.writeFileSync(promptPath, buildJudgePrompt(defect, findings));
  const result = await invoke({
    settings: judgeSettings(promptPath),
    partition: { workingDir },
  });
  const matches = result.structuredOutput?.matches ?? [];
  return {
    ...result,
    matches,
    failureClass:
      result.failureClass || (coversEachFinding(matches, findings.length) ? "" : "incomplete"),
  };
}
