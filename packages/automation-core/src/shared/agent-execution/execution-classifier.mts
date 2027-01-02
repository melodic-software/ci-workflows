import fs from "node:fs";

import type { FailureClass } from "#shared/kernel/index.ts";

export interface ClassifyExecutionFileOptions {
  readonly timedOut?: boolean | undefined;
  readonly installFailed?: boolean | undefined;
  readonly detectCreditStop?: boolean | undefined;
  readonly exitCode?: number | null | undefined;
}

export interface ExecutionFileClassification {
  readonly reviewDetail: string;
  readonly failureClass: FailureClass;
}

export interface ApiErrorFacts {
  readonly errorType: string | null;
  readonly errorCode: string | null;
  readonly requestId: string | null;
}

export const ERROR_TYPE_ALLOWLIST: readonly (readonly [string, FailureClass])[] = Object.freeze([
  ["authentication_error", "auth"],
  ["billing_error", "auth"],
  ["permission_error", "auth"],
  ["rate_limit_error", "rate-limit"],
  ["overloaded_error", "overloaded"],
  ["timeout_error", "overloaded"],
  ["api_error", "overloaded"],
]);

const CREDIT_STOP_STATUSES = new Set([400, 402, 429]);
const CREDIT_STOP_ERRORS = new Set(["billing_error", "rate_limit", "invalid_request"]);
const CREDIT_STOP_PHRASES: readonly RegExp[] = [
  /credit balance is too low/iu,
  /you have reached your specified (?:workspace )?api usage limits/iu,
  /you have reached your api usage limits/iu,
  /enforced_spend_limit_reached/u,
];
const REGAIN_ACCESS_PATTERN = /regain access on (\d{4}-\d{2}-\d{2}) at (\d{2}):(\d{2}) UTC/u;
const DENIAL_TEXTS: readonly RegExp[] = [
  /^This command requires approval$/u,
  /^Permission to use Bash (?:with command [\s\S]* )?has been denied\b/u,
];
const FAILED_SHELL_MIN_CALLS = 3;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isBooleanTrue(value: unknown): value is true {
  return typeof value === "boolean" && value;
}

export function classFromStatus(status: number): FailureClass {
  if (status === 401 || status === 402 || status === 403) return "auth";
  if (status === 429) return "rate-limit";
  if (status >= 500 && status < 600) return "overloaded";
  return "other";
}

export function matchErrorType(text: string): {
  readonly errorType: string | null;
  readonly failureClass: FailureClass;
} {
  for (const [errorType, failureClass] of ERROR_TYPE_ALLOWLIST) {
    if (text.includes(`"type":"${errorType}"`)) {
      return { errorType, failureClass };
    }
  }
  return { errorType: null, failureClass: "other" };
}

export function toStringLikeJq(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

export function resultOf(
  messages: readonly Record<string, unknown>[],
): Record<string, unknown> | undefined {
  return messages.findLast((message) => message?.type === "result");
}

export function isoSeconds(date: Date): string | null {
  return Number.isNaN(date.getTime()) ? null : date.toISOString().replace(/\.000Z$/u, "Z");
}

export function present<T>(
  entries: readonly (readonly [string, T | null])[],
): Record<string, T> | null {
  const kept = entries.filter((entry): entry is readonly [string, T] => entry[1] !== null);
  return kept.length > 0 ? Object.fromEntries(kept) : null;
}

export function count(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

const MODEL_USAGE_FIELDS = [
  ["input", "inputTokens"],
  ["output", "outputTokens"],
  ["cacheRead", "cacheReadInputTokens"],
  ["cacheCreation", "cacheCreationInputTokens"],
] as const;

export function modelUsageTotal(modelUsage: unknown): Record<string, number> | null {
  const models = Object.values(isRecord(modelUsage) ? modelUsage : {}).filter(isRecord);
  return present(
    MODEL_USAGE_FIELDS.map(([field, key]) => {
      const counts = models.map((model) => count(model[key])).filter((each) => each !== null);
      return [field, counts.length > 0 ? counts.reduce((sum, each) => sum + each) : null];
    }),
  );
}

export function readMessages(
  executionFilePath: string | null | undefined,
): Record<string, unknown>[] | null {
  if (!executionFilePath || !fs.existsSync(executionFilePath)) return null;
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(executionFilePath, "utf8"));
    return Array.isArray(parsed) ? (parsed as Record<string, unknown>[]) : null;
  } catch {
    return null;
  }
}

