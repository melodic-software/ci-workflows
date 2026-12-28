import assert from "node:assert/strict";
import test from "node:test";

import { SecurityGuardError } from "#shared/kernel/index.ts";

import { codexDriver } from "../../index.ts";
import { HOSTED_ENV, makeCodexInvocation } from "./codex.fixture.ts";

test("codexDriver supports capability-inverted toolProfile for ad-hoc on hosted runners while failing closed on read-only escalation and self-hosted runners", () => {
  const meteredKey = {
    provider: "env" as const,
    authMode: "metered-api-key" as const,
    envVar: "OPENAI_API_KEY",
    secretName: "OPENAI_API_KEY",
    value: "sk-ad-hoc-codex-key",
  };
  const readonlyPrepared = codexDriver.prepareInvocation({
    invocation: makeCodexInvocation({
      stage: "ad-hoc",
      toolProfile: "readonly-inspect",
      permissionMode: "dontAsk",
      credential: meteredKey,
    }),
    allowedEffects: ["read-only"],
    baseEnv: HOSTED_ENV,
    promptText: "Inspect repository.",
  });
  try {
    assert.ok(readonlyPrepared.args?.includes("read-only"));
    assert.equal(readonlyPrepared.args?.includes("workspace-write"), false);
  } finally {
    readonlyPrepared.cleanup();
  }

  const editPrepared = codexDriver.prepareInvocation({
    invocation: makeCodexInvocation({
      stage: "ad-hoc-draft",
      toolProfile: "workspace-edit",
      permissionMode: "acceptEdits",
      credential: meteredKey,
    }),
    allowedEffects: ["read-only", "branch-push", "pull-request-write"],
    baseEnv: HOSTED_ENV,
    promptText: "Apply simplification.",
  });
  try {
    assert.ok(editPrepared.args?.includes("workspace-write"));
  } finally {
    editPrepared.cleanup();
  }

  assert.throws(
    () =>
      codexDriver.prepareInvocation({
        invocation: makeCodexInvocation({
          stage: "ad-hoc",
          toolProfile: "workspace-edit",
          credential: meteredKey,
        }),
        allowedEffects: ["read-only"],
        baseEnv: HOSTED_ENV,
        promptText: "Attempt write on readonly stage.",
      }),
    (error: unknown) =>
      error instanceof SecurityGuardError && error.code === "READ_ONLY_CAPABILITY_VIOLATION",
  );

  assert.throws(
    () =>
      codexDriver.prepareInvocation({
        invocation: makeCodexInvocation({
          stage: "ad-hoc",
          toolProfile: "readonly-inspect",
          credential: meteredKey,
        }),
        allowedEffects: ["read-only"],
        baseEnv: { RUNNER_ENVIRONMENT: "self-hosted" },
        promptText: "Refuse self-hosted.",
      }),
    (error: unknown) =>
      error instanceof SecurityGuardError &&
      error.code === "SELF_HOSTED_RUNNER_READ_DENY_UNSUPPORTED",
  );

  assert.throws(
    () =>
      codexDriver.prepareInvocation({
        invocation: makeCodexInvocation({
          stage: "ad-hoc",
          toolProfile: "readonly-inspect",
        }),
        allowedEffects: ["read-only"],
        baseEnv: HOSTED_ENV,
        promptText: "Refuse untrusted oauth auth.json.",
      }),
    (error: unknown) =>
      error instanceof SecurityGuardError && error.code === "OAUTH_FILE_UNTRUSTED_STAGE_FORBIDDEN",
  );
});
