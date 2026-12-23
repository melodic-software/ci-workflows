"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

const load = (file) => import(pathToFileURL(path.join(__dirname, file)).href);
const REPOSITORY = "acme/demo";
const entry = (dependency, repository = REPOSITORY) => ({
  repository,
  ecosystem: "npm",
  directory: "/",
  dependency,
});
const policyWith = (reviewOnly) =>
  JSON.stringify({ autoMerge: { ecosystems: ["npm"], reviewOnly } });
const HEAD = "a".repeat(40);
/** A commit as Dependabot makes it through GitHub, by account id. */
const signedCommit = (message) => ({
  sha: HEAD,
  authorId: 49699333,
  committerId: 19864447,
  verified: true,
  verificationReason: "valid",
  message,
});

const commitFor = (...names) =>
  signedCommit(
    [
      "build: bump the npm group",
      "",
      "---",
      "updated-dependencies:",
      ...names.flatMap((name) => [
        `- dependency-name: ${name}`,
        "  dependency-type: direct:development",
      ]),
      "...",
    ].join("\n"),
  );

const PATCH = {
  dependencyType: "direct:development",
  updateType: "version-update:semver-patch",
};

/** The tier that the review workflow's two steps give a Dependabot pull request. */
async function tierOf({
  policy = policyWith([]),
  optIn = "true",
  data = {},
  config = {},
}) {
  const dir = makeTemporaryDirectory("review-only-");
  const at = (name) => path.join(dir, name);
  const write = (name, text) => {
    fs.mkdirSync(path.dirname(at(name)), { recursive: true });
    fs.writeFileSync(at(name), text);
  };
  write("automation.json", JSON.stringify({ schemaVersion: 1, ...config }));
  write("raw.tsv", "");
  write(
    "dependabot.json",
    JSON.stringify({
      repository: REPOSITORY,
      pr: {
        authorLogin: "dependabot[bot]",
        title: "Bump it",
        body: "",
        headSha: HEAD,
      },
      commits: [commitFor("left-pad")],
      commitsTruncated: false,
      ...data,
    }),
  );
  if (policy !== "") {
    write("standards/components/dependabot-policy/policy.json", policy);
  }
  const { runPrPayloadAction } = await load("stage-pr-payloads.mjs");
  runPrPayloadAction("dependabot-tier-payload", {
    DEPENDABOT_FILE: at("dependabot.json"),
    RAW_FILE: at("raw.tsv"),
    STANDARDS_DIR: at("standards"),
    STANDARDS_OPT_IN: optIn,
    PAYLOAD_FILE: at("payload.json"),
  });
  const { executeCommandAsync } = await load(
    "../actions/run-automation-core/cli.ts",
  );
  const { outputs } = await executeCommandAsync({
    command: "classify-dependabot-tier",
    workspaceDir: dir,
    payloadFile: at("payload.json"),
  });
  return outputs["dependabot-tier"];
}

test("a patch update is automatic only when the policy and the names can be read", async () => {
  assert.equal(await tierOf({ data: PATCH }), "auto-merge-candidate");
  for (const [name, options] of [
    ["no policy file", { policy: "" }],
    ["broken policy", { policy: "{" }],
    ["policy without the list", { policy: '{"autoMerge":{}}' }],
    ["policy with a broken entry", { policy: policyWith([{}]) }],
    ["repository without the standards", { optIn: "false" }],
    ["missing commits", { data: { ...PATCH, commitsTruncated: true } }],
    ["no commits", { data: { ...PATCH, commits: [] } }],
    [
      "another head",
      {
        data: {
          ...PATCH,
          commits: [{ ...commitFor("left-pad"), sha: "b".repeat(40) }],
        },
      },
    ],
  ]) {
    const tier = await tierOf({ data: PATCH, ...options });
    assert.equal(tier, "review-required", name);
  }
});

test("the names count only when every commit can be relied on", async () => {
  const good = commitFor("left-pad");
  const tierWith = (change) =>
    tierOf({
      data: { ...PATCH, commits: [good, { ...good, ...change }, good] },
    });
  assert.equal(await tierWith({}), "auto-merge-candidate");
  for (const [name, change] of [
    ["no names", { message: "Bump it" }],
    ["an empty name", { message: '- dependency-name: ""' }],
    ["another author", { authorId: 1 }],
    ["another committer", { committerId: 1 }],
    ["not verified", { verified: false }],
    ["another reason", { verificationReason: "unknown_key" }],
  ]) {
    assert.equal(await tierWith(change), "review-required", name);
  }
});

