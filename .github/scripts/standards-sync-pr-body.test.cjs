"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const workflowPath = path.join(
  __dirname,
  "..",
  "workflows",
  "sync-standards.yml",
);
const workflowText = fs.readFileSync(workflowPath, "utf8");
const workflowLines = workflowText.split(/\r?\n/u);

function stepIndex(name) {
  return workflowLines.findIndex((line) => line.includes(`- name: ${name}`));
}

const buildBodyScript = path.join(
  __dirname,
  "..",
  "actions",
  "build-sync-pr-body",
  "build-body.sh",
);

function runBuildBody({
  refs = "",
  targetCount = "1",
  lockAdvanced = "",
  officialAdvanced = "",
} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sync-pr-body-"));
  const standardsDir = path.join(dir, ".standards-src", "distribution");
  fs.mkdirSync(standardsDir, { recursive: true });
  fs.writeFileSync(
    path.join(standardsDir, "sync-manifest.sh"),
    "#!/usr/bin/env bash\nprintf '%s\\n' '- `a` -> `b`'\n",
  );
  const prBody = path.join(dir, "body.md");
  try {
    execFileSync("bash", [buildBodyScript], {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        LOCK_ADVANCED: lockAdvanced,
        OFFICIAL_ADVANCED: officialAdvanced,
        MANIFEST: "distribution/sync-manifest.yml",
        PR_BODY: prBody,
        REFS: refs,
        STANDARDS_REF: "main",
        STANDARDS_SHA: "a".repeat(40),
        TARGET: "melodic-software/claude-code-plugins",
        TARGET_COUNT: String(targetCount),
      },
    });
    return fs.readFileSync(prBody, "utf8");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("workflow_call declares an optional refs string input wired to the PR body step", () => {
  assert.match(
    workflowText,
    /^ {6}refs:\n(?: {8}.*\n)+? {8}type: string\n {8}default: ''$/mu,
  );
  assert.match(
    workflowText,
    /^ {6}target-count: \$\{\{ steps\.build\.outputs\.target-count \}\}$/mu,
  );
  const start = stepIndex("Build reviewed sync PR body");
  const stepBlock = workflowLines.slice(start, start + 14).join("\n");
  assert.match(stepBlock, /uses: \$\/\.github\/actions\/build-sync-pr-body/u);
  assert.match(stepBlock, /refs: \$\{\{ inputs\.refs \}\}/u);
  assert.match(
    stepBlock,
    /target-count: \$\{\{ needs\.build-sync-matrix\.outputs\.target-count \}\}/u,
  );
});

test("default sync PR body opens with a contract No related issue line before Summary", () => {
  const body = runBuildBody();
  const lines = body.split("\n");
  assert.equal(
    lines[0],
    "No related issue: recurring automated distribution, not tied to a tracked change.",
  );
  assert.equal(lines[1], "");
  assert.equal(lines[2], "## Summary");
  assert.doesNotMatch(body, /No linked issue —/u);
  for (const heading of [
    "## Summary",
    "## Fix",
    "## Verification",
    "## Related",
  ]) {
    assert.ok(body.includes(heading), `missing ${heading}`);
  }
});

test("refs input emits Refs: linkage lines on the top lines instead of No related issue", () => {
  for (const [input, expected] of [
    ["#18899", ["Refs: #18899"]],
    ["18899", ["Refs: #18899"]],
    [
      "melodic-software/claude-code-plugins#18899",
      ["Refs: melodic-software/claude-code-plugins#18899"],
    ],
    [
      " #18899, melodic-software/standards#42 \n 77 ",
      ["Refs: #18899", "Refs: melodic-software/standards#42", "Refs: #77"],
    ],
  ]) {
    const body = runBuildBody({ refs: input });
    const lines = body.split("\n");
    assert.deepEqual(lines.slice(0, expected.length), expected);
    assert.equal(lines[expected.length], "");
    assert.equal(lines[expected.length + 1], "## Summary");
    assert.doesNotMatch(body, /No related issue:/u);
  }
});

test("multi-target sync rejects bare refs and accepts qualified owner/repo#N refs", () => {
  for (const bare of ["#18899", "18899"]) {
    assert.throws(
      () => runBuildBody({ refs: bare, targetCount: 2 }),
      (error) =>
        error.status === 1 &&
        /Bare issue ref .* ambiguous across 2 sync targets/u.test(error.stderr),
      `expected ambiguity failure for ${bare}`,
    );
  }
  const body = runBuildBody({
    refs: "melodic-software/claude-code-plugins#18899",
    targetCount: 3,
  });
  assert.equal(
    body.split("\n")[0],
    "Refs: melodic-software/claude-code-plugins#18899",
  );
});

test("invalid refs input fails closed instead of writing a malformed linkage line", () => {
  for (const bad of ["Refs #18899", "#abc", "foo#123", "#18899 extra"]) {
    assert.throws(
      () => runBuildBody({ refs: bad }),
      (error) => error.status === 1 && /Invalid refs entry/u.test(error.stderr),
      `expected failure for ${bad}`,
    );
  }
});

test("the body names an advanced ci-workflows lock only when the sync advanced it", () => {
  const own = /Also advances the locked `melodic-software\/ci-workflows`/u;
  const official = /Also advances official actions/u;
  for (const [lockAdvanced, officialAdvanced, named] of [
    ["true", "", [own]],
    ["", "true", [official]],
    ["true", "true", [own, official]],
    ["false", "false", []],
    ["", "", []],
  ]) {
    const body = runBuildBody({ lockAdvanced, officialAdvanced });
    for (const note of [own, official]) {
      if (named.includes(note)) assert.match(body, note);
      else assert.doesNotMatch(body, note);
    }
  }
  const start = stepIndex("Build reviewed sync PR body");
  const step = workflowLines.slice(start, start + 14).join("\n");
  assert.match(
    step,
    /lock-advanced: \$\{\{ steps\.advance-lock\.outputs\.ci-workflows-advanced \}\}/u,
  );
  assert.match(
    step,
    /official-advanced: \$\{\{ steps\.advance-lock\.outputs\.official-advanced \}\}/u,
  );
});
