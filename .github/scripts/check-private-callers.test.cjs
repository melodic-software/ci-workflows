"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const {
  DEFAULT_STATUS_CONTEXT,
  OptionsError,
  PrivateLeakError,
  assertZeroPrivateLeak,
  buildPublicStatusPayload,
  collectPrivateIndicators,
  findPrivateLeaks,
  parseOptions,
  postCommitStatus,
  sanitizePublicLine,
} = require("./check-private-callers.cjs");
const { evaluate } = require("./actions-expression.cjs");
const { commitFiles, git, writeFiles } = require("./git-fixtures.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const SCRIPT = path.join(__dirname, "check-private-callers.cjs");
const REPO_ROOT = path.join(__dirname, "..", "..");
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

function createMockGithub(privateRepos, rulesByRepo = {}, { failStatusPost = false } = {}) {
  const root = makeTemporaryDirectory("private-hub-gh-");
  const statusLogPath = path.join(root, "status-requests.jsonl");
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
const statusEndpoint = args.find((arg) => /^repos\\/[^/]+\\/[^/]+\\/statuses\\/[0-9a-f]{40}$/u.test(arg));
if (statusEndpoint) {
  const fields = {};
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "-f" && typeof args[i + 1] === "string") {
      const idx = args[i + 1].indexOf("=");
      if (idx !== -1) {
        fields[args[i + 1].slice(0, idx)] = args[i + 1].slice(idx + 1);
      }
    }
  }
  fs.appendFileSync(
    ${JSON.stringify(statusLogPath)},
    JSON.stringify({ endpoint: statusEndpoint, fields, token: process.env.GH_TOKEN || "" }) + "\\n",
  );
  if (${JSON.stringify(failStatusPost)}) {
    process.stderr.write("gh: Resource not accessible by integration (HTTP 403)\\n");
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({ id: 1, ...fields }));
  process.exit(0);
}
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
    statusLogPath,
    env: {
      PATH: `${path.join(root, "bin")}:${process.env.PATH}`,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: `url.file://${root}/.insteadOf`,
      GIT_CONFIG_VALUE_0: "https://github.com/",
    },
  };
}

