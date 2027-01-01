"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const {
  extractLocalImports,
  resolveLocalSource,
  uncoveredReads,
} = require("./lane-token-scopes.cjs");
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
    "ad-hoc-agent.yml: resolve-ad-hoc / Stage the issues and pull requests that the task names: ad-hoc:stage-named-issues needs actions: read",
    "imports the shared comment reader, whose module also looks up workflow runs for other operations",
  ],
  [
    `maintenance-sync-upstream-prompts.yml: sync / Open or update the sync pull request: publish-sync-pr uses unrecognized token '\${{ steps.app-token.outputs.token }}'`,
    "dedicated plugin-release App token minted for opening and updating upstream prompt sync PRs",
  ],
  [
    "merge-pull-request.yml: merge-pull-request / Reconcile auto-merge state: reconcile-auto-merge needs checks: read",
    "prove-review.mjs imports only ZIP extraction from automation-pr-review-state.mjs, never its check-run lookup",
  ],
  [
    `on-ci-budget-failover.yml: reconcile-ci-budget-failover / Reconcile CI budget failover: reconcile-ci-budget-failover uses unrecognized token '\${{ secrets.CI_BUDGET_FAILOVER_TOKEN }}'`,
    "dedicated CI budget failover PAT scoped for cross-repo org variable and workflow reconciliation",
  ],
  [
    `on-security-triage.yml: triage-security-alerts / Plan security issue changes: triage-security-alerts uses unrecognized token '\${{ steps.reader.outputs.token }}'`,
    "dedicated security-triage App read token minted with repository security and issue read scopes",
  ],
  [
    `on-security-triage.yml: triage-security-alerts / Apply security issue changes: triage-security-alerts uses unrecognized token '\${{ steps.writer.outputs.token }}'`,
    "dedicated security-triage App write token minted with issue write scope",
  ],
  [
    `pr-automerge-dependabot-fleet.yml: select-repositories / List repositories with open pull requests to handle: automerge-dependabot-fleet uses unrecognized token '\${{ steps.token.outputs.token || github.token }}'`,
    "dedicated Dependabot-fleet App read token minted for listing repositories with open pull requests",
  ],
  [
    `pr-automerge-dependabot-fleet.yml: automerge-dependabot-prs / Decide which pull requests may merge: automerge-dependabot-fleet uses unrecognized token '\${{ steps.token.outputs.token }}'`,
    "dedicated Dependabot-fleet App read token minted for evaluating pull request eligibility across org repositories",
  ],
  [
    `pr-automerge-dependabot-fleet.yml: automerge-dependabot-prs / Check the decided pull requests again and merge or queue them: automerge-dependabot-fleet uses unrecognized token '\${{ steps.token.outputs.token }}'`,
    "dedicated Dependabot-fleet App read token minted alongside a scoped write token for fleet auto-merge",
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
    `release-tag-stable.yml: promote-stable-tag / Move the stable tag to this commit: promote-stable-tag uses unrecognized token '\${{ steps.app-token.outputs.token }}'`,
    "dedicated release-tag App token minted for promoting stable tags",
  ],
  [
    "sync-standards.yml: sync / Advance the target's ci-workflows lock: repin-actions-lock needs actions: read",
    "it reads runs of public repositories only, which needs no permission",
  ],
  [
    `sync-standards.yml: sync / Open or update reviewed sync PR: publish-sync-pr uses unrecognized token '\${{ steps.token.outputs.token }}'`,
    "dedicated standards-sync App token minted for opening and updating target repository sync PRs",
  ],
  [
    `sync-standards.yml: sync / Arm auto-merge on the sync PR: enable-sync-automerge uses unrecognized token '\${{ steps.token.outputs.token }}'`,
    "dedicated standards-sync App token; it reads the comments of the pull request that it opened",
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
          uses: "$/.github/actions/run-github-operation",
          with: { "github-token": JOB_TOKEN, operation: "red-main:assess" },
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
    "reads through a dynamic import() chain",
    {
      permissions: { actions: "read", checks: "none", "pull-requests": "read", issues: "read" },
      steps: [
        {
          name: "Reconcile",
          uses: "$/.github/actions/reconcile-auto-merge",
          with: { token: JOB_TOKEN },
        },
      ],
    },
    ["collect / Reconcile: reconcile-auto-merge needs checks: read"],
  ],
  [
    "reads through a # package.json subpath import alias",
    {
      permissions: { actions: "read", checks: "read", contents: "read" },
      steps: [
        {
          name: "Publish",
          uses: "$/.github/actions/run-github-operation",
          with: { "github-token": JOB_TOKEN, operation: "unblock:publish-update" },
        },
      ],
    },
    [
      "collect / Publish: unblock:publish-update needs pull-requests: read",
      "collect / Publish: unblock:publish-update needs issues or pull-requests: read",
    ],
  ],
  [
    "reads through inline github-script require(path.join(process.env.ACTION_PATH, ...))",
    {
      permissions: { actions: "read", checks: "read", "pull-requests": "none", issues: "read" },
      steps: [
        {
          name: "Fleet",
          uses: "$/.github/actions/automerge-dependabot-fleet",
          with: { token: JOB_TOKEN },
        },
      ],
    },
    ["collect / Fleet: automerge-dependabot-fleet needs pull-requests: read"],
  ],
  [
    "an unrecognized token expression fails closed",
    collectJob(`\${{ steps.renamed-mint.outputs.token }}`, READS),
    [
      `collect / Collect: collect-unblock-context uses unrecognized token '\${{ steps.renamed-mint.outputs.token }}'`,
    ],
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

test("extractLocalImports captures multiline dynamic imports while skipping type-only imports", () => {
  const sample = [
    `/** @type {X} */`,
    `const kept = require("./a.cjs");`,
    `import type {\n  Foo,\n} from "#automation-core/code-hosting";`,
    `/**\n * @import { Bar } from "./types.ts"\n */`,
    `const a = await import(\n  "#automation-core/work-tracking"\n);`,
    `const b = await import(\n  "./local-helper.mjs"\n);`,
  ].join("\n");
  assert.deepEqual(extractLocalImports(sample), [
    "./a.cjs",
    "#automation-core/work-tracking",
    "./local-helper.mjs",
  ]);
});

test("resolveLocalSource fails closed on unresolvable relative and # subpath specifiers", () => {
  assert.throws(
    () => resolveLocalSource(__filename, "./does-not-exist-anywhere.mjs"),
    /unresolved local import '\.\/does-not-exist-anywhere\.mjs'/u,
  );
  assert.throws(
    () => resolveLocalSource(__filename, "#automation-core/nonexistent-subpath"),
    /unresolved local import '#automation-core\/nonexistent-subpath'/u,
  );
});
