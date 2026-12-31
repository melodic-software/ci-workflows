import type { AgentInvocation } from "#shared/kernel/index.ts";

import { assertBwrapRoBindAvailable } from "./index.ts";
import { TEST_MODELS } from "./invocation-models.fixture.ts";

function canUseBwrap(): boolean {
  try {
    assertBwrapRoBindAvailable();
    return true;
  } catch {
    return false;
  }
}
const bwrapWorks = canUseBwrap();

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
      allowNetworkHosts: [],
      readOnlyPaths: [],
      mode: "external",
    },
    traceparent: "00-11111111111111111111111111111111-2222222222222222-01",
    credential: {
      provider: "env",
      authMode: "oauth-secret",
      envVar: "CLAUDE_CODE_OAUTH_TOKEN",
      secretName: "CLAUDE_CODE_OAUTH_TOKEN",
      value: "secret-oauth-token-parity-999",
    },
    ...overrides,
  };
}

export { bwrapWorks, makeInvocation };
