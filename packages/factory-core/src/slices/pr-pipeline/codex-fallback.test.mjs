import assert from "node:assert/strict";
import { test } from "node:test";

import { CODEX_BOT_USER_ID } from "../../shared/github-bots.ts";
import { renderPrVerdictComment } from "../observability/index.mjs";
import {
  CODEX_FALLBACK_PROVENANCE,
  DEFAULT_CODEX_BOT_LOGIN,
  DOCS_ONLY_LOW_RISK_REASON,
  evaluateCodexFallbackForStage,
  extractLatestCodexReviewState,
  isTrustedCodexCommentAuthor,
  parseCodexReviewStateFromBody,
  reducePrPipelineVerdicts,
  scoreMergeRisk,
  shouldSkipSecurityReview,
} from "./index.mjs";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const CODEX_BOT_ID = CODEX_BOT_USER_ID;

/**
 * Build a Codex review-state HTML comment block matching the live connector format.
 * @param {Record<string, unknown>} payload
 */
function makeCodexMarker(payload) {
  return `Codex summary text\n\n<!-- codex-review-state:v1 ${JSON.stringify(payload)} -->`;
}

/**
 * Build a trusted Codex App comment.
 * @param {Record<string, unknown>} payload
 * @param {Record<string, unknown>} [overrides]
 */
function trustedCodexComment(payload, overrides = {}) {
  return {
    id: 1001,
    user: {
      id: CODEX_BOT_ID,
      login: DEFAULT_CODEX_BOT_LOGIN,
      type: "Bot",
    },
    body: makeCodexMarker(payload),
    created_at: "2026-12-05T18:00:00Z",
    updated_at: "2026-12-05T18:00:00Z",
    ...overrides,
  };
}

test("shouldSkipSecurityReview skips strictly low-risk docs-only diffs and fails closed on adversarial files", () => {
  const validDocs = [
    {
      filename: "docs/guide.md",
      oldMode: "100644",
      newMode: "100644",
      additions: 10,
      deletions: 2,
      changes: 12,
    },
    {
      filename: "docs/api/overview.mdx",
      oldMode: "000000",
      newMode: "100644",
      additions: 20,
      deletions: 0,
      changes: 20,
    },
    {
      filename: "docs/notes.txt",
      oldMode: "100644",
      newMode: "100644",
      additions: 2,
      deletions: 1,
      changes: 3,
    },
    {
      filename: "README.md",
      oldMode: "100644",
      newMode: "100644",
      additions: 4,
      deletions: 1,
      changes: 5,
    },
    {
      filename: "CHANGELOG.md",
      oldMode: "100644",
      newMode: "100644",
      additions: 5,
      deletions: 0,
      changes: 5,
    },
    {
      filename: ".changeset/calm-dogs.md",
      oldMode: "000000",
      newMode: "100644",
      additions: 3,
      deletions: 0,
      changes: 3,
    },
  ];
  const risk = scoreMergeRisk({ files: validDocs });
  assert.equal(risk.tier, "low");
  const skip = shouldSkipSecurityReview({
    files: validDocs,
    mergeRiskTier: risk.tier,
  });
  assert.equal(skip.skip, true);
  assert.equal(skip.reason, DOCS_ONLY_LOW_RISK_REASON);
  assert.deepEqual(skip.unskippedPaths, []);

  for (const tier of ["medium", "high", "critical", ""]) {
    const res = shouldSkipSecurityReview({
      files: validDocs,
      mergeRiskTier: tier,
    });
    assert.equal(res.skip, false, `tier '${tier}' must not skip`);
  }

  assert.equal(
    shouldSkipSecurityReview({
      files: validDocs,
      mergeRiskTier: "low",
      filesTruncated: true,
    }).skip,
    false,
  );
  assert.equal(
    shouldSkipSecurityReview({
      files: validDocs,
      mergeRiskTier: "low",
      commitsTruncated: true,
    }).skip,
    false,
  );
  assert.equal(
    shouldSkipSecurityReview({ files: [], mergeRiskTier: "low" }).skip,
    false,
  );

  const adversarialFiles = [
    { filename: "src/app.mjs" },
    { filename: "scripts/deploy.sh" },
    { filename: "docs/helper.sh" },
    { filename: "docs/config.json" },
    { filename: "docs/config.yaml" },
    { filename: "docs/page.html" },
    { filename: ".changeset/config.json" },
    { filename: ".github/workflows/ci.yml" },
    { filename: ".github/prompts/code-review.md" },
    { filename: ".github/README.md" },
    { filename: ".claude/rules/security.md" },
    { filename: "AGENTS.md" },
    { filename: "CLAUDE.md" },
    { filename: "SKILL.md" },
    { filename: "SECURITY.md" },
    { filename: "REVIEW.md" },
    { filename: "docs/AGENTS.md" },
    { filename: "docs/review/owner-threat-model.md" },
    { filename: "docs/conventions/policy.md" },
    { filename: "packages/factory-core/src/slices/pr-pipeline/code-review.md" },
    { filename: "docs/guide.md", newMode: "100755" },
    { filename: "docs/guide.md", oldMode: "100755", newMode: "100644" },
    { filename: "docs/guide.md", newMode: "120000" },
    { filename: "docs/guide.md", newMode: "160000" },
    { filename: "docs/guide.md", isSubmodule: true },
    { filename: "docs/guide.md", isBinary: true },
    { filename: "docs/renamed.md", oldFilename: "src/auth.mjs" },
    { filename: "docs/../src/secret.md" },
    { filename: "/docs/guide.md" },
    { filename: "docs/.hidden/guide.md" },
    { filename: "docs\\guide.md" },
  ];

  for (const bad of adversarialFiles) {
    const decision = shouldSkipSecurityReview({
      files: [{ filename: "docs/clean.md" }, bad],
      mergeRiskTier: "low",
    });
    assert.equal(
      decision.skip,
      false,
      `adversarial file ${JSON.stringify(bad)} must never skip security-review`,
    );
  }
});

