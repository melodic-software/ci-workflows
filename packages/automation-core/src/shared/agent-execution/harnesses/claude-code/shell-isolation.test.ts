import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { isolatedSandbox, makeInvocation } from "../../harnesses.fixture.ts";
import { HARNESS_DRIVERS } from "../../index.ts";
import { writeLimits } from "./shell-isolation.ts";

const STARTUP_FILES = [
  ".bash_login",
  ".bash_profile",
  ".bashrc",
  ".gitconfig",
  ".profile",
  ".zlogin",
  ".zprofile",
  ".zshenv",
  ".zshrc",
];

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
      ...STARTUP_FILES.map((name) => path.join(home, name)),
      path.join(home, ".claude"),
      path.join(home, ".claude.json"),
      fs.realpathSync(XDG_CONFIG_HOME),
      args[args.indexOf("--project-config-root") + 1] ?? "",
    ]) {
      assert.ok(denied.includes(target), target);
    }
    for (const name of STARTUP_FILES) {
      assert.equal(
        fs.readFileSync(path.join(home, name), "utf8"),
        "",
        `${name} is readable, or Bash prints an error for each command and Git stops`,
      );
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

test("only the shell gets the folders of the setup on its PATH", () => {
  const readShellPath = (shellPath?: string) => {
    const prepared = HARNESS_DRIVERS["claude-code"].prepareInvocation({
      invocation: makeInvocation({ sandbox: isolatedSandbox("bwrap"), shellPath }),
      baseEnv: { PATH: "/usr/bin:/bin" },
      promptText: "Review.",
    });
    try {
      const { CLAUDE_ENV_FILE: file, HOME = "", PATH } = prepared.env;
      assert.equal(PATH, "/usr/bin:/bin", "Claude Code runs its own programs outside the sandbox");
      if (file === undefined) return undefined;
      assert.equal(path.dirname(file), path.join(HOME, ".claude"), "the shell cannot change it");
      return fs.readFileSync(file, "utf8");
    } finally {
      prepared.cleanup();
    }
  };
  assert.equal(readShellPath(), undefined);
  assert.equal(readShellPath("/setup/b:/setup/a"), 'export PATH="/setup/b:/setup/a:$PATH"\n');
});

test("the shell writes only to the repository, /tmp and the caches of the run", () => {
  const { allowed, denied } = writeLimits("/work/_temp/harness");
  assert.deepEqual(allowed, ["/tmp", "/work/_temp/harness/home", "/work/_temp/harness/xdg-data"]);
  assert.ok(denied.every((entry) => entry.startsWith("/work/_temp/harness/")));
});
