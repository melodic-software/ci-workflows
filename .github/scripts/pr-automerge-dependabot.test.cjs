"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const actionDir = path.join(__dirname, "..", "actions", "automerge-dependabot");
const {
  DEFAULT_PUBLISHER_ALLOWLIST,
  SOURCE_CONTROL_PATH,
  gateFailure,
  resolvePolicyInputs,
  runEvent,
} = require(path.join(actionDir, "gate.cjs"));
const SYNCED_COPY_PATH = ".github/standards/dependabot-policy/policy.json";
const NAMES_STANDARDS = "standards_repository: melodic-software/standards\n";
const workflowPath = path.join(
  __dirname,
  "..",
  "workflows",
  "pr-automerge-dependabot.yml",
);
const workflowLines = fs.readFileSync(workflowPath, "utf8").split(/\r?\n/u);
const gateStepIndex = workflowLines.findIndex((line) =>
  line.includes("- name: Gate and arm auto-merge"),
);
const actionLines = fs
  .readFileSync(path.join(actionDir, "action.yml"), "utf8")
  .split(/\r?\n/u);

function keyValue(lines, name, missing) {
  const line = lines.find((candidate) =>
    candidate.trim().startsWith(`${name}:`),
  );
  assert.ok(line, missing);
  return line
    .trim()
    .slice(name.length + 1)
    .trim();
}

const stepInput = (name) =>
  keyValue(
    workflowLines.slice(gateStepIndex),
    name,
    `${name} must be passed to the gate step`,
  );

const actionEnv = (name) =>
  keyValue(actionLines, name, `${name} must be set on the composite's step`);

const DEPENDABOT_ID = 49699333;
const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);

const WEB_FLOW_ID = 19864447;
const dependabotCommit = (sha = HEAD) => ({
  sha,
  author: { id: DEPENDABOT_ID },
  committer: { id: WEB_FLOW_ID },
  commit: { verification: { verified: true, reason: "valid" } },
});
const foreignHead = { ...dependabotCommit(), author: { id: 12345 } };
const NARROWED_ALLOWLIST = '["actions/*","github/*"]';

const update = (
  dependencyName,
  updateType,
  packageEcosystem = "github_actions",
  versions = {},
) => ({
  dependencyName,
  updateType,
  packageEcosystem,
  prevVersion: "1.0.0",
  newVersion: "1.0.1",
  ...versions,
});

const updatesBody = (updates) =>
  updates
    .map(
      (u) =>
        `Updates \`${u?.dependencyName}\` from ${u?.prevVersion} to ${u?.newVersion}`,
    )
    .join("\n");

async function runGate({
  armError = null,
  updates = [update("actions/checkout", "version-update:semver-patch")],
  authorId = DEPENDABOT_ID,
  commits = [dependabotCommit()],
  comments = [],
  autoMerge = null,
  senderId = DEPENDABOT_ID,
  metadataOutcome = "success",
  metadataJson = JSON.stringify(updates),
  title = "build: bump the vendor-actions group across 1 directory",
  body = Array.isArray(updates) ? updatesBody(updates) : "",
  packageAutoMerge = "true",
  reviewOnly = "[]",
  publisherAllowlist = defaultAllowlist(),
  policy = policyText(),
  standardsPolicy = { text: policy },
  baseSourceControl = NAMES_STANDARDS,
  baseSourceControlError = undefined,
  baseSyncedCopy = undefined,
  standardsEnv = undefined,
} = {}) {
  const graphqlCalls = [];
  const policyReads = [];
  const standardsReads = [];
  const notices = [];
  const env = {
    UPDATED_DEPENDENCIES_JSON: metadataJson,
    PUBLISHER_ALLOWLIST: publisherAllowlist,
    SENDER_ID: String(senderId),
    METADATA_OUTCOME: metadataOutcome,
    PACKAGE_AUTO_MERGE: packageAutoMerge,
    REVIEW_ONLY_DEPENDENCIES: reviewOnly,
  };
  const mergeCalls = [];
  const warnings = [];
  const github = {
    rest: {
      pulls: {
        listCommits: Symbol("listCommits"),
        merge: async (params) => {
          mergeCalls.push(params);
          return {};
        },
      },
      issues: {
        listComments: Symbol("listComments"),
      },
      repos: {
        getContent: async (params) => {
          policyReads.push(params);
          if (baseSourceControlError) throw baseSourceControlError;
          const data = {
            [SOURCE_CONTROL_PATH]: baseSourceControl,
            [SYNCED_COPY_PATH]: baseSyncedCopy,
          }[params.path];
          if (data === undefined || data === null) {
            throw Object.assign(new Error("Not Found"), { status: 404 });
          }
          return { data };
        },
      },
    },
    paginate: async (route, params) => {
      if (route === github.rest.issues.listComments) {
        assert.equal(params.issue_number, 7);
        return comments;
      }
      assert.equal(route, github.rest.pulls.listCommits);
      assert.equal(params.pull_number, 7);
      return commits;
    },
    graphql: async (query, variables) => {
      graphqlCalls.push({ query, variables });
      if (armError && /enablePullRequestAutoMerge/u.test(query)) throw armError;
      return {};
    },
  };
  const context = {
    repo: { owner: "melodic-software", repo: "medley" },
    payload: {
      pull_request: {
        number: 7,
        node_id: "PR_node",
        user: { id: authorId },
        title,
        body,
        head: { sha: HEAD },
        base: { sha: BASE },
        auto_merge: autoMerge,
      },
    },
  };
  const core = {
    notice: (message) => notices.push(message),
    warning: (message) => warnings.push(message),
    info: () => {},
  };
  await runEvent({
    github,
    context,
    core,
    env: { ...env, ...standardsEnv },
    readStandards: standardsEnv
      ? undefined
      : (readEnv) => {
          standardsReads.push(readEnv);
          return standardsPolicy;
        },
  });
  const armCalls = graphqlCalls.filter((call) =>
    /enablePullRequestAutoMerge/u.test(call.query),
  );
  const disarmCalls = graphqlCalls.filter((call) =>
    /disablePullRequestAutoMerge/u.test(call.query),
  );
  return {
    armCalls,
    disarmCalls,
    mergeCalls,
    notices,
    warnings,
    policyReads,
    standardsReads,
  };
}

function assertSkipped(result, reason) {
  assert.equal(result.armCalls.length, 0);
  assert.equal(result.notices.length, 1);
  assert.match(result.notices[0], reason);
}

