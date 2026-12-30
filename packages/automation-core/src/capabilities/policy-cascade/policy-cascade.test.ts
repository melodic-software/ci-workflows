import assert from "node:assert/strict";
import test from "node:test";

import { promptOverridePath, SECTIONED_PROMPT_STAGES } from "#shared/configuration/index.ts";

import {
  buildPolicyDiscoveryPlan,
  detectPolicySelfEdit,
  evaluateBreakGlassEligibility,
  extractTouchedDirectories,
  mergePolicyCascade,
  normalizePolicyPath,
} from "./index.ts";

test("extractTouchedDirectories resolves unique sorted ancestor directories and rejects traversal", () => {
  assert.equal(normalizePolicyPath("../etc/passwd"), "");
  assert.equal(normalizePolicyPath("/abs/path.ts"), "");
  assert.equal(normalizePolicyPath("./src/a/b.ts"), "src/a/b.ts");

  assert.deepEqual(
    extractTouchedDirectories([
      "README.md",
      "packages/core/src/a.ts",
      "packages/core/src/sub/b.ts",
      "../escape.ts",
    ]),
    ["packages", "packages/core", "packages/core/src", "packages/core/src/sub"],
  );
});

test("detectPolicySelfEdit names every changed file of the review rules", () => {
  const clean = detectPolicySelfEdit(["src/index.ts", "docs/guide.md"]);
  assert.equal(clean.policySelfEdit, false);
  assert.deepEqual(clean.matchedPaths, []);

  const selfEdit = detectPolicySelfEdit([
    "src/app.ts",
    "docs/review/policy.md",
    "packages/billing/REVIEW-POLICY.md",
    ".github/CODEOWNERS",
    "REVIEW.md",
  ]);
  assert.equal(selfEdit.policySelfEdit, true);
  assert.deepEqual(selfEdit.matchedPaths, [
    ".github/CODEOWNERS",
    "REVIEW.md",
    "docs/review/policy.md",
    "packages/billing/REVIEW-POLICY.md",
  ]);
});

test("detectPolicySelfEdit covers every review prompt override", () => {
  for (const stage of SECTIONED_PROMPT_STAGES) {
    const file = promptOverridePath(stage);
    const selfEdit = detectPolicySelfEdit([file]);
    assert.equal(selfEdit.policySelfEdit, true, file);
    assert.deepEqual(selfEdit.matchedPaths, [file]);
  }
});

test("detectPolicySelfEdit covers the choice of the standards and the rules on who may merge", () => {
  for (const file of [
    "docs/conventions/source-control.yaml",
    "standards/process/autonomy-boundaries.md",
  ]) {
    const selfEdit = detectPolicySelfEdit([file]);
    assert.equal(selfEdit.policySelfEdit, true, file);
    assert.deepEqual(selfEdit.matchedPaths, [file]);
  }
});

test("evaluateBreakGlassEligibility blocks self-edits and grants trusted red-main reverts", () => {
  const blockedOnSelfEdit = evaluateBreakGlassEligibility({
    labels: ["break-glass"],
    headRef: "red-main-revert/abcdef123456",
    baseBranchHealth: "red",
    policySelfEdit: true,
    authorIsTrusted: true,
  });
  assert.equal(blockedOnSelfEdit.eligible, false);
  assert.match(blockedOnSelfEdit.reason, /forbidden/iu);

  const redMainRevert = evaluateBreakGlassEligibility({
    labels: [],
    headRef: "red-main-revert/abcdef123456",
    baseBranchHealth: "red",
    policySelfEdit: false,
    authorIsTrusted: true,
  });
  assert.equal(redMainRevert.eligible, true);
  assert.deepEqual(redMainRevert.matchedSignals, ["branch:red-main-revert/abcdef123456"]);

  const untrustedActor = evaluateBreakGlassEligibility({
    labels: ["break-glass"],
    baseBranchHealth: "red",
    policySelfEdit: false,
    authorIsTrusted: false,
  });
  assert.equal(untrustedActor.eligible, false);
});

