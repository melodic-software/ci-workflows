"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const path = require("node:path");
const { test } = require("node:test");

const { RULES, findListedPath, isPathList, readPathRules } = require("./merge-paths.cjs");

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const ROOT = path.resolve(__dirname, "../../..");
const FULL_NAME = "melodic-software/ci-workflows";

function reader(contents = {}) {
  return {
    rest: {
      repos: {
        getContent: async ({ path: file, ref }) => {
          const data = contents[`${ref}:${file}`];
          if (data === undefined) {
            throw Object.assign(new Error("missing"), { status: 404 });
          }
          return { data };
        },
      },
    },
  };
}

async function listed(files, { fullName = FULL_NAME, contents } = {}) {
  const github = reader(contents);
  const target = { github, repo: {}, branch: "main" };
  const rules = await readPathRules({ ...target, fullName, isPublic: true });
  const commits = { mergeBase: BASE, headSha: HEAD };
  return findListedPath({ ...target, ...commits, files, rules });
}
const file = (filename, previous_filename) => ({ filename, previous_filename });

test("each pattern of a public repository is valid, and those of this one match a file", () => {
  const tracked = execFileSync("git", ["ls-files"], { cwd: ROOT, encoding: "utf8" }).split("\n");
  for (const list of Object.values(RULES.repositories)) {
    assert.ok(isPathList(list));
  }
  const { owner, session } = RULES.repositories[FULL_NAME];
  for (const pattern of [...owner, ...session]) {
    assert.ok(
      tracked.some((name) => path.matchesGlob(name, pattern)),
      pattern,
    );
  }
});

test("the names in the public path list are of public repositories", () => {
  assert.deepEqual(Object.keys(RULES.repositories), [
    "melodic-software/ci-workflows",
    "melodic-software/standards",
  ]);
});

test("a listed path is found by its old and its new name, in any letter case of the repository", async () => {
  const code = "packages/automation-core/src/shared/a/b.ts";
  const expected = { path: code, group: "session" };
  assert.deepEqual(await listed([file("README.md"), file(code)]), expected);
  assert.deepEqual(await listed([file("moved.ts", code)]), expected);
  assert.deepEqual(
    await listed([file(code)], { fullName: "Melodic-Software/CI-Workflows" }),
    expected,
  );
  assert.equal(await listed([file("README.md")]), null);
  assert.equal(await listed([file(`${code}x/../y`.slice(9))]), null);
});

test("the central job leaves the files beside the list of trusted accounts to a session", async () => {
  const beside = "components/trusted-actors/trusted-actors.schema.json";
  assert.deepEqual(await listed([file(beside)], { fullName: "melodic-software/standards" }), {
    path: beside,
    group: "session",
  });
});

test("the central job leaves what the sync writes into other repositories to a session", async () => {
  for (const name of [
    "distribution/sync-manifest.yml",
    "distribution/dest-paths.json",
    "distribution/sync-manifest.mjs",
    "components/runner-policy/policy.json",
    "components/workflow-contracts/policy.json",
    "components/pr-unblock/on-pull-request-unblock.yml",
    "components/shared-files/fetch-shared-files.mjs",
    "components/red-main-recovery/README.md",
    ".github/workflows/maintenance-sync-standards.yml",
  ]) {
    assert.deepEqual(await listed([file(name)], { fullName: "melodic-software/standards" }), {
      path: name,
      group: "session",
    });
  }
});

test("a file that waits for the owner wins over one a session may merge", async () => {
  const owner = "components/trusted-actors/trusted-actors.json";
  assert.deepEqual(
    await listed([file("components/pr-review/x.yml"), file(owner)], {
      fullName: "melodic-software/standards",
    }),
    { path: owner, group: "owner" },
  );
});

test("only the list of trusted accounts waits for the owner in a public repository", () => {
  const lists = [RULES.everyRepository, ...Object.values(RULES.repositories)];
  assert.deepEqual(
    lists.flatMap(({ owner }) => owner),
    ["components/trusted-actors/trusted-actors.json"],
  );
});

for (const name of [
  ".github/merge-paths.json",
  "docs/review/policy.md",
  "docs/review/code-review.md",
  "docs/review/security-review.md",
  "docs/review/merge-risk-classifier.md",
  "REVIEW.md",
  "review-policy.md",
  "src/a/REVIEW-POLICY.md",
  ".github/CODEOWNERS",
  ".github/version-bump/policy.yaml",
  ".github/workflows/_ci.yml",
  ".github/workflows/on-pull-request-review.yml",
  ".github/workflows/pr-check-contract.yml",
  ".github/workflows/pr-require-checks.yml",
]) {
  test(`every repository holds a change to ${name}`, async () => {
    const expected = { path: name, group: "session" };
    assert.deepEqual(await listed([file(name)], { fullName: "acme/app" }), expected);
    assert.deepEqual(await listed([file(name)]), expected);
  });
}