function readStatusRequests(statusLogPath) {
  if (!fs.existsSync(statusLogPath)) return [];
  return fs
    .readFileSync(statusLogPath, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function runCheck({
  base,
  head,
  privateRepos,
  rulesByRepo = {},
  env = {},
  failStatusPost = false,
}) {
  const targetDir = makeTemporaryDirectory("private-check-target-");
  git(targetDir, "init", "-q", "-b", "main");
  commitFiles(targetDir, base);
  git(targetDir, "branch", "base");
  commitFiles(targetDir, head);
  const headSha = git(targetDir, "rev-parse", "HEAD").trim();

  const mock = createMockGithub(privateRepos, rulesByRepo, { failStatusPost });
  const result = spawnSync(process.execPath, [SCRIPT, "base", "HEAD", REPOSITORY], {
    cwd: targetDir,
    encoding: "utf8",
    env: {
      ...process.env,
      ...mock.env,
      ...env,
    },
  });
  return {
    headSha,
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    combined: result.stdout + result.stderr,
    statusRequests: readStatusRequests(mock.statusLogPath),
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
      }).env,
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

test("parseOptions validates keys, types, defaults, and rejects unknown or empty options", () => {
  assert.deepEqual(parseOptions(""), {
    reportStatus: false,
    statusContext: DEFAULT_STATUS_CONTEXT,
    detailFile: "",
  });
  assert.deepEqual(
    parseOptions(JSON.stringify({ "report-status": null, "status-context": null })),
    {
      reportStatus: false,
      statusContext: DEFAULT_STATUS_CONTEXT,
      detailFile: "",
    },
  );
  assert.deepEqual(
    parseOptions(
      JSON.stringify({
        "report-status": true,
        "status-context": "Private Callers Gate",
        "detail-file": "/tmp/details.json",
      }),
    ),
    {
      reportStatus: true,
      statusContext: "Private Callers Gate",
      detailFile: "/tmp/details.json",
    },
  );
  for (const [bad, pattern] of [
    ["{", /not valid JSON/u],
    ["[]", /must be a JSON object/u],
    [JSON.stringify({ unknown: true }), /unknown key/u],
    [JSON.stringify({ "report-status": "true" }), /report-status must be a boolean/u],
    [JSON.stringify({ "status-context": 42 }), /status-context must be a string/u],
    [JSON.stringify({ "status-context": "   " }), /status-context must not be empty/u],
    [JSON.stringify({ "detail-file": false }), /detail-file must be a string/u],
  ]) {
    assert.throws(
      () => parseOptions(bad),
      (error) => {
        assert.ok(error instanceof OptionsError);
        assert.match(error.message, pattern);
        return true;
      },
    );
  }
});

test("mechanical leak guard detects private repo, workflow, check name, and YAML content without echoing secrets", () => {
  const indicators = collectPrivateIndicators({
    repository: REPOSITORY,
    repositories: [`${OWNER}/secret-ops-vault`],
    callers: [
      {
        repository: `${OWNER}/secret-ops-vault`,
        files: new Map([
          [
            ".github/workflows/deploy-secret-cluster.yml",
            {
              name: "Deploy Secret Cluster",
              jobs: {
                gate: {
                  name: "Secret Cluster Gate",
                  with: {
                    label: "INTERNAL_SECRET_CLUSTER_KEY",
                  },
                },
              },
            },
          ],
        ]),
        rules: [
          { context: "Secret Cluster Gate / Run Check" },
          { workflow: ".github/workflows/pr-secret-gate-workflow.yml", event: "pull_request" },
        ],
      },
    ],
  });

  for (const leakedText of [
    "failed in melodic-software/secret-ops-vault",
    "repo secret-ops-vault broke",
    "workflow .github/workflows/deploy-secret-cluster.yml broke",
    "check Secret Cluster Gate / Run Check missing",
    "value INTERNAL_SECRET_CLUSTER_KEY rejected",
    "workflow Deploy Secret Cluster failed",
    "ruleset pr-secret-gate-workflow.yml failed",
  ]) {
    assert.ok(findPrivateLeaks(leakedText, indicators).length > 0, leakedText);
    assert.throws(
      () => assertZeroPrivateLeak(leakedText, indicators, "commit status payload"),
      (error) => {
        assert.ok(error instanceof PrivateLeakError);
        assert.ok(!error.message.includes("secret-ops-vault"));
        assert.ok(!error.message.includes("INTERNAL_SECRET_CLUSTER_KEY"));
        assert.ok(!error.message.includes("deploy-secret-cluster"));
        return true;
      },
    );
    assert.equal(sanitizePublicLine(leakedText, indicators, "safe fallback"), "safe fallback");
  }

  const safePayload = buildPublicStatusPayload({ violationCount: 1 });
  assert.deepEqual(safePayload, {
    state: "failure",
    context: "Private Callers",
    description: "1 private caller compatibility violation detected; inspect private hub run logs",
  });
  assert.equal(Object.hasOwn(safePayload, "target_url"), false);
  assert.doesNotThrow(() =>
    assertZeroPrivateLeak(JSON.stringify(safePayload), indicators, "commit status payload"),
  );
});

test("breaking change with report-status=true fails and posts a zero-leak failure commit status", () => {
  const privateRepo = "secret-ops-vault";
  const privateWorkflow = ".github/workflows/deploy-secret-cluster.yml";
  const privateCheck = "Secret Cluster Gate / Run Check";
  const privateMarker = "INTERNAL_SECRET_CLUSTER_KEY";
  const detailFile = path.join(makeTemporaryDirectory("private-detail-opt-"), "details.json");

  const { headSha, status, stdout, stderr, combined, statusRequests } = runCheck({
    base: { [REUSABLE]: BASE_REUSABLE },
    head: {
      [REUSABLE]: BASE_REUSABLE.replace(
        "      label:\n        type: string\n        required: false\n",
        "",
      ),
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
    env: {
      GH_TOKEN: "read-only-private-token",
      PRIVATE_CALLER_STATUS_TOKEN: "public-status-write-token",
      PRIVATE_CALLER_OPTIONS_JSON: JSON.stringify({
        "report-status": true,
        "status-context": "Private Callers",
        "detail-file": detailFile,
      }),
    },
  });

  assert.equal(status, 1, combined);
  assert.equal(stderr, "", `expected empty stderr, got: ${stderr}`);
  assert.equal(statusRequests.length, 1);
  assert.equal(statusRequests[0].endpoint, `repos/${REPOSITORY}/statuses/${headSha}`);
  assert.equal(statusRequests[0].token, "public-status-write-token");
  assert.deepEqual(statusRequests[0].fields, {
    state: "failure",
    context: "Private Callers",
    description: "1 private caller compatibility violation detected; inspect private hub run logs",
  });

  const allPublicText = `${stdout}\n${stderr}\n${JSON.stringify(statusRequests)}`;
  for (const leaked of [
    privateRepo,
    privateWorkflow,
    "deploy-secret-cluster",
    privateCheck,
    privateMarker,
    "Deploy Secret Cluster",
    "Secret Cluster Gate",
  ]) {
    assert.ok(
      !allPublicText.includes(leaked),
      `public output or status payload leaked private detail: ${leaked}\n${allPublicText}`,
    );
  }
  assert.ok(fs.existsSync(detailFile), "detail-file option writes runner-local details");
});

test("compatible change with report-status=true passes and posts a zero-leak success commit status", () => {
  const privateRepo = "secret-billing-ledger";
  const privateWorkflow = ".github/workflows/private-ledger-ci.yml";
  const privateMarker = "LEDGER_PROD_SECRET_VALUE";

  const { headSha, status, stdout, stderr, combined, statusRequests } = runCheck({
    base: { [REUSABLE]: BASE_REUSABLE },
    head: {
      [REUSABLE]: BASE_REUSABLE.replace(
        "        required: false\n",
        "        required: false\n      extra:\n        type: string\n        required: false\n",
      ),
    },
    privateRepos: {
      [privateRepo]: {
        [privateWorkflow]: `name: Private Ledger CI
on: push
jobs:
  call:
    uses: ${REPOSITORY}/${REUSABLE}@main
    with:
      runner: x
      label: ${privateMarker}
`,
      },
    },
    env: {
      GH_TOKEN: "fallback-token",
      PRIVATE_CALLER_OPTIONS_JSON: JSON.stringify({
        "report-status": true,
        "status-context": "Private Callers Contract",
      }),
    },
  });

  assert.equal(status, 0, combined);
  assert.equal(stderr, "", `expected empty stderr, got: ${stderr}`);
  assert.equal(statusRequests.length, 1);
  assert.equal(statusRequests[0].endpoint, `repos/${REPOSITORY}/statuses/${headSha}`);
  assert.equal(statusRequests[0].token, "fallback-token");
  assert.deepEqual(statusRequests[0].fields, {
    state: "success",
    context: "Private Callers Contract",
    description: "All private callers are compatible",
  });

  const allPublicText = `${stdout}\n${stderr}\n${JSON.stringify(statusRequests)}`;
  for (const leaked of [privateRepo, privateWorkflow, privateMarker, "Private Ledger CI"]) {
    assert.ok(!allPublicText.includes(leaked), `leaked ${leaked}: ${allPublicText}`);
  }
});

test("unreadable private caller with report-status=true posts a zero-leak failure status and exits 1", () => {
  const privateRepo = "top-secret-infra";
  const { headSha, status, combined, statusRequests } = runCheck({
    base: { [REUSABLE]: BASE_REUSABLE },
    head: { [REUSABLE]: BASE_REUSABLE.replace("echo ok", "echo ok2") },
    privateRepos: { [privateRepo]: null },
    env: {
      PRIVATE_REPOSITORIES: `${OWNER}/${privateRepo}`,
      PRIVATE_CALLER_OPTIONS_JSON: JSON.stringify({ "report-status": true }),
    },
  });

  assert.equal(status, 1, combined);
  assert.equal(statusRequests.length, 1);
  assert.equal(statusRequests[0].endpoint, `repos/${REPOSITORY}/statuses/${headSha}`);
  assert.equal(statusRequests[0].fields.state, "failure");
  assert.equal(
    statusRequests[0].fields.description,
    "Private caller check failed before completing; inspect private hub run logs",
  );
  const allPublicText = `${combined}\n${JSON.stringify(statusRequests)}`;
  assert.ok(!allPublicText.includes(privateRepo), allPublicText);
});

test("commit status API failure fails closed with a zero-leak error", () => {
  const privateRepo = "secret-billing-ledger";
  const { status, combined } = runCheck({
    base: { [REUSABLE]: BASE_REUSABLE },
    head: { [REUSABLE]: BASE_REUSABLE.replace("echo ok", "echo ok2") },
    privateRepos: {
      [privateRepo]: {
        ".github/workflows/private-ci.yml": `on: push
jobs:
  call:
    uses: ${REPOSITORY}/${REUSABLE}@main
    with:
      runner: x
`,
      },
    },
    failStatusPost: true,
    env: {
      PRIVATE_CALLER_OPTIONS_JSON: JSON.stringify({ "report-status": true }),
    },
  });

  assert.equal(status, 1, combined);
  assert.match(combined, /failed to post commit status to target repository/u);
  assert.ok(!combined.includes(privateRepo), combined);
});

test("private hub workflow naming the configured status-context or default context does not self-trip the leak guard", () => {
  const hubRepo = "secret-control-hub";
  const customContext = "Private Callers Contract";
  const customRun = runCheck({
    base: { [REUSABLE]: BASE_REUSABLE },
    head: { [REUSABLE]: BASE_REUSABLE.replace("echo ok", "echo ok2") },
    privateRepos: {
      [hubRepo]: {
        ".github/workflows/check-private-callers.yml": `on: workflow_dispatch
jobs:
  verify:
    name: Private Callers
    uses: ${REPOSITORY}/.github/workflows/pr-check-contract-private-callers.yml@main
    with:
      base-ref: main
      head-ref: HEAD
      report-status: true
      status-context: ${customContext}
`,
      },
    },
    env: {
      PRIVATE_CALLER_OPTIONS_JSON: JSON.stringify({
        "report-status": true,
        "status-context": customContext,
      }),
    },
  });
  assert.equal(customRun.status, 0, customRun.combined);
  assert.equal(customRun.statusRequests.length, 1);
  assert.equal(customRun.statusRequests[0].fields.context, customContext);
  assert.equal(customRun.statusRequests[0].fields.state, "success");
  assert.ok(!customRun.combined.includes(hubRepo), customRun.combined);

  const defaultRun = runCheck({
    base: { [REUSABLE]: BASE_REUSABLE },
    head: { [REUSABLE]: BASE_REUSABLE.replace("echo ok", "echo ok2") },
    privateRepos: {
      [hubRepo]: {
        ".github/workflows/check-private-callers.yml": `on: workflow_dispatch
jobs:
  verify:
    name: Private Callers
    uses: ${REPOSITORY}/${REUSABLE}@main
    with:
      runner: x
`,
      },
    },
    env: {
      PRIVATE_CALLER_OPTIONS_JSON: JSON.stringify({ "report-status": true }),
    },
  });
  assert.equal(defaultRun.status, 0, defaultRun.combined);
  assert.equal(defaultRun.statusRequests.length, 1);
  assert.equal(defaultRun.statusRequests[0].fields.context, "Private Callers");
  assert.equal(defaultRun.statusRequests[0].fields.state, "success");
  assert.ok(!defaultRun.combined.includes(hubRepo), defaultRun.combined);

  const hubIndicators = [hubRepo, customContext, "secret-billing"];
  const validSha = "0123456789abcdef0123456789abcdef01234567";
  assert.throws(
    () =>
      postCommitStatus({
        repository: REPOSITORY,
        sha: validSha,
        payload: {
          state: "failure",
          context: customContext,
          description: `Failed for ${hubRepo}`,
        },
        indicators: hubIndicators,
        configuredContext: customContext,
      }),
    PrivateLeakError,
  );
  assert.throws(
    () =>
      postCommitStatus({
        repository: REPOSITORY,
        sha: validSha,
        payload: {
          state: "failure",
          context: customContext,
          description: `Violation in ${customContext}`,
        },
        indicators: hubIndicators,
        configuredContext: customContext,
      }),
    PrivateLeakError,
  );
  assert.throws(
    () =>
      postCommitStatus({
        repository: REPOSITORY,
        sha: validSha,
        payload: {
          state: "failure",
          context: `${customContext} (${hubRepo})`,
          description: "All private callers are compatible",
        },
        indicators: hubIndicators,
        configuredContext: customContext,
      }),
    PrivateLeakError,
  );
});

test("check-private-callers action and workflow honor input/comment/run-line ratchets", () => {
  const actionDoc = parseWorkflow(
    fs.readFileSync(
      path.join(REPO_ROOT, ".github/actions/check-private-callers/action.yml"),
      "utf8",
    ),
  );
  const actionInputs = Object.keys(actionDoc.inputs ?? {});
  assert.ok(
    actionInputs.length <= 7,
    `check-private-callers action has ${actionInputs.length} inputs (max 7): ${actionInputs.join(", ")}`,
  );
  for (const step of actionDoc.runs.steps) {
    if (!step.run) continue;
    const lines = String(step.run).trim().split("\n").length;
    assert.ok(lines <= 3, `action step "${step.name}" has ${lines} inline run lines (max 3)`);
  }

  const wfRaw = fs.readFileSync(
    path.join(REPO_ROOT, ".github/workflows/pr-check-contract-private-callers.yml"),
    "utf8",
  );
  assert.doesNotMatch(wfRaw, /^\s*#/mu, "workflow must have zero comments");
  const wfDoc = parseWorkflow(wfRaw);
  const wfInputs = Object.keys(wfDoc.on.workflow_call.inputs ?? {});
  assert.ok(
    wfInputs.length <= 7,
    `pr-check-contract-private-callers.yml has ${wfInputs.length} inputs (max 7)`,
  );
  const step = wfDoc.jobs["check-private-callers"].steps[0];
  assert.deepEqual(
    JSON.parse(
      evaluate(step.with["options-json"], {
        inputs: { "report-status": true, "status-context": "Private Callers" },
      }),
    ),
    { "report-status": true, "status-context": "Private Callers" },
  );
});
