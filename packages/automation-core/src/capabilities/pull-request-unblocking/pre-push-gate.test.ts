import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import {
  buildSanitizedGateEnv,
  DEFAULT_PRE_PUSH_GATE_TIMEOUT_MS,
  formatPrePushGateFailure,
  MAX_PRE_PUSH_GATE_TIMEOUT_MS,
  normalizePrePushGateTimeoutMs,
  type PrePushGateAvailability,
  resolvePrePushGatePlan,
  runPrePushVerificationGate,
} from "./pre-push-gate.ts";

function makeAvailability(
  overrides: Partial<PrePushGateAvailability> = {},
): PrePushGateAvailability {
  return {
    fileExists: () => false,
    joinPath: (...segments) => path.posix.join(...segments),
    hasCommand: () => false,
    hasCommentLintRuntime: () => false,
    ...overrides,
  };
}

test("resolvePrePushGatePlan prioritizes checks.prePrCommand, then lefthook, then comment-lint", () => {
  const withPrePr = resolvePrePushGatePlan({
    cwd: "/repo",
    prePrCommand: "bash scripts/pre-pr-check.sh",
    standardsDir: "/standards",
    availability: makeAvailability({
      fileExists: () => true,
      hasCommand: () => true,
      hasCommentLintRuntime: () => true,
    }),
  });
  assert.equal(withPrePr.length, 1);
  assert.equal(withPrePr[0]?.kind, "pre-pr-command");
  assert.equal(withPrePr[0]?.mandatory, true);
  assert.deepEqual(withPrePr[0]?.args, ["-c", "bash scripts/pre-pr-check.sh"]);

  const withLefthook = resolvePrePushGatePlan({
    cwd: "/repo",
    standardsDir: "/standards",
    availability: makeAvailability({
      fileExists: (p) => p === "/repo/lefthook.yml",
      hasCommand: (bin) => bin === "lefthook",
      hasCommentLintRuntime: () => true,
    }),
  });
  assert.equal(withLefthook.length, 1);
  assert.equal(withLefthook[0]?.kind, "lefthook-pre-commit");
  assert.deepEqual(withLefthook[0]?.args, ["run", "pre-commit", "--no-auto-install"]);

  const withCommentLint = resolvePrePushGatePlan({
    cwd: "/repo",
    standardsDir: "/standards",
    availability: makeAvailability({
      fileExists: (p) => p === "/standards/components/lefthook/comment-lint/comment-lint.sh",
      hasCommand: () => false,
      hasCommentLintRuntime: () => true,
    }),
  });
  assert.equal(withCommentLint.length, 1);
  assert.equal(withCommentLint[0]?.kind, "comment-lint");
  assert.deepEqual(withCommentLint[0]?.args, [
    "/standards/components/lefthook/comment-lint/comment-lint.sh",
  ]);

  const noneAvailable = resolvePrePushGatePlan({
    cwd: "/repo",
    standardsDir: "/standards",
    availability: makeAvailability(),
  });
  assert.deepEqual(noneAvailable, []);
});

test("buildSanitizedGateEnv strips OIDC, Actions runtime, explicit, and suffix-matched secret env vars", () => {
  const sanitized = buildSanitizedGateEnv({
    PATH: "/usr/bin",
    GH_TOKEN: "ghs_secret",
    GITHUB_TOKEN: "ghp_secret",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc_bearer",
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example/token",
    ACTIONS_RUNTIME_TOKEN: "runtime_bearer",
    ACTIONS_RUNTIME_URL: "https://runtime.example/",
    ACTIONS_RESULTS_URL: "https://results.example/",
    ACTIONS_CACHE_URL: "https://cache.example/",
    INPUT_TOKEN: "input_secret",
    OPTIONS_JSON: '{"token":"x"}',
    CLAUDE_API_KEY: "sk-ant-secret",
    CLAUDE_CODE_OAUTH_TOKEN: "oauth-secret",
    AGENT_CREDENTIAL: "cred-secret",
    CUSTOM_DB_PASSWORD: "pw",
    DEPLOY_SIGNING_SECRET: "sig",
    THIRD_PARTY_API_KEY: "k",
  });
  assert.equal(sanitized.PATH, "/usr/bin");
  assert.equal(sanitized.AI_AGENT, "ci");
  for (const key of [
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
    "ACTIONS_ID_TOKEN_REQUEST_URL",
    "ACTIONS_RUNTIME_TOKEN",
    "ACTIONS_RUNTIME_URL",
    "ACTIONS_RESULTS_URL",
    "ACTIONS_CACHE_URL",
    "INPUT_TOKEN",
    "OPTIONS_JSON",
    "CLAUDE_API_KEY",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "AGENT_CREDENTIAL",
    "CUSTOM_DB_PASSWORD",
    "DEPLOY_SIGNING_SECRET",
    "THIRD_PARTY_API_KEY",
  ]) {
    assert.equal(sanitized[key], undefined, `expected ${key} to be stripped`);
  }
});

