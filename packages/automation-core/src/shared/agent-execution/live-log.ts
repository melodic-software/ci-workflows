import crypto from "node:crypto";

import { holdsCredential, scrubCredentials } from "./security.ts";
import { asRecord } from "./stream-state.ts";

const LIVE_VALUE_CHARS = 200;
export const LIVE_LOG_WITHHELD_LINE = "[line withheld: it matched the credential check]";

export function neutralizeWorkflowCommands(text: string): string {
  return text.replaceAll("##[", "## [");
}

function formatLiveValue(value: unknown, limit?: number): string {
  const text = typeof value === "string" ? value : (JSON.stringify(value) ?? String(value));
  const flat = text.replace(/[\r\n]+/gu, " ");
  return limit === undefined || flat.length <= limit ? flat : `${flat.slice(0, limit)}...`;
}

function formatToolCallLine(block: Record<string, unknown>, limit?: number): string {
  const input = asRecord(block.input) ?? {};
  return [
    "tool",
    formatLiveValue(String(block.name ?? ""), limit),
    ...Object.entries(input).map(
      ([name, value]) => `${formatLiveValue(name, limit)}=${formatLiveValue(value, limit)}`,
    ),
  ].join(" ");
}

export interface LiveLogCollector {
  start(): void;
  stop(): void;
  onLine(rawLine: string): void;
  hasSeenLines(): boolean;
  getLines(): readonly string[];
}

function parseJsonRecord(rawLine: string): Record<string, unknown> | null {
  const trimmed = rawLine.trim();
  if (trimmed === "") return null;
  try {
    return asRecord(JSON.parse(trimmed));
  } catch {
    return null;
  }
}

function collectBlockEntries(
  block: Record<string, unknown>,
): readonly (readonly [string, string])[] {
  if (block.type === "text" && typeof block.text === "string") {
    return block.text
      .split(/[\r\n]+/u)
      .filter((line) => line.trim() !== "")
      .map((line) => [line, line] as const);
  }
  if (block.type === "tool_use") {
    return [[formatToolCallLine(block), formatToolCallLine(block, LIVE_VALUE_CHARS)] as const];
  }
  return [];
}

function extractAssistantEntries(
  message: Record<string, unknown>,
): readonly (readonly [string, string])[] {
  const content = asRecord(message.message)?.content;
  if (!Array.isArray(content)) return [];
  const entries: (readonly [string, string])[] = [];
  for (const rawBlock of content) {
    const block = asRecord(rawBlock);
    if (block !== null) {
      entries.push(...collectBlockEntries(block));
    }
  }
  return entries;
}

export function createLiveLogCollector(params: {
  readonly secrets: readonly string[];
  readonly write?: ((text: string) => void) | undefined;
}): LiveLogCollector {
  let turn = 0;
  let inTurn = false;
  let seen = false;
  let stopToken: string | undefined;
  const recorded: string[] = [];

  const emitLine = (full: string, shown: string): void => {
    const held = holdsCredential(full, params.secrets) || holdsCredential(shown, params.secrets);
    const body = held
      ? LIVE_LOG_WITHHELD_LINE
      : neutralizeWorkflowCommands(scrubCredentials(shown, params.secrets));
    const formatted = `[turn ${turn}] ${body}\n`;
    recorded.push(formatted);
    params.write?.(formatted);
  };

  return {
    start(): void {
      if (params.write === undefined || stopToken !== undefined) return;
      stopToken = `live-log-${crypto.randomBytes(16).toString("hex")}`;
      params.write(`::stop-commands::${stopToken}\n`);
    },
    stop(): void {
      if (params.write === undefined || stopToken === undefined) return;
      const token = stopToken;
      stopToken = undefined;
      params.write(`::${token}::\n`);
    },
    onLine(rawLine: string): void {
      seen = true;
      const message = parseJsonRecord(rawLine);
      if (message === null) return;
      if (message.type === "user") {
        inTurn = false;
        return;
      }
      if (message.type !== "assistant" || typeof message.error === "string") return;
      if (!inTurn) {
        turn += 1;
        inTurn = true;
      }
      for (const [full, shown] of extractAssistantEntries(message)) {
        emitLine(full, shown);
      }
    },
    hasSeenLines(): boolean {
      return seen;
    },
    getLines(): readonly string[] {
      return Object.freeze([...recorded]);
    },
  };
}