function parseLine(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

export function linesToMessages(text: string): Record<string, unknown>[] {
  return text.split(/\r?\n/u).map(parseLine).filter(isRecord);
}

interface CliOnlyRun {
  readonly result: Record<string, unknown>;
  readonly assistants: readonly Record<string, unknown>[];
  readonly content: readonly Record<string, unknown>[];
}

function contentBlocksOf(messages: readonly unknown[]): readonly Record<string, unknown>[] {
  return messages
    .flatMap((message) =>
      isRecord(message) && isRecord(message.message) && Array.isArray(message.message.content)
        ? (message.message.content as readonly unknown[])
        : [],
    )
    .filter(isRecord);
}

function cliOnlyRun(messages: readonly Record<string, unknown>[]): CliOnlyRun | null {
  const result = resultOf(messages);
  if (!isBooleanTrue(result?.is_error)) return null;
  const assistants = messages.filter((m) => isRecord(m) && m.type === "assistant");
  const content = contentBlocksOf(assistants);
  if (content.some((block) => block.type === "tool_use")) return null;
  if (assistants.some((m) => typeof m.error !== "string")) return null;
  const usage = isRecord(result.usage) ? result.usage : undefined;
  const outputTokens = usage?.output_tokens;
  if (outputTokens !== undefined && outputTokens !== 0) return null;
  return { result, assistants, content };
}

function cliOnlyText(run: CliOnlyRun): string {
  const resultText = typeof run.result.result === "string" ? run.result.result : "";
  const errors = Array.isArray(run.result.errors) ? run.result.errors.map(toStringLikeJq) : [];
  const blockTexts = run.content
    .filter((block) => block.type === "text")
    .map((block) => String(block.text ?? ""));
  return [resultText, ...errors, ...blockTexts].join("\n");
}

function creditStopText(messages: readonly Record<string, unknown>[]): string | null {
  const run = cliOnlyRun(messages);
  if (run === null) return null;
  const { result, assistants } = run;
  const status = result.api_error_status;
  if (status === 403 || assistants.some((m) => m.api_error_status === 403)) {
    return null;
  }
  const statusMatches = typeof status === "number" && CREDIT_STOP_STATUSES.has(status);
  const errorMatches = assistants.some(
    (m) => typeof m.error === "string" && CREDIT_STOP_ERRORS.has(m.error),
  );
  if (!statusMatches && !errorMatches) return null;
  const text = cliOnlyText(run);
  return CREDIT_STOP_PHRASES.some((phrase) => phrase.test(text)) ? text : null;
}

export function isCreditStop(
  messages: unknown,
  { exitCode = null }: { readonly exitCode?: number | null | undefined } = {},
): boolean {
  if (!Array.isArray(messages) || exitCode === 0) return false;
  return creditStopText(messages as readonly Record<string, unknown>[]) !== null;
}

export function creditStopResetsAt(messages: unknown): string | null {
  const text = Array.isArray(messages)
    ? creditStopText(messages as readonly Record<string, unknown>[])
    : null;
  const match = text === null ? null : REGAIN_ACCESS_PATTERN.exec(text);
  return match ? isoSeconds(new Date(`${match[1]}T${match[2]}:${match[3]}:00Z`)) : null;
}

export function apiErrorFacts(messages: unknown): ApiErrorFacts {
  const run = Array.isArray(messages)
    ? cliOnlyRun(messages as readonly Record<string, unknown>[])
    : null;
  if (run === null) {
    return { errorType: null, errorCode: null, requestId: null };
  }
  const text = cliOnlyText(run);
  const match = (pattern: RegExp) => pattern.exec(text)?.[1] ?? null;
  return {
    errorType: match(/"error":\{"type":"([a-z_]{1,40})"/u),
    errorCode: match(/"error_code":"([a-z0-9_]{1,64})"/u),
    requestId: match(/\b(req_[A-Za-z0-9]{8,64})\b/u),
  };
}

function toolResultText(block: Record<string, unknown>): string {
  if (typeof block.content === "string") return block.content;
  return (Array.isArray(block.content) ? block.content : [])
    .map((part) => (isRecord(part) && part.type === "text" ? String(part.text ?? "") : ""))
    .join("\n");
}

export function failedShellCalls(messages: unknown, minCalls = FAILED_SHELL_MIN_CALLS): number {
  if (!Array.isArray(messages)) return 0;
  const blocks = (type: string) => contentBlocksOf(messages).filter((block) => block.type === type);
  const result = resultOf(messages as readonly Record<string, unknown>[]);
  const denials = Array.isArray(result?.permission_denials) ? result.permission_denials : [];
  const denied = new Set(
    denials.map((denial) => (isRecord(denial) ? denial.tool_use_id : undefined)),
  );
  const shellIds = new Set(
    blocks("tool_use")
      .filter((block) => block.name === "Bash" && !denied.has(block.id))
      .map((block) => block.id),
  );
  const results = blocks("tool_result").filter(
    (block) =>
      shellIds.has(block.tool_use_id) &&
      !DENIAL_TEXTS.some((pattern) => pattern.test(toolResultText(block))),
  );
  return results.length >= Math.max(1, minCalls) &&
    results.every((block) => isBooleanTrue(block.is_error))
    ? results.length
    : 0;
}

export interface StartCounts {
  readonly started: number;
  readonly completed: number;
  readonly failed: number;
  readonly stopped: number;
}

export function startCountsOf(messages: readonly Record<string, unknown>[]): {
  readonly subagents: StartCounts | null;
  readonly workflows: StartCounts | null;
} {
  const events = messages.filter((message) => isRecord(message) && message.type === "system");
  if (!events.some(({ subtype }) => subtype === "init"))
    return { subagents: null, workflows: null };
  const statuses = new Map<unknown, unknown>();
  for (const { subtype, tool_use_id: id, status } of events) {
    if (subtype === "task_started" || (subtype === "task_notification" && statuses.has(id))) {
      statuses.set(id, status);
    }
  }
  const calls = contentBlocksOf(messages).filter(({ type }) => type === "tool_use");
  const countStarts = (...tools: readonly unknown[]): StartCounts => {
    const ids = new Set(calls.filter(({ name }) => tools.includes(name)).map(({ id }) => id));
    const started = [...ids].filter((id) => statuses.has(id)).map((id) => statuses.get(id));
    const ended = (status: string) => started.filter((each) => each === status).length;
    return {
      started: started.length,
      completed: ended("completed"),
      failed: ended("failed"),
      stopped: ended("stopped"),
    };
  };
  return { subagents: countStarts("Agent", "Task"), workflows: countStarts("Workflow") };
}

function resolveLastMessageClass(
  messages: readonly Record<string, unknown>[],
  last: Record<string, unknown>,
  options: ClassifyExecutionFileOptions,
): { readonly failureClass: FailureClass; readonly errorType: string | null } {
  const { timedOut = false, detectCreditStop = false, exitCode = null } = options;
  if (timedOut) return { failureClass: "timeout", errorType: null };
  if (detectCreditStop && isCreditStop(messages, { exitCode })) {
    return { failureClass: "credit-stop", errorType: null };
  }
  const status = last.api_error_status;
  if (typeof status === "number") {
    return { failureClass: classFromStatus(status), errorType: null };
  }
  if (last.subtype === "error_max_turns") {
    return { failureClass: "max-turns", errorType: null };
  }
  const text = (Array.isArray(last.errors) ? last.errors : []).map(toStringLikeJq).join("\n");
  return matchErrorType(text);
}

export function classifyExecutionMessages(
  messages: readonly Record<string, unknown>[] | null,
  options: ClassifyExecutionFileOptions = {},
): ExecutionFileClassification {
  const { timedOut = false } = options;
  const fallbackClass: FailureClass = timedOut ? "timeout" : "other";
  const last = messages?.at(-1);
  if (messages === null || last === undefined || last === null) {
    return { reviewDetail: "(execution file present but unparsable)", failureClass: fallbackClass };
  }
  const { failureClass, errorType } = resolveLastMessageClass(messages, last, options);
  const projection = {
    subtype: last.subtype ?? null,
    is_error: last.is_error ?? null,
    num_turns: last.num_turns ?? null,
    duration_ms: last.duration_ms ?? null,
    total_cost_usd: last.total_cost_usd ?? null,
    api_error_status: last.api_error_status ?? null,
    error_type: errorType,
    class: failureClass,
  };
  return { reviewDetail: JSON.stringify(projection), failureClass };
}

export function classifyExecutionFile(
  executionFilePath: string | null | undefined,
  options: ClassifyExecutionFileOptions = {},
): ExecutionFileClassification {
  const { timedOut = false, installFailed = false } = options;
  if (!executionFilePath || !fs.existsSync(executionFilePath)) {
    return {
      reviewDetail: "(no execution file was produced)",
      failureClass: timedOut ? "timeout" : installFailed ? "install-failed" : "no-execution",
    };
  }
  return classifyExecutionMessages(readMessages(executionFilePath), options);
}
