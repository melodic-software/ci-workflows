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
import { liesInside, safeResolveWithin } from "./commands/shared.ts";
import { assertTrustedCustomCommandBinary } from "./commands/trusted-inputs.ts";

interface Layout {
  readonly checkout: string;
  readonly trustedPlugin: string;
  readonly promptPath: string;
  readonly outputDir: string;
}

const TRUSTED_ONLY = {
  allowWorkspaceOverride: false,
  trustedPromptsOnly: true,
};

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
  dirs: { readonly workspaceDir: string; readonly workingDir: string } = {
    workspaceDir: layout.checkout,
    workingDir: layout.checkout,
  },
): Promise<readonly (string | undefined)[]> {
  let capturedArgs: readonly string[] = [];
  const res = await executeCommandAsync({
    command: "invoke-agent-adapter",
    workspaceDir: dirs.workspaceDir,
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
      workingDir: dirs.workingDir,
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

test("a trusted-only run refuses a plugin folder that does not exist or cannot be resolved", async () => {
  await withLayout(async (layout) => {
    await assert.rejects(
      invokeWithPluginDirs(
        layout,
        [path.join(path.dirname(layout.trustedPlugin), "missing")],
        TRUSTED_ONLY,
      ),
      /plugin-dirs entry must exist: /u,
    );
    const loop = path.join(path.dirname(layout.trustedPlugin), "loop");
    symlinkSync(loop, loop);
    await assert.rejects(
      invokeWithPluginDirs(layout, [loop], TRUSTED_ONLY),
      /plugin-dirs entry could not be resolved \(ELOOP\)/u,
    );
  });
});

test("a trusted-only run passes a plugin folder outside the checkout by its resolved path", async () => {
  await withLayout(async (layout) => {
    const flags = await invokeWithPluginDirs(
      layout,
      ["../trusted/plugins/review", layout.trustedPlugin, "../trusted/alias"],
      TRUSTED_ONLY,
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

test("a trusted-only run with plugin folders refuses a working directory that does not exist", async () => {
  await withLayout(async (layout) => {
    await assert.rejects(
      invokeWithPluginDirs(layout, [layout.trustedPlugin], TRUSTED_ONLY, {
        workspaceDir: layout.checkout,
        workingDir: path.join(path.dirname(layout.outputDir), "missing-work"),
      }),
      /checkout or working directory must exist: /u,
    );
  });
});

test("a trusted-only run refuses a plugin folder inside a separate working directory", async () => {
  await withLayout(async (layout) => {
    const workingDir = path.join(path.dirname(layout.outputDir), "work");
    mkdirSync(path.join(workingDir, "plugins"), { recursive: true });
    await assert.rejects(
      invokeWithPluginDirs(layout, ["plugins"], TRUSTED_ONLY, {
        workspaceDir: layout.checkout,
        workingDir,
      }),
      /plugin-dirs entry must not overlap the checkout or working directory/u,
    );
  });
});

test("a trusted-only run refuses a checkout folder named by its real path when the checkout is reached through a link", async () => {
  await withLayout(async (layout) => {
    const linkedCheckout = path.join(path.dirname(layout.checkout), "linked");
    symlinkSync(layout.checkout, linkedCheckout);
    await assert.rejects(
      invokeWithPluginDirs(
        layout,
        [path.join(layout.checkout, "plugins", "review")],
        TRUSTED_ONLY,
        { workspaceDir: linkedCheckout, workingDir: linkedCheckout },
      ),
      /plugin-dirs entry must not overlap the checkout/u,
    );
  });
});

test("a trusted-only run refuses a plugin entry that is a file", async () => {
  await withLayout(async (layout) => {
    const file = path.join(path.dirname(layout.trustedPlugin), "plugin.txt");
    writeFileSync(file, "not a folder", "utf8");
    await assert.rejects(
      invokeWithPluginDirs(layout, [file], TRUSTED_ONLY),
      /plugin-dirs entry must be a folder/u,
    );
  });
});

test("liesInside treats only the directory and paths under it as inside", () => {
  const cases: readonly (readonly [string, string, boolean])[] = [
    ["/a/b", "/a/b", true],
    ["/a/b", "/a/b/c", true],
    ["/a/b", "/a/b/..c", true],
    ["/a/b", "/a", false],
    ["/a/b", "/a/bc", false],
    ["/a/b", "/x/y", false],
    ["/", "/a/b", true],
  ];
  for (const [directory, candidate, inside] of cases) {
    assert.equal(
      liesInside(directory, candidate),
      inside,
      `${candidate} in ${directory}`,
    );
  }
});

test("the custom-command and repository-path guards accept paths outside or under the checkout and refuse escapes", async () => {
  await withLayout(async (layout) => {
    assert.doesNotThrow(() =>
      assertTrustedCustomCommandBinary(
        [process.execPath],
        layout.checkout,
        layout.checkout,
      ),
    );
    assert.equal(
      safeResolveWithin(layout.checkout, "plugins/review"),
      path.join(layout.checkout, "plugins", "review"),
    );
    assert.throws(
      () =>
        assertTrustedCustomCommandBinary(
          [path.join(layout.checkout, "plugins", "review")],
          layout.checkout,
          layout.checkout,
        ),
      /must not overlap the checkout or working directory/u,
    );
    assert.throws(
      () => safeResolveWithin(layout.checkout, "../trusted"),
      /path escapes root directory/u,
    );
    assert.throws(
      () => safeResolveWithin(layout.checkout, "plugins/out-of-tree"),
      /symlink path escapes root directory/u,
    );
  });
});

test("the custom-command guard refuses a binary that overlaps the checkout or working directory, however either is named", async () => {
  await withLayout(async (layout) => {
    const root = path.dirname(layout.checkout);
    const linkedCheckout = path.join(root, "linked");
    symlinkSync(layout.checkout, linkedCheckout);
    const workingDir = path.join(root, "work");
    mkdirSync(workingDir);
    writeFileSync(path.join(workingDir, "agent"), "", "utf8");
    const outsideBinary = path.join(
      path.dirname(layout.trustedPlugin),
      "agent",
    );
    writeFileSync(outsideBinary, "", "utf8");
    symlinkSync(outsideBinary, path.join(layout.checkout, "agent-link"));
    const cases: readonly [string, string, string][] = [
      [path.join(workingDir, "agent"), layout.checkout, workingDir],
      [path.join(linkedCheckout, "agent-link"), linkedCheckout, linkedCheckout],
      [
        path.join(linkedCheckout, "agent-link"),
        layout.checkout,
        layout.checkout,
      ],
      [root, layout.checkout, layout.checkout],
    ];
    for (const [binary, workspaceDir, runDir] of cases) {
      assert.throws(
        () => assertTrustedCustomCommandBinary([binary], workspaceDir, runDir),
        /must not overlap the checkout or working directory/u,
        binary,
      );
    }
    assert.throws(
      () =>
        assertTrustedCustomCommandBinary(
          [path.join(root, "missing-agent")],
          layout.checkout,
          workingDir,
        ),
      /custom-command argv\[0\] must exist/u,
    );
    for (const binary of [process.execPath, outsideBinary]) {
      assert.doesNotThrow(() =>
        assertTrustedCustomCommandBinary([binary], layout.checkout, workingDir),
      );
    }
  });
});

test("a trusted-only custom-command run refuses a binary inside its working directory", async () => {
  await withLayout(async (layout) => {
    const workingDir = path.join(path.dirname(layout.checkout), "work");
    mkdirSync(workingDir);
    writeFileSync(path.join(workingDir, "agent"), "", "utf8");
    const res = executeCommandAsync({
      command: "invoke-agent-adapter",
      workspaceDir: layout.checkout,
      stage: "measure-skill-edit",
      allowWorkspaceOverride: false,
      runProcess: async () => ({
        exitCode: 0,
        stdout: RESULT_LINE,
        stderr: "",
        timedOut: false,
      }),
      payload: {
        providerId: "custom-command",
        command: [path.join(workingDir, "agent")],
        promptPath: layout.promptPath,
        outputDir: layout.outputDir,
        workingDir,
      },
    });
    await assert.rejects(
      res,
      /custom-command argv\[0\] must not overlap the checkout or working directory/u,
    );
  });
});

test("a trusted-only run refuses a plugin folder reached through a link to the checkout", async () => {
  await withLayout(async (layout) => {
    const alias = path.join(path.dirname(layout.checkout), "alias");
    symlinkSync(layout.checkout, alias);
    await assert.rejects(
      invokeWithPluginDirs(
        layout,
        [path.join(alias, "plugins", "out-of-tree")],
        TRUSTED_ONLY,
      ),
      /plugin-dirs entry must not overlap the checkout/u,
    );
  });
});

test("a trusted-only run refuses a binary override inside its working directory", async () => {
  await withLayout(async (layout) => {
    const workingDir = path.join(path.dirname(layout.checkout), "work");
    mkdirSync(workingDir);
    writeFileSync(path.join(workingDir, "claude"), "", "utf8");
    await assert.rejects(
      executeCommandAsync({
        command: "invoke-agent-adapter",
        workspaceDir: layout.checkout,
        stage: "measure-skill-edit",
        allowWorkspaceOverride: false,
        runProcess: async () => ({
          exitCode: 0,
          stdout: RESULT_LINE,
          stderr: "",
          timedOut: false,
        }),
        payload: {
          providerId: "claude",
          binary: path.join(workingDir, "claude"),
          promptPath: layout.promptPath,
          outputDir: layout.outputDir,
          workingDir,
        },
      }),
      /trusted-only binary override must not overlap the checkout or working directory/u,
    );
  });
});

test("a trusted-only run refuses a plugin folder that holds a link it was given as the checkout", async () => {
  await withLayout(async (layout) => {
    const holder = path.join(path.dirname(layout.checkout), "holder");
    mkdirSync(holder);
    const linkedCheckout = path.join(holder, "checkout");
    symlinkSync(layout.checkout, linkedCheckout);
    await assert.rejects(
      invokeWithPluginDirs(layout, [holder], TRUSTED_ONLY, {
        workspaceDir: linkedCheckout,
        workingDir: linkedCheckout,
      }),
      /plugin-dirs entry must not overlap the checkout or working directory/u,
    );
  });
});

test("a trusted-only custom-command run starts its checked command, not an unused binary override", async () => {
  await withLayout(async (layout) => {
    const workingDir = path.join(path.dirname(layout.checkout), "work");
    mkdirSync(workingDir);
    writeFileSync(path.join(workingDir, "claude"), "", "utf8");
    const started: string[] = [];
    const previous = process.env.AUTOMATION_CUSTOM_CREDENTIAL;
    process.env.AUTOMATION_CUSTOM_CREDENTIAL = "custom-credential";
    const outcome = await executeCommandAsync({
      command: "invoke-agent-adapter",
      workspaceDir: layout.checkout,
      stage: "measure-skill-edit",
      allowWorkspaceOverride: false,
      runProcess: async (cmd) => {
        started.push(cmd);
        return {
          exitCode: 0,
          stdout: RESULT_LINE,
          stderr: "",
          timedOut: false,
        };
      },
      payload: {
        providerId: "custom-command",
        command: [process.execPath],
        binary: path.join(workingDir, "claude"),
        promptPath: layout.promptPath,
        outputDir: layout.outputDir,
        workingDir,
      },
    })
      .then(
        () => "ran",
        (error: unknown) => String(error),
      )
      .finally(() => {
        if (previous === undefined) {
          delete process.env.AUTOMATION_CUSTOM_CREDENTIAL;
        } else {
          process.env.AUTOMATION_CUSTOM_CREDENTIAL = previous;
        }
      });
    assert.equal(outcome, "ran");
    assert.deepEqual(started, [process.execPath]);
  });
});
