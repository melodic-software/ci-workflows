"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const actionsRoot = path.join(__dirname, "..", "actions");

function inputDefault(source, inputName) {
  const lines = source.split(/\r?\n/u);
  const inputStart = lines.indexOf(`  ${inputName}:`);
  assert.notEqual(inputStart, -1, `missing input ${inputName}`);

  for (let index = inputStart + 1; index < lines.length; index += 1) {
    if (/^ {2}\S/u.test(lines[index])) {
      break;
    }
    const match = lines[index].match(/^ {4}default: (.+)$/u);
    if (match) {
      return match[1].trim();
    }
  }

  assert.fail(`missing inputs.${inputName}.default`);
}

test("actionlint pins the same ShellCheck release and checksum as the shellcheck action", () => {
  const actionlint = fs.readFileSync(path.join(actionsRoot, "actionlint", "action.yml"), "utf8");
  const shellcheck = fs.readFileSync(path.join(actionsRoot, "shellcheck", "action.yml"), "utf8");

  assert.equal(inputDefault(actionlint, "shellcheck-version"), inputDefault(shellcheck, "version"));
  assert.equal(inputDefault(actionlint, "shellcheck-sha256"), inputDefault(shellcheck, "sha256"));
});
