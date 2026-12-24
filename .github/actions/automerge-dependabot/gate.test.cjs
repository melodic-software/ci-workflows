"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");

const {
  DEPENDABOT_ID,
  WEB_FLOW_ID,
  gateFailure,
  hasCleanAiVerdict,
  parseCommitMetadata,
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

const gate = (body) =>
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
    inputs: {
      publisherAllowlist: "[]",
      packageAutoMerge: "true",
      reviewOnly: "[]",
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

test("a clean verdict counts from the two review publishers and from nobody else", () => {
  const body = `<!-- automation-review-pull-request -->
<!-- automation-review-pull-request:v1 sha=${HEAD} outcome=pass code=pass security=pass code_findings=0 security_findings=0 -->`;
  const from = (login, text = body) => ({ user: { login }, body: text });
  const failed = body.replace("outcome=pass", "outcome=fail");
  for (const [comments, clean] of [
    [[from("github-actions[bot]")], true],
    [[from("melodic-automation-lanes[bot]")], true],
    [[from("melodic-automation-lanes")], false],
    [[from("melodic-standards-sync[bot]")], false],
    [[from("someone")], false],
    [[from("github-actions[bot]"), from("melodic-automation-lanes[bot]", failed)], false],
  ]) {
    assert.equal(hasCleanAiVerdict(comments, HEAD), clean, comments.at(-1).user.login);
  }
});
