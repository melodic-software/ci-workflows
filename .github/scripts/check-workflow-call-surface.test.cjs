"use strict";

const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

const SCRIPT = path.join(__dirname, "check-workflow-call-surface.cjs");
const REPOSITORY = "melodic-software/ci-workflows";
const REUSABLE = ".github/workflows/pr-example.yml";
const KEY = `${REPOSITORY}/${REUSABLE}`;

const BASE_REUSABLE = `name: pr-example

on:
  workflow_call:
    inputs:
      runner:
        type: string
        required: true
      label:
        type: string
        required: false
    secrets:
      APP_TOKEN:
        required: true

jobs:
  run:
    runs-on: \${{ inputs.runner }}
    steps:
      - run: echo ok
`;
const WITHOUT_LABEL = BASE_REUSABLE.replace(
  "      label:\n        type: string\n        required: false\n",
  "",
);
/** BASE_REUSABLE with a `mode` input, required or not. */
const withMode = (required) =>
  BASE_REUSABLE.replace(
    "    secrets:",
    `      mode:\n        type: string\n        required: ${required}\n    secrets:`,
  );

function policy(contract) {
  return JSON.stringify({
    schemaVersion: 5,
    approvedReusableWorkflowContracts: {
      [KEY]: {
        routing: "runner-input",
        runnerInput: "runner",
        allowedInputs: ["runner", "label"],
        allowedSecrets: { APP_TOKEN: "secrets.APP_TOKEN" },
        approvedShas: [],
        ...contract,
      },
    },
  });
}

function git(cwd, args) {
  execFileSync("git", args, { cwd, stdio: "pipe" });
}

function write(root, file, content) {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), content);
}

function standards(policyText) {
  const root = makeTemporaryDirectory("surface-standards-");
  const upstream = path.join(root, "standards");
  fs.mkdirSync(upstream);
  git(upstream, ["init", "-q", "-b", "main"]);
  git(upstream, ["config", "uploadpack.allowAnySHA1InWant", "true"]);
  git(upstream, ["config", "commit.gpgsign", "false"]);
  write(upstream, "README.md", "standards\n");
  if (policyText !== null) {
    write(upstream, "components/runner-policy/policy.json", policyText);
  }
  git(upstream, ["add", "-A"]);
  git(upstream, [
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@example.invalid",
    "commit",
    "-q",
    "-m",
    "standards",
  ]);
  const sha = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: upstream,
    encoding: "utf8",
  }).trim();
  fs.mkdirSync(path.join(root, "temp"));
  return {
    sha,
    env: {
      RUNNER_TEMP: path.join(root, "temp"),
      STANDARDS_REF: "main",
      STANDARDS_URL: `file://${upstream}`,
    },
  };
}

/**
 * Commit `base`, then `head` on top, and run the check from the head against
 * a standards repository holding `policyText`.
 */
function check({ base, head, policyText = policy() }) {
  const upstream = standards(policyText);
  const root = makeTemporaryDirectory("surface-");
  git(root, ["init", "-q", "-b", "main"]);
  git(root, ["config", "user.email", "test@example.invalid"]);
  git(root, ["config", "user.name", "test"]);
  git(root, ["config", "commit.gpgsign", "false"]);
  const commit = (files, message) => {
    for (const [file, content] of Object.entries(files)) {
      if (content === null) fs.rmSync(path.join(root, file), { force: true });
      else write(root, file, content);
    }
    git(root, ["add", "-A"]);
    git(root, ["commit", "-q", "--allow-empty", "-m", message]);
  };
  commit(base, "base");
  git(root, ["branch", "base"]);
  commit(head, "head");
  const result = spawnSync(process.execPath, [SCRIPT, "base", REPOSITORY], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, GITHUB_STEP_SUMMARY: "", ...upstream.env },
  });
  return {
    status: result.status,
    output: result.stdout + result.stderr,
    sha: upstream.sha,
  };
}

const errors = (output) =>
  output.split("\n").filter((line) => line.startsWith("::error::"));
const warnings = (output) =>
  output.split("\n").filter((line) => line.startsWith("::warning::"));

