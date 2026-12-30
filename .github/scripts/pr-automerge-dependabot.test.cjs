"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const {
  BASE,
  DEPENDABOT_ID,
  HEAD,
  NAMES_STANDARDS,
  assertSkipped,
  dependabotCommit,
  update,
  updatesBody,
} = require("./pr-automerge-dependabot-fixtures.cjs");
const { NO_GIT_CONFIG } = require("./git-fixtures.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

const actionDir = path.join(__dirname, "..", "actions", "automerge-dependabot");
const {
  SOURCE_CONTROL_PATH,
  STANDARDS_POLICY_PATH,
  gateAtBase,
  gateFailure,
  readStandardsPolicy,
  resolvePolicyInputs,
  standardsNamed,
} = require(path.join(actionDir, "gate.cjs"));

Object.assign(process.env, NO_GIT_CONFIG);
const SYNCED_COPY_PATH = ".github/standards/dependabot-policy/policy.json";
const foreignHead = { ...dependabotCommit(), author: { id: 12345 } };
const commitVerifiedAs = (verification) => ({ ...dependabotCommit(), commit: { verification } });
const NARROWED_ALLOWLIST = '["actions/*","github/*"]';

async function runGate({
  updates = [update("actions/checkout", "version-update:semver-patch")],
  authorId = DEPENDABOT_ID,
  commits = [dependabotCommit()],
  title = "build: bump the vendor-actions group across 1 directory",
  body = updatesBody(updates),
  packageAutoMerge = "true",
  reviewOnly = "[]",
  publisherAllowlist = "",
  policy = policyText(),
  standardsPolicy = { text: policy },
  baseSourceControl = NAMES_STANDARDS,
  baseSourceControlError = undefined,
  baseSyncedCopy = undefined,
  standardsEnv = undefined,
  proveReview = () => assert.fail("this update asks for no review"),
} = {}) {
  const policyReads = [];
  const standardsReads = [];
  const getContent = async (params) => {
    policyReads.push(params);
    if (params.path === SOURCE_CONTROL_PATH && baseSourceControlError) throw baseSourceControlError;
    const data = {
      [SOURCE_CONTROL_PATH]: baseSourceControl,
      [SYNCED_COPY_PATH]: baseSyncedCopy,
    }[params.path];
    if (data === undefined || data === null) {
      throw Object.assign(new Error("Not Found"), { status: 404 });
    }
    return { data };
  };
  const reason = await gateAtBase({
    github: { rest: { repos: { getContent } } },
    context: { repo: { owner: "melodic-software", repo: "example" } },
    pr: {
      number: 7,
      user: { id: authorId },
      title,
      body,
      head: { sha: HEAD },
      base: { sha: BASE },
    },
    env: {
      PUBLISHER_ALLOWLIST: publisherAllowlist,
      PACKAGE_AUTO_MERGE: packageAutoMerge,
      REVIEW_ONLY_DEPENDENCIES: reviewOnly,
      ...standardsEnv,
    },
    readStandards: standardsEnv
      ? readStandardsPolicy
      : (readEnv) => {
          standardsReads.push(readEnv);
          return standardsPolicy;
        },
    updates,
    listCommits: async () => commits,
    proveReview,
  });
  return { reason, policyReads, standardsReads };
}

test("a narrowed allowlist skips a publisher it leaves out", async () => {
  assertSkipped(
    await runGate({
      updates: [update("anthropics/claude-code-action", "version-update:semver-patch")],
      publisherAllowlist: NARROWED_ALLOWLIST,
    }),
    /anthropics\/claude-code-action is not an allowlisted publisher/u,
  );
});

test("a narrowed allowlist still passes a publisher it keeps", async () => {
  const { reason } = await runGate({
    updates: [update("github/codeql-action", "version-update:semver-minor")],
    publisherAllowlist: NARROWED_ALLOWLIST,
  });
  assert.equal(reason, "");
});

for (const malformed of [
  "not json",
  '{"actions/*":true}',
  '"actions/*"',
  '["actions/*",""]',
  '["actions/*",7]',
]) {
  test(`a malformed publisher-allowlist ${JSON.stringify(malformed)} refuses every update`, async () => {
    assertSkipped(
      await runGate({ publisherAllowlist: malformed }),
      /the publisher-allowlist input is not a JSON array of non-empty globs/u,
    );
  });
}

const tier = (autoMergeUpdates, ecosystems) => ({
  autoMergeUpdates,
  majorGate: "human-review",
  nonMajorGate: "human-review",
  skipAiReview: true,
  ecosystems,
});
const NO_OWN_PUBLISHER = { own: tier(["patch", "minor", "zero-minor"], {}) };
const policyText = ({ trustTiers, ecosystems, reviewOnly } = {}) =>
  JSON.stringify({
    schemaVersion: 3,
    trustTiers: {
      own: tier(["patch", "minor", "zero-minor"], { "github-actions": ["melodic-software/*"] }),
      platform: tier(["patch", "minor"], {
        "github-actions": ["actions/*", "github/*", "anthropics/*"],
      }),
      ecosystem: tier(["patch", "minor"], { npm: ["*"], pip: ["*"], uv: ["*"], nuget: ["*"] }),
      community: tier([]),
      ...trustTiers,
    },
    autoMerge: {
      ecosystems: ecosystems ?? ["github-actions", "npm", "pip", "uv", "nuget"],
      reviewOnly: reviewOnly ?? [],
    },
  });

test("the standards repository comes from the base commit's automation.json or source-control.yaml, never the head", async () => {
  const { policyReads } = await runGate({ baseSyncedCopy: policyText() });
  assert.deepEqual(
    policyReads.map(({ path: p, ref }) => ({ path: p, ref })),
    [
      { path: "automation.json", ref: BASE },
      { path: "docs/conventions/source-control.yaml", ref: BASE },
    ],
  );
});

test("the standards policy's own tier passes an own action", async () => {
  const { reason, policyReads, standardsReads } = await runGate({
    updates: [update("melodic-software/ci-workflows", "version-update:semver-patch")],
  });
  assert.equal(policyReads.length, 2);
  assert.equal(standardsReads.length, 1);
  assert.equal(reason, "");
});

test("a leftover synced copy at the base is ignored in favor of the standards policy", async () => {
  const { reason, standardsReads } = await runGate({
    updates: [update("melodic-software/ci-workflows", "version-update:semver-patch")],
    baseSyncedCopy: policyText(),
    policy: policyText({ trustTiers: NO_OWN_PUBLISHER }),
  });
  assert.equal(standardsReads.length, 1);
  assert.match(
    reason,
    /melodic-software\/ci-workflows is a community update requiring human review/u,
  );
});

test("with no readable standards policy, every update is refused, a synced copy notwithstanding", async () => {
  const result = await runGate({
    baseSyncedCopy: policyText(),
    standardsPolicy: { failure: "the standards policy could not be read" },
  });
  assert.match(result.reason, /the standards policy could not be read/u);
});

for (const [label, baseSourceControl] of [
  ["no source-control.yaml", null],
  ["no standards_repository", "convention: conventional\n"],
  ["another standards repository", "standards_repository: other/standards\n"],
]) {
  test(`a base with ${label} reads no policy and refuses every update`, async () => {
    const result = await runGate({
      baseSourceControl,
      baseSyncedCopy: policyText(),
    });
    assert.equal(result.standardsReads.length, 0);
    assert.match(
      result.reason,
      /docs\/conventions\/source-control\.yaml names .*, not melodic-software\/standards, so no dependabot policy is read/u,
    );
  });
}

test("with the standards policy, an own action's major still goes to a person", async () => {
  assertSkipped(
    await runGate({
      updates: [
        update("melodic-software/ci-workflows", "version-update:semver-major", "github_actions", {
          newVersion: "2.0.0",
        }),
      ],
    }),
    /melodic-software\/ci-workflows is a major update requiring human review/u,
  );
});

const PSSA = "melodic-software/ci-workflows/.github/actions/psscriptanalyzer";
const ownMinor = (versions = {}) =>
  update(PSSA, "version-update:semver-minor", "github_actions", {
    prevVersion: "0.39.8",
    newVersion: "0.74.0",
    ...versions,
  });
const OWN_ALLOWLIST = '["actions/*","github/*","anthropics/*","melodic-software/*"]';
const vendorMinorBelowOne = update("actions/checkout", "version-update:semver-minor", undefined, {
  prevVersion: "0.3.0",
  newVersion: "0.4.0",
});
const VENDOR_HELD = /actions\/checkout is a platform update requiring human review/u;
const OWN_UNTRUSTED = /psscriptanalyzer is a community update requiring human review/u;
const OWN_MAJOR = /psscriptanalyzer is a major update requiring human review/u;

test("with the standards policy, an own action's minor below 1.0 passes", async () => {
  const { reason } = await runGate({ updates: [ownMinor()] });
  assert.equal(reason, "");
});

test("a caller's allowlist gives no trust that the policy's tiers leave out", async () => {
  assertSkipped(
    await runGate({
      updates: [ownMinor()],
      publisherAllowlist: OWN_ALLOWLIST,
      policy: policyText({ trustTiers: NO_OWN_PUBLISHER }),
    }),
    OWN_UNTRUSTED,
  );
});

test("a vendor action's minor below 1.0 is skipped when its tier leaves zero-minor out", async () => {
  assertSkipped(await runGate({ updates: [vendorMinorBelowOne] }), VENDOR_HELD);
});

test("with the standards policy, an own action's move to 1.0 still goes to a person", async () => {
  assertSkipped(
    await runGate({
      updates: [
        ownMinor({
          updateType: "version-update:semver-major",
          prevVersion: "0.74.0",
          newVersion: "1.0.0",
        }),
      ],
    }),
    OWN_MAJOR,
  );
  assertSkipped(
    await runGate({ updates: [ownMinor({ prevVersion: "0.74.0", newVersion: "1.0.0" })] }),
    OWN_MAJOR,
  );
});

test("a group with an own and a vendor minor below 1.0 is skipped for the vendor's", async () => {
  assertSkipped(await runGate({ updates: [ownMinor(), vendorMinorBelowOne] }), VENDOR_HELD);
});

test("trust tiers come only from the standards policy, never the caller's inputs", async () => {
  const caller = {
    publisherAllowlist: OWN_ALLOWLIST,
    packageAutoMerge: "true",
    reviewOnly: "[]",
    trustTiers: JSON.parse(policyText()).trustTiers,
  };
  const repository = "melodic-software/example";
  assert.match(
    resolvePolicyInputs(caller, undefined, repository).failure,
    /is not a readable dependabot policy/u,
    "no policy text resolves no inputs",
  );
  const policy = policyText({ trustTiers: NO_OWN_PUBLISHER });
  const { inputs } = resolvePolicyInputs(caller, policy, repository);
  assert.deepEqual(inputs.trustTiers, JSON.parse(policy).trustTiers);
  assert.match(
    await gateFailure({
      pr: { user: { id: DEPENDABOT_ID } },
      updates: [ownMinor()],
      listCommits: () => assert.fail("the gate refuses before reading commits"),
      inputs,
    }),
    OWN_UNTRUSTED,
  );
});

test("with the standards policy, a publisher in no tier is refused", async () => {
  assertSkipped(
    await runGate({ updates: [update("example/action", "version-update:semver-patch")] }),
    /example\/action is a community update requiring human review/u,
  );
});

test("a caller's narrowed allowlist wins over the standards policy", async () => {
  for (const name of ["melodic-software/ci-workflows", "anthropics/claude-code-action"]) {
    assertSkipped(
      await runGate({
        updates: [update(name, "version-update:semver-patch")],
        publisherAllowlist: NARROWED_ALLOWLIST,
      }),
      new RegExp(`${name.replace("/", "\\/")} is not an allowlisted publisher`, "u"),
    );
  }
});

for (const [label, policy] of [
  ["not JSON", "{"],
  [
    "of version 2, without trustTiers",
    JSON.stringify({
      schemaVersion: 2,
      fastTrack: { "github-actions": ["actions/*"], own: ["melodic-software/*"] },
      autoMerge: {
        publishers: { "actions/*": { tier: "auto" } },
        ecosystems: ["github-actions"],
        reviewOnly: [],
      },
    }),
  ],
  ["without a community tier", policyText({ trustTiers: { community: undefined } })],
  [
    "without autoMerge.ecosystems",
    JSON.stringify({ ...JSON.parse(policyText()), autoMerge: { reviewOnly: [] } }),
  ],
  [
    "with a non-list tier",
    policyText({
      trustTiers: { own: tier(["patch"], { "github-actions": "melodic-software/*" }) },
    }),
  ],
]) {
  test(`a standards policy ${label} refuses every update`, async () => {
    const result = await runGate({ policy });
    assert.match(
      result.reason,
      /is not a readable dependabot policy \(trustTiers, autoMerge\.ecosystems, reviewOnly\)/u,
    );
  });
}

test("a base source-control.yaml the API cannot return refuses every update", async () => {
  const baseSourceControlError = Object.assign(new Error("Server Error"), { status: 500 });
  const result = await runGate({ baseSourceControlError });
  assert.equal(result.standardsReads.length, 0);
  assert.match(result.reason, /could not be read at the base: Server Error/u);
});

test("the standards policy's autoMerge.ecosystems leaves other ecosystems for a person", async () => {
  assertSkipped(
    await runGate({
      updates: [update("left-pad", "version-update:semver-patch", "npm_and_yarn")],
      policy: policyText({ ecosystems: ["github-actions"] }),
    }),
    /left-pad is a npm_and_yarn update, which the policy's autoMerge.ecosystems leaves out/u,
  );
  const { reason } = await runGate({
    updates: [update("left-pad", "version-update:semver-patch", "npm_and_yarn")],
    policy: policyText({ ecosystems: ["npm"] }),
  });
  assert.equal(reason, "");
});

test("the standards policy's reviewOnly entries for this repository wait for a review", async () => {
  const entry = (repository) => ({
    repository,
    ecosystem: "npm",
    directory: "/",
    dependency: "tedious",
  });
  assertSkipped(
    await runGate({
      updates: [update("tedious", "version-update:semver-patch", "npm_and_yarn")],
      policy: policyText({ reviewOnly: [entry("melodic-software/example")] }),
      proveReview: async () => "no review",
    }),
    /tedious is a review-only dependency and awaits a clean AI review verdict: no review/u,
  );
  const { reason } = await runGate({
    updates: [update("tedious", "version-update:semver-patch", "npm_and_yarn")],
    policy: policyText({ reviewOnly: [entry("melodic-software/other")] }),
  });
  assert.equal(reason, "", "another repository's entry does not apply here");
});

test("a grouped vendor minor across every publisher passes", async () => {
  const { reason } = await runGate({
    updates: [
      update("actions/setup-node", "version-update:semver-minor"),
      update("github/codeql-action", "version-update:semver-patch"),
      update("anthropics/claude-code-action", "version-update:semver-minor"),
    ],
  });
  assert.equal(reason, "");
});

for (const [label, options, reason] of [
  [
    "a vendor major",
    { updates: [update("actions/checkout", "version-update:semver-major")] },
    /actions\/checkout is a major update requiring human review/u,
  ],
  [
    "a vendor update with no computable update type",
    { updates: [update("actions/checkout", undefined)] },
    /actions\/checkout is not a patch, minor, or major semver update/u,
  ],
  [
    "a community patch",
    { updates: [update("docker/login-action", "version-update:semver-patch")] },
    /docker\/login-action is a community update requiring human review/u,
  ],
  [
    "a publisher whose name only contains a trusted owner",
    { updates: [update("evil-actions/checkout", "version-update:semver-patch")] },
    /evil-actions\/checkout is a community update requiring human review/u,
  ],
  [
    "a mixed vendor and community group",
    {
      updates: [
        update("actions/checkout", "version-update:semver-patch"),
        update("docker/build-push-action", "version-update:semver-patch"),
      ],
    },
    /docker\/build-push-action is a community update requiring human review/u,
  ],
  [
    "a vendor group with one major bump",
    {
      updates: [
        update("actions/checkout", "version-update:semver-patch"),
        update("actions/upload-artifact", "version-update:semver-major"),
      ],
    },
    /actions\/upload-artifact is a major update requiring human review/u,
  ],
  ["a non-Dependabot author", { authorId: 12345 }, /the PR author is not Dependabot/u],
  [
    "a foreign head commit",
    { commits: [dependabotCommit("b".repeat(40)), foreignHead] },
    new RegExp(`commit ${HEAD} is not a verified Dependabot commit`, "u"),
  ],
  [
    "a forged Dependabot author with the pusher's own signature",
    { commits: [{ ...dependabotCommit(), committer: { id: 12345 } }] },
    /is not a verified Dependabot commit/u,
  ],
  [
    "an unsigned commit claiming Dependabot authorship",
    { commits: [commitVerifiedAs({ verified: false, reason: "unsigned" })] },
    /is not a verified Dependabot commit/u,
  ],
  [
    "a verified commit whose reason is not valid",
    { commits: [commitVerifiedAs({ verified: true, reason: "unknown_key" })] },
    /is not a verified Dependabot commit/u,
  ],
  [
    "a publisher spelled in another case than the caller's allowlist",
    {
      updates: [update("Actions/checkout", "version-update:semver-patch")],
      publisherAllowlist: NARROWED_ALLOWLIST,
    },
    /Actions\/checkout is not an allowlisted publisher/u,
  ],
]) {
  test(`${label} is skipped`, async () => {
    assertSkipped(await runGate(options), reason);
  });
}

test("a head that moved after the event is skipped", async () => {
  assertSkipped(
    await runGate({ commits: [dependabotCommit("c".repeat(40))] }),
    /the PR head moved after this event/u,
  );
});

for (const [ecosystem, name, updateType] of [
  ["npm_and_yarn", "lefthook", "version-update:semver-minor"],
  ["pip", "requests", "version-update:semver-patch"],
  ["uv", "ruff", "version-update:semver-patch"],
  ["nuget", "Microsoft.Extensions.Logging", "version-update:semver-minor"],
]) {
  test(`a ${ecosystem} ${updateType.split("-").at(-1)} from any publisher passes when its tier trusts every name`, async () => {
    const { reason } = await runGate({ updates: [update(name, updateType, ecosystem)] });
    assert.equal(reason, "");
  });
}

test("a grouped npm update with one major bump is skipped", async () => {
  assertSkipped(
    await runGate({
      updates: [
        update("lefthook", "version-update:semver-minor", "npm_and_yarn"),
        update("typescript", "version-update:semver-major", "npm_and_yarn"),
      ],
    }),
    /typescript is a major update requiring human review/u,
  );
});

test("a package minor below 1.0 is skipped when its tier leaves zero-minor out", async () => {
  assertSkipped(
    await runGate({
      updates: [
        update("smol-toml", "version-update:semver-minor", "npm_and_yarn", {
          prevVersion: "0.8.0",
          newVersion: "0.9.0",
        }),
      ],
    }),
    /smol-toml is a ecosystem update requiring human review/u,
  );
});

test("a package patch below 1.0 passes", async () => {
  const { reason } = await runGate({
    updates: [
      update("smol-toml", "version-update:semver-patch", "npm_and_yarn", {
        prevVersion: "0.8.0",
        newVersion: "0.8.1",
      }),
    ],
  });
  assert.equal(reason, "");
});

test("a package minor at or above 1.0 passes", async () => {
  const { reason } = await runGate({
    updates: [
      update("smol-toml", "version-update:semver-minor", "npm_and_yarn", {
        prevVersion: "1.8.0",
        newVersion: "1.9.0",
      }),
    ],
  });
  assert.equal(reason, "");
});

test("a package update is skipped when the caller turns package auto-merge off", async () => {
  assertSkipped(
    await runGate({
      updates: [update("lefthook", "version-update:semver-patch", "npm_and_yarn")],
      packageAutoMerge: "false",
    }),
    /lefthook is a package update and this repository turned package auto-merge off/u,
  );
});

test("a vendor action still passes with package auto-merge off", async () => {
  const { reason } = await runGate({ packageAutoMerge: "false" });
  assert.equal(reason, "");
});

test("a review-only package dependency is skipped", async () => {
  assertSkipped(
    await runGate({
      updates: [update("yaml", "version-update:semver-patch", "npm_and_yarn")],
      reviewOnly: '["yaml"]',
      proveReview: async () => "no review",
    }),
    /yaml is a review-only dependency and awaits a clean AI review verdict: no review/u,
  );
});

test("an invalid review-only-dependencies input is skipped", async () => {
  assertSkipped(
    await runGate({ reviewOnly: '{"yaml":true}' }),
    /the review-only-dependencies input is not a JSON array of names/u,
  );
});

for (const ecosystem of ["cargo", "bundler"]) {
  test(`an unsupported ${ecosystem} update is skipped`, async () => {
    assertSkipped(
      await runGate({
        updates: [update("thing", "version-update:semver-patch", ecosystem)],
        standardsPolicy: {
          text: policyText({
            ecosystems: [
              "github-actions",
              "npm",
              "pip",
              "uv",
              "nuget",
              "dotnet-sdk",
              "gomod",
              "docker",
              ecosystem,
            ],
          }),
        },
      }),
      /thing is not a supported auto-merge ecosystem update/u,
    );
  });
}

test("a package named like an allowlisted publisher is judged as a package", async () => {
  assertSkipped(
    await runGate({
      updates: [update("actions/checkout", "version-update:semver-major", "npm_and_yarn")],
    }),
    /actions\/checkout is a major update requiring human review/u,
  );
});

const setupDotnet = update(
  "actions/setup-dotnet",
  "version-update:semver-minor",
  "github_actions",
  { prevVersion: "6.0.0", newVersion: "6.1.0" },
);

test("a single update whose title names its versions passes", async () => {
  const { reason } = await runGate({
    updates: [setupDotnet],
    title: "build: bump actions/setup-dotnet from 6.0.0 to 6.1.0 in /.github/actions/dotnet-format",
    body: "Bumps [actions/setup-dotnet](https://github.com/actions/setup-dotnet) from 6.0.0 to 6.1.0.",
  });
  assert.equal(reason, "");
});

test("a grouped update whose Updates lines name its versions passes", async () => {
  const { reason } = await runGate({
    updates: [setupDotnet, setupDotnet],
    title: "build: bump the vendor-actions group across 2 directories with 1 update",
    body: "Updates `actions/setup-dotnet` from 6.0.0 to 6.1.0\nUpdates `actions/setup-dotnet` from 6.0.0 to 6.1.0",
  });
  assert.equal(reason, "");
});

test("a grouped update whose body was cut off after its table passes", async () => {
  const checkout = { ...setupDotnet, dependencyName: "actions/checkout" };
  const { reason } = await runGate({
    updates: [setupDotnet, checkout],
    title: "build: bump the vendor-actions group across 1 directory with 2 updates",
    body: [
      "| Package | From | To |",
      "| --- | --- | --- |",
      "| [actions/setup-dotnet](https://github.com/actions/setup-dotnet) | `6.0.0` | `6.1.0` |",
      "| [actions/checkout](https://github.com/actions/checkout) | `6.0.0` | `6.1.0` |",
      "",
      "Updates `actions/setup-dotnet` from 6.0.0 to 6.1.0",
    ].join("\n"),
  });
  assert.equal(reason, "");
});

test("a table row the metadata lacks skips", async () => {
  assertSkipped(
    await runGate({
      updates: [setupDotnet],
      title: "build: bump the vendor-actions group across 1 directory with 2 updates",
      body: [
        "| [actions/setup-dotnet](https://github.com/actions/setup-dotnet) | `6.0.0` | `6.1.0` |",
        "| [actions/checkout](https://github.com/actions/checkout) | `5.0.0` | `6.0.0` |",
      ].join("\n"),
    }),
    /metadata does not include actions\/checkout from 5\.0\.0 to 6\.0\.0/u,
  );
});

test("a title naming other versions than the metadata is skipped", async () => {
  const result = await runGate({
    updates: [setupDotnet],
    title: "build: bump actions/setup-dotnet from 6.0.0 to 6.0.1",
    body: "",
  });
  assert.match(result.reason, /do not name actions\/setup-dotnet from 6\.0\.0 to 6\.1\.0/u);
});

test("an Updates line the metadata lacks skips", async () => {
  assertSkipped(
    await runGate({
      updates: [setupDotnet],
      title: "build: bump the vendor-actions group across 1 directory with 2 updates",
      body: "Updates `actions/setup-dotnet` from 6.0.0 to 6.1.0\nUpdates `actions/checkout` from 5.0.0 to 6.0.0",
    }),
    /metadata does not include actions\/checkout from 5\.0\.0 to 6\.0\.0/u,
  );
});

test("metadata without versions skips", async () => {
  const platform = {
    ...tier(["patch", "minor"], { "github-actions": ["actions/*"] }),
    majorGate: "ai-review",
  };
  for (const [kind, reason] of [
    ["minor", /actions\/setup-dotnet is not a patch, minor, or major semver update/u],
    ["major", /actions\/setup-dotnet has no from or to version/u],
  ]) {
    assertSkipped(
      await runGate({
        updates: [
          {
            dependencyName: "actions/setup-dotnet",
            updateType: `version-update:semver-${kind}`,
            packageEcosystem: "github_actions",
          },
        ],
        policy: policyText({ trustTiers: { platform } }),
        title: "build: bump actions/setup-dotnet from 6.0.0 to 6.1.0",
        body: "",
      }),
      reason,
    );
  }
});

test("the standards read checks out the resolved commit and fails closed without it", () => {
  const root = makeTemporaryDirectory("gate-standards-");
  const standards = path.join(root, "standards");
  const git = (...args) => execFileSync("git", ["-C", standards, ...args]);
  fs.mkdirSync(path.join(standards, path.dirname(STANDARDS_POLICY_PATH)), { recursive: true });
  fs.writeFileSync(path.join(standards, STANDARDS_POLICY_PATH), policyText());
  git("-c", "init.defaultBranch=main", "init", "-q");
  git("config", "uploadpack.allowAnySHA1InWant", "true");
  git("add", ".");
  git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "s");
  fs.mkdirSync(path.join(root, "temp"));
  const env = {
    PATH: process.env.PATH,
    RUNNER_TEMP: path.join(root, "temp"),
    STANDARDS_REF: "main",
    STANDARDS_URL: `file://${standards}`,
  };
  assert.equal(readStandardsPolicy(env).text, policyText());
  const missing = readStandardsPolicy({ ...env, STANDARDS_REF: "absent" });
  assert.equal(missing.text, undefined);
  assert.match(missing.failure, /could not be read/u);
});