test("the default publisher-allowlist is empty so standards policy.json trustTiers is SSOT", () => {
  assert.equal(defaultAllowlist(), "");
  assert.equal(
    stepInput("publisher-allowlist"),
    `\${{ inputs.publisher-allowlist }}`,
  );
  assert.equal(
    actionEnv("PUBLISHER_ALLOWLIST"),
    `\${{ inputs.publisher-allowlist }}`,
  );
});

test("a narrowed allowlist skips a publisher it leaves out", async () => {
  assertSkipped(
    await runGate({
      updates: [
        update("anthropics/claude-code-action", "version-update:semver-patch"),
      ],
      publisherAllowlist: NARROWED_ALLOWLIST,
    }),
    /anthropics\/claude-code-action is not an allowlisted publisher/u,
  );
});

test("a narrowed allowlist still arms a publisher it keeps", async () => {
  const { armCalls, notices } = await runGate({
    updates: [update("github/codeql-action", "version-update:semver-minor")],
    publisherAllowlist: NARROWED_ALLOWLIST,
  });
  assert.equal(notices.length, 0);
  assert.equal(armCalls.length, 1);
});

for (const malformed of [
  "not json",
  '{"actions/*":true}',
  '"actions/*"',
  '["actions/*",""]',
  '["actions/*",7]',
]) {
  test(`a malformed publisher-allowlist ${JSON.stringify(malformed)} arms nothing`, async () => {
    assertSkipped(
      await runGate({ publisherAllowlist: malformed }),
      /the publisher-allowlist input is not a JSON array of non-empty globs/u,
    );
  });
}

const policyText = ({ fastTrack, ecosystems, reviewOnly } = {}) =>
  JSON.stringify({
    schemaVersion: 2,
    fastTrack: fastTrack ?? {
      reviewed: "2026-11-11",
      basis: "owner decision",
      npm: ["@anthropic-ai/claude-code"],
      "github-actions": ["anthropics/*"],
      own: ["melodic-software/*"],
    },
    autoMerge: {
      publishers: {
        "actions/*": { tier: "auto" },
        "github/*": { tier: "auto" },
        "anthropics/*": { tier: "auto" },
        "example/*": { tier: "review" },
      },
      ecosystems: ecosystems ?? ["github-actions", "npm", "pip", "uv", "nuget"],
      reviewOnly: reviewOnly ?? [],
    },
  });

test("the reusable's publisher-allowlist default is empty while DEFAULT_PUBLISHER_ALLOWLIST remains as legacy v2 fallback", () => {
  assert.equal(defaultAllowlist(), "");
  assert.deepEqual(DEFAULT_PUBLISHER_ALLOWLIST, [
    "actions/*",
    "github/*",
    "anthropics/*",
  ]);
});

test("the standards repository comes from the base commit's source-control.yaml, never the head", async () => {
  const { policyReads } = await runGate({ baseSyncedCopy: policyText() });
  assert.deepEqual(policyReads, [
    {
      owner: "melodic-software",
      repo: "medley",
      path: "docs/conventions/source-control.yaml",
      ref: BASE,
      mediaType: { format: "raw" },
    },
  ]);
});

test("the standards policy's fast track arms an own action", async () => {
  const { armCalls, notices, policyReads, standardsReads } = await runGate({
    updates: [
      update("melodic-software/ci-workflows", "version-update:semver-patch"),
    ],
  });
  assert.equal(policyReads.length, 1);
  assert.equal(standardsReads.length, 1);
  assert.deepEqual(notices, []);
  assert.equal(armCalls.length, 1);
});

test("a leftover synced copy at the base is ignored in favor of the standards policy", async () => {
  const { standardsReads, notices } = await runGate({
    updates: [
      update("melodic-software/ci-workflows", "version-update:semver-patch"),
    ],
    baseSyncedCopy: policyText(),
    policy: policyText({ fastTrack: { "github-actions": [], own: [] } }),
  });
  assert.equal(standardsReads.length, 1);
  assert.match(
    notices[0],
    /melodic-software\/ci-workflows is not an allowlisted publisher/u,
  );
});

test("with no readable standards policy, nothing arms and an earlier arm is disarmed, a synced copy notwithstanding", async () => {
  const result = await runGate({
    autoMerge: { enabled_by: {} },
    baseSyncedCopy: policyText(),
    standardsPolicy: { failure: "the standards policy could not be read" },
  });
  assert.equal(result.armCalls.length, 0);
  assert.match(result.notices[0], /the standards policy could not be read/u);
  assert.equal(result.disarmCalls.length, 1);
});

for (const [label, baseSourceControl] of [
  ["no source-control.yaml", null],
  ["no standards_repository", "convention: conventional\n"],
  ["another standards repository", "standards_repository: other/standards\n"],
]) {
  test(`a base with ${label} reads no policy, arms nothing and disarms an earlier arm`, async () => {
    const result = await runGate({
      autoMerge: { enabled_by: {} },
      baseSourceControl,
      baseSyncedCopy: policyText(),
    });
    assert.equal(result.armCalls.length, 0);
    assert.equal(result.standardsReads.length, 0);
    assert.match(
      result.notices[0],
      /docs\/conventions\/source-control\.yaml names .*, not melodic-software\/standards, so no dependabot policy is read/u,
    );
    assert.equal(result.disarmCalls.length, 1);
  });
}

test("with the standards policy, an own action's patch bump arms on the fast track", async () => {
  const { armCalls, notices } = await runGate({
    updates: [
      update("melodic-software/ci-workflows", "version-update:semver-patch"),
    ],
    policy: policyText(),
  });
  assert.deepEqual(notices, []);
  assert.equal(armCalls.length, 1);
});

test("with the standards policy, a fast-tracked major still goes to a person", async () => {
  assertSkipped(
    await runGate({
      updates: [
        update(
          "melodic-software/ci-workflows",
          "version-update:semver-major",
          "github_actions",
          {
            newVersion: "2.0.0",
          },
        ),
      ],
      policy: policyText(),
    }),
    /melodic-software\/ci-workflows is not a patch or minor update/u,
  );
});

const PSSA = "melodic-software/ci-workflows/.github/actions/psscriptanalyzer";
const ownMinor = (versions = {}) =>
  update(PSSA, "version-update:semver-minor", "github_actions", {
    prevVersion: "0.39.8",
    newVersion: "0.74.0",
    ...versions,
  });
const OWN_ALLOWLIST =
  '["actions/*","github/*","anthropics/*","melodic-software/*"]';
const vendorMinorBelowOne = update(
  "actions/checkout",
  "version-update:semver-minor",
  undefined,
  { prevVersion: "0.3.0", newVersion: "0.4.0" },
);
const belowOne = (name) =>
  new RegExp(
    `${name.replaceAll("/", "\\/").replaceAll(".", "\\.")} changes its minor version below 1\\.0`,
    "u",
  );

