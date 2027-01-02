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
  let settings: { env?: Record<string, string>; workflowSizeGuideline?: string } = {};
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
        runProcess: async (_command, args) => {
          tools = args[args.indexOf("--tools") + 1] ?? "";
          settings = JSON.parse(
            fs.readFileSync(args[args.indexOf("--settings") + 1] ?? "", "utf8"),
          );
          return { exitCode: 0, stdout: RESULT, stderr: "", timedOut: false };
        },
      }),
  );
  return { tools: tools.split(","), settings };
}

test("the setting of a repository reaches a run that trusts nothing in its checkout", async () => {
  const settings = await resolveSettings({
    harnessSettings: {
      "claude-code": {
        env: { CLAUDE_CODE_WORKFLOW_MAX_CONCURRENT_AGENTS: "5" },
        workflowSizeGuideline: "small",
      },
    },
  });
  const { tools, settings: used } = await invoke(settings);
  assert.ok(tools.includes("Agent") && tools.includes("Workflow"), tools.join());
  assert.equal(used.env?.CLAUDE_CODE_WORKFLOW_MAX_CONCURRENT_AGENTS, "5");
  assert.equal(used.env?.CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS, String(30 * 60_000));
  assert.equal(used.workflowSizeGuideline, "small");

  const byDefault = await invoke(await resolveSettings({}));
  assert.ok(byDefault.tools.includes("Agent") && byDefault.tools.includes("Workflow"));
  assert.equal(byDefault.settings.workflowSizeGuideline, "medium");

  const off = await invoke(await resolveSettings({ harnessSettings: {} }));
  assert.equal(off.tools.includes("Workflow"), false);
  assert.equal(off.settings.env, undefined);
});

test("a run refuses settings that the configuration would refuse", async () => {
  await assert.rejects(invoke('{"claude-code":{"hooks":{}}}'), /"hooks" is refused/u);
  await assert.rejects(invoke("{"), /harnessSettings must be valid JSON/u);
});