test("removing an input the contract still lists fails, naming it and the order", () => {
  const { status, output } = check({
    base: { [REUSABLE]: BASE_REUSABLE },
    head: { [REUSABLE]: WITHOUT_LABEL },
  });
  assert.equal(status, 1);
  const [error, ...rest] = errors(output);
  assert.deepEqual(rest, []);
  assert.match(error, /input 'label' was removed or renamed/u);
  assert.match(error, new RegExp(KEY.replaceAll(".", "\\."), "u"));
  assert.match(
    error,
    /remove 'label' from every caller, then from this path's contract/u,
  );
  assert.match(error, /Contract revision lockstep/u);
});

test("renaming an input the contract still lists fails on the old name", () => {
  const { status, output } = check({
    base: { [REUSABLE]: BASE_REUSABLE },
    head: { [REUSABLE]: BASE_REUSABLE.replace("      label:", "      tag:") },
  });
  assert.equal(status, 1);
  const found = errors(output);
  assert.equal(found.length, 1, output);
  assert.match(found[0], /input 'label' was removed or renamed/u);
});

test("renaming a contracted secret fails on the old name", () => {
  const { status, output } = check({
    base: { [REUSABLE]: BASE_REUSABLE },
    head: {
      [REUSABLE]: BASE_REUSABLE.replace(
        "      APP_TOKEN:\n        required: true",
        "      APP_KEY:\n        required: false",
      ),
    },
  });
  assert.equal(status, 1);
  const found = errors(output);
  assert.equal(found.length, 1, output);
  assert.match(found[0], /secret 'APP_TOKEN' was removed or renamed/u);
});

