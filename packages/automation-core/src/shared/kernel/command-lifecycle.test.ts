import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  asWorkItemId,
  BoundaryParseError,
  COMMAND_LIFECYCLE_EVENTS,
  COMMAND_LIFECYCLE_STATES,
  COMMAND_LIFECYCLE_TERMINAL_STATES,
  createCommandLifecycle,
  err,
  getAllowedCommandTransitions,
  isTerminalCommandState,
  ok,
  SecurityGuardError,
  SoundnessViolationError,
  transitionCommandLifecycle,
} from "./index.ts";

test("kernel files are strictly zero-I/O and disallow node: imports", () => {
  const kernelDir = import.meta.dirname;
  const prodFiles = fs
    .readdirSync(kernelDir)
    .filter((entry) => entry.endsWith(".ts") && !entry.endsWith(".test.ts"));
  assert.ok(prodFiles.length >= 6);

  for (const fileName of prodFiles) {
    const content = fs.readFileSync(path.join(kernelDir, fileName), "utf8");
    const lines = content.split("\n");
    assert.ok(
      lines.length < 400,
      `${fileName} has ${lines.length} lines (expected < 400)`,
    );
    assert.doesNotMatch(
      content,
      /\bfrom\s+["']node:/u,
      `Kernel file ${fileName} must not import node:* builtins`,
    );
  }
});

test("command lifecycle FSM verifies all (state, event) transitions and terminal immutability", () => {
  assert.equal(COMMAND_LIFECYCLE_STATES.length, 8);
  assert.equal(COMMAND_LIFECYCLE_EVENTS.length, 7);

  let snapshot = createCommandLifecycle({
    commandId: "cmd-1",
    stage: "work-implementation",
    createdAt: "2026-12-13T18:00:00Z",
  });
  assert.equal(snapshot.state, "queued");
  assert.deepEqual(getAllowedCommandTransitions("queued"), [
    "preparing",
    "failed",
    "cancelled",
  ]);

  const step1 = transitionCommandLifecycle(snapshot, {
    event: "prepare",
    at: "2026-12-13T18:00:01Z",
    reason: "slots available",
  });
  assert.equal(step1.ok, true);
  if (step1.ok) {
    assert.equal(step1.value.history[0]?.reason, "slots available");
    snapshot = step1.value;
  }

  const step2 = transitionCommandLifecycle(snapshot, {
    event: "start",
    at: "2026-12-13T18:00:02Z",
  });
  assert.equal(step2.ok, true);
  if (step2.ok) {
    assert.equal("reason" in (step2.value.history[1] ?? {}), false);
    snapshot = step2.value;
  }

  const step3 = transitionCommandLifecycle(snapshot, {
    event: "validate",
    at: "2026-12-13T18:00:03Z",
  });
  assert.equal(step3.ok, true);
  if (step3.ok) {
    snapshot = step3.value;
  }

  const step4 = transitionCommandLifecycle(snapshot, {
    event: "complete",
    at: "2026-12-13T18:00:04Z",
    stopReason: "completed",
  });
  assert.equal(step4.ok, true);
  if (step4.ok) {
    snapshot = step4.value;
  }

  assert.equal(snapshot.state, "completed");
  assert.equal(snapshot.history.length, 4);
  assert.equal(snapshot.stopReason, "completed");

  for (const terminal of COMMAND_LIFECYCLE_TERMINAL_STATES) {
    assert.equal(isTerminalCommandState(terminal), true);
    assert.deepEqual(getAllowedCommandTransitions(terminal), []);
    for (const event of COMMAND_LIFECYCLE_EVENTS) {
      const blocked = transitionCommandLifecycle(
        { ...snapshot, state: terminal },
        { event, at: "2026-12-13T18:00:05Z" },
      );
      assert.equal(blocked.ok, false);
      if (!blocked.ok) {
        assert.equal(blocked.error.code, "terminal-state-immutable");
      }
    }
  }
});

test("command lifecycle FSM rejects illegal non-terminal transitions deterministically", () => {
  const queued = createCommandLifecycle({
    commandId: "cmd-2",
    stage: "code-review",
    createdAt: "2026-12-13T18:00:00Z",
  });
  for (const invalid of ["start", "validate", "complete", "handoff"] as const) {
    const result = transitionCommandLifecycle(queued, {
      event: invalid,
      at: "2026-12-13T18:00:01Z",
    });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.error.code, "invalid-lifecycle-transition");
    }
  }

  for (const sourceState of ["preparing", "running", "validating"] as const) {
    const handoff = transitionCommandLifecycle(
      { ...queued, state: sourceState },
      {
        event: "handoff",
        at: "2026-12-13T18:00:02Z",
        handoffReason: "credit-stop",
        stopReason: "budget-exhausted",
      },
    );
    assert.equal(handoff.ok, true);
    if (handoff.ok) {
      assert.equal(handoff.value.state, "handed-off");
      assert.equal(handoff.value.handoffReason, "credit-stop");
      assert.equal(handoff.value.stopReason, "budget-exhausted");
    }
  }
  for (const activeState of [
    "queued",
    "preparing",
    "running",
    "validating",
  ] as const) {
    for (const [event, expectedState] of [
      ["fail", "failed"],
      ["cancel", "cancelled"],
    ] as const) {
      const outcome = transitionCommandLifecycle(
        { ...queued, state: activeState },
        { event, at: "2026-12-13T18:00:03Z" },
      );
      assert.equal(outcome.ok, true);
      if (outcome.ok) {
        assert.equal(outcome.value.state, expectedState);
      }
    }
  }
});

test("result helpers and boundary error classes normalize invalid inputs safely", () => {
  const validResult = ok(42);
  assert.equal(validResult.ok, true);
  assert.equal(validResult.value, 42);

  const errResult = err({
    code: "timeout",
    message: "Timed out",
    retryable: true,
  });
  assert.equal(errResult.ok, false);
  assert.equal(errResult.error.code, "timeout");
  assert.equal(errResult.error.retryable, true);

  assert.equal(asWorkItemId(" 123 "), "123");
  assert.throws(() => asWorkItemId("   "), RangeError);
  assert.throws(
    () =>
      createCommandLifecycle({
        commandId: " ",
        stage: "review",
        createdAt: "2026-12-13T18:00:00Z",
      }),
    RangeError,
  );

  const soundErr = new SoundnessViolationError("inv-1", "broken");
  assert.equal(soundErr.exitCode, 2);
  const parseErr = new BoundaryParseError("github", "headSha", "bad sha");
  assert.equal(parseErr.boundary, "github");
  const secErr = new SecurityGuardError("SYMLINK_ESCAPE", "symlink rejected");
  assert.equal(secErr.code, "SYMLINK_ESCAPE");
});