test("a dependency on the policy's review-only list is reviewed", async () => {
  for (const [name, reviewOnly, commits, expected] of [
    ["listed", [entry("yaml")], [commitFor("yaml")], "review-required"],
    [
      "listed, quoted and in another case",
      [entry("@Acme/CLI", "Acme/Demo")],
      [commitFor('"@acme/cli"')],
      "review-required",
    ],
    [
      "listed, second in a group",
      [entry("yaml")],
      [commitFor("left-pad", "yaml")],
      "review-required",
    ],
    [
      "listed, in a second commit",
      [entry("yaml")],
      [commitFor("left-pad"), commitFor("yaml")],
      "review-required",
    ],
    [
      "listed for another repository",
      [entry("yaml", "acme/other")],
      [commitFor("yaml")],
      "auto-merge-candidate",
    ],
  ]) {
    const tier = await tierOf({
      policy: policyWith(reviewOnly),
      data: { ...PATCH, commits },
    });
    assert.equal(tier, expected, name);
  }
});

test("a dependency on the repository's own review-only list is reviewed", async () => {
  const config = { dependabot: { reviewOnlyDependencies: ["left-pad"] } };
  assert.equal(await tierOf({ config, data: PATCH }), "review-required");
});

test("an update without a known type is reviewed, whatever the lists say", async () => {
  for (const options of [
    {},
    { policy: "" },
    { optIn: "false" },
    { policy: policyWith([entry("left-pad")]) },
  ]) {
    assert.equal(await tierOf(options), "manual-review");
  }
});

test("an update type that is not passed in counts as major", async () => {
  const pr = {
    authorLogin: "dependabot[bot]",
    title: "Bump left-pad from 1.0.0 to 2.0.0",
    headSha: HEAD,
    body: [
      "dependency-name: other",
      "dependency-type: direct:development",
      "update-type: version-update:semver-patch",
    ].join("\n"),
  };
  for (const [name, reviewOnly] of [
    ["not listed", []],
    ["listed", [entry("left-pad")]],
  ]) {
    const tier = await tierOf({ policy: policyWith(reviewOnly), data: { pr } });
    assert.equal(tier, "manual-review", name);
  }
});

const V3_POLICY = JSON.stringify({
  schemaVersion: 3,
  trustTiers: {
    own: {
      autoMergeUpdates: ["patch", "minor", "zero-minor"],
      skipAiReview: true,
      ecosystems: { npm: ["@melodic-software/*"] },
    },
    platform: {
      autoMergeUpdates: ["patch", "minor", "zero-minor"],
      skipAiReview: true,
      ecosystems: {
        npm: [
          "@anthropic-ai/*",
          "@modelcontextprotocol/*",
          "@playwright/*",
          "typescript",
        ],
      },
    },
    ecosystem: {
      autoMergeUpdates: ["patch", "minor", "zero-minor"],
      skipAiReview: true,
      ecosystems: { npm: ["@biomejs/*"] },
    },
    community: {
      autoMergeUpdates: [],
      skipAiReview: false,
    },
  },
  autoMerge: {
    ecosystems: ["npm"],
    reviewOnly: [entry("@microsoft/tui-test")],
  },
});

