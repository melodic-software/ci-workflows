"use strict";

const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

const SCRIPT = path.join(__dirname, "check-workflow-call-surface.cjs");
const OWNER = "melodic-software";
const REPOSITORY = `${OWNER}/ci-workflows`;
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

/** BASE_REUSABLE whose job declares `permissions`, given as `scope: access` lines. */
const withPermissions = (...permissions) =>
  BASE_REUSABLE.replace(
    "    steps:",
    `    permissions:\n${permissions.map((entry) => `      ${entry}\n`).join("")}    steps:`,
  );
/** A workflow whose one job calls `uses`, with `permissions` as `scope: access` lines. */
const callerOf = (uses, ...permissions) =>
  `on: push\npermissions: {}\njobs:\n  call:\n    permissions:\n${permissions.map((entry) => `      ${entry}\n`).join("")}    uses: ${uses}\n    with:\n      runner: x\n    secrets: inherit\n`;

function policy(contract, approvedActionContracts = {}) {
  return JSON.stringify({
    schemaVersion: 5,
    approvedActionContracts,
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

const gitEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
};

function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    env: gitEnv,
    stdio: "pipe",
    encoding: "utf8",
  }).trim();
}

function write(root, file, content) {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), content);
}

const standardsRepositories = new Map();

function standardsRepository(policyText) {
  const known = standardsRepositories.get(policyText);
  if (known) return known;
  const root = makeTemporaryDirectory("surface-standards-");
  git(root, ["init", "-q", "-b", "main"]);
  git(root, ["config", "uploadpack.allowAnySHA1InWant", "true"]);
  write(root, "README.md", "standards\n");
  if (policyText !== null) {
    write(root, "components/runner-policy/policy.json", policyText);
  }
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "standards"]);
  const repository = { root, sha: git(root, ["rev-parse", "HEAD"]) };
  standardsRepositories.set(policyText, repository);
  return repository;
}

function standards(policyText) {
  const { root, sha } = standardsRepository(policyText);
  return {
    sha,
    env: {
      RUNNER_TEMP: makeTemporaryDirectory("surface-runner-"),
      STANDARDS_REF: "main",
      STANDARDS_URL: `file://${root}`,
    },
  };
}

/**
 * An environment where `gh` lists this repository and each public repository
 * named in `callers` (name to files, or null for one that cannot be cloned),
 * and where GitHub clone URLs lead to local repositories.
 */
function github(callers) {
  const root = makeTemporaryDirectory("surface-github-");
  const list = [
    [REPOSITORY, false],
    [`${OWNER}/secret`, true],
    ...Object.keys(callers).map((name) => [`${OWNER}/${name}`, false]),
  ].map(([full_name, isPrivate], id) => ({
    id,
    full_name,
    visibility: isPrivate ? "private" : "public",
    archived: false,
    default_branch: "main",
  }));
  write(root, "list.json", JSON.stringify([list]));
  write(
    root,
    "bin/gh",
    `#!/usr/bin/env bash\ncase "$*" in *orgs/*) cat '${root}/list.json' ;; *) echo '[[]]' ;; esac\n`,
  );
  fs.chmodSync(path.join(root, "bin/gh"), 0o755);
  for (const [name, files] of Object.entries(callers)) {
    if (files === null) continue;
    const directory = path.join(root, OWNER, `${name}.git`);
    for (const [file, content] of Object.entries(files)) {
      write(directory, file, content);
    }
    git(directory, ["init", "-q", "-b", "main"]);
    git(directory, ["add", "-A"]);
    git(directory, ["commit", "-q", "-m", "caller"]);
  }
  return {
    PATH: `${path.join(root, "bin")}:${process.env.PATH}`,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `url.file://${root}/.insteadOf`,
    GIT_CONFIG_VALUE_0: "https://github.com/",
  };
}

/**
 * Commit `base`, then `head` on top, and run the check from the head against
 * a standards repository holding `policyText` and the public `callers`.
 */
