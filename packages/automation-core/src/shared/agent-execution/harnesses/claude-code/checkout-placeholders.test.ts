import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { isolatedSandbox, makeInvocation } from "../../harnesses.fixture.ts";
import { HARNESS_DRIVERS } from "../../index.ts";
import { prepareProtectedPaths } from "./checkout-placeholders.ts";

const MCP_FILE = ".mcp.json";
const SUBMODULES_FILE = ".gitmodules";

const shellInvocation = (workingDir: string) =>
  makeInvocation({
    sandbox: isolatedSandbox("bwrap"),
    tools: ["Bash"],
    allowedTools: ["Bash"],
    workingDir,
  });

function withCheckout(check: (checkout: string, git: (...args: string[]) => string) => void): void {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "checkout-")));
  const checkout = path.join(root, "repo");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: checkout, encoding: "utf8" });
  try {
    fs.mkdirSync(checkout);
    git("init", "--quiet");
    check(checkout, git);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("a shell agent finds a readable file where the sandbox protects a missing file, and none stays behind", () => {
  withCheckout((checkout, git) => {
    const prepared = HARNESS_DRIVERS["claude-code"].prepareInvocation({
      invocation: shellInvocation(checkout),
      promptText: "Check.",
    });
    assert.equal(git("status", "--short", "--ignored"), "", "nothing changes before the run");
    const restoreCheckout = prepared.prepareCheckout?.();
    for (const name of [MCP_FILE, ".claude/settings.json", ".claude/settings.local.json"]) {
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(checkout, name), "utf8")), {}, name);
    }
    assert.equal(fs.readFileSync(path.join(checkout, SUBMODULES_FILE), "utf8"), "");
    assert.equal(git("submodule", "status"), "");
    assert.equal(git("status", "--short"), "");
    restoreCheckout?.();
    prepared.cleanup();
    for (const name of [MCP_FILE, SUBMODULES_FILE]) {
      assert.equal(fs.existsSync(path.join(checkout, name)), false, name);
    }
  });
});

test("Git ignores a protected path only where the checkout has none", () => {
  withCheckout((checkout, git) => {
    fs.mkdirSync(path.join(checkout, ".vscode"));
    fs.writeFileSync(path.join(checkout, ".vscode", "tasks.json"), "{}\n");
    prepareProtectedPaths(shellInvocation(checkout), true, checkout);
    for (const name of [".bashrc", ".idea", ".claude/skills"]) {
      assert.equal(git("check-ignore", name), `${name}\n`);
    }
    assert.equal(git("status", "--short"), "?? .vscode/\n");
  });
});

test("files that the agent puts into a new protected folder stay visible to Git", () => {
  withCheckout((checkout, git) => {
    prepareProtectedPaths(shellInvocation(checkout), true, checkout);
    fs.mkdirSync(path.join(checkout, ".vscode"));
    fs.writeFileSync(path.join(checkout, ".vscode", "tasks.json"), "{}\n");
    assert.equal(git("status", "--short"), "?? .vscode/\n");
  });
});

test("the empty files that a killed sandbox leaves at protected paths are removed", () => {
  withCheckout((checkout) => {
    const restore = prepareProtectedPaths(shellInvocation(checkout), true, checkout);
    const leftovers = [".bashrc", ".vscode"].map((name) => path.join(checkout, name));
    for (const file of leftovers) fs.writeFileSync(file, "");
    restore();
    assert.deepEqual(
      leftovers.filter((file) => fs.existsSync(file)),
      [],
    );
  });
});

test("files of the repository and edits of the agent stay as they are", () => {
  withCheckout((checkout) => {
    const own = path.join(checkout, MCP_FILE);
    fs.writeFileSync(own, "{}\n");
    const remove = prepareProtectedPaths(shellInvocation(checkout), true, checkout);
    const edited = path.join(checkout, ".claude", "launch.json");
    fs.writeFileSync(edited, '{"version":"1"}');
    remove();
    assert.equal(fs.readFileSync(own, "utf8"), "{}\n");
    assert.equal(fs.readFileSync(edited, "utf8"), '{"version":"1"}');
  });
});

test("nothing is written or removed through a linked folder", () => {
  withCheckout((checkout) => {
    const outside = path.join(checkout, "..", "outside");
    fs.mkdirSync(outside);
    const config = path.join(checkout, ".claude");
    fs.symlinkSync(outside, config);
    prepareProtectedPaths(shellInvocation(checkout), true, checkout);
    assert.deepEqual(fs.readdirSync(outside), []);

    fs.rmSync(config);
    const remove = prepareProtectedPaths(shellInvocation(checkout), true, checkout);
    fs.rmSync(config, { recursive: true });
    fs.symlinkSync(outside, config);
    fs.writeFileSync(path.join(outside, "settings.json"), "{}\n");
    remove();
    assert.deepEqual(fs.readdirSync(outside), ["settings.json"]);
  });
});

test("an unreadable folder of the agent is reported, and Git ignores nothing afterwards", () => {
  withCheckout((checkout) => {
    const exclude = path.join(checkout, ".git", "info", "exclude");
    const atStart = fs.readFileSync(exclude, "utf8");
    const restore = prepareProtectedPaths(shellInvocation(checkout), true, checkout);
    assert.notEqual(fs.readFileSync(exclude, "utf8"), atStart);
    const config = path.join(checkout, ".claude");
    fs.chmodSync(config, 0o000);
    try {
      assert.throws(restore, { code: "EACCES" });
    } finally {
      fs.chmodSync(config, 0o755);
    }
    assert.equal(fs.readFileSync(exclude, "utf8"), atStart);
  });
});

test("a checkout that refuses new files is left as it was", () => {
  withCheckout((checkout) => {
    const exclude = path.join(checkout, ".git", "info", "exclude");
    const atStart = fs.readFileSync(exclude, "utf8");
    const config = path.join(checkout, ".claude");
    fs.mkdirSync(config, { mode: 0o555 });
    assert.throws(() => prepareProtectedPaths(shellInvocation(checkout), true, checkout), {
      code: "EACCES",
    });
    assert.equal(fs.readFileSync(exclude, "utf8"), atStart);
    assert.deepEqual(fs.readdirSync(config), []);
  });
});
