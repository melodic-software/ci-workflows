import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { ISSUE_RULES_FILE, PR_RULES_FILE } from "#automation-core/text-rules";
import { TEXT_RULES_STANDARDS_DIR } from "#automation-core/text-rules/fixture";

import workflowYaml from "./workflow-yaml.cjs";

const ROOT = path.resolve(import.meta.dirname, "..", "..");
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");
const listFiles = (...pathspecs) =>
  execFileSync("git", ["ls-files", "-z", "--", ...pathspecs], { cwd: ROOT, encoding: "utf8" })
    .split("\0")
    .filter((file) => file && fs.existsSync(path.join(ROOT, file)));

const COMMAND = (name) => (step) => step.with?.command === name;
const OPERATION = (name) => (step) => step.with?.operation === name;
const USES = (name) => (step) => step.uses === `$/.github/actions/${name}`;
const RUNS = (script) => (step) => String(step.run ?? step.with?.script ?? "").includes(script);
const CLEANUP = (step) => step.with?.command === `\${{ inputs.mode }}-code`;

const STEPS = {
  "ad-hoc pull request": [
    (step) => step.name === "Run ad-hoc agent operation",
    ["actions/run-ad-hoc-agent-ops/action.yml"],
  ],
  "simplify and tidy report": [CLEANUP, ["actions/analyze-cleanup-output/action.yml"]],
  "simplify and tidy jobs": [
    USES("analyze-cleanup-output"),
    [
      "workflows/simplify-code.yml",
      "workflows/simplify-code.yml",
      "workflows/tidy-code.yml",
      "workflows/tidy-code.yml",
    ],
  ],
  "simplify pull request": [OPERATION("simplify:publish-result"), ["workflows/simplify-code.yml"]],
  "tidy pull request": [OPERATION("tidy:publish-result"), ["workflows/tidy-code.yml"]],
  "default pull request template": [
    COMMAND("resolve-pr-template"),
    ["actions/resolve-pr-template/action.yml", "actions/resolve-pr-template/action.yml"],
  ],
  "pull request template of an implementation": [
    USES("resolve-pr-template"),
    ["workflows/implement-work-item.yml"],
  ],
  "context of an implementation": [
    OPERATION("work:stage-context"),
    ["workflows/implement-work-item.yml"],
  ],
  "pull request of an implementation": [
    COMMAND("normalize-pr-body"),
    ["actions/publish-work-item/action.yml"],
  ],
  "recovery pull request": [OPERATION("red-main:assess"), ["workflows/recover-red-main.yml"]],
  "upstream prompts pull request": [
    RUNS("run-upstream-prompt-sync-step.mjs"),
    ["workflows/maintenance-sync-upstream-prompts.yml"],
  ],
  "standards sync pull request": [RUNS("build-body.sh"), ["actions/build-sync-pr-body/action.yml"]],
  "standards sync job": [USES("build-sync-pr-body"), ["workflows/sync-standards.yml"]],
  "issue admission": [
    COMMAND("evaluate-work-triage-admission"),
    ["workflows/triage-work-item.yml"],
  ],
  "criteria of a pull request": [
    COMMAND("partition-pr-diff"),
    ["actions/collect-pr-review-context/action.yml"],
  ],
  "context of a pull request": [
    USES("collect-pr-review-context"),
    ["workflows/_resolve-pr-context.yml"],
  ],
  "architecture issue": [
    COMMAND("filter-architecture-disclosures"),
    ["workflows/scan-architecture.yml"],
  ],
  "dead link issue": [RUNS("update-rollup.sh"), ["actions/file-dead-links/action.yml"]],
  "recurring issue": [RUNS("file-due.mjs"), ["actions/file-recurring-issues/action.yml"]],
  "security issue": [
    (step) => step.name === "Reconcile security issues",
    ["actions/triage-security-alerts/action.yml"],
  ],
  "issue of a job": [
    (step) => step.name === "Open, update or close the issue" && Boolean(step.with?.script),
    ["actions/report-dead-suppressions/action.yml", "actions/report-failure-issue/action.yml"],
  ],
  "harness problem issue": [
    (step) => step.name === "Open an issue at the threshold",
    ["actions/report-harness-problem/action.yml"],
  ],
  "outside line issue": [
    (step) => step.name === "Report groups outside their allowed line",
    ["actions/report-outside-line/action.yml"],
  ],
  "stable tag issue": [
    (step) => step.name === "Run the command",
    ["actions/promote-stable-tag/action.yml"],
  ],
  "live review evals": [
    RUNS("evals/pr-review/live/run.mjs"),
    ["workflows/maintenance-run-review-evals.yml"],
  ],
};

const READERS = new Set([
  "default pull request template",
  "pull request template of an implementation",
  "context of an implementation",
  "issue admission",
  "criteria of a pull request",
  "context of a pull request",
  "live review evals",
]);

const STEP_LISTS = listFiles(".github/workflows/*.yml", ".github/actions/*.yml").flatMap((file) => {
  const { jobs, runs } = workflowYaml.parseWorkflow(read(file));
  const lists = jobs ? Object.values(jobs).map((job) => job.steps ?? []) : [runs?.steps ?? []];
  return lists.map((steps) => ({ file: file.replace(".github/", ""), steps }));
});

