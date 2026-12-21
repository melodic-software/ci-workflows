"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { verifyActionsLock } = require("./verify-actions-lock.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");
const SCRIPT = path.join(__dirname, "verify-actions-lock.cjs");
const ACTION_FILE = path.join(
  REPO_ROOT,
  ".github",
  "actions",
  "verify-actions-lock",
  "action.yml",
);
const AUDIT_WORKFLOW_FILE = path.join(
  REPO_ROOT,
  ".github",
  "workflows",
  "pr-audit-workflows.yml",
);

const SHA_A = "1".repeat(40);
const SHA_B = "2".repeat(40);
const SHA_C = "3".repeat(40);
const SHA_D = "4".repeat(40);

function writeFiles(root, files) {
  for (const [relativePath, content] of Object.entries(files)) {
    const target = path.join(root, relativePath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, "utf8");
  }
}

function makeFixture(files) {
  const root = makeTemporaryDirectory("verify-actions-lock-");
  writeFiles(root, files);
  return root;
}

function runCli(args = [], env = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, ...env },
  });
}

function lockYaml({ workflows, dependencies, version = "v0.0.3" }) {
  const lines = [`version: '${version}'`];
  if (Object.keys(workflows).length === 0) {
    lines.push("workflows: {}");
  } else {
    lines.push("workflows:");
    for (const [wf, deps] of Object.entries(workflows)) {
      if (deps.length === 0) {
        lines.push(`    '${wf}': []`);
      } else {
        lines.push(`    '${wf}':`);
        for (const dep of deps) {
          lines.push(`        - '${dep}'`);
        }
      }
    }
  }
  if (Object.keys(dependencies).length === 0) {
    lines.push("dependencies: {}");
  } else {
    lines.push("dependencies:");
    for (const [key, rec] of Object.entries(dependencies)) {
      lines.push(`    '${key}':`);
      if (rec.ref !== undefined) lines.push(`        ref: '${rec.ref}'`);
      if (rec.commit !== undefined)
        lines.push(`        commit: '${rec.commit}'`);
      if (rec.owner_id !== undefined)
        lines.push(`        owner_id: ${rec.owner_id}`);
      if (rec.repo_id !== undefined)
        lines.push(`        repo_id: ${rec.repo_id}`);
      if (Array.isArray(rec.uses)) {
        lines.push("        uses:");
        for (const u of rec.uses) {
          lines.push(`            - '${u}'`);
        }
      }
    }
  }
  return `${lines.join("\n")}\n`;
}

test("absent actions.lock skips cleanly in auto-detecting mode and fails when required", () => {
  const root = makeFixture({
    ".github/workflows/pr-check.yml": `name: PR Check
on: [pull_request]
jobs:
  check:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@${SHA_A}
`,
  });

  const skipped = verifyActionsLock({ repoRoot: root });
  assert.equal(skipped.status, "skipped");
  assert.deepEqual(skipped.findings, []);

  const cliSkipped = runCli(["--root", root]);
  assert.equal(cliSkipped.status, 0, cliSkipped.stdout + cliSkipped.stderr);
  assert.match(cliSkipped.stdout, /verification skipped/u);

  const required = verifyActionsLock({
    repoRoot: root,
    requireLockfile: true,
  });
  assert.equal(required.status, "failed");
  assert.equal(required.findings.length, 1);
  assert.match(required.findings[0].message, /is missing/u);
});

test("valid full lockfile passes in both auto-detecting and strict modes", () => {
  const root = makeFixture({
    ".github/workflows/pr-check.yml": `name: PR Check
on: [pull_request]
jobs:
  reusable:
    uses: melodic-software/ci-workflows/.github/workflows/pr-run-checks.yml@main
  check:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@${SHA_A}
      - uses: github/codeql-action/upload-sarif@${SHA_B}
      - uses: docker://alpine:3.21
`,
    ".github/workflows/actions.lock": lockYaml({
      workflows: {
        ".github/workflows/pr-check.yml": [
          `actions/checkout@${SHA_A}`,
          `github/codeql-action@${SHA_B}`,
        ],
      },
      dependencies: {
        [`actions/checkout@${SHA_A}`]: {
          ref: "v7.0.1",
          commit: `sha1-${SHA_A}`,
          owner_id: 44036562,
          repo_id: 197814629,
        },
        [`github/codeql-action@${SHA_B}`]: {
          ref: "v4.39.5",
          commit: `sha1-${SHA_B}`,
          owner_id: 9919,
          repo_id: 259445878,
        },
      },
    }),
  });

  for (const requireAllWorkflows of [false, true]) {
    const result = verifyActionsLock({
      repoRoot: root,
      requireAllWorkflows,
      allowLocalActions: false,
      requireLockfile: true,
    });
    assert.equal(result.status, "ok", JSON.stringify(result.findings));
    assert.equal(result.checkedWorkflows, 1);
    assert.equal(result.checkedDependencies, 2);
  }
});

