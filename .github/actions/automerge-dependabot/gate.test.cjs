"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");

const {
  DEPENDABOT_ID,
  WEB_FLOW_ID,
  gateFailure,
  parseCommitMetadata,
  readAiVerdicts,
  runReviewEvent,
} = require("./gate.cjs");

const HEAD = "a".repeat(40);
const metadata = (type, ...updates) => `
---
updated-dependencies:
${updates
  .map(
    ([name, version]) => `- dependency-name: ${name}
  dependency-version: ${version}
  dependency-type: direct:production
  update-type: version-update:semver-${type}`,
  )
  .join("\n")}
...

Signed-off-by: dependabot[bot] <support@github.com>`;
const GROUP = `build: Bump Example.Api and Example.Yaml

Bumps Example.Api from 3.1.0 to 3.1.1
Bumps Example.Yaml from 18.1.0 to 18.1.1
${metadata("patch", ["Example.Api", "3.1.1"], ["Example.Yaml", "18.1.1"])}`;
const SINGLE = `build: Bump Example.Api from 17.1.0 to 18.0.0
${metadata("major", ["Example.Api", "18.0.0"])}`;
const updated = (name, from, to) =>
  `Updated [${name}](https://github.com/example/${name}) from ${from} to ${to}.\n`;
const GROUP_BODY =
  updated("Example.Api", "3.1.0", "3.1.1") + updated("Example.Yaml", "18.1.0", "18.1.1");

const versions = (message) =>
  parseCommitMetadata(message, "dependabot/nuget/nuget-0123abcd").map(
    ({ dependencyName, prevVersion, newVersion }) => [dependencyName, prevVersion, newVersion],
  );

const TRUST_TIER = { autoMergeUpdates: [], majorGate: "ai-review", ecosystems: {} };
const REVIEW_TIERS = {
  own: TRUST_TIER,
  platform: TRUST_TIER,
  ecosystem: TRUST_TIER,
  community: { ...TRUST_TIER, nonMajorGate: "ai-review" },
};

for (const [label, inputs, expected] of [
  [
    "the policy ecosystem list precedes review-only matching",
    { ecosystems: ["npm"] },
    "yaml is a pip update, which the policy's autoMerge.ecosystems leaves out",
  ],
  ["v2 checks review-only before package auto-merge", {}, "yaml is a review-only dependency"],
  [
    "v3 checks package auto-merge before review-only",
    { trustTiers: REVIEW_TIERS },
    "yaml is a package update and this repository turned package auto-merge off",
  ],
  [
    "v3 checks semver before review-only",
    { trustTiers: REVIEW_TIERS, packageAutoMerge: "true" },
    "yaml is not a patch, minor, or major semver update",
  ],
]) {
  test(label, async () => {
    const failure = await gateFailure({
      pr: { user: { id: DEPENDABOT_ID } },
      updates: [{ dependencyName: "yaml", packageEcosystem: "pip" }],
      inputs: { publisherAllowlist: "[]", reviewOnly: '["yaml"]', ...inputs },
    });
    assert.equal(failure, expected);
  });
}

test("a successful review run without a listed PR finds the Dependabot head in its title", async () => {
  const pulls = { list: Symbol("list"), listCommits: Symbol("listCommits") };
  const calls = [];
  await runReviewEvent({
    github: {
      rest: { pulls },
      paginate: async (route, params) => {
        calls.push([route, params.pull_number]);
        if (route === pulls.listCommits) return [];
        return [
          { number: 1, user: { id: 1 }, head: { sha: HEAD } },
          { number: 2, state: "open", user: { id: DEPENDABOT_ID }, head: { sha: HEAD } },
        ];
      },
    },
    context: {
      repo: { owner: "example", repo: "demo" },
      payload: {
        workflow_run: {
          conclusion: "success",
          head_sha: "b".repeat(40),
          head_branch: "main",
          display_title: `Dependabot review ${HEAD}`,
        },
      },
    },
    env: {},
    core: { notice: () => {} },
  });
  assert.deepEqual(calls, [
    [pulls.list, undefined],
    [pulls.listCommits, 2],
  ]);
});

