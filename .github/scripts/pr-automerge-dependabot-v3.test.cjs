"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");

const actionDir = path.join(__dirname, "..", "actions", "automerge-dependabot");
const { DEPENDABOT_ID, SOURCE_CONTROL_PATH, WEB_FLOW_ID, runEvent, runReviewEvent } = require(
  path.join(actionDir, "gate.cjs"),
);
const { reviewActions } = require(path.join(actionDir, "review-run-fixtures.cjs"));

const NAMES_STANDARDS = "standards_repository: melodic-software/standards\n";
const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);

const dependabotCommit = (sha = HEAD) => ({
  sha,
  author: { id: DEPENDABOT_ID },
  committer: { id: WEB_FLOW_ID },
  commit: { verification: { verified: true, reason: "valid" } },
});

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
    .map((u) => `Updates \`${u?.dependencyName}\` from ${u?.prevVersion} to ${u?.newVersion}`)
    .join("\n");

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
          "github-actions": ["actions/*", "github/*", "anthropics/*", "microsoft/*", "azure/*"],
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
  outcome = "pass",
  code = "pass",
  codeFindings = "0",
  codeProvenance = "ai-review",
  security = "pass",
  securityFindings = "0",
  securityProvenance = "ai-review",
} = {}) => ({
  user: { login: "github-actions[bot]" },
  body: [
    "<!-- automation-review-pull-request -->",
    `<!-- automation-review-pull-request:v1 sha=${sha} outcome=${outcome} code=${code} code_findings=${codeFindings} code_provenance=${codeProvenance} security=${security} security_findings=${securityFindings} security_provenance=${securityProvenance} -->`,
    "### Review PR",
  ].join("\n"),
});

const PULL_REPOSITORY = "melodic-software/claude-code-plugins";
const paginateWith = (comments, commits, github) => async (route, params) => {
  if (route === github.rest.issues.listComments) return comments;
  return route === github.rest.pulls.listCommits ? commits : (await route(params)).data;
};

async function runGate({
  armError = null,
  updates = [update("actions/checkout", "version-update:semver-patch")],
  commits = [dependabotCommit()],
  comments = [],
  review = { runs: [] },
  packageAutoMerge = "true",
  reviewOnly = "[]",
  publisherAllowlist = "",
  policy = v3PolicyText(),
} = {}) {
  const armCalls = [];
  const mergeCalls = [];
  const notices = [];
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
      issues: { listComments: Symbol("listComments") },
      actions: reviewActions({ repository: PULL_REPOSITORY, prNumber: 7, headSha: HEAD }, review),
      repos: {
        getContent: async (params) => {
          if (params.path === "automation.json") {
            throw Object.assign(new Error("Not Found"), { status: 404 });
          }
          assert.equal(params.path, SOURCE_CONTROL_PATH);
          return { data: NAMES_STANDARDS };
        },
      },
    },
    paginate: (...call) => paginateWith(comments, commits, github)(...call),
    graphql: async (query, variables) => {
      if (/enablePullRequestAutoMerge/u.test(query)) {
        armCalls.push({ query, variables });
        if (armError) throw armError;
      }
      return {};
    },
  };
  await runEvent({
    github,
    context: {
      repo: { owner: "melodic-software", repo: "claude-code-plugins" },
      payload: {
        pull_request: {
          number: 7,
          node_id: "PR_node",
          user: { id: DEPENDABOT_ID },
          title: "build: bump dependency",
          body: updatesBody(updates),
          head: { sha: HEAD },
          base: { ref: "main", sha: BASE },
          auto_merge: null,
        },
      },
    },
    core: {
      notice: (m) => notices.push(m),
      warning: (m) => warnings.push(m),
      info: () => {},
    },
    env: {
      UPDATED_DEPENDENCIES_JSON: JSON.stringify(updates),
      PUBLISHER_ALLOWLIST: publisherAllowlist,
      SENDER_ID: String(DEPENDABOT_ID),
      METADATA_OUTCOME: "success",
      PACKAGE_AUTO_MERGE: packageAutoMerge,
      REVIEW_ONLY_DEPENDENCIES: reviewOnly,
    },
    readStandards: () => ({ text: policy }),
  });
  return { armCalls, mergeCalls, notices, warnings };
}

function assertSkipped(result, reason) {
  assert.equal(result.armCalls.length, 0);
  assert.equal(result.notices.length, 1);
  assert.match(result.notices[0], reason);
}

test("an arm refused because the PR is in clean status squash-merges directly at head sha", async () => {
  const { armCalls, mergeCalls, warnings } = await runGate({
    armError: new Error("Pull request is in clean status"),
  });
  assert.equal(armCalls.length, 1);
  assert.equal(warnings.length, 0);
  assert.deepEqual(mergeCalls, [
    {
      owner: "melodic-software",
      repo: "claude-code-plugins",
      pull_number: 7,
      merge_method: "squash",
      sha: HEAD,
    },
  ]);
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
      update("actions/checkout", "version-update:semver-major", "github_actions", {
        prevVersion: "6.0.0",
        newVersion: "7.0.0",
      }),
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
          repository: "melodic-software/claude-code-plugins",
          ecosystem: "npm",
          directory: "/",
          dependency: "yaml",
        },
      ],
    ],
  ];

  for (const [label, depUpdate, expectedReason, reviewOnly] of gatedCases) {
    const policy = v3PolicyText({ reviewOnly });
    assertSkipped(await runGate({ policy, updates: [depUpdate], comments: [] }), expectedReason);
    const armed = await runGate({
      policy,
      updates: [depUpdate],
      review: {},
    });
    assert.deepEqual(armed.notices, [], `${label} should arm when its review run passed`);
    assert.equal(armed.armCalls.length, 1, `${label} should call arm`);
  }
});

