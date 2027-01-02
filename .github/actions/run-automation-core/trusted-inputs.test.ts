import assert from "node:assert/strict";
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import test from "node:test";

import { executeCommandAsync } from "./cli.ts";
import { liesInside, safeResolveWithin } from "./commands/shared.ts";
import { assertTrustedRunBinary } from "./commands/trusted-inputs.ts";
import { makeTemporaryDirectory, withEnv } from "./test-helpers.ts";

const TRUSTED_ONLY = { allowWorkspaceOverride: false, trustedPromptsOnly: true };

const assertBinary = (
  binary: string,
  workspaceDir: string,
  workingDir: string,
  { allowWorkspaceOverride, trustedPromptsOnly } = TRUSTED_ONLY,
) =>
  assertTrustedRunBinary(
    { allowWorkspaceOverride, workspaceDir },
    { binary, trustedPromptsOnly },
    workingDir,
  );

function makeLayout() {
  const root = realpathSync(makeTemporaryDirectory("trusted-inputs-"));
  const checkout = path.join(root, "checkout");
  const trusted = path.join(root, "trusted");
  const workingDir = path.join(root, "work");
  const linkedCheckout = path.join(root, "linked");
  for (const dir of [path.join(checkout, "tools"), trusted, workingDir]) {
    mkdirSync(dir, { recursive: true });
  }
  for (const dir of [path.join(checkout, "tools"), trusted, workingDir]) {
    writeFileSync(path.join(dir, "agent"), "", "utf8");
  }
  symlinkSync(checkout, linkedCheckout);
  symlinkSync(path.join(trusted, "agent"), path.join(checkout, "agent-link"));
  return { root, checkout, trusted, workingDir, linkedCheckout };
}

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
    assert.equal(liesInside(directory, candidate), inside, `${candidate} in ${directory}`);
  }
});

test("a repository path resolves inside the checkout and never outside it, also not through a link", () => {
  const { checkout } = makeLayout();
  assert.equal(safeResolveWithin(checkout, "tools/agent"), path.join(checkout, "tools", "agent"));
  assert.throws(() => safeResolveWithin(checkout, "../trusted"), /path escapes root directory/u);
  assert.throws(
    () => safeResolveWithin(checkout, "agent-link"),
    /symlink path escapes root directory/u,
  );
});

test("the binary override guard refuses a binary that overlaps the checkout or working directory, however either is named", () => {
  const { root, checkout, trusted, workingDir, linkedCheckout } = makeLayout();
  const cases: readonly [string, string, string][] = [
    [path.join(checkout, "tools", "agent"), checkout, checkout],
    [path.join(checkout, "tools", "agent"), linkedCheckout, linkedCheckout],
    [path.join(workingDir, "agent"), checkout, workingDir],
    [path.join(linkedCheckout, "agent-link"), linkedCheckout, linkedCheckout],
    [path.join(linkedCheckout, "agent-link"), checkout, checkout],
    [root, checkout, checkout],
    [root, linkedCheckout, linkedCheckout],
  ];
  for (const [binary, workspaceDir, runDir] of cases) {
    assert.throws(
      () => assertBinary(binary, workspaceDir, runDir),
      /must not overlap the checkout or working directory/u,
      binary,
    );
  }
  for (const binary of [process.execPath, path.join(trusted, "agent")]) {
    assert.doesNotThrow(() => assertBinary(binary, checkout, workingDir));
  }
});

test("the binary override guard refuses a path that does not exist or cannot be resolved", () => {
  const { root, checkout, trusted } = makeLayout();
  const loop = path.join(trusted, "loop");
  symlinkSync(loop, loop);
  assert.throws(
    () => assertBinary(path.join(root, "missing"), checkout, checkout),
    /binary override must exist/u,
  );
  assert.throws(
    () => assertBinary(loop, checkout, checkout),
    /binary override could not be resolved \(ELOOP\)/u,
  );
  assert.throws(
    () => assertBinary(path.join(trusted, "agent"), checkout, path.join(root, "missing")),
    /checkout or working directory must exist: /u,
  );
});

test("the binary override guard applies unless the run allows workspace overrides and untrusted prompts", () => {
  const { checkout } = makeLayout();
  const binary = path.join(checkout, "tools", "agent");
  for (const trust of [
    { allowWorkspaceOverride: false, trustedPromptsOnly: false },
    { allowWorkspaceOverride: true, trustedPromptsOnly: true },
  ]) {
    assert.throws(
      () => assertBinary(binary, checkout, checkout, trust),
      /must not overlap the checkout/u,
      JSON.stringify(trust),
    );
  }
  assert.doesNotThrow(() =>
    assertBinary(binary, checkout, checkout, {
      allowWorkspaceOverride: true,
      trustedPromptsOnly: false,
    }),
  );
});

test("a trusted-only run refuses a binary override inside its working directory", async () => {
  const { root, checkout, workingDir } = makeLayout();
  const promptPath = path.join(root, "prompt.md");
  writeFileSync(promptPath, "Evaluate.", "utf8");
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-trusted-inputs-token" }, async () => {
    await assert.rejects(
      executeCommandAsync({
        command: "invoke-agent-adapter",
        workspaceDir: checkout,
        stage: "work-implementation",
        allowWorkspaceOverride: false,
        runProcess: async () => assert.fail("the agent must not start"),
        payload: {
          providerId: "claude",
          binary: path.join(workingDir, "agent"),
          promptPath,
          outputDir: path.join(root, "out"),
          workingDir,
        },
      }),
      /trusted-only binary override must not overlap the checkout or working directory/u,
    );
  });
});
