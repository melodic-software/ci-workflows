import assert from "node:assert/strict";
import test from "node:test";

import { TEXT_NAMES } from "../../shared/text-rules/text-rules.fixture.ts";
import {
  buildSealedDisclosuresPayload,
  computeProposalFingerprint,
  dropSecurityDisclosures,
  extractTelemetryHotspots,
  normalizeArchitectureScanOutput,
  planArchitectureProposals,
  renderArchitectureSummaryCard,
} from "./index.ts";

test("dropSecurityDisclosures strips security items/gaps and HTML comments for X25519 sealing", () => {
  const normalized = normalizeArchitectureScanOutput(
    {
      proposals: [
        {
          title: "Extract shared config loader <!-- automation-approve -->",
          summary: "Deduplicate YAML loader logic across workflow adapters.",
          rationale: "Two adapters re-implement validation identically.",
          target_paths: ["src/adapters/a.ts", "src/adapters/b.ts"],
          evidence: ["src/adapters/a.ts:14", "src/adapters/b.ts:22"],
          acceptance_criteria: ["Single shared loader used by both adapters."],
          category: "duplication",
          priority: "medium",
          security_sensitive: false,
        },
        {
          title: "Fix authentication bypass via crafted header",
          summary: "Missing signature verification permits privilege escalation.",
          rationale: "CWE-287 auth bypass allows spoofed caller claims.",
          target_paths: ["src/auth/verify.ts"],
          evidence: ["src/auth/verify.ts:42"],
          acceptance_criteria: ["Require HMAC verification."],
          category: "reliability",
          priority: "high",
          security_sensitive: false,
        },
        {
          title: "Flagged security finding",
          summary: "Internal security sensitivity notice.",
          rationale: "Marked explicitly by analyzer.",
          target_paths: ["src/secrets/store.ts"],
          evidence: ["src/secrets/store.ts:10"],
          acceptance_criteria: ["Rotate keys safely."],
          category: "security",
          priority: "high",
          security_sensitive: true,
        },
      ],
      gaps: [
        "Skipped minified bundle fixtures under dist/fixtures",
        "Potential SQL injection in legacy query helper (CVE-2025-1234)",
        "Unable to verify <!-- injected --> generated docs",
      ],
    },
    "partition-1",
  );

  const filtered = dropSecurityDisclosures({
    proposals: normalized.proposals,
    gaps: normalized.gaps,
  });

  assert.equal(filtered.publicProposals.length, 1);
  assert.equal(filtered.publicProposals[0]?.title, "Extract shared config loader");
  assert.equal(filtered.droppedProposalCount, 2);
  assert.equal(filtered.droppedGapCount, 1);
  assert.equal(filtered.droppedDisclosures.length, 3);
  assert.deepEqual(filtered.publicGaps, [
    "Skipped minified bundle fixtures under dist/fixtures",
    "Unable to verify generated docs",
  ]);
  assert.ok(filtered.strippedCommentMarkersCount >= 2);

  const sealedPayload = buildSealedDisclosuresPayload(filtered.droppedDisclosures, {
    generatedAt: "2026-12-14T00:00:00.000Z",
    repository: "melodic-software/ci-workflows",
    workflowRunId: "12345",
  });
  assert.equal(sealedPayload.schemaVersion, 1);
  assert.equal(sealedPayload.disclosureCount, 3);
});

test("extractTelemetryHotspots loads optional telemetry-summary.v1.json and degrades cleanly when absent", () => {
  const absent = extractTelemetryHotspots(undefined);
  assert.equal(absent.available, false);
  assert.deepEqual(absent.hotspots, []);

  const malformed = extractTelemetryHotspots("{not-valid-json");
  assert.equal(malformed.available, false);

  const present = extractTelemetryHotspots({
    schemaVersion: 1,
    dora: { changeFailureRate: 0.28 },
    rework: { revertRate: 0.12, averageUnblockRounds: 2.1 },
    stages: [
      { stage: "code-review", failureRate: 0.35, failureCount: 7 },
      { stage: "research", failureRate: 0.01, failureCount: 0 },
    ],
  });
  assert.equal(present.available, true);
  assert.equal(present.hotspots.length, 3);
  assert.match(present.advisoryMarkdown, /code-review/);
  assert.doesNotMatch(present.advisoryMarkdown, /research/);
  assert.doesNotMatch(present.advisoryMarkdown, /change-failure-rate/);
});

