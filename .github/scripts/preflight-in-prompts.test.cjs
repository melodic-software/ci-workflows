"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const COMMAND = "`gh-preflight check --changed --profile full`";
const PROMPTS = [
  "ad-hoc/ad-hoc.md",
  "code-simplification/simplify.md",
  "code-tidying/tidy.md",
  "pull-request-unblocking/unblock-fix.md",
  "work-implementation/implement.md",
];
const WRITE_WORKFLOWS = [
  "ad-hoc-agent.yml",
  "implement-work-item.yml",
  "simplify-code.yml",
  "tidy-code.yml",
  "unblock-pull-request.yml",
];

test("canonical preflight instruction names the push check once and what to do with its result", async () => {
  const { describePreflightCheck, PREFLIGHT_CHECK_INSTRUCTION } = await import(
    "#automation-core/agent-execution"
  );
  assert.equal(PREFLIGHT_CHECK_INSTRUCTION.split("gh-preflight check").length, 2);
  assert.ok(PREFLIGHT_CHECK_INSTRUCTION.includes(COMMAND));
  assert.match(
    PREFLIGHT_CHECK_INSTRUCTION,
    /repair every finding\. After a repair, run it again\./u,
  );
  assert.match(
    PREFLIGHT_CHECK_INSTRUCTION,
    /no `--base`: it compares with the base branch of this run/u,
  );
  assert.match(PREFLIGHT_CHECK_INSTRUCTION, /as not run, never as passed/u);
  assert.equal(describePreflightCheck(false), "");
  assert.equal(describePreflightCheck(undefined), "");
  assert.ok(describePreflightCheck(true).includes(PREFLIGHT_CHECK_INSTRUCTION));
});

for (const prompt of PROMPTS) {
  test(`${prompt} delegates the preflight check instruction to runtime composition`, async () => {
    const { loadPromptText } = await import("#automation-core/agent-execution");
    const file = path.join(__dirname, "../../packages/automation-core/src/capabilities", prompt);
    const raw = fs.readFileSync(file, "utf8");
    assert.equal(
      raw.includes("gh-preflight check"),
      false,
      `${prompt} duplicates gh-preflight check inline; run-files.ts composes it when exportPatchOnSuccess is true`,
    );
    const invocation = { promptPath: file };
    const writePrompt = loadPromptText({ invocation, exportPatchOnSuccess: true });
    assert.equal(writePrompt.split("gh-preflight check").length, 2);
    assert.ok(writePrompt.includes(COMMAND));
    const readOnlyPrompt = loadPromptText({ invocation, exportPatchOnSuccess: false });
    assert.equal(readOnlyPrompt.includes("gh-preflight check"), false);
  });
}

for (const workflow of WRITE_WORKFLOWS) {
  test(`${workflow} wires export-patch so runtime prompt composition appends preflight`, () => {
    const file = path.join(__dirname, "../workflows", workflow);
    const text = fs.readFileSync(file, "utf8");
    assert.match(text, /"export-patch":/u);
  });
}