test("valid partial/scoped lockfile with un-onboarded @main workflows and ./ local actions passes in auto-detecting mode", () => {
  const root = makeFixture({
    ".github/workflows/release-publish.yml": `name: Release Publish
on: [workflow_dispatch]
jobs:
  publish:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@v7
      - uses: ./.github/actions/log-api-budget
      - uses: ./.base/.github/actions/check-kill-switch
      - uses: tailscale/gitops-acl-action@${SHA_A}
`,
    ".github/workflows/pr-require-checks.yml": `name: PR Require Checks
on: [pull_request]
jobs:
  checks:
    uses: melodic-software/ci-workflows/.github/workflows/pr-run-checks.yml@main
  custom:
    runs-on: ubuntu-24.04
    steps:
      - uses: melodic-software/ci-workflows/.github/actions/typos@${SHA_C}
`,
    ".github/workflows/actions.lock": lockYaml({
      workflows: {
        ".github/workflows/release-publish.yml": [
          "actions/checkout@v7",
          `tailscale/gitops-acl-action@${SHA_A}`,
        ],
      },
      dependencies: {
        "actions/checkout@v7": {
          ref: "v7",
          commit: `sha1-${SHA_B}`,
          owner_id: 44036562,
          repo_id: 197814629,
        },
        [`tailscale/gitops-acl-action@${SHA_A}`]: {
          ref: "v1.5.2",
          commit: `sha1-${SHA_A}`,
          owner_id: 48932923,
          repo_id: 514004903,
          uses: [`actions/setup-go@${SHA_D}`],
        },
        [`actions/setup-go@${SHA_D}`]: {
          ref: "v6.4.0",
          commit: `sha1-${SHA_D}`,
          owner_id: 44036562,
          repo_id: 192624594,
        },
      },
    }),
  });

  const consumer = verifyActionsLock({ repoRoot: root });
  assert.equal(consumer.status, "ok", JSON.stringify(consumer.findings));
  assert.equal(consumer.checkedWorkflows, 1);
  assert.equal(consumer.checkedDependencies, 3);

  const strict = verifyActionsLock({
    repoRoot: root,
    requireAllWorkflows: true,
    allowLocalActions: false,
    requireLockfile: true,
  });
  assert.equal(strict.status, "failed");
  assert.ok(
    strict.findings.some((f) =>
      f.message.includes("pr-require-checks.yml is missing from"),
    ),
    JSON.stringify(strict.findings),
  );
  assert.ok(
    strict.findings.some((f) =>
      f.message.includes(
        "local action ref must use '$/...' instead of './...'",
      ),
    ),
    JSON.stringify(strict.findings),
  );
});