function assertGetsRules({ file, steps, step, isWriter }) {
  const value = String(step.env?.STANDARDS_DIR ?? step.with?.["standards-path"] ?? "");
  const at = `${file}: ${step.name}`;
  const [, id] = /^\$\{\{ steps\.([\w-]+)\.outputs\.path \}\}$/u.exec(value) ?? [];
  if (id) {
    const download = steps.slice(0, steps.indexOf(step)).find((earlier) => earlier.id === id);
    assert.equal(download?.uses, "$/.github/actions/download-standards", at);
    if (isWriter) {
      assert.equal(
        download["continue-on-error"],
        true,
        `${at}: a failed download of the names must not lose what this step writes`,
      );
    }
    return;
  }
  assert.match(
    value,
    /^(?:\$\{\{ inputs\.standards-path \}\}|\$\{\{ github\.workspace \}\}\/\.standards-src)$/u,
    at,
  );
}

for (const [name, [matches, files]] of Object.entries(STEPS)) {
  test(`the step for the ${name} gets the rules in its own job`, () => {
    const found = STEP_LISTS.flatMap(({ file, steps }) =>
      steps.filter(matches).map((step) => ({ file, steps, step })),
    );
    assert.deepEqual(
      found.map(({ file }) => file),
      files,
    );
    for (const place of found) assertGetsRules({ ...place, isWriter: !READERS.has(name) });
  });
}

test("only a program that reads a text stops without the rules", () => {
  assert.deepEqual(
    sourceFiles().filter((file) => read(file).includes("readTextRules(")),
    [
      ".github/actions/run-automation-core/commands/pr-diff.ts",
      ".github/actions/run-automation-core/commands/triage.ts",
      ".github/actions/run-automation-core/commands/work-simplify.ts",
      ".github/scripts/automation-work-ops.mjs",
      "evals/pr-review/live/spec.mjs",
      "evals/pr-review/live/stage.mjs",
      "packages/automation-core/src/shared/text-rules/read-text-rules.ts",
    ],
  );
});

const fixture = (file) => JSON.parse(fs.readFileSync(path.join(TEXT_RULES_STANDARDS_DIR, file)));
const escapeName = (name) => name.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);

function ruleNames() {
  const { body, states, refusedWords } = fixture(PR_RULES_FILE);
  const sections = Object.values(fixture(ISSUE_RULES_FILE).sections);
  return [
    ...new Set([
      ...Object.values(body.sectionIds),
      ...Object.values(body.sectionLines).flatMap((lines) => lines.map(({ label }) => label)),
      ...sections.flatMap(({ heading, lines = [] }) => [heading, ...lines.map((l) => l.label)]),
      ...states.map(({ text }) => text),
      ...refusedWords,
    ]),
  ].filter(Boolean);
}

const sourceFiles = () =>
  listFiles(".github", "packages", "templates", "evals").filter(
    (file) =>
      /\.(?:[cm]?[jt]s|py|sh|bash|ps1|ya?ml|md)$/u.test(file) &&
      !/(?:\.test\.|(?:^|\/)test_|fixture|test-helpers|(?:^|\/)test\/|README|METHODOLOGY)/u.test(
        file,
      ),
  );

function filesWith(names) {
  const any = names.map(escapeName).join("|");
  const literal = new RegExp(
    `(?<!#)#{2,4} (?:${any})(?![\\w ])|\\*\\*(?:${any}):?\\*\\*|(["'\`])(?:${any})\\1`,
    "u",
  );
  return sourceFiles().flatMap((file) =>
    read(file)
      .split("\n")
      .filter((line) => literal.test(line))
      .map((line) => `${file}: ${line.trim()}`),
  );
}

const OTHER_MEANINGS = {
  ".github/actions/bump-versions/sources/winget_pkgs.py": "a field of a winget manifest",
  ".github/actions/publish-work-result/work-status.mjs": "a heading of the result comment",
  "packages/automation-core/src/capabilities/merge-risk-classifier/merge-risk-classifier.md":
    "a category of the merge risk",
};

test("no file outside tests spells out a heading, a label or a state of the rules", () => {
  const found = filesWith(ruleNames());
  const isOther = (line) => Object.keys(OTHER_MEANINGS).some((file) => line.startsWith(`${file}:`));
  assert.deepEqual(
    found.filter((line) => !isOther(line)),
    [],
  );
  for (const file of Object.keys(OTHER_MEANINGS)) {
    assert.ok(
      found.some((line) => line.startsWith(`${file}:`)),
      `${file} has none of the words any more: remove it from OTHER_MEANINGS`,
    );
  }
});

test("one list has the old headings of existing issues", () => {
  const place = "packages/automation-core/src/shared/presentation/issue-sections.ts";
  assert.deepEqual(filesWith(["Steps to reproduce", "Done when"]), [
    `${place}: acceptanceCriteria: "Done when",`,
    `${place}: steps: "Steps to reproduce",`,
  ]);
});
