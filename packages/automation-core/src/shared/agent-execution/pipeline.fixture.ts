import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { AgentInvocation } from "#shared/kernel/index.ts";

import { TEST_MODELS } from "./invocation-models.fixture.ts";

function makeInvocation(workingDir: string, overrides?: Partial<AgentInvocation>): AgentInvocation {
  return {
    promptPath: "",
    workingDir,
    stage: "code-review",
    model: TEST_MODELS.claude,
    maxTurns: 10,
    allowedTools: ["read", "search"],
    sandbox: {
      workspaceDir: workingDir,
      allowNetworkHosts: ["api.anthropic.com"],
      readOnlyPaths: [],
      mode: "external",
    },
    traceparent: "00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01",
    credential: {
      provider: "oidc-token-broker",
      authMode: "oauth-secret",
      envVar: "CLAUDE_CODE_OAUTH_TOKEN",
      secretName: "CLAUDE_CODE_OAUTH_TOKEN",
      value: "Bearer super-secret-oauth-9876",
      extraEnv: { AUX_SECRET: "aux-secret-token-xyz" },
      headers: { "x-session-key": "header-secret-5555" },
      metadata: { nested: { fallbackKey: "nested-meta-secret-111" } },
    },
    ...overrides,
  };
}

async function withTempRoot(
  prefix: string,
  run: (tempRoot: string, outputDir: string) => Promise<void>,
): Promise<void> {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    const outputDir = path.join(tempRoot, "out");
    fs.mkdirSync(outputDir, { recursive: true });
    await run(tempRoot, outputDir);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

const successExecutor = (fields: Readonly<Record<string, unknown>>) => async () => ({
  exitCode: 0,
  stderr: "",
  stdout: JSON.stringify({
    type: "result",
    subtype: "success",
    num_turns: 1,
    ...fields,
  }),
});

function dirtyAfterFirstStatus(dirtyStatus: string, otherStdout = "") {
  let statusCalls = 0;
  return async (args: readonly string[]) => {
    if (args[0] !== "status") {
      return { exitCode: 0, stdout: otherStdout };
    }
    statusCalls += 1;
    return { exitCode: 0, stdout: statusCalls === 1 ? "" : dirtyStatus };
  };
}

const EXPLORATION_REQUEST = {
  stage: "exploration",
  harness: "claude-code",
  provider: "anthropic",
  routing: {
    workType: "exploration",
    capabilityTier: "balanced",
    enforcement: "catalog-enforced",
  },
} as const;

export {
  dirtyAfterFirstStatus,
  EXPLORATION_REQUEST,
  makeInvocation,
  successExecutor,
  withTempRoot,
};