test("runPrePushVerificationGate enforces failure rejection, timeout, and staged-tree immutability", () => {
  const failed = runPrePushVerificationGate({
    cwd: "/repo",
    prePrCommand: "npm run lint",
    baseEnv: { GH_TOKEN: "secret" },
    availability: makeAvailability(),
    runner: {
      readStagedTreeHash: () => "tree-1",
      runCommand: ({ env }) => {
        assert.equal(env.GH_TOKEN, undefined);
        return {
          status: 1,
          stdout: "",
          stderr: "comment-lint: disallowed comment on src/a.ts:4",
        };
      },
    },
  });
  assert.equal(failed.ok, false);
  assert.match(
    failed.rejectedReason ?? "",
    /pre-push verification gate failed \(checks\.prePrCommand\)/u,
  );
  assert.match(failed.rejectedReason ?? "", /disallowed comment/u);

  let hashCalls = 0;
  const mutated = runPrePushVerificationGate({
    cwd: "/repo",
    prePrCommand: "npm run format-write",
    baseEnv: {},
    availability: makeAvailability(),
    runner: {
      readStagedTreeHash: () => {
        hashCalls += 1;
        return hashCalls === 1 ? "tree-before" : "tree-after";
      },
      runCommand: () => ({ status: 0, stdout: "ok", stderr: "" }),
    },
  });
  assert.equal(mutated.ok, false);
  assert.match(mutated.rejectedReason ?? "", /modified staged files/u);

  const emptyTreeBefore = runPrePushVerificationGate({
    cwd: "/repo",
    prePrCommand: "npm run lint",
    baseEnv: {},
    availability: makeAvailability(),
    runner: {
      readStagedTreeHash: () => "",
      runCommand: () => {
        throw new Error("should not execute command when treeBefore is empty");
      },
    },
  });
  assert.equal(emptyTreeBefore.ok, false);
  assert.match(emptyTreeBefore.rejectedReason ?? "", /could not verify staged tree immutability/u);

  let afterCalls = 0;
  const emptyTreeAfter = runPrePushVerificationGate({
    cwd: "/repo",
    prePrCommand: "npm run lint",
    baseEnv: {},
    availability: makeAvailability(),
    runner: {
      readStagedTreeHash: () => {
        afterCalls += 1;
        return afterCalls === 1 ? "tree-before" : "";
      },
      runCommand: () => ({ status: 0, stdout: "ok", stderr: "" }),
    },
  });
  assert.equal(emptyTreeAfter.ok, false);
  assert.match(emptyTreeAfter.rejectedReason ?? "", /could not verify staged tree immutability/u);

  const timedOut = formatPrePushGateFailure({
    step: {
      kind: "pre-pr-command",
      label: "checks.prePrCommand",
      command: "bash",
      args: ["-c", "sleep 999"],
      mandatory: true,
    },
    result: { status: null, timedOut: true, stdout: "", stderr: "" },
  });
  assert.match(timedOut, /timed out/u);
  assert.equal(normalizePrePushGateTimeoutMs(undefined), DEFAULT_PRE_PUSH_GATE_TIMEOUT_MS);
  assert.equal(normalizePrePushGateTimeoutMs(999_999_999), MAX_PRE_PUSH_GATE_TIMEOUT_MS);
});