test("adding a required input the contract does not list fails, naming it and the order", () => {
  const { status, output } = check({
    base: { [REUSABLE]: BASE_REUSABLE },
    head: { [REUSABLE]: withMode(true) },
  });
  assert.equal(status, 1);
  const found = errors(output);
  assert.equal(found.length, 1, output);
  assert.match(found[0], /required input 'mode' was added/u);
  assert.match(found[0], /Expand first: add 'mode' to this path's contract/u);
});

test("adding a required input the contract already lists passes", () => {
  const { status, output } = check({
    policyText: policy({ allowedInputs: ["runner", "label", "mode"] }),
    base: { [REUSABLE]: BASE_REUSABLE },
    head: { [REUSABLE]: withMode(true) },
  });
  assert.equal(status, 0, output);
  assert.deepEqual(errors(output), []);
});

test("making a listed-nowhere optional input required fails", () => {
  const { status, output } = check({
    base: { [REUSABLE]: withMode(false) },
    head: { [REUSABLE]: withMode(true) },
  });
  assert.equal(status, 1);
  assert.match(errors(output)[0], /required input 'mode' was added/u);
});

test("adding optional inputs and secrets the contract does not list passes with advisory warnings", () => {
  const { status, output } = check({
    base: { [REUSABLE]: BASE_REUSABLE },
    head: {
      [REUSABLE]: BASE_REUSABLE.replace(
        "    secrets:",
        "      mode:\n        type: string\n        required: false\n      depth:\n        type: number\n    secrets:",
      ).replace(
        "        required: true\n\njobs:",
        "        required: true\n      EXTRA_TOKEN:\n        required: false\n\njobs:",
      ),
    },
  });
  assert.equal(status, 0, output);
  assert.deepEqual(errors(output), []);
  const foundWarnings = warnings(output);
  assert.equal(foundWarnings.length, 3, output);
  assert.match(foundWarnings[0], /optional input 'mode' was added/u);
  assert.match(foundWarnings[0], /Contract revision lockstep/u);
  assert.match(foundWarnings[1], /optional input 'depth' was added/u);
  assert.match(
    foundWarnings[2],
    /optional secret 'EXTRA_TOKEN' was added, but the standards runner-policy contract does not list it in any secret map yet/u,
  );
  assert.match(
    output,
    /Checked 1 changed workflow file\(s\).*0 violation\(s\), 3 warning\(s\)/u,
  );
});

test("adding optional inputs and secrets already listed in the contract emits no warnings", () => {
  const { status, output } = check({
    policyText: policy({
      allowedInputs: ["runner", "label", "mode"],
      allowedSecrets: [
        { APP_TOKEN: "secrets.APP_TOKEN" },
        { APP_TOKEN: "secrets.APP_TOKEN", EXTRA_TOKEN: "secrets.EXTRA_TOKEN" },
      ],
    }),
    base: { [REUSABLE]: BASE_REUSABLE },
    head: {
      [REUSABLE]: withMode(false).replace(
        "        required: true\n\njobs:",
        "        required: true\n      EXTRA_TOKEN:\n        required: false\n\njobs:",
      ),
    },
  });
  assert.equal(status, 0, output);
  assert.deepEqual(errors(output), []);
  assert.deepEqual(warnings(output), []);
});

test("untouched pre-existing unlisted optional inputs do not warn on unrelated workflow edits", () => {
  const { status, output } = check({
    base: { [REUSABLE]: withMode(false) },
    head: { [REUSABLE]: withMode(false).replace("echo ok", "echo updated") },
  });
  assert.equal(status, 0, output);
  assert.deepEqual(errors(output), []);
  assert.deepEqual(warnings(output), []);
});

test("changing the type of a contracted input fails", () => {
  const { status, output } = check({
    base: { [REUSABLE]: BASE_REUSABLE },
    head: {
      [REUSABLE]: BASE_REUSABLE.replace(
        "      label:\n        type: string",
        "      label:\n        type: boolean",
      ),
    },
  });
  assert.equal(status, 1);
  const found = errors(output);
  assert.equal(found.length, 1, output);
  assert.match(
    found[0],
    /input 'label' changed type from 'string' to 'boolean'/u,
  );
  assert.match(found[0], /Contract revision lockstep/u);
});

test("changing the type of an unlisted input passes", () => {
  const { status, output } = check({
    policyText: policy({ allowedInputs: ["runner"] }),
    base: { [REUSABLE]: BASE_REUSABLE },
    head: {
      [REUSABLE]: BASE_REUSABLE.replace(
        "      label:\n        type: string",
        "      label:\n        type: boolean",
      ),
    },
  });
  assert.equal(status, 0, output);
  assert.deepEqual(errors(output), []);
  assert.deepEqual(warnings(output), []);
});

test("an unchanged reusable is skipped", () => {
  const { status, output } = check({
    base: { [REUSABLE]: BASE_REUSABLE, "README.md": "one\n" },
    head: { "README.md": "two\n" },
  });
  assert.equal(status, 0, output);
  assert.match(output, /Checked 0 changed workflow file\(s\)/u);
});

test("removing an input the contract does not list passes", () => {
  const { status, output } = check({
    policyText: policy({ allowedInputs: ["runner"] }),
    base: { [REUSABLE]: BASE_REUSABLE },
    head: { [REUSABLE]: WITHOUT_LABEL },
  });
  assert.equal(status, 0, output);
  assert.deepEqual(errors(output), []);
});

test("deleting a contracted reusable fails for each contracted entry", () => {
  const { status, output } = check({
    base: { [REUSABLE]: BASE_REUSABLE },
    head: { [REUSABLE]: null },
  });
  assert.equal(status, 1);
  assert.deepEqual(
    errors(output).map((line) => line.match(/(input|secret) '([^']+)'/u)[0]),
    ["input 'runner'", "input 'label'", "secret 'APP_TOKEN'"],
  );
});

test("a secret listed in any one of several secret maps still blocks its removal", () => {
  const { status, output } = check({
    policyText: policy({
      allowedSecrets: [{ APP_TOKEN: "secrets.APP_TOKEN" }, {}],
    }),
    base: { [REUSABLE]: BASE_REUSABLE },
    head: {
      [REUSABLE]: BASE_REUSABLE.replace(
        "    secrets:\n      APP_TOKEN:\n        required: true\n",
        "",
      ),
    },
  });
  assert.equal(status, 1);
  assert.match(errors(output)[0], /secret 'APP_TOKEN' was removed or renamed/u);
});

test("a new required secret must be in every secret map", () => {
  const head = BASE_REUSABLE.replace(
    "        required: true\n\njobs:",
    "        required: true\n      NEW_TOKEN:\n        required: true\n\njobs:",
  );
  const partial = check({
    policyText: policy({
      allowedSecrets: [
        { APP_TOKEN: "secrets.APP_TOKEN" },
        {
          APP_TOKEN: "secrets.APP_TOKEN",
          NEW_TOKEN: "secrets.NEW_TOKEN",
        },
      ],
    }),
    base: { [REUSABLE]: BASE_REUSABLE },
    head: { [REUSABLE]: head },
  });
  assert.equal(partial.status, 1);
  assert.match(
    errors(partial.output)[0],
    /required secret 'NEW_TOKEN' was added, but the standards runner-policy contract does not list it in every secret map/u,
  );
  const full = check({
    policyText: policy({
      allowedSecrets: {
        APP_TOKEN: "secrets.APP_TOKEN",
        NEW_TOKEN: "secrets.NEW_TOKEN",
      },
    }),
    base: { [REUSABLE]: BASE_REUSABLE },
    head: { [REUSABLE]: head },
  });
  assert.equal(full.status, 0, full.output);
});

test("unknown sibling fields in a contract entry are ignored", () => {
  const contract = {
    allowedSecretsUntil: "2026-12-31",
    allowedCallerPermissionsUntil: "2026-12-31",
    futureField: { anything: [1, 2] },
  };
  const blocked = check({
    policyText: policy(contract),
    base: { [REUSABLE]: BASE_REUSABLE },
    head: { [REUSABLE]: WITHOUT_LABEL },
  });
  assert.equal(blocked.status, 1, blocked.output);
  assert.match(
    errors(blocked.output)[0],
    /input 'label' was removed or renamed/u,
  );
  const allowed = check({
    policyText: policy({ ...contract, allowedInputs: ["runner"] }),
    base: { [REUSABLE]: BASE_REUSABLE },
    head: { [REUSABLE]: WITHOUT_LABEL },
  });
  assert.equal(allowed.status, 0, allowed.output);
});

test("a reusable with no contract entry is reported and passes", () => {
  const other = ".github/workflows/pr-uncontracted.yml";
  const { status, output } = check({
    base: { [other]: BASE_REUSABLE },
    head: { [other]: BASE_REUSABLE.replace("      label:", "      tag:") },
  });
  assert.equal(status, 0, output);
  assert.match(
    output,
    /::notice::.*pr-uncontracted\.yml: no runner-policy contract entry/u,
  );
});

test("standards' contract is checked at the resolved commit", () => {
  const { status, output, sha } = check({
    base: { [REUSABLE]: BASE_REUSABLE },
    head: { [REUSABLE]: WITHOUT_LABEL },
  });
  assert.equal(status, 1);
  assert.match(errors(output)[0], /input 'label' was removed or renamed/u);
  assert.match(
    output,
    new RegExp(
      `against melodic-software/standards components/runner-policy/policy.json at ${sha}`,
      "u",
    ),
  );
});

test("a leftover synced copy in the repository is ignored in favor of standards' contract", () => {
  const leftover = ".github/standards/runner-policy-contract/policy.json";
  const { status, output, sha } = check({
    base: {
      [REUSABLE]: BASE_REUSABLE,
      [leftover]: policy({ allowedInputs: ["runner"] }),
    },
    head: { [REUSABLE]: WITHOUT_LABEL },
  });
  assert.equal(status, 1);
  assert.match(errors(output)[0], /input 'label' was removed or renamed/u);
  assert.match(output, new RegExp(`policy\\.json at ${sha}`, "u"));
  assert.doesNotMatch(output, /runner-policy-contract/u);
});

test("with no contract in standards, the check fails with a named error", () => {
  const { status, output, sha } = check({
    policyText: null,
    base: { [REUSABLE]: BASE_REUSABLE },
    head: { [REUSABLE]: WITHOUT_LABEL },
  });
  assert.equal(status, 1);
  assert.deepEqual(errors(output), [
    `::error::runner-policy contract missing: melodic-software/standards at ${sha} has no components/runner-policy/policy.json.`,
  ]);
});

test("an unparsable policy file fails with a named error", () => {
  const { status, output } = check({
    policyText: "{ not json",
    base: { [REUSABLE]: BASE_REUSABLE },
    head: { [REUSABLE]: WITHOUT_LABEL },
  });
  assert.equal(status, 1);
  const found = errors(output);
  assert.equal(found.length, 1, output);
  assert.match(found[0], /^::error::runner-policy contract unparsable: /u);
});

test("a policy without approvedReusableWorkflowContracts fails with a named error", () => {
  const { status, output } = check({
    policyText: JSON.stringify({ schemaVersion: 5 }),
    base: { [REUSABLE]: BASE_REUSABLE },
    head: { [REUSABLE]: WITHOUT_LABEL },
  });
  assert.equal(status, 1);
  assert.match(
    errors(output)[0],
    /has no approvedReusableWorkflowContracts object/u,
  );
});