test("stale SHA mismatch fails when workflow ref changes or commit diverges from pinned SHA", () => {
  const bumpedWorkflowRoot = makeFixture({
    ".github/workflows/pr-check.yml": `name: PR Check
on: [pull_request]
jobs:
  check:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@${SHA_B}
`,
    ".github/workflows/actions.lock": lockYaml({
      workflows: {
        ".github/workflows/pr-check.yml": [`actions/checkout@${SHA_A}`],
      },
      dependencies: {
        [`actions/checkout@${SHA_A}`]: {
          ref: "v7.0.1",
          commit: `sha1-${SHA_A}`,
          owner_id: 44036562,
          repo_id: 197814629,
        },
      },
    }),
  });

  const bumped = verifyActionsLock({ repoRoot: bumpedWorkflowRoot });
  assert.equal(bumped.status, "failed");
  assert.ok(
    bumped.findings.some((f) =>
      f.message.includes(`actions/checkout@${SHA_B}`),
    ),
    JSON.stringify(bumped.findings),
  );
  assert.ok(
    bumped.findings.some((f) =>
      f.message.includes(`actions/checkout@${SHA_A}`),
    ),
    JSON.stringify(bumped.findings),
  );

  const mismatchedCommitRoot = makeFixture({
    ".github/workflows/pr-check.yml": `name: PR Check
on: [pull_request]
jobs:
  check:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@${SHA_A}
`,
    ".github/workflows/actions.lock": lockYaml({
      workflows: {
        ".github/workflows/pr-check.yml": [`actions/checkout@${SHA_A}`],
      },
      dependencies: {
        [`actions/checkout@${SHA_A}`]: {
          ref: "v7.0.1",
          commit: `sha1-${SHA_B}`,
          owner_id: 44036562,
          repo_id: 197814629,
        },
      },
    }),
  });

  const mismatched = verifyActionsLock({ repoRoot: mismatchedCommitRoot });
  assert.equal(mismatched.status, "failed");
  assert.ok(
    mismatched.findings.some((f) =>
      f.message.includes("does not match its pinned SHA"),
    ),
    JSON.stringify(mismatched.findings),
  );
});

test("deleted onboarded workflow fails with stale workflow error", () => {
  const root = makeFixture({
    ".github/workflows/actions.lock": lockYaml({
      workflows: {
        ".github/workflows/deleted-workflow.yml": [`actions/checkout@${SHA_A}`],
      },
      dependencies: {
        [`actions/checkout@${SHA_A}`]: {
          ref: "v7.0.1",
          commit: `sha1-${SHA_A}`,
          owner_id: 44036562,
          repo_id: 197814629,
        },
      },
    }),
  });

  const result = verifyActionsLock({ repoRoot: root });
  assert.equal(result.status, "failed");
  assert.ok(
    result.findings.some((f) =>
      f.message.includes("deleted-workflow.yml', which does not exist on disk"),
    ),
    JSON.stringify(result.findings),
  );
});

test("orphaned dependency fails even when all workflows match", () => {
  const root = makeFixture({
    ".github/workflows/pr-check.yml": `name: PR Check
on: [pull_request]
jobs:
  check:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@${SHA_A}
`,
    ".github/workflows/actions.lock": lockYaml({
      workflows: {
        ".github/workflows/pr-check.yml": [`actions/checkout@${SHA_A}`],
      },
      dependencies: {
        [`actions/checkout@${SHA_A}`]: {
          ref: "v7.0.1",
          commit: `sha1-${SHA_A}`,
          owner_id: 44036562,
          repo_id: 197814629,
        },
        [`actions/orphan@${SHA_B}`]: {
          ref: "v1.0.0",
          commit: `sha1-${SHA_B}`,
          owner_id: 44036562,
          repo_id: 999999,
        },
      },
    }),
  });

  const result = verifyActionsLock({ repoRoot: root });
  assert.equal(result.status, "failed");
  assert.ok(
    result.findings.some(
      (f) =>
        f.message.includes("orphaned dependencies") &&
        f.message.includes(`actions/orphan@${SHA_B}`),
    ),
    JSON.stringify(result.findings),
  );
});

test("a lock hidden in a comment behind carriage returns fails instead of verifying the one shown", () => {
  const workflow = ".github/workflows/pr-check.yml";
  const lock = (commit) =>
    lockYaml({
      workflows: { [workflow]: ["actions/checkout@v7"] },
      dependencies: {
        "actions/checkout@v7": {
          ref: "v7",
          commit: `sha1-${commit}`,
          owner_id: 44036562,
          repo_id: 197814629,
        },
      },
    });
  const verify = (text) =>
    verifyActionsLock({
      repoRoot: makeFixture({
        [workflow]:
          "jobs:\n  a:\n    steps:\n      - uses: actions/checkout@v7\n",
        ".github/workflows/actions.lock": text,
      }),
    });

  assert.equal(verify(lock(SHA_A)).status, "ok");
  const hidden = lock(SHA_B).replaceAll("\n", "\r");
  const result = verify(`# note\r${hidden}---\r\n${lock(SHA_A)}`);
  assert.equal(result.status, "failed");
  assert.match(result.findings[0].message, /could not be parsed: line 1:/u);
});