test("Codex comment author trust and marker parser enforce bot ID, login, and strict JSON schema", () => {
  assert.equal(
    isTrustedCodexCommentAuthor(
      { id: CODEX_BOT_ID, login: DEFAULT_CODEX_BOT_LOGIN, type: "Bot" },
      CODEX_BOT_ID,
    ),
    true,
  );
  assert.equal(
    isTrustedCodexCommentAuthor(
      { id: 999999, login: DEFAULT_CODEX_BOT_LOGIN, type: "Bot" },
      CODEX_BOT_ID,
    ),
    false,
  );
  assert.equal(
    isTrustedCodexCommentAuthor(
      { id: CODEX_BOT_ID, login: "spoofed-bot[bot]", type: "Bot" },
      CODEX_BOT_ID,
    ),
    false,
  );
  assert.equal(
    isTrustedCodexCommentAuthor(
      { id: CODEX_BOT_ID, login: DEFAULT_CODEX_BOT_LOGIN, type: "User" },
      CODEX_BOT_ID,
    ),
    false,
  );
  assert.equal(
    isTrustedCodexCommentAuthor(
      { id: CODEX_BOT_ID, login: DEFAULT_CODEX_BOT_LOGIN, type: "Bot" },
      undefined,
    ),
    false,
  );

  const realFormat = `<!-- codex-review-state:v1 {"code_review":{"commit_sha":"${SHA_A}","has_any_findings":false,"has_unresolved_findings":false,"status":"completed"},"security_review":{"commit_sha":null,"has_any_findings":null,"has_unresolved_findings":null,"status":null}} -->`;
  const parsed = parseCodexReviewStateFromBody(realFormat);
  assert.equal(parsed.found, true);
  assert.equal(parsed.state?.code_review?.commit_sha, SHA_A);
  assert.equal(parsed.state?.code_review?.has_unresolved_findings, false);
  assert.equal(parsed.state?.code_review?.status, "completed");
  assert.equal(parsed.state?.security_review?.commit_sha, null);

  const malformed = parseCodexReviewStateFromBody(
    "<!-- codex-review-state:v1 {not-json} -->",
  );
  assert.equal(malformed.found, true);
  assert.equal(malformed.state, null);

  const wrongTypes = parseCodexReviewStateFromBody(
    `<!-- codex-review-state:v1 {"code_review":{"commit_sha":"${SHA_A}","has_any_findings":false,"has_unresolved_findings":"false","status":"completed"}} -->`,
  );
  assert.equal(wrongTypes.found, true);
  assert.equal(wrongTypes.state, null);

  const latestExtracted = extractLatestCodexReviewState({
    expectedBotUserId: CODEX_BOT_ID,
    comments: [
      trustedCodexComment(
        {
          code_review: {
            commit_sha: SHA_A,
            has_any_findings: false,
            has_unresolved_findings: false,
            status: "completed",
          },
          security_review: null,
        },
        { id: 1, updated_at: "2026-12-05T18:00:00Z" },
      ),
      {
        id: 2,
        user: { id: 42, login: "attacker", type: "User" },
        body: makeCodexMarker({
          code_review: {
            commit_sha: SHA_B,
            has_any_findings: true,
            has_unresolved_findings: true,
            status: "failed",
          },
        }),
        updated_at: "2026-12-05T19:00:00Z",
      },
    ],
  });
  assert.equal(latestExtracted.ok, true);
  assert.equal(latestExtracted.commentId, 1);
  assert.equal(latestExtracted.state?.code_review?.commit_sha, SHA_A);
});

