import fs from "node:fs";
import path from "node:path";

import type { AgentInvocation } from "#shared/kernel/index.ts";

import { TEST_MODELS } from "../../invocation-models.fixture.ts";

function findPackageRoot(startDir: string): string {
  let current = startDir;
  while (current !== path.dirname(current)) {
    if (fs.existsSync(path.join(current, "package.json"))) {
      return current;
    }
    current = path.dirname(current);
  }
  return startDir;
}

const PACKAGE_ROOT = findPackageRoot(import.meta.dirname);

const HOSTED_ENV: Readonly<Record<string, string>> = Object.freeze({
  PATH: "/usr/bin:/bin",
  GITHUB_ACTIONS: "true",
  RUNNER_ENVIRONMENT: "github-hosted",
});

function makeCodexInvocation(overrides?: Partial<AgentInvocation>): AgentInvocation {
  return {
    promptPath: "prompt.md",
    workingDir: process.cwd(),
    stage: "work-implementation",
    model: TEST_MODELS.codex,
    effort: "high",
    maxTurns: 12,
    allowedTools: [],
    sandbox: {
      workspaceDir: process.cwd(),
      allowNetworkHosts: [],
      readOnlyPaths: [],
      mode: "external",
    },
    traceparent: "00-11111111111111111111111111111111-2222222222222222-01",
    credential: {
      provider: "env",
      authMode: "oauth-secret",
      envVar: "CODEX_AUTH_JSON",
      secretName: "CODEX_AUTH_JSON",
      value: JSON.stringify({
        auth_mode: "chatgpt",
        OPENAI_API_KEY: null,
        tokens: { access_token: "at-default-token-123456" },
      }),
    },
    ...overrides,
  };
}

export { HOSTED_ENV, makeCodexInvocation, PACKAGE_ROOT };
