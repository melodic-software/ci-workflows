import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEPENDABOT_USER_ID,
  WEB_FLOW_USER_ID,
} from "../../shared/github-bots.ts";
import { reducePrPipelineVerdicts } from "../pr-pipeline/index.mjs";
import {
  classifyDependabotPr,
  findDependabotProtectedPaths,
  parseDependabotCommitMetadata,
} from "./dependabot-tier.ts";

const HEAD_SHA = "a".repeat(40);
const BOT_ID = DEPENDABOT_USER_ID;
const WEB_FLOW = WEB_FLOW_USER_ID;

const SAMPLE_POLICY = Object.freeze({
  schemaVersion: 2,
  fastTrack: {
    npm: ["@anthropic-ai/claude-code"],
    "github-actions": ["anthropics/*"],
    own: ["acme-org/*"],
  },
  autoMerge: {
    ecosystems: ["github-actions", "npm", "pip", "uv", "nuget"],
    publishers: {
      "actions/*": { tier: "auto" },
      "github/*": { tier: "auto" },
      "anthropics/*": { tier: "auto" },
    },
    reviewOnly: [
      {
        repository: "acme-org/target-repo",
        ecosystem: "npm",
        directory: "/plugins/sql-server",
        dependency: "tedious",
      },
      {
        repository: "acme-org/target-repo",
        ecosystem: "npm",
        directory: "/",
        dependency: "@playwright/cli",
      },
    ],
    excludeSemverMajor: true,
    requiredCheck: "CI Status",
  },
});

function makeCommit({
  name = "mermaid",
  from = "12.4.0",
  to = "12.4.1",
  updateType = "version-update:semver-patch",
  sha = HEAD_SHA,
  authorId = BOT_ID,
  committerId = WEB_FLOW,
  verified = true,
  verificationReason = "valid",
} = {}) {
  return {
    sha,
    authorId,
    authorLogin: "dependabot[bot]",
    committerId,
    verified,
    verificationReason,
    message: [
      `chore(deps): Bump ${name} from ${from} to ${to}`,
      "",
      `Bumps [${name}](https://example.invalid/${name}) from ${from} to ${to}.`,
      "",
      "---",
      "updated-dependencies:",
      `- dependency-name: ${name}`,
      `  dependency-version: ${to}`,
      "  dependency-type: direct:production",
      `  update-type: ${updateType}`,
      "...",
    ].join("\n"),
  };
}

function makeInput(overrides = {}) {
  return {
    repository: "acme-org/target-repo",
    pr: {
      authorLogin: "dependabot[bot]",
      authorId: BOT_ID,
      title: "chore(deps): Bump mermaid from 12.4.0 to 12.4.1 in /lib/cdn-pins",
      body: "Updates `mermaid` from 12.4.0 to 12.4.1",
      headSha: HEAD_SHA,
      headRef: "dependabot/npm_and_yarn/lib/cdn-pins/mermaid-12.4.1",
    },
    commits: [makeCommit()],
    commitsTruncated: false,
    files: [
      { filename: "lib/cdn-pins/package.json" },
      { filename: "lib/cdn-pins/package-lock.json" },
    ],
    filesTruncated: false,
    policy: SAMPLE_POLICY,
    expectedDependabotId: BOT_ID,
    expectedWebFlowId: WEB_FLOW,
    ...overrides,
  };
}

test("non-Dependabot PR returns not-dependabot and does not skip AI review", () => {
  const res = classifyDependabotPr(
    makeInput({
      pr: { ...makeInput().pr, authorLogin: "human-dev", authorId: 12345 },
    }),
  );
  assert.equal(res.isDependabot, false);
  assert.equal(res.tier, "not-dependabot");
  assert.equal(res.skipAiReview, false);
});

test("patch non-protected non-reviewOnly Dependabot PR classifies as auto tier", () => {
  const res = classifyDependabotPr(makeInput());
  assert.equal(res.isDependabot, true);
  assert.equal(res.tier, "auto");
  assert.equal(res.skipAiReview, true);
  assert.deepEqual(res.reasons, []);
  assert.equal(res.updates.length, 1);
  assert.equal(res.updates[0]?.dependencyName, "mermaid");
});

test("protected .github/ path forces review tier", () => {
  const res = classifyDependabotPr(
    makeInput({
      pr: {
        authorLogin: "dependabot[bot]",
        authorId: BOT_ID,
        title: "chore(deps): Bump uv from 0.13.10 to 0.13.11 in /.github",
        body: "",
        headSha: HEAD_SHA,
        headRef: "dependabot/pip/dot-github/uv-0.13.11",
      },
      commits: [
        makeCommit({
          name: "uv",
          from: "0.13.10",
          to: "0.13.11",
          updateType: "version-update:semver-patch",
        }),
      ],
      files: [{ filename: ".github/requirements-relock.txt" }],
    }),
  );
  assert.equal(res.tier, "review");
  assert.equal(res.skipAiReview, false);
  assert.deepEqual(res.protectedFiles, [".github/requirements-relock.txt"]);
  assert.ok(
    res.reasons.includes("protected-path:.github/requirements-relock.txt"),
  );
});

