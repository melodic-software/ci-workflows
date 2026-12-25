"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { commitFiles, git, writeFiles } = require("./git-fixtures.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

const SCRIPT = path.join(__dirname, "check-private-callers.cjs");
const OWNER = "melodic-software";
const REPOSITORY = `${OWNER}/ci-workflows`;
const REUSABLE = ".github/workflows/pr-example.yml";

const BASE_REUSABLE = `name: PR Example

on:
  workflow_call:
    inputs:
      runner:
        type: string
        required: true
      label:
        type: string
        required: false

jobs:
  run:
    name: Run Check
    runs-on: \${{ inputs.runner }}
    steps:
      - run: echo ok
`;

function createMockGithub(privateRepos, rulesByRepo = {}) {
  const root = makeTemporaryDirectory("private-hub-gh-");
  const sourceRepo = {
    id: 100,
    full_name: REPOSITORY,
    visibility: "public",
    archived: false,
    default_branch: "main",
  };
  const listedPrivate = Object.keys(privateRepos).map((name, index) => ({
    id: 200 + index,
    full_name: `${OWNER}/${name}`,
    visibility: "private",
    archived: false,
    default_branch: "main",
  }));
  writeFiles(root, {
    "source.json": JSON.stringify(sourceRepo),
    "private-list.json": JSON.stringify([listedPrivate]),
    "rules.json": JSON.stringify(rulesByRepo),
    "bin/gh": `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const target = args.at(-1) || "";
if (target.startsWith("orgs/")) {
  process.stdout.write(fs.readFileSync(${JSON.stringify(path.join(root, "private-list.json"))}, "utf8"));
} else if (target === "repos/${REPOSITORY}") {
  process.stdout.write(fs.readFileSync(${JSON.stringify(path.join(root, "source.json"))}, "utf8"));
} else if (target.includes("/rules/branches/")) {
  const repo = target.split("/rules/branches/")[0].replace(/^repos\\//u, "");
  const map = JSON.parse(fs.readFileSync(${JSON.stringify(path.join(root, "rules.json"))}, "utf8"));
  process.stdout.write(JSON.stringify([map[repo] || []]));
} else {
  process.stdout.write("[]");
}
`,
  });
  fs.chmodSync(path.join(root, "bin/gh"), 0o755);
  for (const [name, files] of Object.entries(privateRepos)) {
    if (files === null) continue;
    const directory = path.join(root, OWNER, `${name}.git`);
    fs.mkdirSync(directory, { recursive: true });
    git(directory, "init", "-q", "-b", "main");
    commitFiles(directory, files);
  }
  return {
    PATH: `${path.join(root, "bin")}:${process.env.PATH}`,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `url.file://${root}/.insteadOf`,
    GIT_CONFIG_VALUE_0: "https://github.com/",
  };
}

function runCheck({ base, head, privateRepos, rulesByRepo = {}, env = {} }) {
  const targetDir = makeTemporaryDirectory("private-check-target-");
  git(targetDir, "init", "-q", "-b", "main");
  commitFiles(targetDir, base);
  git(targetDir, "branch", "base");
  commitFiles(targetDir, head);

  const result = spawnSync(process.execPath, [SCRIPT, "base", "HEAD", REPOSITORY], {
    cwd: targetDir,
    encoding: "utf8",
    env: {
      ...process.env,
      ...createMockGithub(privateRepos, rulesByRepo),
      ...env,
    },
  });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    combined: result.stdout + result.stderr,
  };
}