test("an unreadable standards repository refuses every update, a synced copy at the base notwithstanding", async () => {
  const root = makeTemporaryDirectory("gate-unreadable-");
  fs.writeFileSync(path.join(root, "sleep"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  for (const standardsRef of ["main", "bad..ref"]) {
    const result = await runGate({
      baseSyncedCopy: policyText(),
      standardsEnv: {
        PATH: `${root}${path.delimiter}${process.env.PATH}`,
        RUNNER_TEMP: root,
        STANDARDS_REF: standardsRef,
        STANDARDS_URL: `file://${path.join(root, "absent")}`,
      },
    });
    assert.match(
      result.reason,
      /the standards components\/dependabot-policy\/policy\.json could not be read/u,
    );
  }
});

test("standardsNamed accepts only the standards repository download-standards reads", () => {
  for (const named of [
    NAMES_STANDARDS,
    'standards_repository: "Melodic-Software/standards" # org layer\n',
  ]) {
    assert.deepEqual(standardsNamed(named), {}, named);
  }
  for (const [text, shown] of [
    ["", "no standards_repository"],
    ["convention: conventional\n", "no standards_repository"],
    ["standards_repository: other/standards\n", "other/standards"],
    ["  standards_repository: melodic-software/standards\n", "no standards_repository"],
  ]) {
    assert.equal(
      standardsNamed(text).failure,
      `automation.json#conventions.standardsRepository / docs/conventions/source-control.yaml names ${shown}, not melodic-software/standards, so no dependabot policy is read`,
    );
  }
});