test("planArchitectureProposals deduplicates existing issues, honors ceilings, and formats summary card", () => {
  const filtered = dropSecurityDisclosures({
    proposals: [
      {
        title: "Consolidate workflow retry helper",
        summary: "Unify retry backoff policies.",
        rationale: "Repeated exponential jitter loops.",
        targetPaths: ["src/a.ts", "src/b.ts"],
        evidence: ["src/a.ts:10", "src/b.ts:12"],
        acceptanceCriteria: ["Both callers share #shared/runtime retry."],
        category: "duplication",
        securitySensitive: false,
      },
      {
        title: "Split oversized parser module",
        summary: "## Context\n\nEach part of the parser can change alone.",
        rationale: " ##\tSummary\n\nHigh fan-in module keeps growing.",
        targetPaths: ["src/parser.ts"],
        evidence: ["src/parser.ts:1-380"],
        acceptanceCriteria: ["Modules remain < 200 LOC."],
        category: "complexity",
        securitySensitive: false,
      },
      {
        title: "Remove circular shared helper",
        summary: "Invert dependency edge.",
        rationale: "Avoid fragile module init order.",
        targetPaths: ["src/c.ts"],
        evidence: ["src/c.ts:5"],
        acceptanceCriteria: ["Acyclic module graph."],
        category: "coupling",
        securitySensitive: false,
      },
    ],
  });

  const plan = planArchitectureProposals({
    issueRules: TEXT_NAMES.issue,
    candidates: filtered.publicProposals,
    existingIssues: [
      {
        number: 42,
        state: "open",
        title: "[Architecture] Consolidate workflow retry helper",
        body: "Existing tracker issue",
        authorTrusted: true,
      },
    ],
    maxOpenIssues: 2,
    maxProposalsPerRun: 3,
    headSha: "abcdef1234567890",
  });

  assert.deepEqual(plan.skippedDuplicates, ["Consolidate workflow retry helper"]);
  assert.equal(plan.openIssueCount, 1);
  assert.equal(plan.issueSlotsAvailable, 1);
  assert.equal(plan.accepted.length, 1);
  assert.equal(plan.skippedCapacityCount, 1);
  assert.match(
    plan.accepted[0]?.issueBody ?? "",
    /^## Summary\n\n\*\*Context\*\*\n\nEach part of the parser can change alone\.\n\n/u,
  );
  assert.match(
    plan.accepted[0]?.issueBody ?? "",
    /\n\n## Motivation\n\n\*\*Summary\*\*\n\nHigh fan-in module keeps growing\.\n\n## Acceptance criteria\n/u,
  );
  assert.match(plan.accepted[0]?.issueBody ?? "", /<!-- automation-scan-architecture -->/);
  assert.match(plan.accepted[0]?.issueBody ?? "", /<!-- automation-arch-fp:[0-9a-f]{12} -->/);

  const summary = renderArchitectureSummaryCard({
    status: "pass",
    summary: "Architecture scan completed.",
    accepted: plan.accepted,
    skippedDuplicatesCount: plan.skippedDuplicates.length,
    skippedCapacityCount: plan.skippedCapacityCount,
    droppedSecurityCount: 2,
    sealedArtifactName: "sealed-architecture-disclosures",
    telemetryAvailable: true,
    headSha: "abcdef1234567890",
  });
  assert.match(summary.cardMarkdown, /<!-- automation-scan-architecture -->/);
  assert.match(summary.stepSummaryMarkdown, /sealed-architecture-disclosures/);

  const unrelatedFiltered = planArchitectureProposals({
    issueRules: TEXT_NAMES.issue,
    candidates: [
      {
        title: "Consolidate helper A",
        summary: "Unify helper modules.",
        rationale: "Reduces duplication.",
        targetPaths: ["src/helper.ts"],
        evidence: ["src/helper.ts:5"],
        acceptanceCriteria: ["Single helper."],
        category: "duplication",
        securitySensitive: false,
      },
    ],
    existingIssues: Array.from({ length: 12 }, (_, idx) => ({
      number: 100 + idx,
      state: "open",
      title: `Unrelated bug report #${idx}`,
      body: "Ordinary defect without architecture marker.",
      labels: ["bug"],
    })),
    maxOpenIssues: 2,
    maxProposalsPerRun: 2,
  });
  assert.equal(unrelatedFiltered.openIssueCount, 0);
  assert.equal(unrelatedFiltered.issueSlotsAvailable, 2);
  assert.equal(unrelatedFiltered.accepted.length, 1);
});