test("mergePolicyCascade composes org -> repo (with owner-threat-model fallback) -> touched nested policies only", () => {
  const plan = buildPolicyDiscoveryPlan({ changedFiles: ["packages/billing/charge.ts"] });
  assert.deepEqual(plan.nestedCandidatePaths, [
    "packages/REVIEW-POLICY.md",
    "packages/billing/REVIEW-POLICY.md",
  ]);

  const fallbackMerged = mergePolicyCascade({
    orgDefaults: {
      path: "standards/review/policy-defaults.md",
      content: "Org Risk Axis",
      sha: "111",
    },
    repoPolicy: null,
    fallbackThreatModel: {
      path: "docs/review/owner-threat-model.md",
      content: "Legacy Owner Threat Model",
      sha: "222",
    },
    nestedPolicies: [
      {
        path: "packages/billing/REVIEW-POLICY.md",
        content: "Billing strict invariant",
        sha: "333",
      },
      { path: "packages/untouched/REVIEW-POLICY.md", content: "Should be excluded", sha: "444" },
    ],
    touchedDirectories: plan.touchedDirectories,
    selfEdit: plan.selfEdit,
    breakGlass: evaluateBreakGlassEligibility({ labels: [], policySelfEdit: false }),
  });

  assert.equal(fallbackMerged.usedFallbackThreatModel, true);
  assert.deepEqual(fallbackMerged.nestedPathsIncluded, ["packages/billing/REVIEW-POLICY.md"]);
  assert.match(fallbackMerged.markdown, /Org Risk Axis/u);
  assert.match(fallbackMerged.markdown, /Legacy Owner Threat Model/u);
  assert.match(fallbackMerged.markdown, /Billing strict invariant/u);
  assert.doesNotMatch(fallbackMerged.markdown, /Should be excluded/u);

  const repoPreferred = mergePolicyCascade({
    orgDefaults: { path: "standards/review/policy-defaults.md", content: "Org Risk Axis" },
    repoPolicy: { path: "docs/review/policy.md", content: "Canonical 4-Axis Repo Policy" },
    fallbackThreatModel: {
      path: "docs/review/owner-threat-model.md",
      content: "Legacy Owner Threat Model",
    },
    selfEdit: detectPolicySelfEdit(["docs/review/policy.md"]),
    breakGlass: evaluateBreakGlassEligibility({ labels: ["break-glass"], policySelfEdit: true }),
  });

  assert.equal(repoPreferred.usedFallbackThreatModel, false);
  assert.equal(repoPreferred.policySelfEdit, true);
  assert.equal(repoPreferred.breakGlassEligible, false);
  assert.match(repoPreferred.markdown, /Canonical 4-Axis Repo Policy/u);
  assert.doesNotMatch(repoPreferred.markdown, /Legacy Owner Threat Model/u);
  const note = repoPreferred.markdown
    .split("\n")
    .find((line) => line.startsWith("> **CHANGES REVIEW RULES:**"));
  assert.match(
    note ?? "",
    /docs\/review\/policy\.md\. The rules below come from the default branch/u,
  );
  assert.doesNotMatch(note ?? "", /session/u);
});

test("mergePolicyCascade names the source of the organization defaults and of all other files", () => {
  const { markdown } = mergePolicyCascade({
    selfEdit: detectPolicySelfEdit([]),
    breakGlass: evaluateBreakGlassEligibility({ labels: [], policySelfEdit: false }),
  });
  const header = markdown.slice(0, markdown.indexOf("\n## "));
  assert.match(header, /organization defaults come from `main` of `melodic-software\/standards`/iu);
  assert.match(header, /all other files come from the default branch of this repository/iu);
  assert.doesNotMatch(header, /base branch/iu);
});

test("mergePolicyCascade reports each policy layer's size in UTF-8 bytes", () => {
  const merged = mergePolicyCascade({
    repoPolicy: { path: "docs/review/policy.md", content: "Règle 🚀" },
    selfEdit: detectPolicySelfEdit([]),
    breakGlass: evaluateBreakGlassEligibility({ labels: [], policySelfEdit: false }),
  });
  assert.deepEqual(
    merged.sources.map((source) => source.bytes),
    [Buffer.byteLength("Règle 🚀", "utf8")],
  );
});