test("the central job leaves every review rule that the review itself reports to a session", async () => {
  const { detectPolicySelfEdit } = await import("#automation-core/capabilities/policy-cascade");
  for (const name of [
    "docs/review/a/b.md",
    "standards/review/a.md",
    "standards/process/autonomy-boundaries.md",
    "REVIEW.md",
    "REVIEW-POLICY.md",
    "a/REVIEW-POLICY.md",
    "CODEOWNERS",
    ".github/CODEOWNERS",
    "docs/CODEOWNERS",
    "docs/conventions/source-control.yaml",
  ]) {
    assert.equal(detectPolicySelfEdit([name]).policySelfEdit, true, name);
    assert.deepEqual(await listed([file(name)], { fullName: "acme/app" }), {
      path: name,
      group: "session",
    });
  }
});

test("a session merges a change of the list of fetched files or of its starter", async () => {
  for (const name of ["shared-files.json", "app/shared-files.json", "shared-files.mjs"]) {
    assert.deepEqual(await listed([file(name)], { fullName: "acme/app" }), {
      path: name,
      group: "session",
    });
  }
});

test("no repository repeats a path that holds everywhere", () => {
  const shared = Object.values(RULES.everyRepository).flat();
  for (const [name, { owner, session }] of Object.entries(RULES.repositories)) {
    const repeated = [...owner, ...session].filter((entry) => shared.includes(entry));
    assert.deepEqual(repeated, [], name);
  }
});

const settings = (before, after, name = "automation.json") => ({
  fullName: "acme/app",
  contents: {
    ...(before === undefined ? {} : { [`${BASE}:${name}`]: before }),
    ...(after === undefined ? {} : { [`${HEAD}:${name}`]: after }),
  },
});
const review = (enabled, extra = {}) =>
  JSON.stringify({ stages: { "code-review": { enabled } }, ...extra });

for (const [label, before, after, held] of [
  ["a switched-off review", review(true), review(false), true],
  ["a removed file", review(true), undefined, true],
  ["a new file with review settings", undefined, review(true), true],
  ["an unreadable file", review(true), "{", true],
  [
    "a changed classifier",
    review(true),
    review(true, { reviewPolicy: { riskConfidence: 1 } }),
    true,
  ],
  [
    "a changed merge contract",
    review(true),
    review(true, { checks: { prContract: { enforceHoldLabel: false } } }),
    true,
  ],
  [
    "another check setting",
    review(true),
    review(true, { checks: { runChecks: { typos: false } } }),
    false,
  ],
  [
    "a switched-off secret scan",
    review(true),
    review(true, { checks: { runChecks: { gitleaks: false } } }),
    true,
  ],
  [
    "a workflow scan that only warns",
    review(true),
    review(true, { checks: { runChecks: { workflowPolicies: "advisory" } } }),
    true,
  ],
  [
    "a switched-off vulnerability scan",
    review(true),
    review(true, { checks: { staticAnalysis: { tools: { "osv-scanner": { enabled: false } } } } }),
    true,
  ],
  [
    "another analysis setting",
    review(true),
    review(true, { checks: { staticAnalysis: { tools: { biome: { mode: "auto" } } } } }),
    false,
  ],
  ["another layout", review(true), `${review(true)}\n`, false],
]) {
  test(`${label} in automation.json ${held ? "is left to a session" : "does not hold"}`, async () => {
    const options = settings(before, after);
    assert.deepEqual(
      await listed([file("automation.json")], options),
      held ? { path: "automation.json", group: "session" } : null,
    );
  });
}

test("both places of the settings file are left to a session when a review is switched off", async () => {
  const { CONFIG_PROBE_CANDIDATES } = await import("../run-automation-core/commands/shared.ts");
  assert.deepEqual(RULES.automationSettings.paths, [...CONFIG_PROBE_CANDIDATES]);
  for (const name of CONFIG_PROBE_CANDIDATES) {
    const held = { path: name, group: "session" };
    for (const [before, after, expected] of [
      [undefined, review(false), held],
      [review(true), undefined, held],
      [review(true), `${review(true)}\n`, null],
    ]) {
      assert.deepEqual(
        await listed([file("README.md"), file(name)], settings(before, after, name)),
        expected,
      );
    }
  }
});

for (const [label, before, after, held] of [
  ["uses", "", "jobs:\n  a:\n    environment: production\n", true],
  ["used", "jobs:\n  a:\n    environment:\n      name: x\n", "", true],
  ["hides", "", 'jobs:\n  a:\n    "environ\\u006dent": production\n', true],
  ["does not use", "", "jobs:\n  a:\n    runs-on: x\n", false],
]) {
  test(`a workflow that ${label} an environment ${held ? "is held" : "is not held"}`, async () => {
    const name = ".github/workflows/any.yml";
    const contents = { [`${BASE}:${name}`]: before, [`${HEAD}:${name}`]: after };
    const expected = held ? { path: name, group: "session" } : null;
    assert.deepEqual(await listed([file(name)], { contents }), expected);
    assert.deepEqual(await listed([file(name)], { contents, fullName: "acme/app" }), expected);
  });
}
