import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";

import { executeCommandAsync } from "./cli.ts";

interface Layout {
  readonly checkout: string;
  readonly trustedPlugin: string;
  readonly promptPath: string;
  readonly outputDir: string;
}

const RESULT_LINE = `${JSON.stringify({
  type: "result",
  num_turns: 1,
  result: "Done",
  usage: { input_tokens: 10, output_tokens: 5 },
})}\n`;

async function withLayout(run: (layout: Layout) => Promise<void>) {
  const root = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), "invoke-plugin-location-")),
  );
  const previousToken = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  process.env.CLAUDE_CODE_OAUTH_TOKEN = "sk-ant-oat01-plugin-location-token";
  try {
    const checkout = path.join(root, "checkout");
    const trustedPlugin = path.join(root, "trusted", "plugins", "review");
    mkdirSync(path.join(checkout, "plugins", "review"), { recursive: true });
    mkdirSync(trustedPlugin, { recursive: true });
    symlinkSync(
      path.join(checkout, "plugins", "review"),
      path.join(root, "trusted", "into-checkout"),
    );
    symlinkSync(trustedPlugin, path.join(checkout, "plugins", "out-of-tree"));
    symlinkSync(trustedPlugin, path.join(root, "trusted", "alias"));
    const promptPath = path.join(root, "prompt.md");
    writeFileSync(promptPath, "Evaluate plugin.", "utf8");
    await run({
      checkout,
      trustedPlugin,
      promptPath,
      outputDir: path.join(root, "out"),
    });
  } finally {
    if (previousToken === undefined) {
      delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    } else {
      process.env.CLAUDE_CODE_OAUTH_TOKEN = previousToken;
    }
    rmSync(root, { recursive: true, force: true });
  }
}

async function invokeWithPluginDirs(
  layout: Layout,
  pluginDirs: readonly string[],
  trust: {
    readonly allowWorkspaceOverride: boolean;
    readonly trustedPromptsOnly: boolean;
  },
): Promise<readonly (string | undefined)[]> {
  let capturedArgs: readonly string[] = [];
  const res = await executeCommandAsync({
    command: "invoke-agent-adapter",
    workspaceDir: layout.checkout,
    stage: "measure-skill-edit",
    allowWorkspaceOverride: trust.allowWorkspaceOverride,
    runProcess: async (_cmd, args) => {
      capturedArgs = args;
      return { exitCode: 0, stdout: RESULT_LINE, stderr: "", timedOut: false };
    },
    payload: {
      providerId: "claude",
      promptPath: layout.promptPath,
      outputDir: layout.outputDir,
      workingDir: layout.checkout,
      pluginDirs: [...pluginDirs],
      trustedPromptsOnly: trust.trustedPromptsOnly,
    },
  });
  assert.equal(res.outputs.outcome, "success");
  return capturedArgs.flatMap((arg, index) =>
    arg === "--plugin-dir" ? [capturedArgs[index + 1]] : [],
  );
}

test("a trusted-only run refuses a plugin folder inside or above the checkout, however it is named", async () => {
  await withLayout(async (layout) => {
    const insideNames = [
      "plugins/review",
      path.join(layout.checkout, "plugins", "review"),
      `../${path.basename(layout.checkout)}/plugins/review`,
      ".",
      path.join(path.dirname(layout.trustedPlugin), "..", "into-checkout"),
      "plugins/out-of-tree",
      "..",
      path.parse(layout.checkout).root,
    ];
    for (const trust of [
      { allowWorkspaceOverride: false, trustedPromptsOnly: false },
      { allowWorkspaceOverride: true, trustedPromptsOnly: true },
    ]) {
      for (const dir of insideNames) {
        await assert.rejects(
          invokeWithPluginDirs(layout, [layout.trustedPlugin, dir], trust),
          /plugin-dirs entry must not overlap the checkout/u,
          `${dir} with ${JSON.stringify(trust)}`,
        );
      }
    }
  });
});

test("a trusted-only run refuses a plugin folder that does not exist", async () => {
  await withLayout(async (layout) => {
    await assert.rejects(
      invokeWithPluginDirs(
        layout,
        [path.join(path.dirname(layout.trustedPlugin), "missing")],
        { allowWorkspaceOverride: false, trustedPromptsOnly: true },
      ),
      /plugin-dirs entry must exist/u,
    );
  });
});

test("a trusted-only run passes a plugin folder outside the checkout by its resolved path", async () => {
  await withLayout(async (layout) => {
    const flags = await invokeWithPluginDirs(
      layout,
      ["../trusted/plugins/review", layout.trustedPlugin, "../trusted/alias"],
      { allowWorkspaceOverride: false, trustedPromptsOnly: true },
    );
    assert.deepEqual(flags, [
      layout.trustedPlugin,
      layout.trustedPlugin,
      layout.trustedPlugin,
    ]);
  });
});

test("a run that allows workspace overrides keeps its plugin folders as given", async () => {
  await withLayout(async (layout) => {
    const flags = await invokeWithPluginDirs(layout, ["plugins/review"], {
      allowWorkspaceOverride: true,
      trustedPromptsOnly: false,
    });
    assert.deepEqual(flags, ["plugins/review"]);
  });
});