test("collects external uses nested inside parallel: blocks and $/ composites", () => {
  const files = {
    ".github/actions/inner/action.yml": `name: Inner
description: Inner composite.
runs:
  using: composite
  steps:
    - uses: actions/setup-node@${SHA_C}
`,
    ".github/actions/outer/action.yml": `name: Outer
description: Outer composite.
runs:
  using: composite
  steps:
    - uses: $/.github/actions/inner
    - parallel:
        - uses: actions/cache/restore@${SHA_B}
        - run: echo ok
          shell: bash
`,
    ".github/workflows/pr-check.yml": `name: PR Check
on: [pull_request]
jobs:
  check:
    runs-on: ubuntu-24.04
    steps:
      - parallel:
          - uses: actions/checkout@${SHA_A}
          - uses: $/.github/actions/outer
`,
    ".github/workflows/actions.lock": lockYaml({
      workflows: {
        ".github/workflows/pr-check.yml": [
          `actions/cache@${SHA_B}`,
          `actions/checkout@${SHA_A}`,
          `actions/setup-node@${SHA_C}`,
        ],
      },
      dependencies: {
        [`actions/cache@${SHA_B}`]: {
          ref: "v6.1.0",
          commit: `sha1-${SHA_B}`,
          owner_id: 44036562,
          repo_id: 215566462,
        },
        [`actions/checkout@${SHA_A}`]: {
          ref: "v7.0.1",
          commit: `sha1-${SHA_A}`,
          owner_id: 44036562,
          repo_id: 197814629,
        },
        [`actions/setup-node@${SHA_C}`]: {
          ref: "v7.1.0",
          commit: `sha1-${SHA_C}`,
          owner_id: 44036562,
          repo_id: 189476904,
        },
      },
    }),
  };

  const validRoot = makeFixture(files);
  const valid = verifyActionsLock({ repoRoot: validRoot });
  assert.equal(valid.status, "ok", JSON.stringify(valid.findings));

  const missingNestedRoot = makeFixture({
    ...files,
    ".github/workflows/actions.lock": lockYaml({
      workflows: {
        ".github/workflows/pr-check.yml": [`actions/checkout@${SHA_A}`],
      },
      dependencies: {
        [`actions/checkout@${SHA_A}`]: {
          ref: "v7.0.1",
          commit: `sha1-${SHA_A}`,
          owner_id: 44036562,
          repo_id: 197814629,
        },
      },
    }),
  });
  const missingNested = verifyActionsLock({ repoRoot: missingNestedRoot });
  assert.equal(missingNested.status, "failed");
  assert.ok(
    missingNested.findings.some(
      (f) =>
        f.message.includes(`actions/cache@${SHA_B}`) &&
        f.message.includes(`actions/setup-node@${SHA_C}`),
    ),
    JSON.stringify(missingNested.findings),
  );
});

test("corrupt lockfile metadata, missing transitive dep, and path traversal workflow keys fail closed", () => {
  const root = makeFixture({
    ".github/workflows/pr-check.yml": `name: PR Check
on: [pull_request]
jobs:
  check:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@${SHA_A}
`,
    ".github/workflows/actions.lock": lockYaml({
      workflows: {
        ".github/workflows/pr-check.yml": [`actions/checkout@${SHA_A}`],
        "../outside.yml": [],
      },
      dependencies: {
        [`actions/checkout@${SHA_A}`]: {
          ref: "v7.0.1",
          commit: "not-a-sha",
          owner_id: 0,
          repo_id: -5,
          uses: [`missing/transitive@${SHA_B}`],
        },
      },
    }),
  });

  const result = verifyActionsLock({ repoRoot: root });
  assert.equal(result.status, "failed");
  const messages = result.findings.map((f) => f.message).join("\n");
  assert.match(
    messages,
    /not a valid '\.github\/workflows\/<name>\.yml' path/u,
  );
  assert.match(messages, /sha1-<40-hex> commit/u);
  assert.match(messages, /positive integer owner_id/u);
  assert.match(messages, /positive integer repo_id/u);
  assert.match(messages, /without a dependencies entry/u);
});

