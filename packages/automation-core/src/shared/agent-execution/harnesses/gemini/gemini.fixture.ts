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

function makeGeminiInvocation(overrides?: Partial<AgentInvocation>): AgentInvocation {
  return {
    promptPath: "prompt.md",
    workingDir: process.cwd(),
    stage: "ad-hoc",
    model: TEST_MODELS.gemini,
    effort: "medium",
    maxTurns: 12,
    allowedTools: [],
    toolProfile: "readonly-inspect",
    sandbox: {
      workspaceDir: process.cwd(),
      allowNetworkHosts: [],
      readOnlyPaths: [],
      mode: "external",
    },
    traceparent: "00-11111111111111111111111111111111-2222222222222222-01",
    credential: {
      provider: "env",
      authMode: "metered-api-key",
      envVar: "GEMINI_API_KEY",
      secretName: "GEMINI_API_KEY",
      value: "AIzaSyGeminiTestSecretValue987654321",
    },
    ...overrides,
  };
}

export { HOSTED_ENV, makeGeminiInvocation, PACKAGE_ROOT };
