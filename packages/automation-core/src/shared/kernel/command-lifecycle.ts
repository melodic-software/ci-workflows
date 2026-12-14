/**
 * Pure deterministic command lifecycle finite state machine (`queued` -> `preparing` ->
 * `running` -> `validating` -> terminal states `completed | failed | handed-off | cancelled`).
 * Zero Node builtins, zero I/O.
 */

import type { StopReason } from "./domain-values.ts";
import { err, ok } from "./result.ts";
import type { Result } from "./types.ts";

export const COMMAND_LIFECYCLE_STATES = Object.freeze([
  "queued",
  "preparing",
  "running",
  "validating",
  "completed",
  "failed",
  "handed-off",
  "cancelled",
] as const);
export type CommandLifecycleState = (typeof COMMAND_LIFECYCLE_STATES)[number];

export const COMMAND_LIFECYCLE_TERMINAL_STATES = Object.freeze([
  "completed",
  "failed",
  "handed-off",
  "cancelled",
] as const);
export type CommandLifecycleTerminalState =
  (typeof COMMAND_LIFECYCLE_TERMINAL_STATES)[number];

export const COMMAND_LIFECYCLE_EVENTS = Object.freeze([
  "prepare",
  "start",
  "validate",
  "complete",
  "fail",
  "handoff",
  "cancel",
] as const);
export type CommandLifecycleEvent = (typeof COMMAND_LIFECYCLE_EVENTS)[number];

export type HandoffReason = "credit-stop" | "limit-stop" | "auth";

export interface CommandLifecycleTransitionEntry {
  readonly from: CommandLifecycleState;
  readonly to: CommandLifecycleState;
  readonly event: CommandLifecycleEvent;
  readonly at: string;
  readonly reason?: string | undefined;
}

export interface CommandLifecycleSnapshot {
  readonly commandId: string;
  readonly stage: string;
  readonly state: CommandLifecycleState;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly stopReason?: StopReason | undefined;
  readonly handoffReason?: HandoffReason | undefined;
  readonly history: readonly CommandLifecycleTransitionEntry[];
}

export interface LifecycleTransitionError {
  readonly code: "invalid-lifecycle-transition" | "terminal-state-immutable";
  readonly from: CommandLifecycleState;
  readonly event: CommandLifecycleEvent;
  readonly message: string;
}

const TERMINAL_SET = new Set<CommandLifecycleState>(
  COMMAND_LIFECYCLE_TERMINAL_STATES,
);

const TRANSITION_TABLE: Readonly<
  Record<
    CommandLifecycleState,
    Readonly<Partial<Record<CommandLifecycleEvent, CommandLifecycleState>>>
  >
> = Object.freeze({
  queued: Object.freeze({
    prepare: "preparing",
    fail: "failed",
    cancel: "cancelled",
  }),
  preparing: Object.freeze({
    start: "running",
    fail: "failed",
    handoff: "handed-off",
    cancel: "cancelled",
  }),
  running: Object.freeze({
    validate: "validating",
    fail: "failed",
    handoff: "handed-off",
    cancel: "cancelled",
  }),
  validating: Object.freeze({
    complete: "completed",
    fail: "failed",
    handoff: "handed-off",
    cancel: "cancelled",
  }),
  completed: Object.freeze({}),
  failed: Object.freeze({}),
  "handed-off": Object.freeze({}),
  cancelled: Object.freeze({}),
});

export function isTerminalCommandState(
  state: CommandLifecycleState,
): state is CommandLifecycleTerminalState {
  return TERMINAL_SET.has(state);
}

export function getAllowedCommandTransitions(
  state: CommandLifecycleState,
): readonly CommandLifecycleState[] {
  const map = TRANSITION_TABLE[state];
  return Object.freeze(Object.values(map) as CommandLifecycleState[]);
}

export function createCommandLifecycle(params: {
  readonly commandId: string;
  readonly stage: string;
  readonly createdAt: string;
}): CommandLifecycleSnapshot {
  const commandId = params.commandId.trim();
  const stage = params.stage.trim();
  if (commandId === "" || stage === "" || params.createdAt.trim() === "") {
    throw new RangeError(
      "commandId, stage, and createdAt must be non-empty strings",
    );
  }
  return Object.freeze({
    commandId,
    stage,
    state: "queued",
    createdAt: params.createdAt,
    updatedAt: params.createdAt,
    history: Object.freeze([]),
  });
}

export function transitionCommandLifecycle(
  snapshot: CommandLifecycleSnapshot,
  transition: {
    readonly event: CommandLifecycleEvent;
    readonly at: string;
    readonly reason?: string | undefined;
    readonly stopReason?: StopReason | undefined;
    readonly handoffReason?: HandoffReason | undefined;
  },
): Result<CommandLifecycleSnapshot, LifecycleTransitionError> {
  if (isTerminalCommandState(snapshot.state)) {
    return {
      ok: false,
      error: Object.freeze({
        code: "terminal-state-immutable",
        from: snapshot.state,
        event: transition.event,
        message: `cannot apply "${transition.event}" from terminal state "${snapshot.state}"`,
      }),
    };
  }

  const nextState = TRANSITION_TABLE[snapshot.state][transition.event];
  if (nextState === undefined) {
    return {
      ok: false,
      error: Object.freeze({
        code: "invalid-lifecycle-transition",
        from: snapshot.state,
        event: transition.event,
        message: `transition "${transition.event}" is not allowed from state "${snapshot.state}"`,
      }),
    };
  }

  const entry: CommandLifecycleTransitionEntry = Object.freeze({
    from: snapshot.state,
    to: nextState,
    event: transition.event,
    at: transition.at,
    ...(transition.reason !== undefined && transition.reason !== ""
      ? { reason: transition.reason }
      : {}),
  });

  const stopReason = transition.stopReason ?? snapshot.stopReason;
  const handoffReason = transition.handoffReason ?? snapshot.handoffReason;

  return ok(
    Object.freeze({
      commandId: snapshot.commandId,
      stage: snapshot.stage,
      state: nextState,
      createdAt: snapshot.createdAt,
      updatedAt: transition.at,
      ...(stopReason !== undefined ? { stopReason } : {}),
      ...(handoffReason !== undefined ? { handoffReason } : {}),
      history: Object.freeze([...snapshot.history, entry]),
    }),
  );
}

export { err };