test("CLI emits ::error annotations and exits 1 on failure, and exits 2 on invalid boolean env", () => {
  const root = makeFixture({
    ".github/workflows/actions.lock":
      "version: 'v0.0.1'\nworkflows: {}\ndependencies: {}\n",
  });

  const failed = runCli(["--root", root]);
  assert.equal(failed.status, 1, failed.stdout + failed.stderr);
  assert.match(
    failed.stdout,
    /^::error file=\.github\/workflows\/actions\.lock::actions\.lock version must be 'v0\.0\.3'/mu,
  );

  const badEnv = runCli(["--root", root], { REQUIRE_LOCKFILE: "yes" });
  assert.equal(badEnv.status, 2, badEnv.stdout + badEnv.stderr);
  assert.match(badEnv.stdout, /::error::verify-actions-lock:/u);
});

test("blank uses: fails closed instead of being silently skipped", () => {
  const root = makeFixture({
    ".github/workflows/pr-check.yml": `name: PR Check
on: [pull_request]
jobs:
  check:
    runs-on: ubuntu-24.04
    steps:
      - uses: ""
      - uses: "   "
      - uses: actions/checkout@${SHA_A}
`,
    ".github/workflows/actions.lock": lockYaml({
      workflows: {
        ".github/workflows/pr-check.yml": [`actions/checkout@${SHA_A}`],
      },
      dependencies: {
        [`actions/checkout@${SHA_A}`]: {
          ref: "v7.0.1",
          commit: `sha1-${SHA_A}`,
          owner_id: 44036562,
          repo_id: 197814629,
        },
      },
    }),
  });

  const result = verifyActionsLock({ repoRoot: root });
  assert.equal(result.status, "failed");
  const blankFindings = result.findings.filter((f) =>
    f.message.includes("blank or non-string 'uses:'"),
  );
  assert.equal(blankFindings.length, 2, JSON.stringify(result.findings));
});

test("strict mode rejects $/ composite action.yaml while consumer mode accepts it", () => {
  const root = makeFixture({
    ".github/actions/yaml-only/action.yaml": `name: Yaml Only
description: Uses .yaml extension.
runs:
  using: composite
  steps:
    - uses: actions/checkout@${SHA_A}
`,
    ".github/workflows/pr-check.yml": `name: PR Check
on: [pull_request]
jobs:
  check:
    runs-on: ubuntu-24.04
    steps:
      - uses: $/.github/actions/yaml-only
`,
    ".github/workflows/actions.lock": lockYaml({
      workflows: {
        ".github/workflows/pr-check.yml": [`actions/checkout@${SHA_A}`],
      },
      dependencies: {
        [`actions/checkout@${SHA_A}`]: {
          ref: "v7.0.1",
          commit: `sha1-${SHA_A}`,
          owner_id: 44036562,
          repo_id: 197814629,
        },
      },
    }),
  });

  const consumer = verifyActionsLock({ repoRoot: root });
  assert.equal(consumer.status, "ok", JSON.stringify(consumer.findings));

  const strict = verifyActionsLock({
    repoRoot: root,
    requireAllWorkflows: true,
    allowLocalActions: false,
    requireLockfile: true,
  });
  assert.equal(strict.status, "failed");
  assert.ok(
    strict.findings.some((f) =>
      f.message.includes(
        "self-repo action not found: $/.github/actions/yaml-only",
      ),
    ),
    JSON.stringify(strict.findings),
  );
});

