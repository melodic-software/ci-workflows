import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { isolatedSandbox, makeInvocation } from "../../harnesses.fixture.ts";
import { HARNESS_DRIVERS } from "../../index.ts";
import { shellWriteDenials } from "./shell-isolation.ts";

test("the shell cannot change what Claude Code reads outside the sandbox", () => {
  const prepared = HARNESS_DRIVERS["claude-code"].prepareInvocation({
    invocation: makeInvocation({ sandbox: isolatedSandbox("bwrap") }),
    promptText: "Review.",
  });
  try {
    const args = prepared.args ?? [];
    const settings = JSON.parse(
      fs.readFileSync(args[args.indexOf("--settings") + 1] ?? "", "utf8"),
    );
    const denied: readonly string[] = settings.sandbox.filesystem.denyWrite;
    const { HOME = "", XDG_CONFIG_HOME = "" } = prepared.env;
    const home = fs.realpathSync(HOME);
    for (const target of [
      path.join(home, ".gitconfig"),
      path.join(home, ".claude"),
      path.join(home, ".claude.json"),
      fs.realpathSync(XDG_CONFIG_HOME),
      args[args.indexOf("--project-config-root") + 1] ?? "",
    ]) {
      assert.ok(denied.includes(target), target);
    }
    assert.equal(
      denied.includes(home),
      false,
      "package tools keep their caches in the home folder",
    );
  } finally {
    prepared.cleanup();
  }
});

test("the shell cannot change what later steps of the job run", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "shell-isolation-"));
  try {
    const env = {
      RUNNER_TEMP: path.join(root, "_temp"),
      RUNNER_WORKSPACE: path.join(root, "repo"),
    };
    const commands = path.join(root, "_temp", "_runner_file_commands");
    const actions = path.join(root, "_actions");
    const isDenied = (target: string) => shellWriteDenials("/harness", env).includes(target);
    assert.equal(isDenied(commands), false, "a missing folder is not mounted");
    fs.mkdirSync(commands, { recursive: true });
    fs.mkdirSync(actions);
    assert.equal(isDenied(commands), true);
    assert.equal(isDenied(actions), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
