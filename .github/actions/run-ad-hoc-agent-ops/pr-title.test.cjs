"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { readAssignments } = require("../../scripts/actions-expression.cjs");
const { makeTemporaryDirectory } = require("../../scripts/temporary-directories.cjs");
const { writableCheckout } = require("./admission-fixtures.cjs");

require("../../scripts/use-text-rules-fixture.cjs");

const TITLE = "fix(parser)!: reject duplicate keys";
const OVERSIZED = TITLE.repeat(10);
const FALLBACK = "chore(ad-hoc): custom (1234)";
const CONFIG = { checks: { prContract: { types: ["fix"], requireScope: true } } };
const OUTPUT = {
  capability: "custom",
  mode: "draft-pr",
  status: "changes-proposed",
  summary: "Reject duplicate keys.",
  changes: [],
  findings: [],
  files_changed: ["parser.ts"],
  checks: [{ command: "npm test", result: "passed", detail: "" }],
  remaining_work: [],
  harness_problems: [],
};

async function publish(pr_title, config = CONFIG, overrides = {}) {
  const { runPublish } = await import("./publish.mjs");
  const root = makeTemporaryDirectory("ad-hoc-title-");
  const standards = path.join(root, "ci-workflows-standards");
  const sha = "a".repeat(40);
  const convention = path.join(standards, sha, "components/commit-convention");
  fs.mkdirSync(convention, { recursive: true });
  fs.writeFileSync(path.join(standards, "ref-main"), sha);
  fs.writeFileSync(path.join(convention, "commit-convention.yml"), "subject_pattern: '^docs: .+'");
  const env = {
    STANDARDS_DIR: process.env.STANDARDS_DIR,
    RUNNER_TEMP: root,
    GITHUB_WORKSPACE: overrides.GITHUB_WORKSPACE ?? writableCheckout(config),
    GITHUB_RUN_ID: "1234",
    GITHUB_OUTPUT: path.join(root, "outputs"),
    CAPABILITY: OUTPUT.capability,
    MODE: OUTPUT.mode,
    AGENT_OUTCOME: "success",
    STRUCTURED_OUTPUT_PATH: path.join(root, "output.json"),
    PATCH_PATH: path.join(root, "changes.patch"),
    REPORT_DIR: path.join(root, "report"),
    ...overrides,
  };
  fs.writeFileSync(env.PATCH_PATH, "diff --git a/parser.ts b/parser.ts\n");
  fs.writeFileSync(env.STRUCTURED_OUTPUT_PATH, JSON.stringify({ ...OUTPUT, pr_title }));
  await runPublish({ env });
  const gate = readAssignments(fs.readFileSync(env.GITHUB_OUTPUT, "utf8"));
  let request;
  await runPublish({
    env: {
      ...env,
      AD_HOC_OPERATION: "publish",
      PUSHED: "true",
      VALIDATED_PR_TITLE: gate["pr-title"],
    },
    openDraftPr: async (options) => {
      request = options;
      return { number: "1", url: "" };
    },
  });
  return { gate, request };
}

test("an inherited title cannot bypass the check before the push", async () => {
  const invalid = "wip(parser): ignore the allowed types";
  const { gate } = await publish(invalid, CONFIG, { VALIDATED_PR_TITLE: invalid });
  assert.equal(gate["pr-title"], "");
});

test("a target branch without automation.json can still supply a source-control convention", async () => {
  const workspace = makeTemporaryDirectory("ad-hoc-convention-");
  const docs = path.join(workspace, "docs/conventions");
  fs.mkdirSync(docs, { recursive: true });
  fs.writeFileSync(
    path.join(docs, "source-control.yaml"),
    "pr_title_pattern: '^fix\\(parser\\)!: '",
  );
  assert.equal((await publish(TITLE, {}, { GITHUB_WORKSPACE: workspace })).request.title, TITLE);
});

test("a conventional title reaches the draft and the run ID stays in its body", async () => {
  const { gate, request } = await publish(TITLE);
  assert.equal(request.title, TITLE);
  assert.equal(gate["pr-title"], TITLE);
  assert.match(request.body, /1234/u);
});

test("a title may name a source file up to the 120-character limit", async () => {
  const title = "fix(parser): handle empty input in report.ts for ".padEnd(120, "x");
  assert.equal((await publish(title)).request.title, title);
  assert.equal((await publish(`${title}x`)).request.title, FALLBACK);
});

test("link schemes and GitHub references trigger the fallback", async () => {
  for (const link of ["javascript:alert(1)", "file:/tmp/a", "github.com/org/project", "abcdef1"]) {
    assert.equal((await publish(`${TITLE} ${link}`)).request.title, FALLBACK);
  }
});

test("the base repository's title rule controls type, scope and custom patterns", async () => {
  const title = "security: protect private paths";
  const config = { conventions: { sourceControl: { prTitlePattern: "^security: protect " } } };
  assert.equal((await publish(title, config)).request.title, title);
  for (const candidate of [title, "fix: missing scope", "fix(): empty scope", "wip(ui): wait"]) {
    assert.equal((await publish(candidate)).request.title, FALLBACK);
  }
  assert.equal((await publish(TITLE, config)).request.title, FALLBACK);
});

test("without repository overrides the check uses the cached organization convention", async () => {
  const title = "docs: clarify examples";
  assert.equal((await publish(title, {})).request.title, title);
  assert.equal((await publish(TITLE, {})).request.title, FALLBACK);
});

test("absent or unsafe titles fall back without writing untrusted step outputs", async () => {
  for (const candidate of [
    undefined,
    null,
    [TITLE],
    "fix(parser):   ",
    OVERSIZED,
    ...[
      "\nshould-publish=false",
      "\r",
      "\t",
      "\u0000",
      "\u0085",
      "\u2028",
      "\u202e",
      "@org/team",
      "#42",
      "GH-42",
      "https://example.org",
      "www.example.org",
      "[link](file)",
      "<!--hidden-->",
      "[skip ci]",
    ].map((suffix) => `${TITLE} ${suffix}`),
  ]) {
    const { gate, request } = await publish(candidate);
    assert.equal(gate["pr-title"], "");
    assert.equal(gate["should-publish"], "true");
    assert.equal(request.title, FALLBACK);
    assert.match(request.body, /1234/u);
  }
});
