import { asRecord } from "../../stream-state.ts";
import type { WebAccessReport } from "../types.ts";

const WEB_TOOLS = ["WebFetch", "WebSearch"];

interface WebEvidence {
  mode: unknown;
  loaded: readonly unknown[];
  readonly calls: Map<unknown, string>;
  readonly opened: Set<unknown>;
  readonly unchecked: Set<unknown>;
}

const recordsIn = (value: unknown): readonly Record<string, unknown>[] =>
  Array.isArray(value) ? value.map(asRecord).filter((entry) => entry !== null) : [];

function parseLine(line: string): Record<string, unknown> | null {
  try {
    return asRecord(JSON.parse(line));
  } catch {
    return null;
  }
}

function readSystemEvent(evidence: WebEvidence, event: Record<string, unknown>): void {
  if (event.subtype !== "init") return;
  evidence.mode = event.permissionMode;
  evidence.loaded = Array.isArray(event.tools) ? event.tools : [];
}

function readToolBlocks(evidence: WebEvidence, event: Record<string, unknown>): void {
  const status = asRecord(event.tool_use_result)?.code;
  const isPage = typeof status === "number" && status >= 200 && status < 300;
  for (const block of recordsIn(asRecord(event.message)?.content)) {
    if (block.type === "tool_use" && WEB_TOOLS.includes(String(block.name))) {
      evidence.calls.set(block.id, String(block.name));
    } else if (
      block.type === "tool_result" &&
      isPage &&
      !block.is_error &&
      evidence.calls.get(block.tool_use_id) === "WebFetch"
    ) {
      evidence.opened.add(block.tool_use_id);
    }
  }
}

function findUncheckedMode({ mode, loaded }: WebEvidence): string | undefined {
  return mode === "auto" || !WEB_TOOLS.some((tool) => loaded.includes(tool))
    ? undefined
    : `it ran in permission mode ${String(mode)} instead of auto`;
}

function findProblem(evidence: WebEvidence): string | undefined {
  const { loaded, calls, opened, unchecked } = evidence;
  const uncheckedMode = findUncheckedMode(evidence);
  if (uncheckedMode !== undefined) return uncheckedMode;
  const missing = WEB_TOOLS.filter((tool) => !loaded.includes(tool));
  if (missing.length > 0) return `it started without ${missing.join(" and ")}`;
  if (opened.size === 0) return "it opened no web page";
  return unchecked.has([...calls.keys()].at(-1))
    ? "auto mode stopped checking web requests before the run ended"
    : undefined;
}

export function inspectClaudeWebAccess(stdout: string): WebAccessReport {
  const evidence: WebEvidence = {
    mode: undefined,
    loaded: [],
    calls: new Map(),
    opened: new Set(),
    unchecked: new Set(),
  };
  for (const line of stdout.split("\n")) {
    const event = parseLine(line);
    if (event?.type === "system") readSystemEvent(evidence, event);
    else if (event?.type === "assistant" || event?.type === "user") readToolBlocks(evidence, event);
    else if (event?.type === "result") {
      for (const denial of recordsIn(event.permission_denials)) {
        if (denial.auto_mode_unchecked !== undefined) evidence.unchecked.add(denial.tool_use_id);
      }
    }
  }
  return {
    evidence: `permission mode ${String(evidence.mode)}; tools ${evidence.loaded.join(", ")}; web pages opened: ${evidence.opened.size}`,
    uncheckedMode: findUncheckedMode(evidence),
    problem: findProblem(evidence),
  };
}
