import type { AgentInvocation } from "#shared/kernel/index.ts";

import { TEST_MODELS } from "./invocation-models.fixture.ts";

function makeInvocation(overrides?: Partial<AgentInvocation>): AgentInvocation {
  return {
    promptPath: "prompt.md",
    workingDir: process.cwd(),
    stage: "code-review",
    model: TEST_MODELS.claude,
    effort: "high",
    maxTurns: 12,
    allowedTools: ["read", "search"],
    sandbox: {
      workspaceDir: process.cwd(),
      allowNetworkHosts: ["api.anthropic.com"],
      readOnlyPaths: [],
      mode: "external",
    },
    traceparent: "00-11111111111111111111111111111111-2222222222222222-01",
    credential: {
      provider: "env",
      authMode: "oauth-secret",
      envVar: "CLAUDE_CODE_OAUTH_TOKEN",
      secretName: "CLAUDE_CODE_OAUTH_TOKEN",
      value: "oauth-secret-value-1234",
    },
    ...overrides,
  };
}

const isolatedSandbox = (mode: "bwrap" | "external") => ({
  workspaceDir: process.cwd(),
  allowNetworkHosts: [],
  readOnlyPaths: [],
  mode,
});

export { isolatedSandbox, makeInvocation };