const gate = (body, review) =>
  gateFailure({
    pr: {
      user: { id: DEPENDABOT_ID },
      title: "build: Bump Example.Api and Example.Yaml",
      body,
      head: { sha: HEAD },
    },
    updates: parseCommitMetadata(GROUP, "dependabot/nuget/nuget-0123abcd"),
    listCommits: async () => [
      {
        sha: HEAD,
        author: { id: DEPENDABOT_ID },
        committer: { id: WEB_FLOW_ID },
        commit: { verification: { verified: true, reason: "valid" } },
      },
    ],
    listComments: async () => review?.comments,
    proveReview: async () => review?.proof,
    inputs: {
      publisherAllowlist: "[]",
      packageAutoMerge: "true",
      reviewOnly: "[]",
      ...(review && { trustTiers: REVIEW_TIERS }),
      ...(review?.verdictAuthors !== undefined && { verdictAuthors: review.verdictAuthors }),
    },
  });

test("the versions of a NuGet group come from its plain Bumps lines", () => {
  assert.deepEqual(versions(GROUP), [
    ["Example.Api", "3.1.0", "3.1.1"],
    ["Example.Yaml", "18.1.0", "18.1.1"],
  ]);
});

test("the versions of one NuGet update come from the commit subject", () => {
  assert.deepEqual(versions(SINGLE), [["Example.Api", "17.1.0", "18.0.0"]]);
});

test("two Bumps lines that disagree about one name give no version", () => {
  const message = GROUP.replace(
    "Bumps Example.Yaml",
    "Bumps Example.Api from 1.0.0 to 3.1.1\nBumps Example.Yaml",
  );
  assert.equal(versions(message)[0][1], "");
});

test("a NuGet group whose text matches its metadata passes", async () => {
  assert.equal(await gate(GROUP_BODY), "");
});

for (const [label, body] of [
  ["names another version", GROUP_BODY.replace("3.1.1", "3.2.0")],
  ["leaves an update out", updated("Example.Api", "3.1.0", "3.1.1")],
  ["names one update more", GROUP_BODY + updated("Example.Extra", "1.0.0", "1.0.1")],
]) {
  test(`a NuGet group is refused when its text ${label}`, async () => {
    assert.match(await gate(body), /table and Updates lines|metadata does not/u);
  });
}

const VERDICT = `<!-- automation-review-pull-request -->
<!-- automation-review-pull-request:v1 sha=${HEAD} outcome=pass code=pass security=pass code_findings=0 security_findings=0 -->`;
const FAILED = VERDICT.replace("outcome=pass", "outcome=fail");
const comment = (login, body) => ({ user: { login }, body });

for (const login of ["github-actions[bot]", "melodic-automation-lanes[bot]", "someone"]) {
  test(`a clean verdict comment of ${login} releases nothing without a proven review`, async () => {
    const comments = [comment(login, VERDICT)];
    assert.match(await gate(GROUP_BODY, { comments, proof: "no run" }), /verdict: no run$/u);
    assert.equal(await gate(GROUP_BODY, { comments, proof: "" }), "");
  });
}

test("a proven review needs no comment, and a verdict that is not clean stops it", async () => {
  assert.equal(await gate(GROUP_BODY, { comments: [], proof: "" }), "");
  for (const login of ["github-actions[bot]", "melodic-automation-lanes[bot]"]) {
    const comments = [comment(login, VERDICT), comment(login, FAILED)];
    assert.match(await gate(GROUP_BODY, { comments, proof: "" }), /comment .* is not clean$/u);
  }
  const comments = [comment("someone", FAILED)];
  assert.equal(await gate(GROUP_BODY, { comments, proof: "" }), "");
});

