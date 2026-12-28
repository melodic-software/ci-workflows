"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { uncoveredReads } = require("./lane-token-scopes.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const WORKFLOWS_DIR = path.join(__dirname, "..", "workflows");
const MINTED_OR_JOB_TOKEN = `\${{ steps.mint.outputs.token || github.token }}`;
const JOB_TOKEN = `\${{ github.token }}`;

const ACCEPTED_READS = new Map([
  [
    "check-trusted-trigger needs pull-requests: read",
    "verify-trigger.yml sets REQUIRE_PR to false, so it never looks up a pull request",
  ],
  [
    "investigation:stage-files needs pull-requests: read",
    "only dependabot:check-open-prs of the same module lists pull requests",
  ],
  [
    "investigation:stage-files needs actions: read",
    "imports shared issue-artifact helper whose artifact download path is unused when staging files",
  ],
  [
    "dependabot:check-open-prs needs actions: read",
    "shares module with investigation operations that import artifact helpers",
  ],
  [
    "work-triage:stage-context needs pull-requests: read",
    "imports shared triage module whose sibling operations inspect pull requests",
  ],
  [
    "work-triage:stage-context needs actions: read",
    "imports shared issue-artifact helper whose artifact reads are gated behind explicit artifact inputs",
  ],
  [
    "work-triage:plan needs pull-requests: read",
    "imports shared triage module whose sibling operations inspect pull requests",
  ],
  [
    "work-triage:plan needs actions: read",
    "imports shared issue-artifact helper whose artifact reads are not called by plan",
  ],
  [
    "run-ad-hoc-agent-ops needs actions: read",
    "imports shared artifact helper whose artifact reads are gated on explicit artifact inputs",
  ],
  [
    "resolve-pr-review-trigger needs checks: read",
    "passed-review.mjs imports shared _review-verdict helpers whose check-run lookups run only in pass-file verification",
  ],
  [
    "repin-actions-lock needs actions: read",
    "it reads runs of public repositories only, which needs no permission",
  ],
  [
    "unblock:publish-update needs checks: read",
    "a refused read only logs a warning, and the escalation goes ahead",
  ],
]);

const readerOf = (finding) => finding.slice(finding.indexOf(": ") + 2);

const findings = fs.readdirSync(WORKFLOWS_DIR).flatMap((file) => {
  const { jobs, permissions } = parseWorkflow(
    fs.readFileSync(path.join(WORKFLOWS_DIR, file), "utf8"),
  );
  return Object.entries(jobs ?? {}).flatMap(([id, job]) =>
    uncoveredReads(id, { permissions, ...job }).map((finding) => ({ file, finding })),
  );
});

test("every API read of a workflow step is covered by the permissions of the token it uses", () => {
  const uncovered = findings
    .filter(({ finding }) => !ACCEPTED_READS.has(readerOf(finding)))
    .map(({ file, finding }) => `${file}: ${finding}`);
  assert.deepEqual(
    uncovered,
    [],
    "Fix: pass github.token to a step that only reads, and declare the scope in the job's permissions.",
  );
});

test("every accepted read still exists", () => {
  const found = new Set(findings.map(({ finding }) => readerOf(finding)));
  assert.deepEqual(
    [...ACCEPTED_READS.keys()].filter((reader) => !found.has(reader)),
    [],
  );
});

const collectJob = (token, permissions) => ({
  permissions,
  steps: [
    {
      name: "Collect",
      uses: "$/.github/actions/collect-unblock-context",
      with: { "github-token": token },
    },
  ],
});
const READS = { actions: "read", checks: "read", "pull-requests": "read" };

for (const [label, job, expected] of [
  ["the job token with every scope", collectJob(JOB_TOKEN, READS), []],
  [
    "reads in an imported relative helper module",
    {
      permissions: { actions: "none", issues: "read", "pull-requests": "read" },
      steps: [
        {
          name: "Assess",
          uses: "$/.github/actions/run-automation-script",
          with: { "github-token": JOB_TOKEN, script: "red-main:assess" },
        },
      ],
    },
    ["collect / Assess: red-main:assess needs actions: read"],
  ],
  [
    "reads in a composite action's imported shared module",
    {
      permissions: { actions: "read", checks: "none", "pull-requests": "read", issues: "read" },
      steps: [
        {
          name: "Resolve",
          uses: "$/.github/actions/resolve-pr-review-trigger",
          with: { "github-token": JOB_TOKEN },
        },
      ],
    },
    ["collect / Resolve: resolve-pr-review-trigger needs checks: read"],
  ],
  [
    "reads in a nested composite action without checks permission",
    {
      permissions: { actions: "read", checks: "none", "pull-requests": "read", issues: "read" },
      steps: [
        {
          name: "Verdict",
          uses: "$/.github/actions/pr-require-checks/require-review-verdict",
          with: { "github-token": JOB_TOKEN },
        },
      ],
    },
    ["collect / Verdict: pr-require-checks/require-review-verdict needs checks: read"],
  ],
  [
    "the lanes App token, whatever the job may read",
    collectJob(MINTED_OR_JOB_TOKEN, READS),
    ["collect / Collect: collect-unblock-context needs checks: read"],
  ],
  [
    "the job token of a job without the scope",
    collectJob(JOB_TOKEN, { ...READS, checks: "none" }),
    ["collect / Collect: collect-unblock-context needs checks: read"],
  ],
  [
    "the action's default token of a job without permissions",
    collectJob(undefined, {}),
    [
      "collect / Collect: collect-unblock-context needs checks: read",
      "collect / Collect: collect-unblock-context needs pull-requests: read",
      "collect / Collect: collect-unblock-context needs actions: read",
      "collect / Collect: collect-unblock-context needs issues or pull-requests: read",
    ],
  ],
]) {
  test(`the scan judges ${label}`, () => {
    assert.deepEqual(uncoveredReads("collect", job), expected);
  });
}