test("evaluateCodexFallbackForStage passes strictly on rate-limit, credit-stop, or CLAUDE_LANES_DISABLED with exact SHA and zero unresolved findings", () => {
  const cleanCodeState = {
    code_review: {
      commit_sha: SHA_A,
      has_any_findings: false,
      has_unresolved_findings: false,
      status: "completed",
    },
    security_review: {
      commit_sha: null,
      has_any_findings: null,
      has_unresolved_findings: null,
      status: null,
    },
  };

  for (const failureClass of ["rate-limit", "credit-stop"]) {
    const pass = evaluateCodexFallbackForStage({
      lane: "code-review",
      headSha: SHA_A,
      comments: [trustedCodexComment(cleanCodeState)],
      expectedBotUserId: CODEX_BOT_ID,
      legOutcomes: [
        {
          leg: "api-key",
          result: "success",
          handoff: true,
          failureClass: "credit-stop",
        },
        { leg: "fallback", result: "failure", failureClass },
      ],
      missingShardIds: ["shard-01"],
      totalShardCount: 1,
    });
    assert.equal(pass.satisfied, true);
    assert.equal(pass.provenance, CODEX_FALLBACK_PROVENANCE);
  }

  const disabledPass = evaluateCodexFallbackForStage({
    lane: "code-review",
    headSha: SHA_A,
    comments: [trustedCodexComment(cleanCodeState)],
    expectedBotUserId: CODEX_BOT_ID,
    claudeDisabledByFlag: true,
    missingShardIds: ["shard-01"],
    totalShardCount: 1,
  });
  assert.equal(disabledPass.satisfied, true);
  assert.equal(disabledPass.trigger, "claude-lanes-disabled");

  const secNullFails = evaluateCodexFallbackForStage({
    lane: "security-review",
    headSha: SHA_A,
    comments: [trustedCodexComment(cleanCodeState)],
    expectedBotUserId: CODEX_BOT_ID,
    legOutcomes: [
      { leg: "fallback", result: "failure", failureClass: "rate-limit" },
    ],
    missingShardIds: ["shard-01"],
    totalShardCount: 1,
  });
  assert.equal(secNullFails.satisfied, false);

  const staleSha = evaluateCodexFallbackForStage({
    lane: "code-review",
    headSha: SHA_B,
    comments: [trustedCodexComment(cleanCodeState)],
    expectedBotUserId: CODEX_BOT_ID,
    legOutcomes: [
      { leg: "fallback", result: "failure", failureClass: "rate-limit" },
    ],
    missingShardIds: ["shard-01"],
    totalShardCount: 1,
  });
  assert.equal(staleSha.satisfied, false);
  assert.match(staleSha.reason, /commit_sha mismatch/u);

  const unresolved = evaluateCodexFallbackForStage({
    lane: "code-review",
    headSha: SHA_A,
    comments: [
      trustedCodexComment({
        code_review: {
          commit_sha: SHA_A,
          has_any_findings: true,
          has_unresolved_findings: true,
          status: "completed",
        },
        security_review: null,
      }),
    ],
    expectedBotUserId: CODEX_BOT_ID,
    legOutcomes: [
      { leg: "fallback", result: "failure", failureClass: "rate-limit" },
    ],
    missingShardIds: ["shard-01"],
    totalShardCount: 1,
  });
  assert.equal(unresolved.satisfied, false);
  assert.match(unresolved.reason, /has_unresolved_findings/u);

  const spoofedAuthor = evaluateCodexFallbackForStage({
    lane: "code-review",
    headSha: SHA_A,
    comments: [
      {
        id: 2001,
        user: { id: 12345, login: DEFAULT_CODEX_BOT_LOGIN, type: "Bot" },
        body: makeCodexMarker(cleanCodeState),
      },
    ],
    expectedBotUserId: CODEX_BOT_ID,
    legOutcomes: [
      { leg: "fallback", result: "failure", failureClass: "rate-limit" },
    ],
    missingShardIds: ["shard-01"],
    totalShardCount: 1,
  });
  assert.equal(spoofedAuthor.satisfied, false);

  for (const nonQuotaClass of [
    "timeout",
    "auth",
    "max-turns",
    "credential-stop",
    "other",
    "",
  ]) {
    const nonQuota = evaluateCodexFallbackForStage({
      lane: "code-review",
      headSha: SHA_A,
      comments: [trustedCodexComment(cleanCodeState)],
      expectedBotUserId: CODEX_BOT_ID,
      legOutcomes: [
        { leg: "fallback", result: "failure", failureClass: nonQuotaClass },
      ],
      missingShardIds: ["shard-01"],
      totalShardCount: 1,
    });
    assert.equal(
      nonQuota.satisfied,
      false,
      `non-quota failureClass '${nonQuotaClass}' must fail closed`,
    );
    assert.equal(nonQuota.eligible, false);
  }

  const mixedMultiShard = evaluateCodexFallbackForStage({
    lane: "code-review",
    headSha: SHA_A,
    comments: [trustedCodexComment(cleanCodeState)],
    expectedBotUserId: CODEX_BOT_ID,
    missingShardIds: ["shard-01", "shard-02"],
    shardFailureClasses: { "shard-01": "rate-limit", "shard-02": "timeout" },
    totalShardCount: 2,
  });
  assert.equal(mixedMultiShard.satisfied, false);
  assert.equal(mixedMultiShard.eligible, false);

  const allQuotaMultiShard = evaluateCodexFallbackForStage({
    lane: "code-review",
    headSha: SHA_A,
    comments: [trustedCodexComment(cleanCodeState)],
    expectedBotUserId: CODEX_BOT_ID,
    missingShardIds: ["shard-01", "shard-02"],
    shardFailureClasses: {
      "shard-01": "rate-limit",
      "shard-02": "credit-stop",
    },
    totalShardCount: 2,
  });
  assert.equal(allQuotaMultiShard.satisfied, true);
  assert.equal(allQuotaMultiShard.provenance, CODEX_FALLBACK_PROVENANCE);
});