test("single leading YAML document-start marker passes while multi-document --- still fails closed", () => {
  const leadingMarkerRoot = makeFixture({
    ".github/workflows/pr-check.yml": `# workflow header
---
name: PR Check
on: [pull_request]
jobs:
  check:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@${SHA_A}
`,
    ".github/workflows/actions.lock": lockYaml({
      workflows: {
        ".github/workflows/pr-check.yml": [`actions/checkout@${SHA_A}`],
      },
      dependencies: {
        [`actions/checkout@${SHA_A}`]: {
          ref: "v7.0.1",
          commit: `sha1-${SHA_A}`,
          owner_id: 44036562,
          repo_id: 197814629,
        },
      },
    }),
  });

  const single = verifyActionsLock({ repoRoot: leadingMarkerRoot });
  assert.equal(single.status, "ok", JSON.stringify(single.findings));

  const multiDocRoot = makeFixture({
    ".github/workflows/pr-check.yml": `---
name: PR Check
on: [pull_request]
jobs:
  check:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@${SHA_A}
---
name: Second Document
`,
    ".github/workflows/actions.lock": lockYaml({
      workflows: {
        ".github/workflows/pr-check.yml": [`actions/checkout@${SHA_A}`],
      },
      dependencies: {
        [`actions/checkout@${SHA_A}`]: {
          ref: "v7.0.1",
          commit: `sha1-${SHA_A}`,
          owner_id: 44036562,
          repo_id: 197814629,
        },
      },
    }),
  });

  const multi = verifyActionsLock({ repoRoot: multiDocRoot });
  assert.equal(multi.status, "failed");
  assert.ok(
    multi.findings.some((f) => f.message.includes("document markers")),
    JSON.stringify(multi.findings),
  );
});

test("unsupported YAML anchors fail closed with the offline parser subset hint", () => {
  const root = makeFixture({
    ".github/workflows/pr-check.yml": `name: PR Check
on: [pull_request]
env: &shared
  FOO: bar
jobs:
  check:
    runs-on: ubuntu-24.04
    env: *shared
    steps:
      - uses: actions/checkout@${SHA_A}
`,
    ".github/workflows/actions.lock": lockYaml({
      workflows: {
        ".github/workflows/pr-check.yml": [`actions/checkout@${SHA_A}`],
      },
      dependencies: {
        [`actions/checkout@${SHA_A}`]: {
          ref: "v7.0.1",
          commit: `sha1-${SHA_A}`,
          owner_id: 44036562,
          repo_id: 197814629,
        },
      },
    }),
  });

  const result = verifyActionsLock({ repoRoot: root });
  assert.equal(result.status, "failed");
  assert.ok(
    result.findings.some(
      (f) =>
        f.file === ".github/workflows/pr-check.yml" &&
        f.message.includes(
          "rejects YAML anchors, aliases, merge keys, and explicit tags",
        ),
    ),
    JSON.stringify(result.findings),
  );
});

test("pr-audit-workflows.yml runs verify-actions-lock unconditionally after checkout", () => {
  const workflow = parseWorkflow(fs.readFileSync(AUDIT_WORKFLOW_FILE, "utf8"));
  const steps = workflow.jobs.zizmor.steps;
  const checkout = steps.find((step) => step?.id === "checkout");
  const verify = steps.find(
    (step) => step?.uses === "$/.github/actions/verify-actions-lock",
  );
  assert.ok(
    checkout,
    "pr-audit-workflows.yml checkout step must have id: checkout",
  );
  assert.ok(
    verify,
    "pr-audit-workflows.yml must invoke $/.github/actions/verify-actions-lock",
  );
  assert.equal(
    verify.if,
    `\${{ always() && !cancelled() && steps.checkout.outcome == 'success' }}`,
  );
  assert.equal(verify["continue-on-error"], undefined);

  const action = parseWorkflow(fs.readFileSync(ACTION_FILE, "utf8"));
  assert.equal(action.name, "Verify Actions Lock");
  assert.equal(action.runs.using, "node24");
  assert.equal(action.runs.main, "index.cjs");
  assert.ok(
    fs.existsSync(path.join(path.dirname(ACTION_FILE), "index.cjs")),
    "verify-actions-lock entrypoint index.cjs must exist",
  );

  const runChecks = parseWorkflow(
    fs.readFileSync(
      path.join(REPO_ROOT, ".github", "workflows", "run-checks.yml"),
      "utf8",
    ),
  );
  const inlineVerify = runChecks.jobs["run-checks"].steps.find(
    (step) => step?.uses === "$/.github/actions/verify-actions-lock",
  );
  assert.ok(
    inlineVerify,
    "run-checks.yml must invoke $/.github/actions/verify-actions-lock under run-zizmor",
  );
  assert.match(
    String(inlineVerify.if ?? ""),
    /steps\.opts\.outputs\.zizmor == 'true'/u,
  );
  assert.equal(
    inlineVerify.with?.["require-lockfile"],
    `\${{ steps.opts.outputs.zizmor-require-lockfile }}`,
  );
});

