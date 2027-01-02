"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { compareCodeUnits } = require("#automation-core/types");

const { flattenSteps } = require("./workflow-steps.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");
const ACTIONS_DIR = path.join(REPO_ROOT, ".github", "actions");

function listActionFiles(directory = ACTIONS_DIR) {
  const files = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === "node_modules") continue;
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...listActionFiles(full));
    } else if (entry.isFile() && entry.name === "action.yml") {
      files.push(path.relative(REPO_ROOT, full));
    }
  }
  return files.sort(compareCodeUnits);
}

const PINNED_LINE =
  /^\s*(?:- )?uses: [\w.-]+\/[\w./-]+@[0-9a-f]{40} # (?:[\w-]+\/)?v\d+\.\d+\.\d+$/u;

function listReferences() {
  const workflowFiles = fs.globSync(".github/workflows/*.{yml,yaml}", { cwd: REPO_ROOT });
  return [...workflowFiles, ...listActionFiles()].flatMap((file) => {
    const text = fs.readFileSync(path.join(REPO_ROOT, file), "utf8");
    const document = parseWorkflow(text);
    const jobs = Object.values(document?.jobs ?? {});
    return [
      ...jobs,
      ...jobs.flatMap((job) => flattenSteps(job?.steps)),
      ...flattenSteps(document?.runs?.steps),
    ]
      .filter((holder) => typeof holder?.uses === "string")
      .map(({ uses }) => ({
        file,
        uses,
        lines: text.split("\n").filter((line) => line.includes(uses)),
      }));
  });
}

const references = listReferences();
const describeReference = ({ file, uses }) => `${file}: ${uses}`;

test("every third-party action reference has a full commit SHA and its version as a comment", () => {
  const thirdParty = references.filter(
    ({ uses }) => !/^(?:\$\/|\.\/|melodic-software\/)/u.test(uses),
  );
  assert.ok(thirdParty.length > 0);
  const offenders = thirdParty.filter(
    ({ lines }) => lines.length === 0 || !lines.every((line) => PINNED_LINE.test(line)),
  );
  assert.deepEqual(
    offenders.map(describeReference),
    [],
    "Fix: write uses: <owner>/<action>@<40-character SHA> # v<major>.<minor>.<patch> on one line. Not a fix: a tag, a short SHA or a major version as the comment.",
  );
});

test("actions/cache stays on v6", () => {
  const cache = references.filter(({ uses }) => /^actions\/cache[/@]/u.test(uses));
  assert.ok(cache.length > 0);
  for (const reference of cache) {
    for (const line of reference.lines) {
      assert.match(line, / # v6\./u, describeReference(reference));
    }
  }
});

test("every self-repo workflow and composite action reference uses $/ instead of ./", () => {
  const offenders = references
    .filter(({ uses }) => uses.trim().startsWith("./"))
    .map(describeReference);
  assert.deepEqual(
    offenders,
    [],
    `self-repo refs must use '$/...' instead of './...':\n${offenders.join("\n")}`,
  );
});
