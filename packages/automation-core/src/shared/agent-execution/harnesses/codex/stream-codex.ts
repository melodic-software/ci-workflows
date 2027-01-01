import { mergeAgentUsage } from "../../stream-metadata.ts";
import {
  asRecord,
  type MutableParseState,
  parseJsonRecord,
  pushEvent,
} from "../../stream-state.ts";

const activeTurnByState = new WeakMap<MutableParseState, boolean>();
const transientErrorMessagesByState = new WeakMap<MutableParseState, string[]>();

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function recordCodexUsage(state: MutableParseState, rawUsage: unknown): void {
  const usage = asRecord(rawUsage);
  if (usage === null) {
    return;
  }
  const rawInputTokens = typeof usage.input_tokens === "number" ? usage.input_tokens : 0;
  const cachedTokens =
    typeof usage.cached_input_tokens === "number" ? usage.cached_input_tokens : 0;
  const uncachedInputTokens = Math.max(0, rawInputTokens - cachedTokens);
  const outputTokens = typeof usage.output_tokens === "number" ? usage.output_tokens : 0;
  const reasoningTokens =
    typeof usage.reasoning_output_tokens === "number" ? usage.reasoning_output_tokens : 0;
  state.usage = mergeAgentUsage(state.usage, {
    inputTokens: uncachedInputTokens,
    outputTokens,
    cacheReadTokens: cachedTokens,
    reasoningTokens,
  });
}

function clearRecoveredTransientErrors(state: MutableParseState): void {
  state.limitRejected = false;
  state.apiErrorStatus = undefined;
  const transient = transientErrorMessagesByState.get(state);
  if (transient === undefined || transient.length === 0) {
    return;
  }
  for (const msg of transient) {
    const idx = state.problems.indexOf(msg);
    if (idx !== -1) {
      state.problems.splice(idx, 1);
    }
  }
  transientErrorMessagesByState.set(state, []);
}

function handleCodexItemCompleted(state: MutableParseState, obj: Record<string, unknown>): void {
  const item = asRecord(obj.item);
  if (item === null) {
    return;
  }
  const itemType = asNonEmptyString(item.type);
  const text = asNonEmptyString(item.text);
  if (itemType === "agent_message" && text !== undefined) {
    state.textChunks.push(text);
    pushEvent(state, { kind: "turn.assistant", role: "assistant", text });
    return;
  }
  if (itemType === "command_execution") {
    const command = asNonEmptyString(item.command) ?? "shell";
    const output = asNonEmptyString(item.aggregated_output);
    pushEvent(state, {
      kind: "tool.result",
      role: "tool",
      toolName: command,
      ...(output === undefined ? {} : { text: output }),
    });
    return;
  }
  if (itemType === "error") {
    const message = asNonEmptyString(item.message) ?? text ?? "codex item error";
    state.problems.push(message);
    pushEvent(state, { kind: "error", isError: true, text: message });
  }
}

function handleCodexTurnStarted(state: MutableParseState): void {
  state.turnsUsed += 1;
  activeTurnByState.set(state, true);
  pushEvent(state, { kind: "log", role: "system", text: "turn.started" });
}

function handleCodexTurnCompleted(state: MutableParseState, obj: Record<string, unknown>): void {
  if (!activeTurnByState.get(state)) {
    state.turnsUsed += 1;
  }
  activeTurnByState.set(state, false);
  clearRecoveredTransientErrors(state);
  recordCodexUsage(state, obj.usage);
  const model = asNonEmptyString(obj.model);
  if (model !== undefined) {
    state.modelsUsed.add(model);
  }
  pushEvent(state, { kind: "session.result", turn: state.turnsUsed });
}

function handleCodexFailure(
  state: MutableParseState,
  obj: Record<string, unknown>,
  options: { readonly terminalTurn: boolean },
): void {
  if (options.terminalTurn) {
    if (!activeTurnByState.get(state)) {
      state.turnsUsed += 1;
    }
    activeTurnByState.set(state, false);
    clearRecoveredTransientErrors(state);
  }
  const errorRec = asRecord(obj.error);
  const message =
    asNonEmptyString(errorRec?.message) ?? asNonEmptyString(obj.message) ?? "codex execution error";
  state.problems.push(message);
  if (!options.terminalTurn) {
    const existing = transientErrorMessagesByState.get(state) ?? [];
    existing.push(message);
    transientErrorMessagesByState.set(state, existing);
  }
  const status = errorRec?.status ?? obj.status;
  if (typeof status === "number" && Number.isInteger(status)) {
    state.apiErrorStatus = status;
  }
  if (status === 429 || /rate[_ ]limit/iu.test(message)) {
    state.limitRejected = true;
  }
  pushEvent(state, { kind: "error", isError: true, text: message });
}

export function isCodexResultLine(line: string): boolean {
  if (!line.includes('"agent_message"')) return false;
  const event = parseJsonRecord(line);
  return event?.type === "item.completed" && asRecord(event.item)?.type === "agent_message";
}

export function handleCodexEvent(state: MutableParseState, obj: Record<string, unknown>): void {
  const eventType = asNonEmptyString(obj.type);
  const model = asNonEmptyString(obj.model);
  if (model !== undefined) {
    state.modelsUsed.add(model);
  }
  switch (eventType) {
    case "thread.started":
      pushEvent(state, { kind: "session.start", role: "system", text: "thread.started" });
      return;
    case "turn.started":
      handleCodexTurnStarted(state);
      return;
    case "item.completed":
      handleCodexItemCompleted(state, obj);
      return;
    case "turn.completed":
      handleCodexTurnCompleted(state, obj);
      return;
    case "turn.failed":
      handleCodexFailure(state, obj, { terminalTurn: true });
      return;
    case "error":
      handleCodexFailure(state, obj, { terminalTurn: false });
      return;
    default:
      pushEvent(state, { kind: "log", text: eventType ?? "codex-event" });
  }
}