test("v3 AI verdict rejects findings, hold outcome and degraded provenance although a review run passed", async () => {
  const communityUpdate = update("left-pad", "version-update:semver-patch", "npm_and_yarn");
  const badVerdicts = [
    ["code finding", aiVerdictComment({ codeFindings: "1" })],
    ["security finding", aiVerdictComment({ securityFindings: "1" })],
    ["outcome hold", aiVerdictComment({ outcome: "hold" })],
    ["degraded code provenance", aiVerdictComment({ codeProvenance: "degraded-deterministic" })],
    [
      "automation-off security provenance",
      aiVerdictComment({ securityProvenance: "automation-off-deterministic" }),
    ],
  ];
  for (const [label, comment] of badVerdicts) {
    const result = await runGate({
      updates: [communityUpdate],
      comments: [comment],
      review: {},
    });
    assert.equal(result.armCalls.length, 0, `${label} must not arm`);
    assert.match(result.notices[0], /awaits a clean AI review verdict/u);
  }
  const mixed = await runGate({
    updates: [communityUpdate],
    comments: [aiVerdictComment(), aiVerdictComment({ codeFindings: "1" })],
    review: {},
  });
  assert.equal(mixed.armCalls.length, 0, "mixed clean+dirty verdicts must not arm");
  const earlierCommit = await runGate({
    updates: [communityUpdate],
    comments: [aiVerdictComment({ sha: "f".repeat(40), outcome: "fail", codeFindings: "1" })],
    review: {},
  });
  assert.equal(earlierCommit.armCalls.length, 1, "a verdict on an earlier commit does not count");
});

test("v3 fails closed on 0.x updates with missing or unrecognized updateType", async () => {
  for (const badType of ["", undefined, "version-update:unknown"]) {
    assertSkipped(
      await runGate({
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
    base: { ref: "main", sha: BASE },
    auto_merge: null,
  };
  const mergeCalls = [];
  const github = {
    rest: {
      pulls: {
        list: async () => ({ data: [{ ...pr, number: 41, head: { sha: BASE, ref: "x" } }, pr] }),
        get: async () => assert.fail("the listed pull request is used"),
        listCommits: Symbol("listCommits"),
        merge: async (params) => {
          mergeCalls.push(params);
          return {};
        },
      },
      issues: { listComments: Symbol("listComments") },
      actions: reviewActions({ repository: PULL_REPOSITORY, prNumber: 42, headSha: HEAD }),
      repos: {
        getContent: async () => ({ data: NAMES_STANDARDS }),
      },
    },
    paginate: (...call) =>
      paginateWith(
        [],
        [{ ...dependabotCommit(), commit: { ...dependabotCommit().commit, message: commitMsg } }],
        github,
      )(...call),
    graphql: async () => {
      throw new Error("Pull request is in clean status");
    },
  };
  const notices = [];
  const infos = [];
  await runReviewEvent({
    github,
    context: {
      repo: { owner: "melodic-software", repo: "claude-code-plugins" },
      payload: {
        workflow_run: {
          conclusion: "success",
          display_title: `Dependabot review ${HEAD}`,
          head_branch: "main",
          head_sha: "d".repeat(40),
          pull_requests: [],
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
      repo: "claude-code-plugins",
      pull_number: 42,
      merge_method: "squash",
      sha: HEAD,
    },
  ]);
  assert.match(infos[0], /Squash-merged #42/u);
});

async function reviewNotices({ payload, env, sourceControl, readStandards }) {
  const requested = [];
  const notices = [];
  const pr = {
    number: 42,
    state: "open",
    user: { id: DEPENDABOT_ID },
    head: { sha: HEAD, ref: "dependabot/npm_and_yarn/left-pad-1.2.1" },
    base: { sha: BASE },
    auto_merge: null,
  };
  const message = [
    "---",
    "updated-dependencies:",
    "- dependency-name: left-pad",
    "  dependency-version: 1.2.1",
    "...",
  ].join("\n");
  await runReviewEvent({
    github: {
      rest: {
        pulls: {
          get: async (params) => {
            requested.push(params);
            return { data: pr };
          },
        },
        repos: { getContent: async () => ({ data: sourceControl }) },
      },
      paginate: async () => [{ sha: HEAD, commit: { message } }],
    },
    context: {
      repo: { owner: "melodic-software", repo: "claude-code-plugins" },
      payload,
    },
    core: { notice: (m) => notices.push(m) },
    env,
    readStandards,
  });
  return { notices, requested };
}

test("runReviewEvent reports the base policy failure for an explicit pull request number", async () => {
  const { notices, requested } = await reviewNotices({
    payload: {},
    env: { PR_NUMBER: "42", REVIEW_ONLY_DEPENDENCIES: "[]" },
    sourceControl: NAMES_STANDARDS,
    readStandards: () => ({ failure: "the policy is unreadable" }),
  });
  assert.deepEqual(requested, [
    { owner: "melodic-software", repo: "claude-code-plugins", pull_number: 42 },
  ]);
  assert.deepEqual(notices, ["Auto-merge not armed: the policy is unreadable."]);
});

test("runReviewEvent reports an invalid policy for a pull request comment", async () => {
  const { notices, requested } = await reviewNotices({
    payload: { issue: { number: 42, pull_request: {} } },
    env: { REVIEW_ONLY_DEPENDENCIES: "[]" },
    sourceControl: NAMES_STANDARDS,
    readStandards: () => ({ text: "not JSON" }),
  });
  assert.deepEqual(requested, [
    { owner: "melodic-software", repo: "claude-code-plugins", pull_number: 42 },
  ]);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /^Auto-merge not armed: .* is not a readable dependabot policy/u);
});
