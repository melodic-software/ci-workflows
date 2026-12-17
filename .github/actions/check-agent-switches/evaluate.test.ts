import assert from "node:assert/strict";
import test from "node:test";

import { evaluateAgentSwitches } from "./evaluate.ts";

test("evaluateAgentSwitches requires both org and repo switches enabled", () => {
  assert.deepEqual(
    evaluateAgentSwitches({
      ORG_ON: "true",
      REPO_ON: "false",
      HAS_OAUTH: "true",
      PROVIDER: "claude",
    }),
    { useMeteredApiKeys: false, hasPrimaryCredential: false },
  );
});

test("evaluateAgentSwitches gates paid keys on METERED_ON while allowing BYO and OAuth", () => {
  assert.deepEqual(
    evaluateAgentSwitches({
      ORG_ON: "true",
      REPO_ON: "true",
      METERED_ON: "false",
      HAS_OPENAI_KEY: "true",
      PROVIDER: "codex",
    }),
    { useMeteredApiKeys: false, hasPrimaryCredential: false },
  );
  assert.deepEqual(
    evaluateAgentSwitches({
      ORG_ON: "true",
      REPO_ON: "true",
      METERED_ON: "true",
      HAS_OPENAI_KEY: "true",
      PROVIDER: "codex",
    }),
    { useMeteredApiKeys: true, hasPrimaryCredential: true },
  );
  assert.deepEqual(
    evaluateAgentSwitches({
      ORG_ON: "true",
      REPO_ON: "true",
      HAS_GEMINI_KEY: "true",
      METERED_ON: "true",
      PROVIDER: "gemini",
    }),
    { useMeteredApiKeys: true, hasPrimaryCredential: true },
  );
  assert.deepEqual(
    evaluateAgentSwitches({
      ORG_ON: "true",
      REPO_ON: "true",
      HAS_OPENAI_KEY: "true",
      PROVIDER: "ollama",
    }),
    { useMeteredApiKeys: false, hasPrimaryCredential: true },
  );
});