function check({ base, head, policyText = policy(), callers = {}, env = {} }) {
  const upstream = standards(policyText);
  const root = makeTemporaryDirectory("surface-");
  git(root, ["init", "-q", "-b", "main"]);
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
    env: {
      ...process.env,
      GITHUB_STEP_SUMMARY: "",
      ...github(callers),
      ...upstream.env,
      ...env,
    },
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

test("a reusable that opens with a document-start marker is compared", () => {
  const { status, output } = check({
    base: { [REUSABLE]: BASE_REUSABLE },
    head: { [REUSABLE]: `---\n${WITHOUT_LABEL}` },
  });
  assert.equal(status, 1);
  const found = errors(output);
  assert.equal(found.length, 1, output);
  assert.match(found[0], /input 'label' was removed or renamed/u);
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
    /Checked 1 changed workflow or action file\(s\).*0 violation\(s\), 3 warning\(s\)/u,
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
  assert.match(output, /Checked 0 changed workflow or action file\(s\)/u);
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

test("a policy that lacks either kind of contract fails with a named error", () => {
  for (const missing of [
    "approvedReusableWorkflowContracts",
    "approvedActionContracts",
  ]) {
    const { [missing]: _, ...rest } = JSON.parse(policy());
    const { status, output } = check({
      policyText: JSON.stringify(rest),
      base: { [REUSABLE]: BASE_REUSABLE },
      head: { [REUSABLE]: `${BASE_REUSABLE}# edited\n` },
    });
    assert.equal(status, 1);
    assert.match(
      errors(output)[0],
      new RegExp(`has no ${missing} object`, "u"),
    );
  }
});

test("adding a permission the contract does not list fails, naming it and the changeover", () => {
  const { status, output } = check({
    policyText: policy({
      allowedCallerPermissions: { contents: "write" },
    }),
    base: { [REUSABLE]: withPermissions("contents: write") },
    head: { [REUSABLE]: withPermissions("contents: write", "issues: read") },
  });
  assert.equal(status, 1);
  const [error, ...rest] = errors(output);
  assert.deepEqual(rest, []);
  assert.match(error, new RegExp(KEY.replaceAll(".", "\\."), "u"));
  assert.match(error, /permission 'issues: read' was added or raised/u);
  assert.match(error, /components\/runner-policy\/policy\.json/u);
  assert.match(
    error,
    /beside the old allowedCallerPermissions map and set allowedCallerPermissionsUntil/u,
  );
  assert.match(error, /"Contract revision lockstep", step 3/u);
});

test("raising a permission from read to write fails until the contract lists write", () => {
  const raise = (contents) =>
    check({
      policyText: policy({
        allowedCallerPermissions: { contents, issues: "write" },
      }),
      base: { [REUSABLE]: withPermissions("contents: read") },
      head: { [REUSABLE]: withPermissions("contents: write") },
    });
  const blocked = raise("read");
  assert.equal(blocked.status, 1);
  assert.match(
    errors(blocked.output)[0],
    /permission 'contents: write' was added or raised/u,
  );
  const allowed = raise("write");
  assert.equal(allowed.status, 0, allowed.output);
});

test("a new permission must be in every caller permission map", () => {
  const add = (...maps) =>
    check({
      policyText: policy({ allowedCallerPermissions: maps }),
      base: { [REUSABLE]: withPermissions("contents: read") },
      head: {
        [REUSABLE]: withPermissions("contents: read", "id-token: write"),
      },
    });
  const updated = { contents: "read", "id-token": "write" };
  const partial = add({ contents: "read", issues: "write" }, updated);
  assert.equal(partial.status, 1);
  assert.match(
    errors(partial.output)[0],
    /permission 'id-token: write' was added or raised, but the standards runner-policy contract does not list it in every allowedCallerPermissions map/u,
  );
  const full = add(updated, { ...updated, issues: "write" });
  assert.equal(full.status, 0, full.output);
});

test("minimumCallerPermissions grants a new read, and the message names the missing field", () => {
  const add = (permission, minimumCallerPermissions) =>
    check({
      policyText: policy({ minimumCallerPermissions }),
      base: { [REUSABLE]: withPermissions("contents: read") },
      head: { [REUSABLE]: withPermissions("contents: read", permission) },
    });
  const listed = add("issues: read", { contents: "read", issues: "read" });
  assert.equal(listed.status, 0, listed.output);
  const read = add("issues: read", { contents: "read" });
  assert.equal(read.status, 1);
  assert.match(
    errors(read.output)[0],
    /Callers first: grant 'issues: read' in every caller, add it to minimumCallerPermissions/u,
  );
  const write = add("issues: write", { contents: "read", issues: "read" });
  assert.equal(write.status, 1);
  assert.match(
    errors(write.output)[0],
    /add an allowedCallerPermissions map with 'issues: write'/u,
  );
});

test("a permission only the workflow level requests is checked", () => {
  const { status, output } = check({
    policyText: policy({ minimumCallerPermissions: { contents: "read" } }),
    base: { [REUSABLE]: withPermissions("contents: read") },
    head: {
      [REUSABLE]: withPermissions("contents: read").replace(
        "\njobs:",
        "\npermissions:\n  issues: read\n\njobs:",
      ),
    },
  });
  assert.equal(status, 1);
  assert.match(errors(output)[0], /permission 'issues: read' was added/u);
});

test("a permissions shorthand is not compared scope by scope and fails", () => {
  const { status, output } = check({
    policyText: policy({ allowedCallerPermissions: { contents: "write" } }),
    base: { [REUSABLE]: withPermissions("contents: write") },
    head: {
      [REUSABLE]: BASE_REUSABLE.replace(
        "    steps:",
        "    permissions: read-all\n    steps:",
      ),
    },
  });
  assert.equal(status, 1);
  assert.match(errors(output)[0], /'read-all: write'/u);
});

test("an unlisted permission that is unchanged or lowered passes", () => {
  const { status, output } = check({
    policyText: policy({ minimumCallerPermissions: { contents: "read" } }),
    base: { [REUSABLE]: withPermissions("issues: write", "checks: read") },
    head: { [REUSABLE]: withPermissions("issues: read", "checks: read") },
  });
  assert.equal(status, 0, output);
  assert.deepEqual(errors(output), []);
});

test("a contract that lists no permissions blocks an existing reusable, not a new one", () => {
  const add = (base) =>
    check({
      base: { [REUSABLE]: base },
      head: { [REUSABLE]: withPermissions("contents: read") },
    });
  const existing = add(BASE_REUSABLE);
  assert.equal(existing.status, 1);
  assert.match(
    errors(existing.output)[0],
    /permission 'contents: read' was added or raised/u,
  );
  const added = add(null);
  assert.equal(added.status, 0, added.output);
});

test("a new reusable requesting more than its contract lists fails", () => {
  const { status, output } = check({
    policyText: policy({ allowedCallerPermissions: { contents: "write" } }),
    base: { [REUSABLE]: null },
    head: { [REUSABLE]: withPermissions("contents: write", "checks: read") },
  });
  assert.equal(status, 1);
  const found = errors(output);
  assert.equal(found.length, 1, output);
  assert.match(
    found[0],
    /add 'checks: read' to every allowedCallerPermissions map in this path's contract .*step 4/u,
  );
});

test("a new reusable with no contract entry fails only when a call here grants too little", () => {
  const added = ".github/workflows/_new.yml";
  const caller = ".github/workflows/on-push.yml";
  const add = (files) =>
    check({
      base: { "README.md": "one\n" },
      head: { [added]: withPermissions("issues: read"), ...files },
    });
  const uncalled = add({});
  assert.equal(uncalled.status, 0, uncalled.output);
  assert.match(uncalled.output, /_new\.yml: no runner-policy contract entry/u);
  for (const uses of [`$/${added}`, `${REPOSITORY}/${added}@main`]) {
    const short = add({ [caller]: callerOf(uses, "contents: read") });
    assert.equal(short.status, 1, short.output);
    const [error, ...rest] = errors(short.output);
    assert.deepEqual(rest, []);
    assert.match(
      error,
      /_new\.yml: it asks for permission 'issues: read', which the calling job does not grant; this would break 1 caller\(s\) on main: melodic-software\/ci-workflows \.github\/workflows\/on-push\.yml/u,
    );
    const enough = add({ [caller]: callerOf(uses, "issues: write") });
    assert.equal(enough.status, 0, enough.output);
  }
  const workflowLevel = callerOf(`$/${added}`, "issues: read")
    .replace("permissions: {}", "permissions:\n  issues: read")
    .replace("    permissions:\n      issues: read\n", "");
  const inherited = add({ [caller]: workflowLevel });
  assert.equal(inherited.status, 0, inherited.output);
});

test("a contracted reusable still fails when an untouched call here grants too little", () => {
  const caller = ".github/workflows/on-push.yml";
  const { status, output } = check({
    policyText: policy({
      minimumCallerPermissions: { contents: "read", issues: "read" },
    }),
    base: {
      [REUSABLE]: withPermissions("contents: read"),
      [caller]: callerOf(`$/${REUSABLE}`, "contents: read"),
    },
    head: { [REUSABLE]: withPermissions("contents: read", "issues: read") },
  });
  assert.equal(status, 1);
  const found = errors(output);
  assert.equal(found.length, 1, output);
  assert.match(
    found[0],
    /would break 1 caller\(s\) on main: .* \.github\/workflows\/on-push\.yml/u,
  );
});

test("a caller's read-all or write-all grants every scope at that access", () => {
  const add = (shorthand, permission) =>
    check({
      policyText: policy({
        allowedCallerPermissions: { contents: "read", issues: "write" },
      }),
      base: { [REUSABLE]: withPermissions("contents: read") },
      head: {
        [REUSABLE]: withPermissions("contents: read", permission),
        ".github/workflows/caller.yml": `name: Caller\non: push\npermissions: ${shorthand}\njobs:\n  call:\n    uses: $/${REUSABLE}\n    with:\n      runner: x\n    secrets: inherit\n`,
      },
    });
  const write = add("write-all", "issues: write");
  assert.equal(write.status, 0, write.output);
  const read = add("read-all", "issues: read");
  assert.equal(read.status, 0, read.output);
  const short = add("read-all", "issues: write");
  assert.equal(short.status, 1);
  assert.match(
    errors(short.output)[0],
    /'issues: write', which the calling job does not grant/u,
  );
});

test("when standards cannot be read, the check fails and says to rerun", () => {
  const { status, output } = check({
    base: { [REUSABLE]: BASE_REUSABLE },
    head: { [REUSABLE]: WITHOUT_LABEL },
    env: { STANDARDS_REF: "no-such-branch" },
  });
  assert.equal(status, 1);
  assert.match(
    output,
    /::error::runner-policy contract missing: melodic-software\/standards could not be checked out, so nothing was compared; rerun this job/u,
  );
  assert.doesNotMatch(output, /was removed or renamed/u);
});

const ACTION = ".github/actions/greet/action.yml";
const greet = (input) =>
  `name: Greet\ndescription: d\ninputs:\n  ${input}:\n    description: d\nruns:\n  using: composite\n  steps: []\n`;
const GREETER = `on: push\njobs:\n  greet:\n    runs-on: x\n    steps:\n      - uses: ${REPOSITORY}/.github/actions/greet@main\n        with:\n          name: a\n`;

test("a change that breaks a public caller fails, names it and gives the order", () => {
  const { status, output } = check({
    base: { [ACTION]: greet("name") },
    head: { [ACTION]: greet("who") },
    callers: { app: { ".github/workflows/hi.yml": GREETER } },
  });
  assert.equal(status, 1, output);
  assert.deepEqual(errors(output), [
    `::error::${ACTION}: it does not accept input 'name'; this would break 1 caller(s) on main: ${OWNER}/app .github/workflows/hi.yml`,
  ]);
  assert.match(output, /keep the old way working in this pull request/u);
  assert.doesNotMatch(output, /secret/u);
});

test("a change that breaks an action call listed in standards fails; one that keeps it passes", () => {
  const action = ({ inputs = ["name"], outputs = ["text"], required = "" }) =>
    `name: Greet\ndescription: d\ninputs:\n${inputs.map((name) => `  ${name}: { description: d, required: ${name === required} }\n`).join("")}outputs:\n${outputs.map((name) => `  ${name}: { description: d, value: x }\n`).join("")}runs:\n  using: composite\n  steps: []\n`;
  const listed = {
    [`${REPOSITORY}/${path.dirname(ACTION)}`]: {
      allowedInputs: ["name"],
      allowedOutputs: ["text"],
    },
  };
  for (const [after, problem] of [
    [null, "the file is gone"],
    [action({ inputs: ["who"] }), "it does not accept input 'name'"],
    [action({ outputs: ["size"] }), "it has no output 'text'"],
    [
      action({ inputs: ["name", "who"], required: "who" }),
      "it requires input 'who'",
    ],
    [action({ inputs: ["name", "who"], outputs: ["text", "size"] })],
    [action({ required: "name" })],
  ]) {
    const { status, output } = check({
      policyText: policy({}, listed),
      base: { [ACTION]: action({}) },
      head: { [ACTION]: after },
    });
    assert.equal(status, problem ? 1 : 0, output);
    assert.deepEqual(
      errors(output),
      problem
        ? [
            `::error::${ACTION}: ${problem}; this would break 1 caller(s) on main: ${OWNER}/standards components/runner-policy/policy.json`,
          ]
        : [],
    );
  }
});

function brokenGh() {
  const root = makeTemporaryDirectory("surface-gh-");
  write(root, "gh", "#!/usr/bin/env bash\necho 'HTTP 502' >&2\nexit 1\n");
  fs.chmodSync(path.join(root, "gh"), 0o755);
  return root;
}

test("a caller source that cannot be read fails the check and names it", () => {
  const change = {
    base: { [ACTION]: greet("name") },
    head: {
      [ACTION]: greet("name").replace("description: d", "description: e"),
    },
  };
  const unreadable = [
    [{ callers: { app: null } }, "melodic-software/app"],
    [
      { callers: { app: { ".github/workflows/hi.yml": `${GREETER}\t: [` } } },
      "melodic-software/app .github/workflows/hi.yml",
    ],
    [
      { env: { PATH: `${brokenGh()}:${process.env.PATH}` } },
      "the public repositories of melodic-software",
    ],
  ];
  for (const [setup, source] of unreadable) {
    const { status, output } = check({ ...change, ...setup });
    assert.equal(status, 1, output);
    assert.ok(
      output.includes(
        `::error::caller check could not read ${source}, so this change is not proven safe for the callers; rerun this job`,
      ),
      output,
    );
  }
});
