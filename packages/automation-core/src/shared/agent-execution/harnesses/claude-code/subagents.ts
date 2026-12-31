import fs from "node:fs";
import path from "node:path";

import { DEFAULT_COMMAND_TIMEOUT_MS } from "../../constants.ts";
import { parseJsonRecord } from "../../stream-state.ts";
import type { SubagentSupport, SubagentTranscripts } from "../types.ts";

const SUBAGENT_TOOLS: readonly string[] = Object.freeze(["Agent", "Workflow"]);

// Why: Claude Code can also start a subagent on another machine, outside this sandbox: https://code.claude.com/docs/en/agent-sdk/typescript#agent
export const SUBAGENT_DENY_RULES: readonly string[] = Object.freeze(["Agent(isolation:remote)"]);

export function addSubagentTools(
  tools: readonly string[],
  maxSubagents: number | undefined,
): readonly string[] {
  return maxSubagents === undefined || tools.length === 0
    ? tools
    : [...new Set([...tools, ...SUBAGENT_TOOLS])];
}

export function subagentEnv(
  maxSubagents: number | undefined,
  timeoutMs: number = DEFAULT_COMMAND_TIMEOUT_MS,
): Readonly<Record<string, string>> {
  if (maxSubagents === undefined) return {};
  return {
    CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: String(maxSubagents),
    CLAUDE_CODE_WORKFLOW_MAX_CONCURRENT_AGENTS: String(maxSubagents),
    // Why: when this wait ends, Claude Code stops its subagents and still reports success, so the time limit of the run has to come first: https://code.claude.com/docs/en/env-vars
    CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: String(timeoutMs),
    CLAUDE_CODE_FORWARD_SUBAGENT_TEXT: "1",
  };
}

const AGENT_TASKS: ReadonlySet<unknown> = new Set(["local_agent", "remote_agent"]);

function highestAgentIndex(progress: unknown): number {
  if (!Array.isArray(progress)) return 0;
  const agents = progress.filter((entry) => entry?.type === "workflow_agent");
  return Math.max(0, ...agents.map(({ index }) => (typeof index === "number" ? index : 0)));
}

function createCounter(): (line: string) => number {
  const workflowAgents = new Map<unknown, number>();
  let subagents = 0;
  return (line) => {
    const event = line.includes('"task_') ? parseJsonRecord(line) : null;
    if (event?.type === "system" && event.subtype === "task_started") {
      if (AGENT_TASKS.has(event.task_type)) subagents += 1;
    } else if (event?.type === "system" && event.subtype === "task_progress") {
      const known = workflowAgents.get(event.task_id) ?? 0;
      workflowAgents.set(
        event.task_id,
        Math.max(known, highestAgentIndex(event.workflow_progress)),
      );
    }
    return [...workflowAgents.values()].reduce((sum, count) => sum + count, subagents);
  };
}

function toStreamLine(line: string, workflowRun: string): readonly string[] {
  const event = parseJsonRecord(line);
  if (event?.type !== "assistant" && event?.type !== "user") return [];
  return [
    JSON.stringify({
      type: event.type,
      message: event.message,
      parent_tool_use_id: workflowRun,
      agent_id: event.agentId,
      timestamp: event.timestamp,
      tool_use_result: event.toolUseResult,
    }),
  ];
}

// Why: the stream carries the messages of subagents and forked skills, but not those of workflow agents: https://code.claude.com/docs/en/headless#follow-subagent-messages
function readWorkflowTranscripts(homeDir: string, maxBytes: number): SubagentTranscripts {
  const home = fs.realpathSync(homeDir);
  const files = fs
    .globSync(".claude/projects/*/*/subagents/workflows/*/agent-*.jsonl", { cwd: home })
    .sort()
    .map((name) => path.join(home, name))
    .filter((file) => {
      const folder = path.dirname(file);
      return fs.realpathSync(folder) === folder && fs.lstatSync(file).isFile();
    });
  const lines: string[] = [];
  let bytes = 0;
  let leftOut = 0;
  for (const file of files) {
    const { size } = fs.statSync(file);
    if (bytes + size > maxBytes) {
      leftOut += 1;
      continue;
    }
    bytes += size;
    const workflowRun = path.basename(path.dirname(file));
    for (const line of fs.readFileSync(file, "utf8").split("\n")) {
      lines.push(...toStreamLine(line, workflowRun));
    }
  }
  return { lines, leftOut };
}

export const claudeSubagentSupport: SubagentSupport = Object.freeze({
  createCounter,
  readTranscripts: readWorkflowTranscripts,
});

const entryAt = (file: string) => fs.lstatSync(file, { throwIfNoEntry: false });

// Why: a subagent with its own worktree leaves it in the checkout when it changed files there, and the patch would then carry it as a submodule: https://code.claude.com/docs/en/worktrees#isolate-subagents-with-worktrees
export function removeNewWorktrees(checkout: string): () => void {
  const configDir = path.join(checkout, ".claude");
  const worktrees = path.join(configDir, "worktrees");
  if (entryAt(worktrees) !== undefined) return () => {};
  return () => {
    if (entryAt(configDir)?.isDirectory()) fs.rmSync(worktrees, { recursive: true, force: true });
  };
}