test("breaking change for a private caller fails while redacting private repo names, paths, check names, and content", () => {
  const privateRepo = "secret-ops-vault";
  const privateWorkflow = ".github/workflows/deploy-secret-cluster.yml";
  const privateCheck = "Secret Cluster Gate / Run Check";
  const privateMarker = "INTERNAL_SECRET_CLUSTER_KEY";
  const detailFile = path.join(makeTemporaryDirectory("private-detail-"), "details.json");

  const { status, combined } = runCheck({
    base: { [REUSABLE]: BASE_REUSABLE },
    head: {
      [REUSABLE]: BASE_REUSABLE.replace(
        "      label:\n        type: string\n        required: false\n",
        "",
      ).replace("    name: Run Check", "    name: Renamed Check"),
    },
    privateRepos: {
      [privateRepo]: {
        [privateWorkflow]: `name: Deploy Secret Cluster
on: push
jobs:
  secret-cluster-gate:
    name: Secret Cluster Gate
    uses: ${REPOSITORY}/${REUSABLE}@main
    with:
      runner: x
      label: ${privateMarker}
`,
      },
    },
    rulesByRepo: {
      [`${OWNER}/${privateRepo}`]: [
        { parameters: { required_status_checks: [{ context: privateCheck }] } },
      ],
    },
    env: { PRIVATE_CALLER_DETAIL_FILE: detailFile },
  });

  assert.equal(status, 1, combined);
  assert.match(
    combined,
    /::error::\.github\/workflows\/pr-example\.yml: it does not accept input 'label'; this would break 1 private caller\(s\) on main/u,
  );
  assert.match(
    combined,
    /::error::a required check is no longer reported; this would break 1 private caller\(s\) on main/u,
  );
  for (const leaked of [
    privateRepo,
    privateWorkflow,
    "deploy-secret-cluster",
    privateCheck,
    privateMarker,
  ]) {
    assert.ok(
      !combined.includes(leaked),
      `public output leaked private detail: ${leaked}\n${combined}`,
    );
  }

  const details = JSON.parse(fs.readFileSync(detailFile, "utf8"));
  assert.equal(details.callerCount, 1);
  assert.equal(details.violations.length, 2);
  assert.ok(
    details.violations.some((entry) =>
      entry.brokenCallers.includes(`${OWNER}/${privateRepo} ${privateWorkflow}`),
    ),
  );
});

test("additive non-breaking change passes against private callers with zero leaked names", () => {
  const privateRepo = "secret-billing";
  const { status, combined } = runCheck({
    base: { [REUSABLE]: BASE_REUSABLE },
    head: {
      [REUSABLE]: BASE_REUSABLE.replace(
        "        required: false\n",
        "        required: false\n      extra:\n        type: string\n        required: false\n",
      ),
    },
    privateRepos: {
      [privateRepo]: {
        ".github/workflows/private-ci.yml": `on: push
jobs:
  call:
    uses: ${REPOSITORY}/${REUSABLE}@main
    with:
      runner: x
      label: ok
`,
      },
    },
  });

  assert.equal(status, 0, combined);
  assert.match(
    combined,
    /Checked 1 changed workflow or action file\(s\) against 1 private caller\(s\): 0 violation\(s\)\./u,
  );
  assert.ok(!combined.includes(privateRepo), combined);
});

test("unreadable or unparsable private caller fails closed without leaking repo name or YAML content", () => {
  const privateRepo = "top-secret-infra";
  const privateWorkflow = ".github/workflows/broken-secret.yml";
  const privateContent = "SECRET_PROD_TOKEN_ALPHA";

  for (const files of [
    null,
    { [privateWorkflow]: `${REPOSITORY}/${REUSABLE}@main\n${privateContent}\t: [` },
  ]) {
    const { status, combined } = runCheck({
      base: { [REUSABLE]: BASE_REUSABLE },
      head: { [REUSABLE]: BASE_REUSABLE.replace("echo ok", "echo ok2") },
      privateRepos: { [privateRepo]: files },
    });
    assert.equal(status, 1, combined);
    assert.match(
      combined,
      /::error::caller check could not read a private caller source, so this change is not proven safe for private callers; rerun this job/u,
    );
    for (const leaked of [privateRepo, privateWorkflow, privateContent]) {
      assert.ok(
        !combined.includes(leaked),
        `error output leaked private detail: ${leaked}\n${combined}`,
      );
    }
  }
});

test("required check name containing an apostrophe is fully redacted", () => {
  const privateRepo = "secret-apostrophe-vault";
  const privateCheck = "Ops' Vault Gate / Run Check";
  const { status, combined } = runCheck({
    base: { [REUSABLE]: BASE_REUSABLE },
    head: { [REUSABLE]: BASE_REUSABLE.replace("    name: Run Check", "    name: Other Check") },
    privateRepos: {
      [privateRepo]: {
        ".github/workflows/private-gate.yml": `on: push
jobs:
  gate:
    name: "Ops' Vault Gate"
    uses: ${REPOSITORY}/${REUSABLE}@main
    with:
      runner: x
`,
      },
    },
    rulesByRepo: {
      [`${OWNER}/${privateRepo}`]: [
        { parameters: { required_status_checks: [{ context: privateCheck }] } },
      ],
    },
  });

  assert.equal(status, 1, combined);
  assert.match(
    combined,
    /::error::a required check is no longer reported; this would break 1 private caller\(s\) on main/u,
  );
  for (const leaked of [privateRepo, privateCheck, "Ops' Vault"]) {
    assert.ok(!combined.includes(leaked), `leaked apostrophe check detail: ${leaked}\n${combined}`);
  }
});

