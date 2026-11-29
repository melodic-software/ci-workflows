"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { test } = require("node:test");

const { parseWorkflow } = require("./workflow-yaml.cjs");

const workflowPath = path.join(
  __dirname,
  "..",
  "workflows",
  "pr-run-checks.yml",
);
const workflow = parseWorkflow(fs.readFileSync(workflowPath, "utf8"));
const steps = workflow.jobs.check.steps;
const joinStep = steps.find((step) => step?.id === "outcome");
assert.ok(
  joinStep !== undefined,
  "pr-run-checks.yml has no `outcome` join step",
);

const joined = steps.filter(
  (step) => String(step?.["continue-on-error"] ?? "") === "true",
);
const composites = joined.filter((step) => step.uses !== undefined);

const environment = Object.fromEntries([
  // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression
  ["DETECT", "${{ steps.detect.outcome }}"],
  ...joined.map((step) => [
    step.id.toUpperCase(),
    `\${{ steps.${step.id}.outcome }}`,
  ]),
]);

function runJoin(outcomes) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "checks-outcome-"));
  try {
    const githubOutput = path.join(directory, "github-output");
    fs.writeFileSync(githubOutput, "");
    const result = spawnSync("bash", ["-c", joinStep.run], {
      encoding: "utf8",
      env: {
        ...process.env,
        ...Object.fromEntries(
          Object.keys(environment).map((name) => [
            name,
            outcomes[name] ?? "success",
          ]),
        ),
        GITHUB_OUTPUT: githubOutput,
      },
    });
    return {
      status: result.status,
      stdout: `${result.stdout}${result.stderr}`,
      output: fs.readFileSync(githubOutput, "utf8"),
    };
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

test("the join reads every continue-on-error step", () => {
  assert.equal(
    composites.length,
    13,
    `expected the thirteen hygiene composites, found ${composites.length}`,
  );
  for (const step of joined) {
    const name = step.id.replaceAll("_", "-");
    assert.equal(
      joinStep.env[step.id.toUpperCase()],
      `\${{ steps.${step.id}.outcome }}`,
      `step ${step.id} is continue-on-error but its outcome never reaches the join`,
    );
    assert.match(
      joinStep.run,
      new RegExp(`^ *report ${name} "\\$${step.id.toUpperCase()}"$`, "mu"),
      `step ${step.id} is never reported by the join`,
    );
  }
  const renamed = {
    "change-detection": "detect-changes",
    editorconfig: "editorconfig-checker",
    markdown: "markdownlint",
    "exec-bit": "check-exec-bit",
    "eol-renormalize": "check-line-endings",
    "machine-specific-paths": "check-machine-paths",
    "comment-hygiene": "check-comment-markers",
    "comment-lint": "check-comment-lint",
  };
  for (const step of composites) {
    const name = step.id.replaceAll("_", "-");
    const uses = String(step.uses ?? "");
    assert.equal(
      uses,
      `$/.github/actions/${renamed[name] ?? name}`,
      `step ${step.id} does not reference its composite through the called workflow's own commit`,
    );
  }
  assert.deepEqual(
    Object.keys(joinStep.env).sort(),
    Object.keys(environment).sort(),
  );
});

test("comment-lint: false skips the comment lint, which runs before any composite that runs the change's code", () => {
  const index = steps.findIndex((step) => step?.id === "comment_lint");
  assert.ok(index !== -1, "pr-run-checks.yml has no `comment_lint` step");
  assert.match(
    String(steps[index].if ?? ""),
    /^\$\{\{ inputs\.comment-lint && /u,
    "the comment_lint step does not skip on `comment-lint: false`",
  );
  assert.equal(
    steps[index - 1]?.id,
    "detect",
    "the comment_lint step must follow change detection directly: a later composite can run the change's code while the fetch step holds the token",
  );
});

test("every downloading composite carries the step timeout", () => {
  const shellOnly = new Set([
    "exec_bit",
    "machine_specific_paths",
    "eol_renormalize",
    "comment_hygiene",
  ]);
  for (const step of composites) {
    if (shellOnly.has(step.id)) continue;
    assert.equal(
      step["timeout-minutes"],
      8,
      `step ${step.id} downloads but has no timeout-minutes: 8`,
    );
  }
});

test("every composite green passes and records outcome=success", () => {
  const result = runJoin({});
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.output, /^outcome=success$/mu);
  assert.match(result.stdout, /^checks passed\.$/mu);
});

test("every composite skipped passes: nothing ran, nothing failed", () => {
  const skipped = Object.fromEntries(
    Object.keys(environment).map((name) => [name, "skipped"]),
  );
  const result = runJoin(skipped);
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.output, /^outcome=success$/mu);
});

test("one failure fails the job and names the composite", () => {
  const result = runJoin({ MARKDOWN: "failure" });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.output, /^outcome=failure$/mu);
  assert.match(
    result.stdout,
    /^::error::markdown failed \(outcome=failure\)\.$/mu,
  );
  assert.match(result.stdout, /^::error::checks failed: markdown\.$/mu);
});

test("two failures name the first in declaration order and count the rest", () => {
  const result = runJoin({ GITLEAKS: "failure", LYCHEE_OFFLINE: "failure" });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.output, /^outcome=failure$/mu);
  assert.match(
    result.stdout,
    /^::error::checks failed: gitleaks \(and 1 more\)\.$/mu,
  );
  assert.match(
    result.stdout,
    /^::error::lychee-offline failed \(outcome=failure\)\.$/mu,
  );
});

test("an enabled toggle with no configuration fails, it does not skip quietly", () => {
  const guard = steps.find((step) => step?.id === "configuration");
  assert.ok(
    guard !== undefined,
    "pr-run-checks.yml has no input-combination guard",
  );
  assert.equal(
    guard.if,
    `\${{ inputs.check-jsonschema && inputs.check-jsonschema-files == '' }}`,
  );
  const result = runJoin({ CONFIGURATION: "failure" });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.output, /^outcome=failure$/mu);
  assert.match(result.stdout, /^::error::checks failed: configuration\.$/mu);
});

test("a failed change-detection step fails the job", () => {
  // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression
  assert.equal(joinStep.env.DETECT, "${{ steps.detect.outcome }}");
  const result = runJoin({ DETECT: "failure" });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.output, /^outcome=failure$/mu);
  assert.match(result.stdout, /^::error::checks failed: change-detection\.$/mu);
});

test("a composite that never ran is reported, not treated as a failure", () => {
  const result = runJoin({ CHECK_JSONSCHEMA: "" });
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.stdout, /^check-jsonschema: not-run$/mu);
});