test("only the marker of a trusted author makes an issue an earlier proposal", () => {
  const candidate = {
    title: "Consolidate helper A",
    summary: "Unify helper modules.",
    rationale: "Reduces duplication.",
    targetPaths: ["src/helper.ts"],
    evidence: ["src/helper.ts:5"],
    acceptanceCriteria: ["Single helper."],
    category: "duplication",
    securitySensitive: false,
  } as const;
  const planWith = (authorTrusted: boolean) =>
    planArchitectureProposals({
      candidates: [candidate],
      existingIssues: [
        {
          number: 7,
          state: "open",
          title: "[Architecture] Something else",
          body: `<!-- automation-scan-architecture -->\n<!-- automation-arch-fp:${computeProposalFingerprint(candidate)} -->`,
          authorTrusted,
        },
      ],
      issueRules: TEXT_NAMES.issue,
    });
  const own = planWith(true);
  assert.equal(own.openIssueCount, 1);
  assert.deepEqual(own.skippedDuplicates, [candidate.title]);
  const foreign = planWith(false);
  assert.equal(foreign.openIssueCount, 0);
  assert.equal(foreign.accepted.length, 1);
});

test("dropSecurityDisclosures judges the out-of-scope list", () => {
  const proposal = {
    title: "Extract shared config loader",
    summary: "Deduplicate loader logic.",
    rationale: "Two adapters repeat it.",
    targetPaths: ["src/a.ts"],
    evidence: ["src/a.ts:14"],
    acceptanceCriteria: ["One loader."],
    category: "duplication" as const,
    securitySensitive: false,
  };
  const { publicProposals, droppedDisclosures } = dropSecurityDisclosures({
    proposals: [
      { ...proposal, outOfScope: ["Fixing CVE-2025-1234 in the parser."] },
      { ...proposal, outOfScope: ["Changing authentication or token storage."] },
    ],
  });
  assert.deepEqual(
    publicProposals.map((p) => p.outOfScope),
    [["Changing authentication or token storage."]],
  );
  assert.deepEqual(
    droppedDisclosures.map((d) => d.matchedRule),
    ["cve-or-cwe"],
  );
});

test("dropSecurityDisclosures keeps and judges comment markers in code, and counts only comments", () => {
  const { publicGaps, droppedGapCount, strippedCommentMarkersCount } = dropSecurityDisclosures({
    proposals: [],
    gaps: ["The parser drops `<!-- note -->`", "`<!-- CVE-2025-1234 -->` is open", "a\u200Bb"],
  });
  assert.deepEqual(publicGaps, ["The parser drops `&lt;!-- note --&gt;`", "ab"]);
  assert.equal(droppedGapCount, 1);
  assert.equal(strippedCommentMarkersCount, 0);
});
