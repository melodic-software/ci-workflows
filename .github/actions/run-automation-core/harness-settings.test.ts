import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { executeCommandAsync } from "./cli.ts";
import { makeTemporaryDirectory, withEnv } from "./test-helpers.ts";

const RESULT = `${JSON.stringify({ type: "result", num_turns: 1, result: "Done" })}\n`;

async function resolveSettings(execution: object): Promise<string> {
  const dir = makeTemporaryDirectory("harness-settings-config-");
  fs.writeFileSync(
    path.join(dir, "automation.json"),
    JSON.stringify({ schemaVersion: 1, execution, stages: { "ad-hoc": { enabled: true } } }),
  );
  const { outputs } = await executeCommandAsync({
    command: "resolve-config",
    workspaceDir: dir,
    configPath: "automation.json",
    stage: "ad-hoc",
  });
  return outputs["harness-settings"] ?? "";
}

async function invoke(harnessSettings: string) {
  const dir = makeTemporaryDirectory("harness-settings-run-");
  const promptPath = path.join(dir, "prompt.md");
  fs.writeFileSync(promptPath, "Inspect.");
  let tools = "";
  let waitCeiling: string | undefined;
  await withEnv(
    {
      CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-harness-settings-token",
      AUTOMATION_INVOKE_PROVIDER_ID: "claude",
      AUTOMATION_INVOKE_PROMPT_PATH: promptPath,
      AUTOMATION_INVOKE_TOOLS: "Read",
      AUTOMATION_INVOKE_TIMEOUT_MINUTES: "30",
      AUTOMATION_INVOKE_HARNESS_SETTINGS: harnessSettings,
      RUNNER_TEMP: dir,
    },
    () =>
      executeCommandAsync({
        command: "invoke-agent-adapter",
        workspaceDir: makeTemporaryDirectory("harness-settings-checkout-"),
        stage: "work-implementation",
        allowWorkspaceOverride: false,
        runProcess: async (_command, args, options) => {
          tools = args[args.indexOf("--tools") + 1] ?? "";
          waitCeiling = options?.env?.CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS;
          return { exitCode: 0, stdout: RESULT, stderr: "", timedOut: false };
        },
      }),
  );
  return { tools: tools.split(","), waitCeiling };
}

test("the setting of a repository reaches a run that trusts nothing in its checkout", async () => {
  const settings = await resolveSettings({
    harnessSettings: { "claude-code": { maxSubagents: 5 } },
  });
  const { tools, waitCeiling } = await invoke(settings);
  assert.ok(tools.includes("Agent") && tools.includes("Workflow"), tools.join());
  assert.equal(waitCeiling, String(30 * 60_000));

  const off = await invoke(await resolveSettings({}));
  assert.equal(off.tools.includes("Workflow"), false);
  assert.equal(off.waitCeiling, undefined);
});

test("a run refuses a limit that the configuration would refuse", async () => {
  await assert.rejects(invoke('{"claude-code":{"maxSubagents":0}}'), /maxSubagents/u);
  await assert.rejects(invoke("{"), /harnessSettings must be valid JSON/u);
});