test("reducePrPipelineVerdicts integrates doc-only skip and Codex fallback without overriding Claude findings", () => {
  const shards = [
    { id: "01", shardId: "shard-01", requiredFilesReviewed: ["docs/guide.md"] },
  ];
  const cleanCodeAndSecComment = trustedCodexComment({
    code_review: {
      commit_sha: SHA_A,
      has_any_findings: false,
      has_unresolved_findings: false,
      status: "completed",
    },
    security_review: {
      commit_sha: SHA_A,
      has_any_findings: false,
      has_unresolved_findings: false,
      status: "completed",
    },
  });

  const docSkipWithCodexCode = reducePrPipelineVerdicts({
    headSha: SHA_A,
    ctxResult: "success",
    stage: "all",
    runCodeReview: true,
    runSecurityReview: false,
    runSpecVerify: false,
    specEnabled: false,
    specSkip: true,
    securitySkipReason: DOCS_ONLY_LOW_RISK_REASON,
    shards,
    expectedCoverageMode: "full",
    codeVerdictsByShard: {},
    codexFallback: {
      comments: [cleanCodeAndSecComment],
      expectedBotUserId: CODEX_BOT_ID,
      codeLegOutcomes: [
        { leg: "fallback", result: "failure", failureClass: "rate-limit" },
      ],
    },
  });
  assert.equal(docSkipWithCodexCode.pipelineOutcome, "pass");
  assert.equal(docSkipWithCodexCode.shouldSetFailed, false);
  assert.equal(docSkipWithCodexCode.codeVerdict, "pass");
  assert.equal(docSkipWithCodexCode.codeProvenance, CODEX_FALLBACK_PROVENANCE);
  assert.equal(docSkipWithCodexCode.securityVerdict, "skip");
  assert.equal(
    docSkipWithCodexCode.securitySkipReason,
    DOCS_ONLY_LOW_RISK_REASON,
  );
  assert.deepEqual(docSkipWithCodexCode.failureReasons, []);

  const commentMd = renderPrVerdictComment({
    outcome: docSkipWithCodexCode.pipelineOutcome,
    headSha: SHA_A,
    codeVerdict: docSkipWithCodexCode.codeVerdict,
    codeProvenance: docSkipWithCodexCode.codeProvenance,
    codeFindingsCount: docSkipWithCodexCode.codeFindingsCount,
    securityVerdict: docSkipWithCodexCode.securityVerdict,
    securityProvenance: docSkipWithCodexCode.securityProvenance,
    securitySkipReason: docSkipWithCodexCode.securitySkipReason,
    securityFindingsCount: docSkipWithCodexCode.securityFindingsCount,
  });
  assert.match(commentMd, /provenance: `codex-fallback`/u);
  assert.match(commentMd, /`skip` \(reason: `docs-only-low-risk`\)/u);

  const claudeReportedFindings = reducePrPipelineVerdicts({
    headSha: SHA_A,
    ctxResult: "success",
    stage: "all",
    runCodeReview: true,
    runSecurityReview: false,
    runSpecVerify: false,
    specEnabled: false,
    specSkip: true,
    shards,
    expectedCoverageMode: "full",
    codeVerdictsByShard: {
      "shard-01": {
        leg: "subscription",
        data: {
          verdict: "changes-requested",
          head_sha: SHA_A,
          coverage_mode: "full",
          files_reviewed: ["docs/guide.md"],
          summary: "bug found",
          findings: [
            { severity: "error", path: "docs/guide.md", message: "fix" },
          ],
        },
      },
    },
    codexFallback: {
      comments: [cleanCodeAndSecComment],
      expectedBotUserId: CODEX_BOT_ID,
      codeLegOutcomes: [
        { leg: "fallback", result: "failure", failureClass: "rate-limit" },
      ],
    },
  });
  assert.equal(claudeReportedFindings.pipelineOutcome, "fail");
  assert.equal(claudeReportedFindings.codeVerdict, "changes-requested");
  assert.equal(claudeReportedFindings.codeProvenance, "");

  const claudeLatestUnresolvedOverridesOlderClean = reducePrPipelineVerdicts({
    headSha: SHA_A,
    ctxResult: "success",
    stage: "all",
    runCodeReview: true,
    runSecurityReview: false,
    runSpecVerify: false,
    specEnabled: false,
    specSkip: true,
    shards,
    expectedCoverageMode: "full",
    codeVerdictsByShard: {},
    codexFallback: {
      comments: [
        trustedCodexComment(
          {
            code_review: {
              commit_sha: SHA_A,
              has_any_findings: false,
              has_unresolved_findings: false,
              status: "completed",
            },
            security_review: null,
          },
          { id: 10, updated_at: "2026-12-05T18:00:00Z" },
        ),
        trustedCodexComment(
          {
            code_review: {
              commit_sha: SHA_A,
              has_any_findings: true,
              has_unresolved_findings: true,
              status: "completed",
            },
            security_review: null,
          },
          { id: 11, updated_at: "2026-12-05T18:05:00Z" },
        ),
      ],
      expectedBotUserId: CODEX_BOT_ID,
      codeLegOutcomes: [
        { leg: "fallback", result: "failure", failureClass: "rate-limit" },
      ],
    },
  });
  assert.equal(
    claudeLatestUnresolvedOverridesOlderClean.pipelineOutcome,
    "fail",
  );
  assert.equal(claudeLatestUnresolvedOverridesOlderClean.codeVerdict, "fail");
  assert.equal(claudeLatestUnresolvedOverridesOlderClean.codeProvenance, "");
});

