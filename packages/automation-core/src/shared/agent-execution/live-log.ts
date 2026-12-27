import crypto from "node:crypto";

import { holdsCredential, scrubCredentials } from "./security.ts";

const LIVE_VALUE_CHARS = 200;
export const LIVE_LOG_WITHHELD_LINE = "[line withheld: it matched the credential check]";

export interface LiveLogEntry {
  readonly kind: "text" | "tool-call";
  readonly text?: string | undefined;
  readonly toolName?: string | undefined;
  readonly toolInput?: Readonly<Record<string, unknown>> | undefined;
}

export type LiveLogParsedLine =
  | { readonly kind: "turn-reset" }
  | { readonly kind: "turn-lines"; readonly entries: readonly LiveLogEntry[] };

export type LiveLogLineParser = (rawLine: string) => LiveLogParsedLine | null;

export function neutralizeWorkflowCommands(text: string): string {
  return text.replaceAll("##[", "## [");
}

function scrubAndTruncateValue(value: unknown, secrets: readonly string[], limit?: number): string {
  const raw = typeof value === "string" ? value : (JSON.stringify(value) ?? String(value));
  const scrubbed = scrubCredentials(raw, secrets);
  const flat = scrubbed.replace(/[\r\n]+/gu, " ");
  return limit === undefined || flat.length <= limit ? flat : `${flat.slice(0, limit)}...`;
}

function formatRawToolCallLine(entry: LiveLogEntry): string {
  const input = entry.toolInput ?? {};
  const rawString = (v: unknown) =>
    (typeof v === "string" ? v : (JSON.stringify(v) ?? String(v))).replace(/[\r\n]+/gu, " ");
  return [
    "tool",
    rawString(entry.toolName ?? ""),
    ...Object.entries(input).map(([name, value]) => `${rawString(name)}=${rawString(value)}`),
  ].join(" ");
}

function formatScrubbedToolCallLine(entry: LiveLogEntry, secrets: readonly string[]): string {
  const input = entry.toolInput ?? {};
  return [
    "tool",
    scrubAndTruncateValue(entry.toolName ?? "", secrets, LIVE_VALUE_CHARS),
    ...Object.entries(input).map(
      ([name, value]) =>
        `${scrubAndTruncateValue(name, secrets, LIVE_VALUE_CHARS)}=${scrubAndTruncateValue(value, secrets, LIVE_VALUE_CHARS)}`,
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

export function createLiveLogCollector(params: {
  readonly secrets: readonly string[];
  readonly parseLine: LiveLogLineParser;
  readonly write?: ((text: string) => void) | undefined;
}): LiveLogCollector {
  let turn = 0;
  let inTurn = false;
  let seen = false;
  let stopToken: string | undefined;
  const recorded: string[] = [];

  const emitText = (rawText: string): void => {
    const held = holdsCredential(rawText, params.secrets);
    const body = held
      ? LIVE_LOG_WITHHELD_LINE
      : neutralizeWorkflowCommands(scrubCredentials(rawText, params.secrets));
    const formatted = `[turn ${turn}] ${body}\n`;
    recorded.push(formatted);
    params.write?.(formatted);
  };

  const emitToolCall = (entry: LiveLogEntry): void => {
    const rawFull = formatRawToolCallLine(entry);
    const scrubbedShown = formatScrubbedToolCallLine(entry, params.secrets);
    const held =
      holdsCredential(rawFull, params.secrets) || holdsCredential(scrubbedShown, params.secrets);
    const body = held
      ? LIVE_LOG_WITHHELD_LINE
      : neutralizeWorkflowCommands(scrubCredentials(scrubbedShown, params.secrets));
    const formatted = `[turn ${turn}] ${body}\n`;
    recorded.push(formatted);
    params.write?.(formatted);
  };

  const emitEntry = (entry: LiveLogEntry): void => {
    if (entry.kind === "text" && typeof entry.text === "string") {
      emitText(entry.text);
    } else if (entry.kind === "tool-call") {
      emitToolCall(entry);
    }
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
      if (rawLine.trim() === "") return;
      const parsed = params.parseLine(rawLine);
      if (parsed === null) return;
      if (parsed.kind === "turn-reset") {
        inTurn = false;
        return;
      }
      if (!inTurn) {
        turn += 1;
        inTurn = true;
      }
      for (const entry of parsed.entries) {
        emitEntry(entry);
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
