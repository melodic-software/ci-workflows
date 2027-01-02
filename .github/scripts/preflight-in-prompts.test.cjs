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

for (const prompt of PROMPTS) {
  test(`${prompt} names the command with the checks of a push once and what to do with its result`, () => {
    const file = path.join(__dirname, "../../packages/automation-core/src/capabilities", prompt);
    const text = fs.readFileSync(file, "utf8");
    assert.equal(text.split("gh-preflight check").length, 2);
    const line = text.split("\n").find((entry) => entry.includes(COMMAND));
    assert.match(line, /repair every finding\. After a repair, run it again\./u);
    assert.match(line, /no `--base`: it compares with the base branch of this run/u);
    assert.match(line, /as not run, never as passed/u);
  });
}