test("with the standards policy, an own action's minor below 1.0 arms", async () => {
  const { armCalls, notices } = await runGate({
    updates: [ownMinor()],
    policy: policyText(),
  });
  assert.deepEqual(notices, []);
  assert.equal(armCalls.length, 1);
});

test("a standards policy without fastTrack.own exempts no allowlisted name below 1.0", async () => {
  assertSkipped(
    await runGate({
      updates: [ownMinor()],
      publisherAllowlist: OWN_ALLOWLIST,
      policy: policyText({
        fastTrack: { "github-actions": ["anthropics/*"] },
      }),
    }),
    belowOne(PSSA),
  );
});

test("with the standards policy, a vendor action's minor below 1.0 is still skipped", async () => {
  assertSkipped(
    await runGate({
      updates: [vendorMinorBelowOne],
      policy: policyText(),
    }),
    belowOne("actions/checkout"),
  );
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
      policy: policyText(),
    }),
    /psscriptanalyzer is not a patch or minor update/u,
  );
  assertSkipped(
    await runGate({
      updates: [ownMinor({ prevVersion: "0.74.0", newVersion: "1.0.0" })],
      policy: policyText(),
    }),
    belowOne(PSSA),
  );
});

test("a group with an own and a vendor minor below 1.0 is skipped for the vendor's", async () => {
  assertSkipped(
    await runGate({
      updates: [ownMinor(), vendorMinorBelowOne],
      policy: policyText(),
    }),
    belowOne("actions/checkout"),
  );
});

test("own globs come only from the standards policy, never the caller's inputs", async () => {
  const caller = {
    publisherAllowlist: OWN_ALLOWLIST,
    packageAutoMerge: "true",
    reviewOnly: "[]",
    ownGlobs: ["melodic-software/*"],
  };
  const repository = "melodic-software/medley";
  assert.match(
    resolvePolicyInputs(caller, undefined, repository).failure,
    /is not a readable dependabot policy/u,
    "no policy text resolves no inputs",
  );
  const unsynced = resolvePolicyInputs(
    caller,
    policyText({ fastTrack: {} }),
    repository,
  ).inputs;
  assert.deepEqual(unsynced.ownGlobs, []);
  assert.match(
    await gateFailure({
      pr: { user: { id: DEPENDABOT_ID } },
      updates: [ownMinor()],
      listCommits: () => assert.fail("the gate refuses before reading commits"),
      inputs: unsynced,
    }),
    belowOne(PSSA),
  );
});

test("with the standards policy, a review-tier publisher is not armed", async () => {
  assertSkipped(
    await runGate({
      updates: [update("example/action", "version-update:semver-patch")],
      policy: policyText(),
    }),
    /example\/action is not an allowlisted publisher/u,
  );
});

test("a standards policy with no fast track arms only its auto-tier publishers", async () => {
  assertSkipped(
    await runGate({
      updates: [
        update("melodic-software/ci-workflows", "version-update:semver-patch"),
      ],
      policy: policyText({ fastTrack: {} }),
    }),
    /melodic-software\/ci-workflows is not an allowlisted publisher/u,
  );
});

test("a caller's narrowed allowlist wins over the standards policy", async () => {
  for (const name of [
    "melodic-software/ci-workflows",
    "anthropics/claude-code-action",
  ]) {
    assertSkipped(
      await runGate({
        updates: [update(name, "version-update:semver-patch")],
        publisherAllowlist: NARROWED_ALLOWLIST,
        policy: policyText(),
      }),
      new RegExp(
        `${name.replace("/", "\\/")} is not an allowlisted publisher`,
        "u",
      ),
    );
  }
});

for (const [label, policy] of [
  ["not JSON", "{"],
  ["without autoMerge.publishers", JSON.stringify({ fastTrack: {} })],
  [
    "without autoMerge.ecosystems",
    JSON.stringify({ autoMerge: { publishers: {}, reviewOnly: [] } }),
  ],
  [
    "with a non-list fast track",
    policyText({ fastTrack: { own: "melodic-software/*" } }),
  ],
]) {
  test(`a standards policy ${label} arms nothing and disarms an earlier arm`, async () => {
    const result = await runGate({ policy, autoMerge: { enabled_by: {} } });
    assert.equal(result.armCalls.length, 0);
    assert.match(result.notices[0], /is not a readable dependabot policy/u);
    assert.equal(result.disarmCalls.length, 1);
  });
}

test("a base source-control.yaml the API cannot return arms nothing", async () => {
  const result = await runGate({
    baseSourceControlError: Object.assign(new Error("Server Error"), {
      status: 500,
    }),
  });
  assertSkipped(result, /could not be read at the base: Server Error/u);
  assert.equal(result.standardsReads.length, 0);
});

test("the standards policy's autoMerge.ecosystems leaves other ecosystems for a person", async () => {
  assertSkipped(
    await runGate({
      updates: [
        update("left-pad", "version-update:semver-patch", "npm_and_yarn"),
      ],
      policy: policyText({ ecosystems: ["github-actions"] }),
    }),
    /left-pad is a npm_and_yarn update, which the policy's autoMerge.ecosystems leaves out/u,
  );
  const { armCalls } = await runGate({
    updates: [
      update("left-pad", "version-update:semver-patch", "npm_and_yarn"),
    ],
    policy: policyText({ ecosystems: ["npm"] }),
  });
  assert.equal(armCalls.length, 1);
});

test("the standards policy's reviewOnly entries for this repository are never armed", async () => {
  const entry = (repository) => ({
    repository,
    ecosystem: "npm",
    directory: "/",
    dependency: "tedious",
  });
  assertSkipped(
    await runGate({
      updates: [
        update("tedious", "version-update:semver-patch", "npm_and_yarn"),
      ],
      policy: policyText({
        reviewOnly: [entry("melodic-software/medley")],
      }),
    }),
    /tedious is a review-only dependency/u,
  );
  const { armCalls } = await runGate({
    updates: [update("tedious", "version-update:semver-patch", "npm_and_yarn")],
    policy: policyText({ reviewOnly: [entry("melodic-software/other")] }),
  });
  assert.equal(
    armCalls.length,
    1,
    "another repository's entry does not apply here",
  );
});

test("the job runs only on pull_request events authored by Dependabot's account id", () => {
  const job = workflowLines.indexOf("  enable-auto-merge:");
  const ifLine = workflowLines
    .slice(job, job + 4)
    .find((line) => line.trim().startsWith("if:"));
  assert.match(ifLine, /github\.event_name == 'pull_request'/u);
  assert.match(ifLine, /github\.event\.pull_request\.user\.id == 49699333/u);
});

