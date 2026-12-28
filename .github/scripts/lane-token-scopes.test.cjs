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
    "ad-hoc-agent.yml: resolve-ad-hoc / Prepare bounded ad-hoc context: run-ad-hoc-agent-ops needs actions: read",
    "imports shared artifact helper whose artifact reads are gated on explicit artifact inputs",
  ],
  [
    "explore.yml: publish-investigation / Publish investigation: investigation:stage-files needs pull-requests: read",
    "only dependabot:check-open-prs of the same module lists pull requests",
  ],
  [
    "explore.yml: publish-investigation / Publish investigation: investigation:stage-files needs actions: read",
    "imports shared issue-artifact helper whose artifact download path is unused when staging files",
  ],
  [
    "pr-automerge-dependabot-queue.yml: check-preflight / Check for open Dependabot pull requests: dependabot:check-open-prs needs actions: read",
    "shares module with investigation operations that import artifact helpers",
  ],
  [
    "pr-review-resolve-trigger.yml: resolve-review-trigger / Evaluate review trigger and resolve head SHA: resolve-pr-review-trigger needs checks: read",
    "passed-review.mjs imports shared _review-verdict helpers whose check-run lookups run only in pass-file verification",
  ],
  [
    "pr-review-resolve-trigger.yml: resolve-workflow-run-review / Resolve the pull request whose checks passed: resolve-pr-review-trigger needs checks: read",
    "passed-review.mjs imports shared _review-verdict helpers whose check-run lookups run only in pass-file verification",
  ],
  [
    "pr-review-resolve-trigger.yml: resolve-dependabot-review / Resolve the update that Dependabot pushed: resolve-pr-review-trigger needs checks: read",
    "passed-review.mjs imports shared _review-verdict helpers whose check-run lookups run only in pass-file verification",
  ],
  [
    "pr-review-resolve-trigger.yml: resolve-dispatch-review / Evaluate review trigger and resolve head SHA: resolve-pr-review-trigger needs checks: read",
    "passed-review.mjs imports shared _review-verdict helpers whose check-run lookups run only in pass-file verification",
  ],
  [
    "research.yml: publish-investigation / Publish investigation: investigation:stage-files needs pull-requests: read",
    "only dependabot:check-open-prs of the same module lists pull requests",
  ],
  [
    "research.yml: publish-investigation / Publish investigation: investigation:stage-files needs actions: read",
    "imports shared issue-artifact helper whose artifact download path is unused when staging files",
  ],
  [
    "sync-standards.yml: sync / Advance the target's ci-workflows lock: repin-actions-lock needs actions: read",
    "it reads runs of public repositories only, which needs no permission",
  ],
  [
    "triage-work-item.yml: resolve-config / Fetch issue context and check deduplication: work-triage:stage-context needs pull-requests: read",
    "imports shared triage module whose sibling operations inspect pull requests",
  ],
  [
    "triage-work-item.yml: resolve-config / Fetch issue context and check deduplication: work-triage:stage-context needs actions: read",
    "imports shared issue-artifact helper whose artifact reads are gated behind explicit artifact inputs",
  ],
  [
    "triage-work-item.yml: resolve-config / Plan triage jobs: work-triage:plan needs pull-requests: read",
    "imports shared triage module whose sibling operations inspect pull requests",
  ],
  [
    "triage-work-item.yml: resolve-config / Plan triage jobs: work-triage:plan needs actions: read",
    "imports shared issue-artifact helper whose artifact reads are not called by plan",
  ],
  [
    "unblock-pull-request.yml: publish-unblock / Publish unblock result: unblock:publish-update needs checks: read",
    "a refused read only logs a warning, and the escalation goes ahead",
  ],
  [
    "verify-trigger.yml: verify-trigger / Check trusted trigger: check-trusted-trigger needs pull-requests: read",
    "verify-trigger.yml sets REQUIRE_PR to false, so it never looks up a pull request",
  ],
]);

const findings = fs.readdirSync(WORKFLOWS_DIR).flatMap((file) => {
  const { jobs, permissions } = parseWorkflow(
    fs.readFileSync(path.join(WORKFLOWS_DIR, file), "utf8"),
  );
  return Object.entries(jobs ?? {}).flatMap(([id, job]) =>
    uncoveredReads(id, { permissions, ...job }).map((finding) => `${file}: ${finding}`),
  );
});

test("every API read of a workflow step is covered by the permissions of the token it uses", () => {
  const uncovered = findings.filter((entry) => !ACCEPTED_READS.has(entry));
  assert.deepEqual(
    uncovered,
    [],
    "Fix: pass github.token to a step that only reads, and declare the scope in the job's permissions.",
  );
});

test("every accepted read still exists", () => {
  const found = new Set(findings);
  assert.deepEqual(
    [...ACCEPTED_READS.keys()].filter((entry) => !found.has(entry)),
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