test("boundary-injected verdictAuthors scopes AI verdict comments to a synthetic org bot", async () => {
  const syntheticAuthors = '["acme-lanes[bot]"]';
  assert.equal(
    readAiVerdicts([comment("acme-lanes[bot]", VERDICT)], HEAD, syntheticAuthors).length,
    1,
  );
  assert.equal(
    readAiVerdicts([comment("melodic-automation-lanes[bot]", VERDICT)], HEAD, syntheticAuthors)
      .length,
    0,
  );
  assert.match(
    await gate(GROUP_BODY, {
      comments: [comment("acme-lanes[bot]", FAILED)],
      proof: "",
      verdictAuthors: syntheticAuthors,
    }),
    /comment .* is not clean$/u,
  );
  assert.equal(
    await gate(GROUP_BODY, {
      comments: [comment("melodic-automation-lanes[bot]", FAILED)],
      proof: "",
      verdictAuthors: syntheticAuthors,
    }),
    "",
  );
  assert.match(
    await gate(GROUP_BODY, {
      comments: [comment("acme-lanes[bot]", VERDICT)],
      proof: "",
      verdictAuthors: '["acme-lanes[bot]"',
    }),
    /verdict-authors input is not a JSON array of strings/u,
  );
  assert.throws(
    () => readAiVerdicts([comment("acme-lanes[bot]", VERDICT)], HEAD, '["acme-lanes[bot]"'),
    /verdict-authors input is not a JSON array of strings/u,
  );
});

test("policyReviewOnly enforces repository, ecosystem, directory, and dependency scope", async () => {
  const pkgUpdate = {
    dependencyName: "yaml",
    updateType: "version-update:semver-patch",
    packageEcosystem: "pip",
    prevVersion: "1.0.0",
    newVersion: "1.0.1",
  };
  const baseParams = {
    pr: {
      user: { id: DEPENDABOT_ID },
      title: "build: bump yaml from 1.0.0 to 1.0.1",
      body: "Updates `yaml` from 1.0.0 to 1.0.1",
      head: { sha: HEAD },
    },
    updates: [pkgUpdate],
    listCommits: async () => [
      {
        sha: HEAD,
        author: { id: DEPENDABOT_ID },
        committer: { id: WEB_FLOW_ID },
        commit: { verification: { verified: true, reason: "valid" } },
      },
    ],
    listComments: async () => [],
    proveReview: async () => "no review",
  };
  const ecoMismatch = await gateFailure({
    ...baseParams,
    inputs: {
      publisherAllowlist: "[]",
      packageAutoMerge: "true",
      reviewOnly: "[]",
      repository: "melodic-software/demo",
      policyReviewOnly: [
        {
          repository: "melodic-software/demo",
          ecosystem: "npm",
          directory: "/",
          dependency: "yaml",
        },
      ],
    },
  });
  assert.equal(ecoMismatch, "", "npm reviewOnly entry must not match pip update");

  const dirMismatch = await gateFailure({
    ...baseParams,
    inputs: {
      publisherAllowlist: "[]",
      packageAutoMerge: "true",
      reviewOnly: "[]",
      repository: "melodic-software/demo",
      changedFilePaths: ["pyproject.toml"],
      policyReviewOnly: [
        {
          repository: "melodic-software/demo",
          ecosystem: "pip",
          directory: "/services/api",
          dependency: "yaml",
        },
      ],
    },
  });
  assert.equal(dirMismatch, "", "directory-scoped reviewOnly entry must not match root update");

  const exactMatch = await gateFailure({
    ...baseParams,
    inputs: {
      publisherAllowlist: "[]",
      packageAutoMerge: "true",
      reviewOnly: "[]",
      repository: "melodic-software/demo",
      changedFilePaths: ["services/api/pyproject.toml"],
      policyReviewOnly: [
        {
          repository: "melodic-software/demo",
          ecosystem: "pip",
          directory: "/services/api",
          dependency: "yaml",
        },
      ],
    },
  });
  assert.match(exactMatch, /yaml is a review-only dependency/u);

  const humanTier = await gateFailure({
    ...baseParams,
    inputs: {
      publisherAllowlist: "[]",
      packageAutoMerge: "true",
      reviewOnly: "[]",
      repository: "melodic-software/demo",
      trustTiers: {
        community: { autoMergeUpdates: [], majorGate: "human", nonMajorGate: "human" },
      },
      policyReviewOnly: [
        { repository: "melodic-software/demo", ecosystem: "pip", directory: "/", dependency: "*" },
      ],
    },
  });
  assert.match(humanTier, /yaml is a community update requiring human review/u);
});

