import { asRecord, parseJsonRecord } from "../../stream-state.ts";
import type { PreparedHarnessInvocation, WebAccessWatch } from "../types.ts";
import { isShellTool } from "./tools.ts";

const WEB_TOOLS = ["WebFetch", "WebSearch"];

interface WebEvidence {
  session: { readonly mode: unknown; readonly loaded: readonly unknown[] } | undefined;
  readonly calls: Map<unknown, string>;
  readonly opened: Set<unknown>;
  readonly unchecked: Set<unknown>;
}

const noEvidence = (): WebEvidence => ({
  session: undefined,
  calls: new Map(),
  opened: new Set(),
  unchecked: new Set(),
});

const recordsIn = (value: unknown): readonly Record<string, unknown>[] =>
  Array.isArray(value) ? value.map(asRecord).filter((entry) => entry !== null) : [];

const isWebTool = (name: string): boolean => WEB_TOOLS.includes(name);

function readSystemEvent(evidence: WebEvidence, event: Record<string, unknown>): void {
  if (event.subtype !== "init") return;
  evidence.session = {
    mode: event.permissionMode,
    loaded: Array.isArray(event.tools) ? event.tools : [],
  };
}

function readToolBlocks(evidence: WebEvidence, event: Record<string, unknown>): void {
  const status = asRecord(event.tool_use_result)?.code;
  const isPage = typeof status === "number" && status >= 200 && status < 300;
  for (const block of recordsIn(asRecord(event.message)?.content)) {
    if (block.type === "tool_use") {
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

function readLine(evidence: WebEvidence, line: string): void {
  const event = parseJsonRecord(line);
  if (event?.type === "system") readSystemEvent(evidence, event);
  else if (event?.type === "assistant" || event?.type === "user") readToolBlocks(evidence, event);
  else if (event?.type === "result") {
    for (const denial of recordsIn(event.permission_denials)) {
      if (denial.auto_mode_unchecked !== undefined) evidence.unchecked.add(denial.tool_use_id);
    }
  }
}

const joinEvidence = (stored: WebEvidence, live: WebEvidence): WebEvidence => ({
  session: live.session ?? stored.session,
  calls: new Map([...stored.calls, ...live.calls]),
  opened: new Set([...stored.opened, ...live.opened]),
  unchecked: new Set([...stored.unchecked, ...live.unchecked]),
});

function findUncheckedMode(
  { session, calls }: WebEvidence,
  shellReachesAllHosts: boolean,
): string | undefined {
  const tools = [...calls.values(), ...(session?.loaded ?? []).map(String)];
  const hadWeb = tools.some(isWebTool);
  const hadShell = tools.some(isShellTool);
  return session?.mode === "auto" || !(hadWeb || (shellReachesAllHosts && hadShell))
    ? undefined
    : `it ran in permission mode ${String(session?.mode)} instead of auto`;
}

function findProblem({ session, calls, opened, unchecked }: WebEvidence): string | undefined {
  const missing = WEB_TOOLS.filter((tool) => !session?.loaded.includes(tool));
  if (missing.length > 0) return `it started without ${missing.join(" and ")}`;
  if (opened.size === 0) return "it opened no web page";
  const lastWebCall = [...calls].findLast(([, name]) => isWebTool(name))?.[0];
  return [...unchecked].some((id) => id === lastWebCall || !calls.has(id))
    ? "auto mode stopped checking web requests before the run ended"
    : undefined;
}

export function createClaudeWebAccessWatch({
  shellReachesAllHosts = false,
}: Pick<PreparedHarnessInvocation, "shellReachesAllHosts">): WebAccessWatch {
  const live = noEvidence();
  return {
    readLine: (line) => readLine(live, line),
    report(stdout) {
      const stored = noEvidence();
      for (const line of stdout.split("\n")) readLine(stored, line);
      const evidence = joinEvidence(stored, live);
      const { session, opened } = evidence;
      return {
        evidence: `permission mode ${String(session?.mode)}; tools ${(session?.loaded ?? []).join(", ")}; web pages opened: ${opened.size}`,
        uncheckedMode: findUncheckedMode(evidence, shellReachesAllHosts),
        problem: findProblem(evidence),
      };
    },
  };
}