test(".factory.json and CODEOWNERS are treated as protected paths", () => {
  const matched = findDependabotProtectedPaths([
    { filename: ".factory.json" },
    { filename: "docs/CODEOWNERS" },
    { filename: "src/app.js" },
  ]);
  assert.deepEqual(matched, [".factory.json", "docs/CODEOWNERS"]);
});

test("reviewOnly dependency in matching directory forces review tier", () => {
  const res = classifyDependabotPr(
    makeInput({
      pr: {
        authorLogin: "dependabot[bot]",
        authorId: BOT_ID,
        title:
          "chore(deps): Bump tedious from 18.0.0 to 18.0.1 in /plugins/sql-server",
        body: "",
        headSha: HEAD_SHA,
        headRef: "dependabot/npm_and_yarn/plugins/sql-server/tedious-18.0.1",
      },
      commits: [
        makeCommit({
          name: "tedious",
          from: "18.0.0",
          to: "18.0.1",
          updateType: "version-update:semver-patch",
        }),
      ],
      files: [{ filename: "plugins/sql-server/package-lock.json" }],
    }),
  );
  assert.equal(res.tier, "review");
  assert.ok(res.reasons.includes("review-only:tedious"));
});

test("major bump forces review tier", () => {
  const res = classifyDependabotPr(
    makeInput({
      pr: {
        ...makeInput().pr,
        title:
          "chore(deps): Bump mermaid from 12.4.0 to 13.0.0 in /lib/cdn-pins",
        body: "Updates `mermaid` from 12.4.0 to 13.0.0",
      },
      commits: [
        makeCommit({
          name: "mermaid",
          from: "12.4.0",
          to: "13.0.0",
          updateType: "version-update:semver-major",
        }),
      ],
    }),
  );
  assert.equal(res.tier, "review");
  assert.ok(
    res.reasons.includes("update-type:version-update:semver-major:mermaid"),
  );
});

test("non-Dependabot remediation commit on Dependabot PR forces review tier", () => {
  const res = classifyDependabotPr(
    makeInput({
      commits: [
        makeCommit({ sha: "b".repeat(40) }),
        {
          sha: HEAD_SHA,
          authorId: 99999,
          authorLogin: "github-actions[bot]",
          committerId: 99999,
          verified: false,
          verificationReason: "unsigned",
          message: "fix(unblock): remediate PR #21075 failures",
        },
      ],
    }),
  );
  assert.equal(res.tier, "review");
  assert.ok(
    res.reasons.some((r) =>
      r.startsWith("unverified-or-non-dependabot-commit:"),
    ),
  );
});

test("unreadable policy fails closed to review tier", () => {
  const res = classifyDependabotPr(
    makeInput({ policy: null, policyError: "download-failed" }),
  );
  assert.equal(res.tier, "review");
  assert.ok(res.reasons.includes("policy-unreadable:download-failed"));
});

test(".factory.json dependabot overrides can disable auto tier or add reviewOnly deps", () => {
  const disabled = classifyDependabotPr(
    makeInput({ overrides: { autoTierEnabled: false } }),
  );
  assert.equal(disabled.tier, "review");
  assert.ok(disabled.reasons.includes("auto-tier-disabled-by-config"));

  const extraReviewOnly = classifyDependabotPr(
    makeInput({ overrides: { reviewOnlyDependencies: ["mermaid"] } }),
  );
  assert.equal(extraReviewOnly.tier, "review");
  assert.ok(extraReviewOnly.reasons.includes("review-only-override:mermaid"));
});

test("parseDependabotCommitMetadata parses grouped Updates lines cleanly", () => {
  const msg = [
    "chore(deps): bump group",
    "",
    "Updates `alpha` from 1.0.0 to 1.0.1",
    "Updates `beta` from 2.1.0 to 2.2.0",
    "",
    "---",
    "updated-dependencies:",
    "- dependency-name: alpha",
    "  dependency-version: 1.0.1",
    "  update-type: version-update:semver-patch",
    "- dependency-name: beta",
    "  dependency-version: 2.2.0",
    "  update-type: version-update:semver-minor",
    "...",
  ].join("\n");
  const updates = parseDependabotCommitMetadata(
    msg,
    "dependabot/npm_and_yarn/npm-minor-patch-1234",
  );
  assert.equal(updates?.length, 2);
  assert.equal(updates?.[0]?.packageEcosystem, "npm");
  assert.equal(updates?.[1]?.dependencyName, "beta");
});

