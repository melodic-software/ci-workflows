"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");

const {
  DEPENDABOT_ID,
  WEB_FLOW_ID,
  gateFailure,
  parseCommitMetadata,
  readAiVerdicts,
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
});
