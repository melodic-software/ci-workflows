import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";

import { executeCommandAsync } from "./cli.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("invoke-agent-adapter marks the invocation trusted-input-only when the payload or the run asks for it", async () => {
  const tmp = makeTempDir("invoke-trusted-inputs-");
  const prevToken = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  try {
    const promptPath = path.join(tmp, "prompt.md");
    writeFileSync(promptPath, "Review.", "utf8");
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "sk-ant-oat01-trusted-input-token";
    const projectConfigSwitch = async (
      trustedPromptsOnly: boolean,
      allowWorkspaceOverride: boolean,
    ) => {
      let env: Readonly<Record<string, string | undefined>> = {};
      await executeCommandAsync({
        command: "invoke-agent-adapter",
        workspaceDir: tmp,
        stage: "code-review",
        allowWorkspaceOverride,
        runProcess: async (_cmd, _args, opts) => {
          env = opts.env;
          return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
        },
        payload: {
          providerId: "claude",
          harness: "opencode",
          promptPath,
          outputDir: path.join(
            tmp,
            `out-${trustedPromptsOnly}-${allowWorkspaceOverride}`,
          ),
          workingDir: tmp,
          trustedPromptsOnly,
        },
      });
      return env.OPENCODE_DISABLE_PROJECT_CONFIG;
    };

    assert.equal(await projectConfigSwitch(true, true), "1");
    assert.equal(await projectConfigSwitch(false, false), "1");
    assert.equal(await projectConfigSwitch(false, true), undefined);
  } finally {
    if (prevToken === undefined) {
      delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    } else {
      process.env.CLAUDE_CODE_OAUTH_TOKEN = prevToken;
    }
    rmSync(tmp, { recursive: true, force: true });
  }
});