test("empty private repository discovery fails closed instead of exiting 0", () => {
  const { status, combined } = runCheck({
    base: { [REUSABLE]: BASE_REUSABLE },
    head: { [REUSABLE]: BASE_REUSABLE.replace("echo ok", "echo ok2") },
    privateRepos: {},
  });

  assert.equal(status, 1, combined);
  assert.match(
    combined,
    /::error::caller check could not read a private caller source, so this change is not proven safe for private callers; rerun this job/u,
  );
});

test("base branch advancing ahead of PR fork point does not report false violations", () => {
  const targetDir = makeTemporaryDirectory("private-check-fork-");
  git(targetDir, "init", "-q", "-b", "main");
  commitFiles(targetDir, { [REUSABLE]: BASE_REUSABLE });
  git(targetDir, "branch", "pr-branch");
  commitFiles(targetDir, {
    [REUSABLE]: BASE_REUSABLE.replace(
      "        required: false\n",
      "        required: false\n      added-on-main:\n        type: string\n        required: false\n",
    ),
  });
  git(targetDir, "checkout", "-q", "pr-branch");
  commitFiles(targetDir, {
    [REUSABLE]: BASE_REUSABLE.replace("echo ok", "echo ok-from-pr"),
  });

  const privateRepo = "secret-consumer-ahead";
  const result = spawnSync(process.execPath, [SCRIPT, "main", "HEAD", REPOSITORY], {
    cwd: targetDir,
    encoding: "utf8",
    env: {
      ...process.env,
      ...createMockGithub({
        [privateRepo]: {
          ".github/workflows/use-new.yml": `on: push
jobs:
  call:
    uses: ${REPOSITORY}/${REUSABLE}@main
    with:
      runner: x
      added-on-main: value
`,
        },
      }),
    },
  });

  const combined = result.stdout + result.stderr;
  assert.equal(result.status, 0, combined);
  assert.ok(!combined.includes(privateRepo), combined);
});

test("undeclared private input and secret names on a newly added target are redacted", () => {
  const privateRepo = "secret-early-caller";
  const privateInput = "secret_tenant_slug";
  const privateSecret = "SECRET_VAULT_KEY";
  const { status, combined } = runCheck({
    base: { "README.md": "init\n" },
    head: { [REUSABLE]: BASE_REUSABLE },
    privateRepos: {
      [privateRepo]: {
        ".github/workflows/early.yml": `on: push
jobs:
  call:
    uses: ${REPOSITORY}/${REUSABLE}@main
    with:
      runner: x
      ${privateInput}: prod
    secrets:
      ${privateSecret}: \${{ secrets.X }}
`,
      },
    },
  });

  assert.equal(status, 1, combined);
  assert.match(combined, /a private caller passes an unsupported input/u);
  assert.match(combined, /a private caller passes an unsupported secret/u);
  for (const leaked of [privateRepo, privateInput, privateSecret]) {
    assert.ok(
      !combined.includes(leaked),
      `leaked undeclared private symbol: ${leaked}\n${combined}`,
    );
  }
});

test("required ruleset workflow trigger regression fails while redacting the workflow path", () => {
  const privateRepo = "secret-ruleset-repo";
  const rulesetWorkflow = ".github/workflows/pr-secret-gate-workflow.yml";
  const baseWorkflow = `name: PR Gate
on:
  pull_request: {}
jobs:
  gate:
    runs-on: ubuntu-slim
    steps:
      - run: echo ok
`;
  const { status, combined } = runCheck({
    base: { [rulesetWorkflow]: baseWorkflow },
    head: { [rulesetWorkflow]: baseWorkflow.replace("pull_request: {}", "workflow_dispatch: {}") },
    privateRepos: {
      [privateRepo]: {
        ".github/workflows/caller.yml": `on: push
jobs:
  call:
    uses: ${REPOSITORY}/${REUSABLE}@main
`,
      },
    },
    rulesByRepo: {
      [`${OWNER}/${privateRepo}`]: [
        { parameters: { workflows: [{ repository_id: 100, path: rulesetWorkflow }] } },
      ],
    },
  });

  assert.equal(status, 1, combined);
  assert.match(
    combined,
    /::error::a required workflow no longer runs on pull_request; this would break 1 private caller\(s\) on main/u,
  );
  for (const leaked of [privateRepo, rulesetWorkflow, "pr-secret-gate-workflow"]) {
    assert.ok(
      !combined.includes(leaked),
      `public output leaked ruleset detail: ${leaked}\n${combined}`,
    );
  }
});
