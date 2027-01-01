import fs from "node:fs";
import path from "node:path";

import type { AgentInvocation, ClaudeCodeSettings } from "#shared/kernel/index.ts";

import { DEFAULT_COMMAND_TIMEOUT_MS } from "../../constants.ts";
import { asRecord, parseJsonRecord } from "../../stream-state.ts";
import { removeFolder } from "../remove-folder.ts";
import type { SubagentSupport, SubagentTranscripts } from "../types.ts";
import defaultSettings from "./default-settings.json" with { type: "json" };
import { resolveClaudeLoadedTools } from "./tools.ts";

const SUBAGENT_TOOLS: readonly string[] = Object.freeze(["Agent", "Workflow"]);

// Subagents on another machine: https://code.claude.com/docs/en/agent-sdk/typescript#agent
export const SUBAGENT_DENY_RULES: readonly string[] = Object.freeze(["Agent(isolation:remote)"]);

export function dropUnusableSettings(invocation: AgentInvocation): AgentInvocation {
  return invocation.harnessSettings === undefined || resolveClaudeLoadedTools(invocation).length > 0
    ? invocation
    : { ...invocation, harnessSettings: undefined };
}

export function addSubagentTools(
  tools: readonly string[],
  settings: ClaudeCodeSettings | undefined,
): readonly string[] {
  return settings === undefined ? tools : [...new Set([...tools, ...SUBAGENT_TOOLS])];
}

export function mergeSubagentSettings(
  settings: ClaudeCodeSettings | undefined,
  timeoutMs: number = DEFAULT_COMMAND_TIMEOUT_MS,
): Readonly<Record<string, unknown>> {
  if (settings === undefined) return {};
  return {
    ...defaultSettings,
    ...settings,
    env: {
      ...defaultSettings.env,
      ...settings.env,
      // Time limit for background work: https://code.claude.com/docs/en/env-vars
      CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: String(timeoutMs),
      CLAUDE_CODE_FORWARD_SUBAGENT_TEXT: "1",
    },
    ultracode: false,
  };
}

function leavesSandbox(line: string): boolean {
  const event = line.includes('"remote_') ? parseJsonRecord(line) : null;
  return (
    event?.task_type === "remote_agent" ||
    asRecord(event?.tool_use_result)?.status === "remote_launched"
  );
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

// Messages of subagents: https://code.claude.com/docs/en/headless#follow-subagent-messages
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
  instructions: Object.freeze({
    subagents: "Their tool is `Agent`.",
    workflows: "This is a direct request to run a workflow in that case, with the tool `Workflow`.",
  }),
  leavesSandbox,
  readTranscripts: readWorkflowTranscripts,
});

const entryAt = (file: string) => fs.lstatSync(file, { throwIfNoEntry: false });

// Worktrees of subagents: https://code.claude.com/docs/en/worktrees#isolate-subagents-with-worktrees
export function removeNewWorktrees(checkout: string): () => void {
  const configDir = path.join(checkout, ".claude");
  const worktrees = path.join(configDir, "worktrees");
  const before = entryAt(worktrees);
  const older = new Set(before?.isDirectory() ? fs.readdirSync(worktrees) : []);
  return () => {
    if (!entryAt(configDir)?.isDirectory()) return;
    if (before === undefined) return removeFolder(worktrees);
    if (!entryAt(worktrees)?.isDirectory()) return;
    for (const name of fs.readdirSync(worktrees)) {
      if (!older.has(name)) removeFolder(path.join(worktrees, name));
    }
  };
}