test("runEvent fails closed on update.directory and matches real pulls.listFiles paths for reviewOnly", async () => {
  const { runEvent } = require("./gate.cjs");
  const makePolicy = (reviewOnly) =>
    JSON.stringify({
      autoMerge: {
        publishers: { "actions/*": { tier: "auto" } },
        ecosystems: ["github-actions", "npm", "nuget"],
        reviewOnly,
      },
      fastTrack: { "github-actions": ["actions/*"], own: [] },
    });

  const runWithFiles = async ({ updates, reviewOnly, files }) => {
    const notices = [];
    const armed = [];
    const listCommits = Symbol("listCommits");
    const listFiles = files === undefined ? undefined : Symbol("listFiles");
    await runEvent({
      github: {
        rest: {
          pulls: {
            listCommits,
            ...(listFiles ? { listFiles } : {}),
          },
          repos: {
            getContent: async (params) => {
              if (params.path === "automation.json") {
                throw Object.assign(new Error("Not Found"), { status: 404 });
              }
              return { data: "standards_repository: melodic-software/standards\n" };
            },
          },
        },
        paginate: async (route) => {
          if (route === listFiles) return files;
          return [
            {
              sha: HEAD,
              author: { id: DEPENDABOT_ID },
              committer: { id: WEB_FLOW_ID },
              commit: { verification: { verified: true, reason: "valid" } },
            },
          ];
        },
        graphql: async () => {
          armed.push(true);
          return {};
        },
      },
      context: {
        repo: { owner: "melodic-software", repo: "demo" },
        payload: {
          pull_request: {
            number: 9,
            node_id: "PR_9",
            user: { id: DEPENDABOT_ID },
            title: "build: bump dep",
            body: updates
              .map(
                (u) => `Updates \`${u.dependencyName}\` from ${u.prevVersion} to ${u.newVersion}`,
              )
              .join("\n"),
            head: { sha: HEAD },
            base: { ref: "main", sha: "b".repeat(40) },
            auto_merge: null,
          },
        },
      },
      core: { notice: (m) => notices.push(m), info: () => {}, warning: () => {} },
      env: {
        SENDER_ID: String(DEPENDABOT_ID),
        METADATA_OUTCOME: "success",
        UPDATED_DEPENDENCIES_JSON: JSON.stringify(updates),
        PUBLISHER_ALLOWLIST: "",
        PACKAGE_AUTO_MERGE: "true",
        REVIEW_ONLY_DEPENDENCIES: "[]",
      },
      readStandards: () => ({ text: makePolicy(reviewOnly) }),
    });
    return { notices, armed };
  };

  const dotGithubNoFiles = await runWithFiles({
    updates: [
      {
        dependencyName: "actions/checkout",
        packageEcosystem: "github_actions",
        updateType: "version-update:semver-patch",
        prevVersion: "4.0.0",
        newVersion: "4.0.1",
        directory: "/dot-github/actions/x",
      },
    ],
    reviewOnly: [
      {
        repository: "melodic-software/demo",
        ecosystem: "github-actions",
        directory: "/",
        dependency: "actions/checkout",
      },
    ],
    files: undefined,
  });
  assert.equal(dotGithubNoFiles.armed.length, 0);
  assert.match(dotGithubNoFiles.notices[0], /actions\/checkout is a review-only dependency/u);

  const groupedHeld = await runWithFiles({
    updates: [
      {
        dependencyName: "yaml",
        packageEcosystem: "npm_and_yarn",
        updateType: "version-update:semver-patch",
        prevVersion: "2.0.0",
        newVersion: "2.0.1",
        directory: "/",
      },
    ],
    reviewOnly: [
      {
        repository: "melodic-software/demo",
        ecosystem: "npm",
        directory: "/services/api",
        dependency: "yaml",
      },
    ],
    files: [{ filename: "package.json" }, { filename: "services/api/package.json" }],
  });
  assert.equal(groupedHeld.armed.length, 0);
  assert.match(groupedHeld.notices[0], /yaml is a review-only dependency/u);

  const rootOnlyAllowed = await runWithFiles({
    updates: [
      {
        dependencyName: "yaml",
        packageEcosystem: "npm_and_yarn",
        updateType: "version-update:semver-patch",
        prevVersion: "2.0.0",
        newVersion: "2.0.1",
        directory: "/",
      },
    ],
    reviewOnly: [
      {
        repository: "melodic-software/demo",
        ecosystem: "npm",
        directory: "/services/api",
        dependency: "yaml",
      },
    ],
    files: [{ filename: "package.json" }],
  });
  assert.equal(rootOnlyAllowed.armed.length, 1);
  assert.deepEqual(rootOnlyAllowed.notices, []);

  const nugetNestedHeld = await runWithFiles({
    updates: [
      {
        dependencyName: "Example.Api",
        packageEcosystem: "nuget",
        updateType: "version-update:semver-patch",
        prevVersion: "1.0.0",
        newVersion: "1.0.1",
        directory: "/",
      },
    ],
    reviewOnly: [
      {
        repository: "melodic-software/demo",
        ecosystem: "nuget",
        directory: "/",
        dependency: "Example.Api",
      },
    ],
    files: [{ filename: "src/App/App.csproj" }],
  });
  assert.equal(nugetNestedHeld.armed.length, 0);
  assert.match(nugetNestedHeld.notices[0], /Example\.Api is a review-only dependency/u);
});

