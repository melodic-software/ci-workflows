"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const { parseCommitMetadata } = require("../actions/automerge-dependabot/gate.cjs");
const {
  CI_RULE,
  HEAD,
  QUEUE_RULE,
  pull,
  run,
} = require("../actions/automerge-dependabot/fleet-fixtures.cjs");

const SINGLE_MESSAGE = `build: bump actions/setup-dotnet in /.github/actions/dotnet-format

Bumps [actions/setup-dotnet](https://github.com/actions/setup-dotnet) from 6.0.0 to 6.1.0.
- [Release notes](https://github.com/actions/setup-dotnet/releases)
- [Commits](https://github.com/actions/setup-dotnet/compare/a98b56852c35b8e3190ac28c8c2271da59106c68...0f4a354dd5547a28c70b7853dbd95d5b67886e73)

---
updated-dependencies:
- dependency-name: actions/setup-dotnet
  dependency-version: 6.1.0
  dependency-type: direct:production
  update-type: version-update:semver-minor
...

Signed-off-by: dependabot[bot] <support@github.com>`;
const SINGLE_BRANCH =
  "dependabot/github_actions/dot-github/actions/dotnet-format/actions/setup-dotnet-6.1.0";
const SINGLE_TITLE =
  "build: bump actions/setup-dotnet from 6.0.0 to 6.1.0 in /.github/actions/dotnet-format";

const GROUP_MESSAGE = `build: bump the vendor-actions group across 2 directories with 1 update

Bumps the vendor-actions group with 1 update in the /.github/actions/dotnet-build directory: [actions/setup-dotnet](https://github.com/actions/setup-dotnet).
Bumps the vendor-actions group with 1 update in the /.github/actions/dotnet-format directory: [actions/setup-dotnet](https://github.com/actions/setup-dotnet).


Updates \`actions/setup-dotnet\` from 6.0.0 to 6.1.0
- [Release notes](https://github.com/actions/setup-dotnet/releases)

Updates \`actions/setup-dotnet\` from 6.0.0 to 6.1.0
- [Release notes](https://github.com/actions/setup-dotnet/releases)

---
updated-dependencies:
- dependency-name: actions/setup-dotnet
  dependency-version: 6.1.0
  dependency-type: direct:production
  update-type: version-update:semver-minor
  dependency-group: vendor-actions
- dependency-name: actions/setup-dotnet
  dependency-version: 6.1.0
  dependency-type: direct:production
  update-type: version-update:semver-minor
  dependency-group: vendor-actions
...

Signed-off-by: dependabot[bot] <support@github.com>`;
const GROUP_BRANCH =
  "dependabot/github_actions/dot-github/actions/dotnet-build/vendor-actions-90ffc3a31d";
const GROUP_TITLE = "build: bump the vendor-actions group across 2 directories with 1 update";
const GROUP_BODY =
  "Updates `actions/setup-dotnet` from 6.0.0 to 6.1.0\nUpdates `actions/setup-dotnet` from 6.0.0 to 6.1.0";

const SETUP_DOTNET = {
  dependencyName: "actions/setup-dotnet",
  updateType: "version-update:semver-minor",
  packageEcosystem: "github-actions",
  prevVersion: "6.0.0",
  newVersion: "6.1.0",
};

test("parseCommitMetadata reads a single update's versions from the Bumps line", () => {
  assert.deepEqual(parseCommitMetadata(SINGLE_MESSAGE, SINGLE_BRANCH), [SETUP_DOTNET]);
});

test("parseCommitMetadata reads a group's versions from its Updates lines", () => {
  assert.deepEqual(parseCommitMetadata(GROUP_MESSAGE, GROUP_BRANCH), [SETUP_DOTNET, SETUP_DOTNET]);
});

test("parseCommitMetadata takes the normalized ecosystem from the branch name", () => {
  const [update] = parseCommitMetadata(SINGLE_MESSAGE, "dependabot/npm_and_yarn/lefthook-2.1.0");
  assert.equal(update.packageEcosystem, "npm");
});

test("parseCommitMetadata computes the update type when the metadata has none", () => {
  const [update] = parseCommitMetadata(
    SINGLE_MESSAGE.replace("  update-type: version-update:semver-minor\n", "")
      .replace("from 6.0.0 to 6.1.0.", "from 6.0.0 to 7.0.0.")
      .replace("dependency-version: 6.1.0", "dependency-version: 7.0.0"),
    SINGLE_BRANCH,
  );
  assert.equal(update.updateType, "version-update:semver-major");
});

for (const [label, message, branch] of [
  ["no metadata block", "build: bump x\n\nBumps x from 1.0.0 to 1.0.1.", SINGLE_BRANCH],
  ["a branch outside dependabot/", SINGLE_MESSAGE, "feature/setup-dotnet-6.1.0"],
  [
    "an unknown line in the block",
    SINGLE_MESSAGE.replace("  update-type:", "  nested:\n    key: value\n  update-type:"),
    SINGLE_BRANCH,
  ],
  [
    "an unknown key",
    SINGLE_MESSAGE.replace("  update-type:", "  extra-key: x\n  update-type:"),
    SINGLE_BRANCH,
  ],
  [
    "a repeated key in one entry",
    SINGLE_MESSAGE.replace("  update-type:", "  dependency-name: actions/other\n  update-type:"),
    SINGLE_BRANCH,
  ],
  [
    "a block that does not open with updated-dependencies",
    SINGLE_MESSAGE.replace("updated-dependencies:", "other-dependencies:"),
    SINGLE_BRANCH,
  ],
]) {
  test(`parseCommitMetadata returns null for ${label}`, () => {
    assert.equal(parseCommitMetadata(message, branch), null);
  });
}

for (const [kind, message, ref, title, body] of [
  ["single", SINGLE_MESSAGE, SINGLE_BRANCH, SINGLE_TITLE, ""],
  ["grouped", GROUP_MESSAGE, GROUP_BRANCH, GROUP_TITLE, GROUP_BODY],
]) {
  test(`a ${kind} update with matching commit metadata enters the queue at its verified head`, async () => {
    const { counts, mutations } = await run({
      pulls: [pull(7, { title, body, head: { sha: HEAD, ref } })],
      message,
      rules: [CI_RULE, QUEUE_RULE],
    });
    assert.deepEqual(counts, { queued: 1, skipped: 0, failed: 0 });
    assert.deepEqual(mutations, [["enqueuePullRequest", "PR_7", HEAD]]);
  });
}
