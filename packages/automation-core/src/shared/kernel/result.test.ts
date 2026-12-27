import assert from "node:assert/strict";
import test from "node:test";

import { BoundaryParseError, SecurityGuardError, SoundnessViolationError } from "./result.ts";

test("SoundnessViolationError sets invariant, exitCode 2, and structured message", () => {
  const error = new SoundnessViolationError("inv-1", "broken");
  assert.equal(error.name, "SoundnessViolationError");
  assert.equal(error.invariant, "inv-1");
  assert.equal(error.exitCode, 2);
  assert.equal(error.message, "soundness violation [inv-1]: broken");
});

test("BoundaryParseError supports 1-argument default and 3-argument boundary/field/message forms", () => {
  const defaultErr = new BoundaryParseError("invalid payload");
  assert.equal(defaultErr.name, "BoundaryParseError");
  assert.equal(defaultErr.boundary, "input");
  assert.equal(defaultErr.field, "payload");
  assert.equal(defaultErr.message, "boundary parse failure [input:payload]: invalid payload");

  const detailedErr = new BoundaryParseError("github", "headSha", "bad sha");
  assert.equal(detailedErr.name, "BoundaryParseError");
  assert.equal(detailedErr.boundary, "github");
  assert.equal(detailedErr.field, "headSha");
  assert.equal(detailedErr.message, "boundary parse failure [github:headSha]: bad sha");
});

test("SecurityGuardError preserves error code and message", () => {
  const error = new SecurityGuardError("SYMLINK_ESCAPE", "symlink rejected");
  assert.equal(error.name, "SecurityGuardError");
  assert.equal(error.code, "SYMLINK_ESCAPE");
  assert.equal(error.message, "symlink rejected");
});