test("node24 entrypoint honors INPUT_* env vars without PATH node dependency", () => {
  const root = makeTemporaryDirectory("verify-actions-lock-node24-");
  const entry = path.join(path.dirname(ACTION_FILE), "index.cjs");
  const skipped = spawnSync(process.execPath, [entry], {
    encoding: "utf8",
    env: {
      PATH: "",
      INPUT_ROOT: root,
      INPUT_LOCKFILE: ".github/workflows/actions.lock",
      "INPUT_REQUIRE-ALL-WORKFLOWS": "false",
      "INPUT_ALLOW-LOCAL-ACTIONS": "true",
      "INPUT_REQUIRE-LOCKFILE": "false",
    },
  });
  assert.equal(skipped.status, 0, skipped.stdout + skipped.stderr);
  assert.match(skipped.stdout, /verification skipped/u);

  const required = spawnSync(process.execPath, [entry], {
    encoding: "utf8",
    env: {
      PATH: "",
      INPUT_ROOT: root,
      REQUIRE_LOCKFILE: "false",
      "INPUT_REQUIRE-LOCKFILE": "true",
    },
  });
  assert.equal(required.status, 1, required.stdout + required.stderr);
  assert.match(required.stdout, /actions\.lock is missing;/u);

  const whenEligibleEmpty = spawnSync(process.execPath, [entry], {
    encoding: "utf8",
    env: {
      PATH: "",
      INPUT_ROOT: root,
      "INPUT_REQUIRE-LOCKFILE": "when-eligible",
    },
  });
  assert.equal(
    whenEligibleEmpty.status,
    0,
    whenEligibleEmpty.stdout + whenEligibleEmpty.stderr,
  );
  assert.match(whenEligibleEmpty.stdout, /verification skipped/u);

  fs.mkdirSync(path.join(root, ".github", "workflows"), { recursive: true });
  fs.writeFileSync(
    path.join(root, ".github", "workflows", "ci.yml"),
    "name: CI\non: push\njobs:\n  call:\n    uses: org/repo/.github/workflows/reusable.yml@main\n",
    "utf8",
  );
  const whenEligibleReusableOnly = spawnSync(process.execPath, [entry], {
    encoding: "utf8",
    env: {
      PATH: "",
      INPUT_ROOT: root,
      "INPUT_REQUIRE-LOCKFILE": "when-eligible",
    },
  });
  assert.equal(
    whenEligibleReusableOnly.status,
    0,
    whenEligibleReusableOnly.stdout + whenEligibleReusableOnly.stderr,
  );

  fs.writeFileSync(
    path.join(root, ".github", "workflows", "deploy.yml"),
    "name: Deploy\non: push\njobs:\n  run:\n    runs-on: ubuntu-24.04\n    steps:\n      - uses: actions/checkout@v7\n",
    "utf8",
  );
  const whenEligibleMissing = spawnSync(process.execPath, [entry], {
    encoding: "utf8",
    env: {
      PATH: "",
      INPUT_ROOT: root,
      "INPUT_REQUIRE-LOCKFILE": "when-eligible",
    },
  });
  assert.equal(
    whenEligibleMissing.status,
    1,
    whenEligibleMissing.stdout + whenEligibleMissing.stderr,
  );
  assert.match(whenEligibleMissing.stdout, /despite 1 eligible workflow/u);
});

test("when-eligible fails closed if a workflow cannot be parsed when actions.lock is absent", () => {
  const root = makeFixture({
    ".github/workflows/anchored.yml": `name: Anchored
on: [pull_request]
env: &shared
  FOO: bar
jobs:
  check:
    runs-on: ubuntu-24.04
    env: *shared
    steps:
      - uses: actions/checkout@v7
`,
  });

  const result = verifyActionsLock({
    repoRoot: root,
    requireLockfile: "when-eligible",
  });
  assert.equal(result.status, "failed");
  assert.ok(
    result.findings.some(
      (f) =>
        f.file === ".github/workflows/anchored.yml" &&
        f.message.includes(
          "workflow could not be parsed while checking actions.lock eligibility",
        ),
    ),
    JSON.stringify(result.findings),
  );
});