test("parseCommitMetadata infers updateType for SemVer versions carrying build metadata", () => {
  const message = [
    "build: bump Example.Tool from 1.0.0+build.1 to 1.0.1+build.2",
    "",
    "Bumps Example.Tool from 1.0.0+build.1 to 1.0.1+build.2.",
    "",
    "---",
    "updated-dependencies:",
    "- dependency-name: Example.Tool",
    "  dependency-version: 1.0.1+build.2",
    "...",
  ].join("\n");
  const updates = parseCommitMetadata(message, "dependabot/nuget/example-tool-1.0.1");
  assert.equal(updates?.[0]?.updateType, "version-update:semver-patch");
});

test("gateFailure lazily fetches listFiles so queue and reconcile match runEvent directory scoping", async () => {
  let listed = 0;
  const base = {
    pr: {
      user: { id: DEPENDABOT_ID },
      title: "build: bump yaml from 2.0.0 to 2.0.1",
      body: "Updates `yaml` from 2.0.0 to 2.0.1",
      head: { sha: HEAD },
    },
    updates: [
      {
        dependencyName: "yaml",
        packageEcosystem: "npm",
        updateType: "version-update:semver-patch",
        prevVersion: "2.0.0",
        newVersion: "2.0.1",
      },
    ],
    listCommits: async () => [
      {
        sha: HEAD,
        author: { id: DEPENDABOT_ID },
        committer: { id: WEB_FLOW_ID },
        commit: { verification: { verified: true, reason: "valid" } },
      },
    ],
    listComments: async () => [],
    proveReview: async () => "no review",
    inputs: {
      publisherAllowlist: "[]",
      packageAutoMerge: "true",
      reviewOnly: "[]",
      repository: "melodic-software/demo",
      policyReviewOnly: [
        {
          repository: "melodic-software/demo",
          ecosystem: "npm",
          directory: "/services/api",
          dependency: "yaml",
        },
      ],
    },
  };
  const rootAllowed = await gateFailure({
    ...base,
    listFiles: async () => {
      listed += 1;
      return [{ filename: "package.json" }];
    },
  });
  assert.equal(rootAllowed, "");
  assert.equal(listed, 1);

  const nestedHeld = await gateFailure({
    ...base,
    listFiles: async () => [{ filename: "services/api/sub/package.json" }],
  });
  assert.match(nestedHeld, /yaml is a review-only dependency/u);
});