test("signed commit metadata classifies grouped Dependabot bumps without payload updateType", async () => {
  const pr = {
    authorLogin: "dependabot[bot]",
    title: "chore(deps): bump the npm-platform group with 2 updates",
    body: "",
    headSha: HEAD,
    headRef: "dependabot/npm_and_yarn/npm-platform-1234",
  };
  const platformGroup = signedCommit(
    [
      "chore(deps): bump the npm-platform group",
      "",
      "Updates `@modelcontextprotocol/sdk` from 1.32.2 to 1.32.3",
      "Updates `typescript` from 7.0.2 to 7.1.2",
      "",
      "---",
      "updated-dependencies:",
      '- dependency-name: "@modelcontextprotocol/sdk"',
      "  dependency-version: 1.32.3",
      "  dependency-type: direct:production",
      "  update-type: version-update:semver-patch",
      "- dependency-name: typescript",
      "  dependency-version: 7.1.2",
      "  dependency-type: direct:development",
      "  update-type: version-update:semver-minor",
      "...",
    ].join("\n"),
  );
  const prodPlatformMinor = signedCommit(
    [
      "chore(deps): bump @modelcontextprotocol/sdk",
      "",
      "Updates `@modelcontextprotocol/sdk` from 1.32.2 to 1.33.0",
      "",
      "---",
      "updated-dependencies:",
      '- dependency-name: "@modelcontextprotocol/sdk"',
      "  dependency-version: 1.33.0",
      "  dependency-type: direct:production",
      "  update-type: version-update:semver-minor",
      "...",
    ].join("\n"),
  );
  const communityPatch = signedCommit(
    [
      "chore(deps): bump left-pad",
      "",
      "---",
      "updated-dependencies:",
      "- dependency-name: left-pad",
      "  dependency-version: 1.3.1",
      "  dependency-type: direct:development",
      "  update-type: version-update:semver-patch",
      "...",
    ].join("\n"),
  );
  const reviewOnlyPatch = signedCommit(
    [
      "chore(deps): bump @microsoft/tui-test",
      "",
      "---",
      "updated-dependencies:",
      '- dependency-name: "@microsoft/tui-test"',
      "  dependency-version: 0.1.2",
      "  dependency-type: direct:production",
      "  update-type: version-update:semver-patch",
      "...",
    ].join("\n"),
  );
  const mixedMajorGroup = signedCommit(
    [
      "chore(deps): bump the npm-platform group",
      "",
      "---",
      "updated-dependencies:",
      '- dependency-name: "@anthropic-ai/claude-code"',
      "  dependency-version: 2.1.353",
      "  dependency-type: direct:development",
      "  update-type: version-update:semver-patch",
      "- dependency-name: typescript",
      "  dependency-version: 8.0.0",
      "  dependency-type: direct:development",
      "  update-type: version-update:semver-major",
      "...",
    ].join("\n"),
  );
  const zeroToOneBump = signedCommit(
    [
      "chore(deps): bump @playwright/cli",
      "",
      "Updates `@playwright/cli` from 0.1.27 to 1.0.0",
      "",
      "---",
      "updated-dependencies:",
      '- dependency-name: "@playwright/cli"',
      "  dependency-version: 1.0.0",
      "  dependency-type: direct:development",
      "  update-type: version-update:semver-minor",
      "...",
    ].join("\n"),
  );
  for (const [name, commit, expected] of [
    ["grouped platform patch and minor", platformGroup, "auto-merge-candidate"],
    ["production platform minor", prodPlatformMinor, "auto-merge-candidate"],
    ["community patch", communityPatch, "review-required"],
    ["review-only patch", reviewOnlyPatch, "review-required"],
    ["group with a major", mixedMajorGroup, "manual-review"],
    ["zero-to-one minor", zeroToOneBump, "manual-review"],
  ]) {
    assert.equal(
      await tierOf({ policy: V3_POLICY, data: { pr, commits: [commit] } }),
      expected,
      name,
    );
  }

  assert.equal(
    await tierOf({
      policy: V3_POLICY,
      data: { pr: { ...pr, headRef: "" }, commits: [platformGroup] },
    }),
    "review-required",
  );
});

test("dependabot-tier-payload policyError names both automation.json and docs/conventions/source-control.yaml", async () => {
  const dir = makeTemporaryDirectory("dependabot-policy-error-");
  const at = (name) => path.join(dir, name);
  fs.writeFileSync(
    at("dependabot.json"),
    JSON.stringify({ repository: REPOSITORY }),
  );
  fs.writeFileSync(at("raw.tsv"), "");
  const { runPrPayloadAction } = await load("stage-pr-payloads.mjs");
  runPrPayloadAction("dependabot-tier-payload", {
    DEPENDABOT_FILE: at("dependabot.json"),
    RAW_FILE: at("raw.tsv"),
    STANDARDS_DIR: "",
    STANDARDS_OPT_IN: "false",
    PAYLOAD_FILE: at("payload.json"),
  });
  const payload = JSON.parse(fs.readFileSync(at("payload.json"), "utf8"));
  assert.equal(
    payload.policyError,
    "automation.json (conventions.standardsRepository) / docs/conventions/source-control.yaml does not opt into melodic-software/standards",
  );
});