test("evaluateCodexFallbackForStage accepts live security_review null findings strictly with a trusted clean receipt at headSha", () => {
  const liveSha = "227aded2f0b938ee7fcda7a49315277cf3cd5e70";
  const otherSha = "9999999999999999999999999999999999999999";
  const liveSummary = trustedCodexComment({
    code_review: {
      commit_sha: liveSha,
      has_any_findings: false,
      has_unresolved_findings: false,
      status: "completed",
    },
    security_review: {
      commit_sha: liveSha,
      has_any_findings: null,
      has_unresolved_findings: null,
      status: "completed",
    },
  });
  /**
   * @param {string} commitPrefix
   * @param {Record<string, unknown>} [overrides]
   */
  const makeCleanReceipt = (commitPrefix, overrides = {}) => ({
    id: 2002,
    user: {
      id: CODEX_BOT_ID,
      login: DEFAULT_CODEX_BOT_LOGIN,
      type: "Bot",
    },
    body: [
      "<!-- codex-review-receipt:v1 -->",
      "",
      "### 🛡️ Codex Security Review",
      "",
      "Security review completed. No security issues were found in this pull request.",
      "",
      `**Reviewed commit:** \`${commitPrefix}\``,
    ].join("\n"),
    created_at: "2026-12-06T06:09:00Z",
    updated_at: "2026-12-06T06:09:00Z",
    ...overrides,
  });

  const livePass = evaluateCodexFallbackForStage({
    lane: "security-review",
    headSha: liveSha,
    comments: [liveSummary, makeCleanReceipt(liveSha.slice(0, 10))],
    expectedBotUserId: CODEX_BOT_ID,
    claudeDisabledByFlag: true,
    missingShardIds: ["shard-01"],
    totalShardCount: 1,
  });
  assert.equal(livePass.satisfied, true);
  assert.equal(livePass.provenance, CODEX_FALLBACK_PROVENANCE);

  const missingReceipt = evaluateCodexFallbackForStage({
    lane: "security-review",
    headSha: liveSha,
    comments: [liveSummary],
    expectedBotUserId: CODEX_BOT_ID,
    claudeDisabledByFlag: true,
    missingShardIds: ["shard-01"],
    totalShardCount: 1,
  });
  assert.equal(missingReceipt.satisfied, false);

  const olderShaReceipt = evaluateCodexFallbackForStage({
    lane: "security-review",
    headSha: liveSha,
    comments: [liveSummary, makeCleanReceipt(otherSha.slice(0, 10))],
    expectedBotUserId: CODEX_BOT_ID,
    claudeDisabledByFlag: true,
    missingShardIds: ["shard-01"],
    totalShardCount: 1,
  });
  assert.equal(olderShaReceipt.satisfied, false);

  const untrustedReceipt = evaluateCodexFallbackForStage({
    lane: "security-review",
    headSha: liveSha,
    comments: [
      liveSummary,
      makeCleanReceipt(liveSha.slice(0, 10), {
        user: { id: 999, login: "spoofed-user", type: "User" },
      }),
    ],
    expectedBotUserId: CODEX_BOT_ID,
    claudeDisabledByFlag: true,
    missingShardIds: ["shard-01"],
    totalShardCount: 1,
  });
  assert.equal(untrustedReceipt.satisfied, false);

  const unresolvedBeatsReceipt = evaluateCodexFallbackForStage({
    lane: "security-review",
    headSha: liveSha,
    comments: [
      makeCleanReceipt(liveSha.slice(0, 10)),
      trustedCodexComment({
        code_review: null,
        security_review: {
          commit_sha: liveSha,
          has_any_findings: true,
          has_unresolved_findings: true,
          status: "completed",
        },
      }),
    ],
    expectedBotUserId: CODEX_BOT_ID,
    claudeDisabledByFlag: true,
    missingShardIds: ["shard-01"],
    totalShardCount: 1,
  });
  assert.equal(unresolvedBeatsReceipt.satisfied, false);

  const codeReviewStillRequiresFalse = evaluateCodexFallbackForStage({
    lane: "code-review",
    headSha: liveSha,
    comments: [
      trustedCodexComment({
        code_review: {
          commit_sha: liveSha,
          has_any_findings: null,
          has_unresolved_findings: null,
          status: "completed",
        },
        security_review: null,
      }),
      makeCleanReceipt(liveSha.slice(0, 10)),
    ],
    expectedBotUserId: CODEX_BOT_ID,
    claudeDisabledByFlag: true,
    missingShardIds: ["shard-01"],
    totalShardCount: 1,
  });
  assert.equal(codeReviewStillRequiresFalse.satisfied, false);
});
