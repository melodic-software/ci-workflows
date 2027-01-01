"use strict";

const assert = require("node:assert/strict");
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

const actionDir = path.join(__dirname, "..", "actions", "automerge-dependabot");
const { SOURCE_CONTROL_PATH, gateAtBase, proveDependabotReview } = require(
  path.join(actionDir, "gate.cjs"),
);
const { reviewActions } = require(path.join(actionDir, "review-run-fixtures.cjs"));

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
          pip: ["azure-identity"],
          uv: ["azure-identity"],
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

const PULL_REPOSITORY = "melodic-software/example";
const REPO = { owner: "melodic-software", repo: "example" };

async function runGate({
  updates = [update("actions/checkout", "version-update:semver-patch")],
  comments = [],
  review = { runs: [] },
  policy = v3PolicyText(),
} = {}) {
  const github = {
    rest: {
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
    paginate: async (route, params) =>
      route === github.rest.issues.listComments ? comments : (await route(params)).data,
  };
  const pr = {
    number: 7,
    user: { id: DEPENDABOT_ID },
    title: "build: bump dependency",
    body: updatesBody(updates),
    head: { sha: HEAD },
    base: { ref: "main", sha: BASE },
  };
  const reason = await gateAtBase({
    github,
    context: { repo: REPO },
    pr,
    env: { PUBLISHER_ALLOWLIST: "", PACKAGE_AUTO_MERGE: "true", REVIEW_ONLY_DEPENDENCIES: "[]" },
    readStandards: () => ({ text: policy }),
    updates,
    listCommits: async () => [dependabotCommit()],
    proveReview: () => proveDependabotReview({ github, repo: REPO, pr }),
  });
  return { reason };
}

test("v3 trustTiers passes all 8 ecosystems across own, platform, and ecosystem non-major updates including 0.x minors", async () => {
  const cases = [
    ["github_actions", "melodic-software/ci-workflows", "0.3.0", "0.4.0"],
    ["github_actions", "actions/checkout", "0.3.0", "0.4.0"],
    ["github_actions", "astral-sh/setup-uv", "0.5.0", "0.6.0"],
    ["npm_and_yarn", "@melodic-software/core", "0.1.0", "0.2.0"],
    ["npm_and_yarn", "@azure/identity", "4.1.0", "4.2.0"],
    ["npm_and_yarn", "@biomejs/biome", "0.9.0", "0.10.0"],
    ["pip", "ruff", "0.8.0", "0.9.0"],
    ["uv", "azure-identity", "1.1.0", "1.2.0"],
    ["nuget", "Microsoft.Extensions.Logging", "9.0.0", "9.1.0"],
    ["dotnet_sdk", "dotnet-sdk", "10.0.100", "10.0.101"],
    ["dotnet-sdk", "dotnet-sdk", "10.0.100", "10.0.101"],
    ["gomod", "golang.org/x/sys", "0.29.0", "0.30.0"],
    ["go_modules", "go.opentelemetry.io/otel", "1.30.0", "1.31.0"],
    ["docker", "ubuntu", "24.04", "24.10"],
  ];
  for (const [eco, name, prevVersion, newVersion] of cases) {
    const { reason } = await runGate({
      updates: [update(name, "version-update:semver-minor", eco, { prevVersion, newVersion })],
    });
    assert.equal(reason, "", `${eco}:${name} should pass`);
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
          repository: "melodic-software/example",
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
    const reviewed = await runGate({ policy, updates: [depUpdate], review: {} });
    assert.equal(reviewed.reason, "", `${label} should pass when its review run passed`);
  }
});

test("v3 AI verdict rejects findings, hold outcome and degraded provenance although a review run passed", async () => {
  const communityUpdate = update("left-pad", "version-update:semver-patch", "npm_and_yarn");
  const badVerdicts = [
    ["code finding", aiVerdictComment({ codeFindings: "1" })],
    ["security finding", aiVerdictComment({ securityFindings: "1" })],
    ["outcome hold", aiVerdictComment({ outcome: "hold" })],
    ["outcome waiting", aiVerdictComment({ outcome: "waiting" })],
    ["degraded code provenance", aiVerdictComment({ codeProvenance: "degraded-deterministic" })],
    [
      "automation-off security provenance",
      aiVerdictComment({ securityProvenance: "automation-off-deterministic" }),
    ],
  ];
  for (const [label, comment] of badVerdicts) {
    const result = await runGate({ updates: [communityUpdate], comments: [comment], review: {} });
    assert.match(result.reason, /awaits a clean AI review verdict/u, label);
  }
  const mixed = await runGate({
    updates: [communityUpdate],
    comments: [aiVerdictComment(), aiVerdictComment({ codeFindings: "1" })],
    review: {},
  });
  assert.match(mixed.reason, /awaits a clean AI review verdict/u, "one bad verdict is enough");
  const earlierCommit = await runGate({
    updates: [communityUpdate],
    comments: [aiVerdictComment({ sha: "f".repeat(40), outcome: "fail", codeFindings: "1" })],
    review: {},
  });
  assert.equal(earlierCommit.reason, "", "a verdict on an earlier commit does not count");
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
