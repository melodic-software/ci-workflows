"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const repoRoot = path.join(__dirname, "..", "..");

function readYaml(relativePath) {
  return parseWorkflow(
    fs.readFileSync(path.join(repoRoot, relativePath), "utf8"),
  );
}

const pinned = String(
  readYaml(".github/actions/shfmt/action.yml").inputs.version.default,
);
const bash = readYaml("docs/conventions/ecosystems/bash.yaml");

test("the bash convention's shfmt tool-pin equals the shfmt action's pinned version", () => {
  assert.equal(String(bash["tool-pin"].shfmt), pinned);
});

test("the bash convention's install hint installs exactly the pinned shfmt on every platform it names", () => {
  const hint = bash["install-hint"];
  assert.ok(
    hint.includes(`shfmt ${pinned} (`),
    `the hint names shfmt ${pinned}: ${hint}`,
  );
  assert.ok(
    hint.includes(`winget install mvdan.shfmt --version ${pinned}`),
    `winget installs shfmt ${pinned}: ${hint}`,
  );
  assert.ok(
    hint.includes(`go install mvdan.cc/sh/v3/cmd/shfmt@v${pinned}`),
    `go install fetches shfmt v${pinned}: ${hint}`,
  );
  assert.doesNotMatch(
    hint,
    /\bbrew install\b[^|;.]*\bshfmt\b/u,
    "brew has no versioned shfmt formula, so the hint never installs shfmt through brew",
  );
  assert.doesNotMatch(
    hint,
    /\bwinget install\b[^|;.]*\bmvdan\.shfmt\b(?! --version)/u,
    "every winget install of shfmt names a version",
  );
});