test("the sender and metadata outcome come from the event and the metadata step", () => {
  assert.notEqual(gateStepIndex, -1, "gate step must exist");
  assert.equal(stepInput("sender-id"), `\${{ github.event.sender.id }}`);
  assert.equal(stepInput("metadata-outcome"), `\${{ steps.metadata.outcome }}`);
  assert.equal(
    stepInput("updated-dependencies-json"),
    `\${{ steps.metadata.outputs.updated-dependencies-json }}`,
  );
  assert.equal(actionEnv("SENDER_ID"), `\${{ inputs.sender-id }}`);
  assert.equal(
    actionEnv("METADATA_OUTCOME"),
    `\${{ inputs.metadata-outcome }}`,
  );
  assert.equal(
    actionEnv("UPDATED_DEPENDENCIES_JSON"),
    `\${{ inputs.updated-dependencies-json }}`,
  );
});

test("the reusable runs the shared gate composite through $/", () => {
  assert.equal(
    workflowLines[gateStepIndex + 2].trim(),
    "uses: $/.github/actions/automerge-dependabot",
  );
});

test("PR-derived values reach the script through env, never an expression", () => {
  const script = actionLines.findIndex((line) =>
    /^ {8}script: \|$/u.test(line),
  );
  assert.notEqual(script, -1, "the composite's script block must exist");
  assert.doesNotMatch(actionLines.slice(script).join("\n"), /\$\{\{/u);
});

test("a vendor patch is armed for squash at the verified head", async () => {
  const { armCalls, notices } = await runGate();
  assert.equal(notices.length, 0);
  assert.equal(armCalls.length, 1);
  assert.match(armCalls[0].query, /mergeMethod: SQUASH/u);
  assert.match(armCalls[0].query, /expectedHeadOid: \$head/u);
  assert.deepEqual(armCalls[0].variables, { id: "PR_node", head: HEAD });
});

test("a grouped vendor minor across every publisher is armed", async () => {
  const { armCalls } = await runGate({
    updates: [
      update("actions/setup-node", "version-update:semver-minor"),
      update("github/codeql-action", "version-update:semver-patch"),
      update("anthropics/claude-code-action", "version-update:semver-minor"),
    ],
  });
  assert.equal(armCalls.length, 1);
});

test("a vendor major is skipped", async () => {
  assertSkipped(
    await runGate({
      updates: [update("actions/checkout", "version-update:semver-major")],
    }),
    /actions\/checkout is not a patch or minor update/u,
  );
});

test("a vendor update with no computable update type is skipped", async () => {
  assertSkipped(
    await runGate({ updates: [update("actions/checkout", undefined)] }),
    /not a patch or minor update/u,
  );
});

test("a community patch is skipped", async () => {
  assertSkipped(
    await runGate({
      updates: [update("docker/login-action", "version-update:semver-patch")],
    }),
    /docker\/login-action is not an allowlisted publisher/u,
  );
});

test("a publisher whose name only contains an allowlisted owner is skipped", async () => {
  assertSkipped(
    await runGate({
      updates: [update("evil-actions/checkout", "version-update:semver-patch")],
    }),
    /evil-actions\/checkout is not an allowlisted publisher/u,
  );
});

test("a mixed vendor and community group is skipped", async () => {
  assertSkipped(
    await runGate({
      updates: [
        update("actions/checkout", "version-update:semver-patch"),
        update("docker/build-push-action", "version-update:semver-patch"),
      ],
    }),
    /docker\/build-push-action is not an allowlisted publisher/u,
  );
});

test("a vendor group with one major bump is skipped", async () => {
  assertSkipped(
    await runGate({
      updates: [
        update("actions/checkout", "version-update:semver-patch"),
        update("actions/upload-artifact", "version-update:semver-major"),
      ],
    }),
    /actions\/upload-artifact is not a patch or minor update/u,
  );
});

test("a non-Dependabot author is skipped", async () => {
  assertSkipped(
    await runGate({ authorId: 12345 }),
    /the PR author is not Dependabot/u,
  );
});

test("an event sent by anyone but Dependabot is skipped", async () => {
  assertSkipped(
    await runGate({ senderId: 12345 }),
    /this event was not sent by Dependabot/u,
  );
});

test("a foreign head commit is skipped", async () => {
  assertSkipped(
    await runGate({ commits: [dependabotCommit("b".repeat(40)), foreignHead] }),
    new RegExp(`commit ${HEAD} is not a verified Dependabot commit`, "u"),
  );
});

test("a forged Dependabot author with the pusher's own signature is skipped", async () => {
  const forged = { ...dependabotCommit(), committer: { id: 12345 } };
  assertSkipped(
    await runGate({ commits: [forged] }),
    /is not a verified Dependabot commit/u,
  );
});

test("an unsigned commit claiming Dependabot authorship is skipped", async () => {
  const unsigned = {
    ...dependabotCommit(),
    commit: { verification: { verified: false, reason: "unsigned" } },
  };
  assertSkipped(
    await runGate({ commits: [unsigned] }),
    /is not a verified Dependabot commit/u,
  );
});

test("a verified commit whose reason is not valid is skipped", async () => {
  const odd = {
    ...dependabotCommit(),
    commit: { verification: { verified: true, reason: "unknown_key" } },
  };
  assertSkipped(
    await runGate({ commits: [odd] }),
    /is not a verified Dependabot commit/u,
  );
});

test("a publisher spelled in another case stays rejected", async () => {
  assertSkipped(
    await runGate({
      updates: [update("Actions/checkout", "version-update:semver-patch")],
    }),
    /Actions\/checkout is not an allowlisted publisher/u,
  );
});

test("empty metadata is skipped", async () => {
  assertSkipped(
    await runGate({ metadataJson: "" }),
    /the Dependabot metadata is not valid JSON/u,
  );
});

test("invalid metadata is skipped", async () => {
  assertSkipped(
    await runGate({ metadataJson: "{not json" }),
    /the Dependabot metadata is not valid JSON/u,
  );
});

test("a failed metadata fetch on an armed PR is skipped and disarmed", async () => {
  const result = await runGate({
    metadataOutcome: "failure",
    metadataJson: "",
    autoMerge: { merge_method: "squash" },
  });
  assert.equal(result.armCalls.length, 0);
  assert.match(result.notices[0], /fetching the Dependabot metadata failed/u);
  assert.equal(result.disarmCalls.length, 1);
});

test("the gate step runs after a failed metadata fetch", () => {
  const metadata = workflowLines.findIndex((line) =>
    line.includes("- name: Fetch Dependabot metadata"),
  );
  assert.ok(
    workflowLines
      .slice(metadata, gateStepIndex)
      .some((line) => line.trim() === "continue-on-error: true"),
  );
  assert.equal(
    workflowLines[gateStepIndex + 1].trim(),
    `if: \${{ !cancelled() }}`,
  );
});

test("a head that moved after the event is skipped", async () => {
  assertSkipped(
    await runGate({ commits: [dependabotCommit("c".repeat(40))] }),
    /the PR head moved after this event/u,
  );
});

const defaultAllowlist = () =>
  inputDefault("publisher-allowlist").replace(/^(['"])(.*)\1$/u, "$2");

function inputDefault(name) {
  const input = workflowLines.indexOf(`      ${name}:`);
  assert.notEqual(input, -1, `${name} input must exist`);
  const line = workflowLines
    .slice(input + 1)
    .find((candidate) => candidate.trim().startsWith("default:"));
  return line.trim().slice("default:".length).trim();
}

test("package auto-merge is on by default with no review-only names", () => {
  assert.equal(inputDefault("package-auto-merge"), "true");
  assert.equal(inputDefault("review-only-dependencies"), '"[]"');
  assert.equal(
    stepInput("package-auto-merge"),
    `\${{ inputs.package-auto-merge }}`,
  );
  assert.equal(
    stepInput("review-only-dependencies"),
    `\${{ inputs.review-only-dependencies }}`,
  );
  assert.equal(
    actionEnv("PACKAGE_AUTO_MERGE"),
    `\${{ inputs.package-auto-merge }}`,
  );
  assert.equal(
    actionEnv("REVIEW_ONLY_DEPENDENCIES"),
    `\${{ inputs.review-only-dependencies }}`,
  );
});

for (const [ecosystem, name, updateType] of [
  ["npm_and_yarn", "lefthook", "version-update:semver-minor"],
  ["pip", "requests", "version-update:semver-patch"],
  ["uv", "ruff", "version-update:semver-patch"],
  ["nuget", "Microsoft.Extensions.Logging", "version-update:semver-minor"],
]) {
  test(`a ${ecosystem} ${updateType.split("-").at(-1)} from any publisher is armed`, async () => {
    const { armCalls, notices } = await runGate({
      updates: [update(name, updateType, ecosystem)],
    });
    assert.equal(notices.length, 0);
    assert.equal(armCalls.length, 1);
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
    /typescript is not a patch or minor update/u,
  );
});

test("a package minor below 1.0 is skipped as breaking", async () => {
  assertSkipped(
    await runGate({
      updates: [
        update("smol-toml", "version-update:semver-minor", "npm_and_yarn", {
          prevVersion: "0.8.0",
          newVersion: "0.9.0",
        }),
      ],
    }),
    /smol-toml changes its minor version below 1\.0/u,
  );
});

test("a package patch below 1.0 is armed", async () => {
  const { armCalls } = await runGate({
    updates: [
      update("smol-toml", "version-update:semver-patch", "npm_and_yarn", {
        prevVersion: "0.8.0",
        newVersion: "0.8.1",
      }),
    ],
  });
  assert.equal(armCalls.length, 1);
});

test("a package minor at or above 1.0 is armed", async () => {
  const { armCalls } = await runGate({
    updates: [
      update("smol-toml", "version-update:semver-minor", "npm_and_yarn", {
        prevVersion: "1.8.0",
        newVersion: "1.9.0",
      }),
    ],
  });
  assert.equal(armCalls.length, 1);
});

test("a package update is skipped when the caller turns package auto-merge off", async () => {
  assertSkipped(
    await runGate({
      updates: [
        update("lefthook", "version-update:semver-patch", "npm_and_yarn"),
      ],
      packageAutoMerge: "false",
    }),
    /lefthook is a package update and this repository turned package auto-merge off/u,
  );
});

test("a vendor action is still armed with package auto-merge off", async () => {
  const { armCalls } = await runGate({ packageAutoMerge: "false" });
  assert.equal(armCalls.length, 1);
});

test("a review-only package dependency is skipped", async () => {
  assertSkipped(
    await runGate({
      updates: [update("yaml", "version-update:semver-patch", "npm_and_yarn")],
      reviewOnly: '["yaml"]',
    }),
    /yaml is a review-only dependency/u,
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
      /thing is not a GitHub Actions, npm, pip, uv, NuGet, dotnet-sdk, gomod or Docker update/u,
    );
  });
}

test("a package named like an allowlisted publisher is judged as a package", async () => {
  assertSkipped(
    await runGate({
      updates: [
        update(
          "actions/checkout",
          "version-update:semver-major",
          "npm_and_yarn",
        ),
      ],
    }),
    /actions\/checkout is not a patch or minor update/u,
  );
});

test("a skipped PR armed on an earlier head is disarmed", async () => {
  const result = await runGate({
    commits: [foreignHead],
    autoMerge: { merge_method: "squash" },
  });
  assert.equal(result.armCalls.length, 0);
  assert.equal(result.disarmCalls.length, 1);
  assert.deepEqual(result.disarmCalls[0].variables, { id: "PR_node" });
});

test("a skipped PR that was never armed makes no disarm call", async () => {
  const result = await runGate({ authorId: 12345 });
  assert.equal(result.disarmCalls.length, 0);
});

test("no workflow here calls the reusable", () => {
  const workflowsDir = path.dirname(workflowPath);
  const callers = fs
    .readdirSync(workflowsDir)
    .filter((file) => /\.ya?ml$/u.test(file))
    .filter((file) =>
      /^\s*-?\s*uses:\s*\S*pr-automerge-dependabot\.yml/mu.test(
        fs.readFileSync(path.join(workflowsDir, file), "utf8"),
      ),
    );
  assert.deepEqual(callers, []);
});

const setupDotnet = update(
  "actions/setup-dotnet",
  "version-update:semver-minor",
  "github_actions",
  {
    prevVersion: "6.0.0",
    newVersion: "6.1.0",
  },
);

test("a single update whose title names its versions arms", async () => {
  const { armCalls, notices } = await runGate({
    updates: [setupDotnet],
    title:
      "build: bump actions/setup-dotnet from 6.0.0 to 6.1.0 in /.github/actions/dotnet-format",
    body: "Bumps [actions/setup-dotnet](https://github.com/actions/setup-dotnet) from 6.0.0 to 6.1.0.",
  });
  assert.deepEqual(notices, []);
  assert.equal(armCalls.length, 1);
});

test("a grouped update whose Updates lines name its versions arms", async () => {
  const { armCalls, notices } = await runGate({
    updates: [setupDotnet, setupDotnet],
    title:
      "build: bump the vendor-actions group across 2 directories with 1 update",
    body: "Updates `actions/setup-dotnet` from 6.0.0 to 6.1.0\nUpdates `actions/setup-dotnet` from 6.0.0 to 6.1.0",
  });
  assert.deepEqual(notices, []);
  assert.equal(armCalls.length, 1);
});

test("a grouped update whose body was cut off after its table arms", async () => {
  const checkout = { ...setupDotnet, dependencyName: "actions/checkout" };
  const { armCalls, notices } = await runGate({
    updates: [setupDotnet, checkout],
    title:
      "build: bump the vendor-actions group across 1 directory with 2 updates",
    body: [
      "| Package | From | To |",
      "| --- | --- | --- |",
      "| [actions/setup-dotnet](https://github.com/actions/setup-dotnet) | `6.0.0` | `6.1.0` |",
      "| [actions/checkout](https://github.com/actions/checkout) | `6.0.0` | `6.1.0` |",
      "",
      "Updates `actions/setup-dotnet` from 6.0.0 to 6.1.0",
    ].join("\n"),
  });
  assert.deepEqual(notices, []);
  assert.equal(armCalls.length, 1);
});

test("a table row the metadata lacks skips", async () => {
  assertSkipped(
    await runGate({
      updates: [setupDotnet],
      title:
        "build: bump the vendor-actions group across 1 directory with 2 updates",
      body: [
        "| [actions/setup-dotnet](https://github.com/actions/setup-dotnet) | `6.0.0` | `6.1.0` |",
        "| [actions/checkout](https://github.com/actions/checkout) | `5.0.0` | `6.0.0` |",
      ].join("\n"),
    }),
    /metadata does not include actions\/checkout from 5\.0\.0 to 6\.0\.0/u,
  );
});

test("a title naming other versions than the metadata skips and disarms", async () => {
  const result = await runGate({
    updates: [setupDotnet],
    title: "build: bump actions/setup-dotnet from 6.0.0 to 6.0.1",
    body: "",
    autoMerge: { enabled_by: { login: "github-actions[bot]" } },
  });
  assert.equal(result.armCalls.length, 0);
  assert.match(
    result.notices[0],
    /do not name actions\/setup-dotnet from 6\.0\.0 to 6\.1\.0/u,
  );
  assert.equal(result.disarmCalls.length, 1);
});

test("an Updates line the metadata lacks skips", async () => {
  assertSkipped(
    await runGate({
      updates: [setupDotnet],
      title:
        "build: bump the vendor-actions group across 1 directory with 2 updates",
      body: "Updates `actions/setup-dotnet` from 6.0.0 to 6.1.0\nUpdates `actions/checkout` from 5.0.0 to 6.0.0",
    }),
    /metadata does not include actions\/checkout from 5\.0\.0 to 6\.0\.0/u,
  );
});

test("metadata without versions skips", async () => {
  assertSkipped(
    await runGate({
      updates: [
        {
          dependencyName: "actions/setup-dotnet",
          updateType: "version-update:semver-minor",
          packageEcosystem: "github_actions",
        },
      ],
      title: "build: bump actions/setup-dotnet from 6.0.0 to 6.1.0",
      body: "",
    }),
    /has no from or to version/u,
  );
});

test("an arm refused because the PR is in clean status squash-merges directly at head sha", async () => {
  const { armCalls, mergeCalls, warnings } = await runGate({
    armError: new Error("Pull request is in clean status"),
  });
  assert.equal(armCalls.length, 1);
  assert.equal(warnings.length, 0);
  assert.deepEqual(mergeCalls, [
    {
      owner: "melodic-software",
      repo: "medley",
      pull_number: 7,
      merge_method: "squash",
      sha: HEAD,
    },
  ]);
});

test("an arm refused because the PR is in unstable status only warns", async () => {
  const { armCalls, mergeCalls, warnings } = await runGate({
    armError: new Error("Pull request is in unstable status"),
  });
  assert.equal(armCalls.length, 1);
  assert.equal(mergeCalls.length, 0);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /Could not arm auto-merge on #7/u);
  assert.match(warnings[0], /unstable status/u);
});

test("any other arm failure still fails the job", async () => {
  await assert.rejects(
    runGate({ armError: new Error("Head sha did not match") }),
    /Head sha did not match/u,
  );
});

test("the standards read checks out the resolved commit and fails closed without it", () => {
  const { execFileSync } = require("node:child_process");
  const os = require("node:os");
  const { STANDARDS_POLICY_PATH, readStandardsPolicy } = require(
    path.join(actionDir, "gate.cjs"),
  );
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gate-standards-"));
  try {
    const standards = path.join(root, "standards");
    const git = (...args) => execFileSync("git", ["-C", standards, ...args]);
    fs.mkdirSync(path.join(standards, path.dirname(STANDARDS_POLICY_PATH)), {
      recursive: true,
    });
    fs.writeFileSync(path.join(standards, STANDARDS_POLICY_PATH), policyText());
    git("-c", "init.defaultBranch=main", "init", "-q");
    git("config", "uploadpack.allowAnySHA1InWant", "true");
    git("add", ".");
    git(
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.invalid",
      "commit",
      "-qm",
      "s",
    );
    fs.mkdirSync(path.join(root, "temp"));
    const env = {
      PATH: process.env.PATH,
      RUNNER_TEMP: path.join(root, "temp"),
      STANDARDS_REF: "main",
      STANDARDS_URL: `file://${standards}`,
    };
    assert.deepEqual(readStandardsPolicy(env), { text: policyText() });
    const missing = readStandardsPolicy({ ...env, STANDARDS_REF: "absent" });
    assert.equal(missing.text, undefined);
    assert.match(missing.failure, /could not be read/u);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("an unreadable standards repository fails the event path closed, a synced copy at the base notwithstanding", async () => {
  const os = require("node:os");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gate-unreadable-"));
  try {
    fs.mkdirSync(path.join(root, "temp"));
    for (const standardsEnv of [
      { STANDARDS_URL: `file://${path.join(root, "absent")}` },
      { STANDARDS_REF: "bad..ref" },
    ]) {
      const result = await runGate({
        autoMerge: { enabled_by: {} },
        baseSyncedCopy: policyText(),
        standardsEnv: {
          PATH: process.env.PATH,
          RUNNER_TEMP: path.join(root, "temp"),
          STANDARDS_REF: "main",
          STANDARDS_URL: `file://${path.join(root, "absent")}`,
          ...standardsEnv,
        },
      });
      assert.equal(result.armCalls.length, 0);
      assert.match(
        result.notices[0],
        /the standards components\/dependabot-policy\/policy\.json could not be read/u,
      );
      assert.equal(result.disarmCalls.length, 1);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("standardsNamed accepts only the standards repository download-standards reads", () => {
  const { standardsNamed } = require(path.join(actionDir, "gate.cjs"));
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
    [
      "  standards_repository: melodic-software/standards\n",
      "no standards_repository",
    ],
  ]) {
    assert.equal(
      standardsNamed(text).failure,
      `docs/conventions/source-control.yaml names ${shown}, not melodic-software/standards, so no dependabot policy is read`,
    );
  }
});

const v3PolicyText = ({ ecosystems, reviewOnly } = {}) =>
  JSON.stringify({
    schemaVersion: 3,
    trustTiers: {
      own: {
        cooldownDays: 0,
        autoMergeUpdates: ["patch", "minor", "zero-minor"],
        majorGate: "ai-review",
        skipAiReview: true,
        reviewed: "2026-12-19",
        basis: "first-party org packages",
        ecosystems: {
          "github-actions": ["melodic-software/*"],
          npm: ["@melodic-software/*"],
          nuget: ["Melodic.*"],
        },
      },
      platform: {
        cooldownDays: 0,
        autoMergeUpdates: ["patch", "minor", "zero-minor"],
        majorGate: "ai-review",
        skipAiReview: true,
        reviewed: "2026-12-19",
        basis: "platform vendors",
        ecosystems: {
          "github-actions": [
            "actions/*",
            "github/*",
            "anthropics/*",
            "microsoft/*",
            "azure/*",
          ],
          npm: ["@azure/*", "@microsoft/*", "typescript", "react"],
          nuget: ["Microsoft.*", "System.*"],
          "dotnet-sdk": ["*"],
          pip: ["pyright"],
          uv: ["pyright"],
          gomod: ["golang.org/*"],
          docker: ["ubuntu", "node", "mcr.microsoft.com/*"],
        },
      },
      ecosystem: {
        cooldownDays: 3,
        autoMergeUpdates: ["patch", "minor", "zero-minor"],
        majorGate: "ai-review",
        skipAiReview: true,
        reviewed: "2026-12-19",
        basis: "major ecosystem infra",
        ecosystems: {
          "github-actions": ["astral-sh/*", "docker/*"],
          npm: ["@biomejs/*", "vitest", "yaml", "ajv"],
          nuget: ["Serilog*", "Pulumi*"],
          pip: ["ruff", "pytest*"],
          uv: ["ruff", "uv"],
          gomod: ["github.com/moby/*", "go.opentelemetry.io/*"],
        },
      },
      community: {
        cooldownDays: 7,
        autoMergeUpdates: [],
        nonMajorGate: "ai-review",
        majorGate: "ai-review",
        skipAiReview: false,
        reviewed: "2026-12-19",
        basis: "default community tier",
      },
    },
    autoMerge: {
      ecosystems: ecosystems ?? [
        "github-actions",
        "npm",
        "pip",
        "uv",
        "nuget",
        "dotnet-sdk",
        "gomod",
        "docker",
      ],
      reviewOnly: reviewOnly ?? [],
    },
  });

const aiVerdictComment = ({
  sha = HEAD,
  author = "github-actions[bot]",
  outcome = "pass",
  code = "pass",
  codeFindings = "0",
  codeProvenance = "ai-review",
  security = "pass",
  securityFindings = "0",
  securityProvenance = "ai-review",
} = {}) => ({
  user: { login: author },
  body: [
    "<!-- automation-review-pull-request -->",
    `<!-- automation-review-pull-request:v1 sha=${sha} outcome=${outcome} code=${code} code_findings=${codeFindings} code_provenance=${codeProvenance} security=${security} security_findings=${securityFindings} security_provenance=${securityProvenance} -->`,
    "### Review PR",
  ].join("\n"),
});

test("v3 trustTiers arms all 8 ecosystems across own, platform, and ecosystem non-major updates including 0.x minors", async () => {
  const cases = [
    ["github_actions", "melodic-software/ci-workflows", "0.3.0", "0.4.0"],
    ["github_actions", "actions/checkout", "0.3.0", "0.4.0"],
    ["github_actions", "astral-sh/setup-uv", "0.5.0", "0.6.0"],
    ["npm_and_yarn", "@melodic-software/core", "0.1.0", "0.2.0"],
    ["npm_and_yarn", "@azure/identity", "4.1.0", "4.2.0"],
    ["npm_and_yarn", "@biomejs/biome", "0.9.0", "0.10.0"],
    ["pip", "ruff", "0.8.0", "0.9.0"],
    ["uv", "pyright", "1.1.0", "1.2.0"],
    ["nuget", "Microsoft.Extensions.Logging", "9.0.0", "9.1.0"],
    ["dotnet_sdk", "dotnet-sdk", "10.0.100", "10.0.101"],
    ["dotnet-sdk", "dotnet-sdk", "10.0.100", "10.0.101"],
    ["gomod", "golang.org/x/sys", "0.29.0", "0.30.0"],
    ["go_modules", "go.opentelemetry.io/otel", "1.30.0", "1.31.0"],
    ["docker", "ubuntu", "24.04", "24.10"],
  ];
  for (const [eco, name, prevVersion, newVersion] of cases) {
    const { armCalls, notices } = await runGate({
      policy: v3PolicyText(),
      updates: [
        update(name, "version-update:semver-minor", eco, {
          prevVersion,
          newVersion,
        }),
      ],
    });
    assert.deepEqual(notices, [], `${eco}:${name} should arm immediately`);
    assert.equal(armCalls.length, 1, `${eco}:${name} should arm`);
  }
});

test("v3 trustTiers gates community, >=1.0 major, 0.x->1.0 major, and reviewOnly on a clean AI review verdict", async () => {
  const gatedCases = [
    [
      "community patch",
      update("left-pad", "version-update:semver-patch", "npm_and_yarn", {
        prevVersion: "1.2.0",
        newVersion: "1.2.1",
      }),
      /left-pad is a community update and awaits a clean AI review verdict/u,
      [],
    ],
    [
      "community 0.x minor",
      update("left-pad", "version-update:semver-minor", "npm_and_yarn", {
        prevVersion: "0.2.0",
        newVersion: "0.3.0",
      }),
      /left-pad is a community update and awaits a clean AI review verdict/u,
      [],
    ],
    [
      "platform >=1.0 major",
      update(
        "actions/checkout",
        "version-update:semver-major",
        "github_actions",
        {
          prevVersion: "6.0.0",
          newVersion: "7.0.0",
        },
      ),
      /actions\/checkout is a major update and awaits a clean AI review verdict/u,
      [],
    ],
    [
      "ecosystem 0.x -> 1.0 major",
      update("ruff", "version-update:semver-minor", "pip", {
        prevVersion: "0.9.0",
        newVersion: "1.0.0",
      }),
      /ruff is a major update and awaits a clean AI review verdict/u,
      [],
    ],
    [
      "reviewOnly dependency",
      update("yaml", "version-update:semver-patch", "npm_and_yarn", {
        prevVersion: "2.7.0",
        newVersion: "2.7.1",
      }),
      /yaml is a review-only dependency and awaits a clean AI review verdict/u,
      [
        {
          repository: "melodic-software/medley",
          ecosystem: "npm",
          directory: "/",
          dependency: "yaml",
        },
      ],
    ],
  ];

  for (const [label, depUpdate, expectedReason, reviewOnly] of gatedCases) {
    const policy = v3PolicyText({ reviewOnly });
    assertSkipped(
      await runGate({ policy, updates: [depUpdate], comments: [] }),
      expectedReason,
    );
    const armed = await runGate({
      policy,
      updates: [depUpdate],
      comments: [aiVerdictComment()],
    });
    assert.deepEqual(
      armed.notices,
      [],
      `${label} should arm when AI verdict is clean`,
    );
    assert.equal(armed.armCalls.length, 1, `${label} should call arm`);
  }
});

test("v3 AI verdict rejects findings, hold outcome, degraded provenance, wrong sha, or untrusted author", async () => {
  const communityUpdate = update(
    "left-pad",
    "version-update:semver-patch",
    "npm_and_yarn",
  );
  const badVerdicts = [
    ["code finding", aiVerdictComment({ codeFindings: "1" })],
    ["security finding", aiVerdictComment({ securityFindings: "1" })],
    ["outcome hold", aiVerdictComment({ outcome: "hold" })],
    [
      "degraded code provenance",
      aiVerdictComment({ codeProvenance: "degraded-deterministic" }),
    ],
    [
      "automation-off security provenance",
      aiVerdictComment({ securityProvenance: "automation-off-deterministic" }),
    ],
    ["stale sha", aiVerdictComment({ sha: "f".repeat(40) })],
    ["non-bot author", aiVerdictComment({ author: "octocat" })],
  ];
  for (const [label, comment] of badVerdicts) {
    const result = await runGate({
      policy: v3PolicyText(),
      updates: [communityUpdate],
      comments: [comment],
    });
    assert.equal(result.armCalls.length, 0, `${label} must not arm`);
    assert.match(result.notices[0], /awaits a clean AI review verdict/u);
  }
  const mixed = await runGate({
    policy: v3PolicyText(),
    updates: [communityUpdate],
    comments: [aiVerdictComment(), aiVerdictComment({ codeFindings: "1" })],
  });
  assert.equal(
    mixed.armCalls.length,
    0,
    "mixed clean+dirty verdicts must not arm",
  );
});

test("v3 fails closed on 0.x updates with missing or unrecognized updateType", async () => {
  for (const badType of ["", undefined, "version-update:unknown"]) {
    assertSkipped(
      await runGate({
        policy: v3PolicyText(),
        updates: [
          update("actions/checkout", badType, "github_actions", {
            prevVersion: "0.3.0",
            newVersion: "0.3.1",
          }),
        ],
      }),
      /actions\/checkout is not a patch, minor, or major semver update/u,
    );
  }
});

test("runReviewEvent arms a gated community Dependabot PR after AI review completes and squash-merges on clean status", async () => {
  const { runReviewEvent } = require(path.join(actionDir, "gate.cjs"));
  const commitMsg = [
    "build: bump left-pad from 1.2.0 to 1.2.1",
    "",
    "Bumps left-pad from 1.2.0 to 1.2.1.",
    "",
    "---",
    "updated-dependencies:",
    "- dependency-name: left-pad",
    "  dependency-version: 1.2.1",
    "  dependency-type: direct:development",
    "  update-type: version-update:semver-patch",
    "...",
  ].join("\n");
  const pr = {
    number: 42,
    node_id: "PR_42",
    state: "open",
    user: { id: DEPENDABOT_ID },
    title: "build: bump left-pad from 1.2.0 to 1.2.1",
    body: "Updates `left-pad` from 1.2.0 to 1.2.1",
    head: { sha: HEAD, ref: "dependabot/npm_and_yarn/left-pad-1.2.1" },
    base: { sha: BASE },
    auto_merge: null,
  };
  const mergeCalls = [];
  const github = {
    rest: {
      pulls: {
        get: async () => ({ data: pr }),
        listCommits: Symbol("listCommits"),
        merge: async (params) => {
          mergeCalls.push(params);
          return {};
        },
      },
      issues: { listComments: Symbol("listComments") },
      repos: {
        getContent: async () => ({ data: NAMES_STANDARDS }),
      },
    },
    paginate: async (route) =>
      route === github.rest.issues.listComments
        ? [aiVerdictComment()]
        : [
            {
              ...dependabotCommit(),
              commit: {
                ...dependabotCommit().commit,
                message: commitMsg,
              },
            },
          ],
    graphql: async () => {
      throw new Error("Pull request is in clean status");
    },
  };
  const notices = [];
  const infos = [];
  await runReviewEvent({
    github,
    context: {
      repo: { owner: "melodic-software", repo: "medley" },
      payload: {
        workflow_run: {
          conclusion: "success",
          head_branch: pr.head.ref,
          head_sha: HEAD,
          pull_requests: [{ number: 42 }],
        },
      },
    },
    core: {
      notice: (m) => notices.push(m),
      warning: (m) => assert.fail(`unexpected warning: ${m}`),
      info: (m) => infos.push(m),
    },
    env: {
      PACKAGE_AUTO_MERGE: "true",
      REVIEW_ONLY_DEPENDENCIES: "[]",
      PUBLISHER_ALLOWLIST: "",
    },
    readStandards: () => ({ text: v3PolicyText() }),
  });
  assert.deepEqual(notices, []);
  assert.deepEqual(mergeCalls, [
    {
      owner: "melodic-software",
      repo: "medley",
      pull_number: 42,
      merge_method: "squash",
      sha: HEAD,
    },
  ]);
  assert.match(infos[0], /Squash-merged #42/u);
});
