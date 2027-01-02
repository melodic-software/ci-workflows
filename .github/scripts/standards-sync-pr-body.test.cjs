"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

require("./use-text-rules-fixture.cjs");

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
  manifestScript = "printf '%s\\n' '- `a` -> `b`'",
} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sync-pr-body-"));
  const standardsDir = path.join(dir, ".standards-src", "distribution");
  fs.mkdirSync(standardsDir, { recursive: true });
  fs.writeFileSync(
    path.join(standardsDir, "sync-manifest.sh"),
    `#!/usr/bin/env bash\n${manifestScript}\n`,
  );
  const prBody = path.join(dir, "body.md");
  try {
    execFileSync("bash", [buildBodyScript], {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        MANIFEST: "distribution/sync-manifest.yml",
        PR_BODY: prBody,
        REFS: refs,
        STANDARDS_REF: "main",
        STANDARDS_SHA: "a".repeat(40),
        TARGET: "melodic-software/example",
        TARGET_COUNT: String(targetCount),
      },
    });
    return fs.readFileSync(prBody, "utf8");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("the sync body names each issue that stays open in a sentence of its summary", () => {
  assert.doesNotMatch(runBuildBody(), /stays open/u);
  for (const [input, expected] of [
    ["#18899", ["#18899"]],
    ["18899", ["#18899"]],
    [
      " #18899, melodic-software/standards#42 \n 77 ",
      ["#18899", "melodic-software/standards#42", "#77"],
    ],
  ]) {
    const [summary] = runBuildBody({ refs: input }).split("## Verification");
    const named = [...summary.matchAll(/carries a change of (\S+), which stays open\./gu)];
    assert.deepEqual(
      named.map(([, issue]) => issue),
      expected,
    );
  }
});

test("a list of changes that cannot be made stops the sync instead of leaving an empty list", () => {
  assert.throws(
    () => runBuildBody({ manifestScript: "echo 'no manifest' >&2; exit 3" }),
    (error) => error.status === 3 && /no manifest/u.test(error.stderr),
  );
});

test("the renderer of a text waits for input that arrives late", () => {
  const script = path.join(__dirname, "render-pr-text.mjs");
  const pipeline = 'set -o pipefail; (sleep 1.5; printf "%s" "$2") | "$0" "$1"';
  const input = JSON.stringify({ summary: "Late text." });
  const text = execFileSync("bash", ["-c", pipeline, process.execPath, script, input], {
    encoding: "utf8",
  });
  assert.match(text, /^## Summary\n\nLate text\./u);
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
  const body = runBuildBody({ refs: "melodic-software/example#18899", targetCount: 3 });
  assert.ok(body.includes("a change of melodic-software/example#18899, which stays open."));
});

test("invalid refs input fails closed instead of naming a malformed issue", () => {
  for (const bad of ["Refs #18899", "#abc", "foo#123", "#18899 extra"]) {
    assert.throws(
      () => runBuildBody({ refs: bad }),
      (error) => error.status === 1 && /Invalid refs entry/u.test(error.stderr),
      `expected failure for ${bad}`,
    );
  }
});