test("fail-closed paths: truncation, head mismatch, metadata mismatch, below-1.0 minor, protected prefixes, renames, non-manifest files, and invalid policy", () => {
  const truncatedFiles = classifyDependabotPr(
    makeInput({ filesTruncated: true }),
  );
  assert.equal(truncatedFiles.tier, "review");
  assert.ok(truncatedFiles.reasons.includes("files-unavailable-or-truncated"));

  const truncatedCommits = classifyDependabotPr(
    makeInput({ commitsTruncated: true }),
  );
  assert.equal(truncatedCommits.tier, "review");
  assert.ok(
    truncatedCommits.reasons.includes("commits-unavailable-or-truncated"),
  );

  const headMismatch = classifyDependabotPr(
    makeInput({ commits: [makeCommit({ sha: "b".repeat(40) })] }),
  );
  assert.equal(headMismatch.tier, "review");
  assert.ok(headMismatch.reasons.includes("head-sha-mismatch"));

  const titleMismatch = classifyDependabotPr(
    makeInput({
      pr: {
        ...makeInput().pr,
        title: "chore(deps): Bump other from 1.0.0 to 1.0.1",
        body: "",
      },
    }),
  );
  assert.equal(titleMismatch.tier, "review");
  assert.ok(
    titleMismatch.reasons.some((r) => r.startsWith("metadata-mismatch:")),
  );

  const belowOne = classifyDependabotPr(
    makeInput({
      pr: {
        ...makeInput().pr,
        title: "chore(deps): Bump mermaid from 0.1.0 to 0.2.0 in /lib/cdn-pins",
        body: "Updates `mermaid` from 0.1.0 to 0.2.0",
      },
      commits: [
        makeCommit({
          name: "mermaid",
          from: "0.1.0",
          to: "0.2.0",
          updateType: "version-update:semver-minor",
        }),
      ],
    }),
  );
  assert.equal(belowOne.tier, "review");
  assert.ok(belowOne.reasons.includes("minor-below-one:mermaid"));

  const customPrefix = classifyDependabotPr(
    makeInput({ overrides: { protectedPathPrefixes: ["lib/cdn-pins/"] } }),
  );
  assert.equal(customPrefix.tier, "review");
  assert.ok(
    customPrefix.reasons.includes("protected-path:lib/cdn-pins/package.json"),
  );

  const renameOutOfGithub = classifyDependabotPr(
    makeInput({
      files: [
        {
          filename: "lib/cdn-pins/package.json",
          previousFilename: ".github/workflows/ci.yml",
        },
      ],
    }),
  );
  assert.equal(renameOutOfGithub.tier, "review");
  assert.ok(
    renameOutOfGithub.reasons.includes(
      "protected-path:.github/workflows/ci.yml",
    ),
  );

  const nonManifest = classifyDependabotPr(
    makeInput({
      files: [
        { filename: "lib/cdn-pins/package.json" },
        { filename: "src/app.mjs" },
      ],
    }),
  );
  assert.equal(nonManifest.tier, "review");
  assert.ok(nonManifest.reasons.includes("non-manifest-file:src/app.mjs"));

  const invalidPolicy = classifyDependabotPr(
    makeInput({ policy: { autoMerge: { ecosystems: "bad" } } }),
  );
  assert.equal(invalidPolicy.tier, "review");
  assert.ok(invalidPolicy.reasons.includes("policy-schema-invalid"));
});

test("reducePrPipelineVerdicts exempts risk-prioritized hold only for Dependabot auto tier", () => {
  const autoRes = reducePrPipelineVerdicts({
    headSha: HEAD_SHA,
    ctxResult: "success",
    stage: "all",
    runCodeReview: false,
    runSecurityReview: false,
    runSpecVerify: false,
    specEnabled: true,
    specSkip: true,
    shards: [],
    expectedCoverageMode: "risk-prioritized",
    dependabotTier: "auto",
  });
  assert.equal(autoRes.pipelineOutcome, "pass");
  assert.equal(autoRes.verifyHold, false);
  assert.equal(autoRes.specStatus, "skip");

  const nonDepRes = reducePrPipelineVerdicts({
    headSha: HEAD_SHA,
    ctxResult: "success",
    stage: "all",
    runCodeReview: false,
    runSecurityReview: false,
    runSpecVerify: false,
    specEnabled: false,
    specSkip: false,
    shards: [],
    expectedCoverageMode: "risk-prioritized",
    dependabotTier: "not-dependabot",
  });
  assert.equal(nonDepRes.pipelineOutcome, "hold");
  assert.equal(nonDepRes.verifyHold, true);
});
