"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { makeTemporaryDirectory } = require("../../scripts/temporary-directories.cjs");
const { escapeData, escapeProperty } = require("../../scripts/workflow-commands.cjs");

const UNSAFE_TEXT = "a%b\r\nc:d,e%0A & é\n";
const ESCAPED_DATA = "a%25b%0D%0Ac:d,e%250A & é%0A";
const ESCAPED_PROPERTY = "a%25b%0D%0Ac%3Ad%2Ce%250A & é%0A";

const fromShell = (file, name, texts = [UNSAFE_TEXT]) =>
  execFileSync(
    "bash",
    [
      "-euo",
      "pipefail",
      "-c",
      'source "$1"; shift; "$@"',
      "_",
      path.join(__dirname, file),
      name,
      ...texts,
    ],
    { encoding: "utf8" },
  );

function fromJq(name) {
  const program = path.join(makeTemporaryDirectory("workflow-command-"), "program.jq");
  const definitions = fs.readFileSync(path.join(__dirname, "workflow-command.jq"), "utf8");
  fs.writeFileSync(program, `${definitions}\n$text | ${name}\n`);
  return execFileSync("jq", ["-n", "-j", "-f", program, "--arg", "text", UNSAFE_TEXT], {
    encoding: "utf8",
  });
}

test("shell, jq and JavaScript escape a workflow command's message alike", () => {
  assert.equal(escapeData(UNSAFE_TEXT), ESCAPED_DATA);
  assert.equal(fromShell("workflow-command.sh", "escape_data"), ESCAPED_DATA);
  assert.equal(fromJq("data"), ESCAPED_DATA);
});

test("shell, jq and JavaScript escape a workflow command's property alike", () => {
  assert.equal(escapeProperty(UNSAFE_TEXT), ESCAPED_PROPERTY);
  assert.equal(fromShell("workflow-command.sh", "escape_property"), ESCAPED_PROPERTY);
  assert.equal(fromJq("property"), ESCAPED_PROPERTY);
});

test("no listed file name starts a workflow command", () => {
  const names = [
    "a b.sh",
    "a\n::error::b.sh",
    "::error::c.sh",
    "d ##[error]e.sh",
    "100%.sh",
    "f\r.sh",
  ];
  assert.equal(
    fromShell("workflow-command.sh", "print_names", names),
    [
      "- a b.sh",
      "- a$'\\n'::error::b.sh",
      "- ::error::c.sh",
      "- d ##\\[error]e.sh",
      "- 100%.sh",
      "- f$'\\r'.sh",
      "",
    ].join("\n"),
  );
});
