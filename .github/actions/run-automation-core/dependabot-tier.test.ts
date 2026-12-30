import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { DEPENDABOT_USER_ID, WEB_FLOW_USER_ID } from "#automation-core";
import { STANDARDS_ROOT } from "#scripts/standards-checkout-fixture.cjs";

import { executeCommandAsync } from "./cli.ts";
import { makeTemporaryDirectory } from "./test-helpers.ts";

const LIVE_POLICY = path.join(STANDARDS_ROOT, "components/dependabot-policy/policy.json");

interface Update {
  readonly ecosystem?: string;
  readonly name?: string;
  readonly version: string;
  readonly updateType: "patch" | "minor";
  readonly sentence: string;
}

async function classify(
  policyFile: string,
  { ecosystem = "npm_and_yarn", name = "demo", version, updateType, sentence }: Update,
) {
  const message = [
    `build: bump ${name}`,
    "",
    sentence,
    "",
    "---",
    "updated-dependencies:",
    `- dependency-name: ${name}`,
    `  dependency-version: ${version}`,
    "  dependency-type: direct:production",
    `  update-type: version-update:semver-${updateType}`,
    "...",
  ].join("\n");
  const sha = "a".repeat(40);
  const { outputs } = await executeCommandAsync({
    command: "classify-dependabot-tier",
    workspaceDir: process.cwd(),
    payload: {
      repository: "acme/demo",
      pr: {
        authorLogin: "dependabot[bot]",
        headRef: `dependabot/${ecosystem}/${name}-${version}`,
        headSha: sha,
      },
      policyFile,
      commits: [
        {
          sha,
          authorId: DEPENDABOT_USER_ID,
          committerId: WEB_FLOW_USER_ID,
          verified: true,
          verificationReason: "valid",
          message,
        },
      ],
    },
  });
  return outputs;
}

test("the live policy reviews a NuGet minor update below 1.0 and not a patch", async () => {
  const classifyNuget = (version: string, updateType: "patch" | "minor") =>
    classify(LIVE_POLICY, {
      ecosystem: "nuget",
      name: "TngTech.ArchUnitNET",
      version,
      updateType,
      sentence: `Bump TngTech.ArchUnitNET from 0.1.0 to ${version}`,
    });
  const minor = await classifyNuget("0.2.0", "minor");
  assert.equal(minor["dependabot-tier"], "review-required");
  assert.equal(minor["dependabot-skip-ai-review"], "false");
  assert.match(String(minor["dependabot-reasons"]), /zero-minor/u);

  const patch = await classifyNuget("0.1.1", "patch");
  assert.equal(patch["dependabot-tier"], "auto-merge-candidate");
});

function writeAutoMergePolicy() {
  const policyFile = path.join(makeTemporaryDirectory("dependabot-tier-"), "policy.json");
  writeFileSync(
    policyFile,
    JSON.stringify({
      autoMerge: { reviewOnly: [] },
      trustTiers: { community: { autoMergeUpdates: ["patch", "minor"], skipAiReview: true } },
    }),
  );
  return policyFile;
}

test("the old version is read from each form of the update sentence", async () => {
  const policyFile = writeAutoMergePolicy();
  const forms: readonly ((from: string, to: string) => string)[] = [
    (from, to) => `Updates \`demo\` from ${from} to ${to}`,
    (from, to) => `Updates \`demo\` from ${from} to ${to}.`,
    (from, to) => `Bump demo from ${from} to ${to}`,
    (from, to) => `Bumps demo from ${from} to ${to}.`,
    (from, to) => `build(deps): Bump demo from ${from} to ${to}`,
    (from, to) => `Bumps [demo](https://example.test/demo) from ${from} to ${to}.`,
  ];
  const cases = [
    ["0.1.0", "0.2.0", "minor", "review-required"],
    ["0.1.0", "0.1.1", "patch", "auto-merge-candidate"],
    ["1.1.0", "1.2.0", "minor", "auto-merge-candidate"],
  ] as const;
  for (const form of forms) {
    for (const [from, version, updateType, tier] of cases) {
      const sentence = form(from, version);
      const outputs = await classify(policyFile, { version, updateType, sentence });
      assert.equal(outputs["dependabot-tier"], tier, sentence);
    }
  }
});

test("an update below 1.0 whose old version is unknown gets a review", async () => {
  const policyFile = writeAutoMergePolicy();
  const sentences = [
    "Updates `demo` to 0.2.0",
    "Bumps demo from 0.1.0 to 0.2.0\nBumps demo from 0.1.5 to 0.2.0",
    "Bumps the demo group.",
  ];
  for (const sentence of sentences) {
    for (const updateType of ["patch", "minor"] as const) {
      const outputs = await classify(policyFile, { version: "0.2.0", updateType, sentence });
      assert.equal(outputs["dependabot-tier"], "review-required", `${updateType}: ${sentence}`);
    }
  }
  const stable = await classify(policyFile, {
    version: "1.2.0",
    updateType: "minor",
    sentence: "Updates `demo` to 1.2.0",
  });
  assert.equal(stable["dependabot-tier"], "auto-merge-candidate");
});
