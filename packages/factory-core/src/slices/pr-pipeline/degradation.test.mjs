import assert from "node:assert/strict";
import { test } from "node:test";

import {
  CODEX_BOT_USER_ID,
  CODEX_BOT_USER_LOGIN,
} from "../../shared/github-bots.ts";
import { renderPrVerdictComment } from "../observability/index.mjs";
import {
  CODEX_FALLBACK_PROVENANCE,
  DEGRADED_DETERMINISTIC_PROVENANCE,
  FACTORY_OFF_DETERMINISTIC_PROVENANCE,
  reducePrPipelineVerdicts,
} from "./index.mjs";

const SHA_A = "a".repeat(40);
const ONE_SHARD = [
  {
    id: "01",
    shardId: "shard-01",
    requiredFilesReviewed: ["src/app.ts"],
  },
];

/** @param {Record<string, unknown>} state */
function codexComment(state) {
  return {
    id: 901,
    user: { id: CODEX_BOT_USER_ID, login: CODEX_BOT_USER_LOGIN, type: "Bot" },
    body: `<!-- codex-review-state:v1 ${JSON.stringify(state)} -->`,
  };
}

test("Tier 3 gracefully degrades same-repo PRs when Factory is OFF or stage review is disabled", () => {
  const factoryOff = reducePrPipelineVerdicts({
    headSha: SHA_A,
    ctxResult: "success",
    stage: "all",
    runCodeReview: true,
    runSecurityReview: true,
    runSpecVerify: true,
    specEnabled: true,
    specSkip: false,
    shards: ONE_SHARD,
    expectedCoverageMode: "full",
    isSameRepo: true,
    degradation: {
      isSameRepo: true,
      factoryLanesOff: true,
    },
    codexFallback: {
      comments: [],
      codeClaudeDisabled: true,
      securityClaudeDisabled: true,
    },
  });
  assert.equal(factoryOff.pipelineOutcome, "pass");
  assert.equal(factoryOff.shouldSetFailed, false);
  assert.equal(factoryOff.codeVerdict, "skip");
  assert.equal(factoryOff.codeProvenance, FACTORY_OFF_DETERMINISTIC_PROVENANCE);
  assert.equal(factoryOff.securityVerdict, "skip");
  assert.equal(
    factoryOff.securityProvenance,
    FACTORY_OFF_DETERMINISTIC_PROVENANCE,
  );
  assert.equal(factoryOff.specStatus, "skip");
  assert.equal(factoryOff.specProvenance, FACTORY_OFF_DETERMINISTIC_PROVENANCE);
  assert.equal(factoryOff.verifyHold, false);
  assert.equal(factoryOff.degradedReasons.length, 3);

  const stageDisabled = reducePrPipelineVerdicts({
    headSha: SHA_A,
    ctxResult: "success",
    stage: "all",
    runCodeReview: true,
    runSecurityReview: true,
    runSpecVerify: false,
    specEnabled: false,
    specSkip: true,
    shards: ONE_SHARD,
    expectedCoverageMode: "full",
    isSameRepo: true,
    degradation: {
      isSameRepo: true,
      codeReviewDisabled: true,
      securityReviewDisabled: true,
    },
  });
  assert.equal(stageDisabled.pipelineOutcome, "pass");
  assert.equal(
    stageDisabled.codeProvenance,
    FACTORY_OFF_DETERMINISTIC_PROVENANCE,
  );
  assert.equal(
    stageDisabled.securityProvenance,
    FACTORY_OFF_DETERMINISTIC_PROVENANCE,
  );
});

test("Tier 3 degrades same-repo PRs on provider-disabled or quota exhaustion when Codex fallback is unavailable", () => {
  const providerOutage = reducePrPipelineVerdicts({
    headSha: SHA_A,
    ctxResult: "success",
    stage: "all",
    runCodeReview: true,
    runSecurityReview: true,
    runSpecVerify: true,
    specEnabled: true,
    specSkip: false,
    shards: ONE_SHARD,
    expectedCoverageMode: "full",
    isSameRepo: true,
    degradation: {
      isSameRepo: true,
      codeProviderDisabled: true,
      specLegOutcomes: [
        { leg: "parallel", result: "failure", failureClass: "rate-limit" },
      ],
    },
    codexFallback: {
      comments: [],
      codeClaudeDisabled: true,
      securityLegOutcomes: [
        { leg: "fallback", result: "failure", failureClass: "credit-stop" },
      ],
    },
  });
  assert.equal(providerOutage.pipelineOutcome, "pass");
  assert.equal(providerOutage.codeVerdict, "skip");
  assert.equal(
    providerOutage.codeProvenance,
    DEGRADED_DETERMINISTIC_PROVENANCE,
  );
  assert.equal(providerOutage.securityVerdict, "skip");
  assert.equal(
    providerOutage.securityProvenance,
    DEGRADED_DETERMINISTIC_PROVENANCE,
  );
  assert.equal(providerOutage.specStatus, "skip");
  assert.equal(
    providerOutage.specProvenance,
    DEGRADED_DETERMINISTIC_PROVENANCE,
  );
  assert.equal(providerOutage.verifyHold, false);
});

test("Tier 2 Codex fallback still wins cleanly over Tier 3 when Codex completed clean at exact head_sha", () => {
  const res = reducePrPipelineVerdicts({
    headSha: SHA_A,
    ctxResult: "success",
    stage: "all",
    runCodeReview: true,
    runSecurityReview: false,
    runSpecVerify: false,
    specEnabled: false,
    specSkip: true,
    shards: ONE_SHARD,
    expectedCoverageMode: "full",
    isSameRepo: true,
    degradation: { isSameRepo: true, codeProviderDisabled: true },
    codexFallback: {
      expectedBotUserId: CODEX_BOT_USER_ID,
      comments: [
        codexComment({
          code_review: {
            commit_sha: SHA_A,
            has_any_findings: false,
            has_unresolved_findings: false,
            status: "completed",
          },
          security_review: null,
        }),
      ],
      codeClaudeDisabled: true,
    },
  });
  assert.equal(res.pipelineOutcome, "pass");
  assert.equal(res.codeVerdict, "pass");
  assert.equal(res.codeProvenance, CODEX_FALLBACK_PROVENANCE);
});

test("Tier 2 code-review pass + Tier 3 security-review degradation when Codex only reviewed code_review (security_review commit_sha: null)", () => {
  const twoShards = [
    { id: "01", shardId: "shard-01", requiredFilesReviewed: ["src/a.ts"] },
    { id: "02", shardId: "shard-02", requiredFilesReviewed: ["src/b.ts"] },
  ];
  const comments = [
    codexComment({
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
    }),
  ];
  const sameRepo = reducePrPipelineVerdicts({
    headSha: SHA_A,
    ctxResult: "success",
    stage: "all",
    runCodeReview: true,
    runSecurityReview: true,
    runSpecVerify: false,
    specEnabled: false,
    specSkip: true,
    shards: twoShards,
    expectedCoverageMode: "sharded",
    isSameRepo: true,
    degradation: { isSameRepo: true },
    codexFallback: {
      expectedBotUserId: CODEX_BOT_USER_ID,
      comments,
      codeShardFailureClasses: {
        "shard-01": "rate-limit",
        "shard-02": "credit-stop",
      },
      securityShardFailureClasses: {
        "shard-01": "rate-limit",
        "shard-02": "credit-stop",
      },
    },
  });
  assert.equal(sameRepo.pipelineOutcome, "pass");
  assert.equal(sameRepo.shouldSetFailed, false);
  assert.equal(sameRepo.codeVerdict, "pass");
  assert.equal(sameRepo.codeProvenance, CODEX_FALLBACK_PROVENANCE);
  assert.equal(sameRepo.securityVerdict, "skip");
  assert.equal(sameRepo.securityProvenance, DEGRADED_DETERMINISTIC_PROVENANCE);

  const fork = reducePrPipelineVerdicts({
    headSha: SHA_A,
    ctxResult: "success",
    stage: "all",
    runCodeReview: true,
    runSecurityReview: true,
    runSpecVerify: false,
    specEnabled: false,
    specSkip: true,
    shards: twoShards,
    expectedCoverageMode: "sharded",
    isSameRepo: false,
    degradation: { isSameRepo: false },
    codexFallback: {
      expectedBotUserId: CODEX_BOT_USER_ID,
      comments,
      codeShardFailureClasses: {
        "shard-01": "rate-limit",
        "shard-02": "credit-stop",
      },
      securityShardFailureClasses: {
        "shard-01": "rate-limit",
        "shard-02": "credit-stop",
      },
    },
  });
  assert.equal(fork.pipelineOutcome, "fail");
  assert.equal(fork.codeVerdict, "pass");
  assert.equal(fork.securityVerdict, "fail");
});

test("Fail-closed invariants hold: fork PRs, real AI findings, Codex unresolved findings, and non-quota failures NEVER degrade", () => {
  const forkFactoryOff = reducePrPipelineVerdicts({
    headSha: SHA_A,
    ctxResult: "success",
    stage: "all",
    runCodeReview: true,
    runSecurityReview: true,
    runSpecVerify: true,
    specEnabled: true,
    specSkip: false,
    shards: ONE_SHARD,
    expectedCoverageMode: "full",
    isSameRepo: false,
    degradation: { isSameRepo: false, factoryLanesOff: true },
    codexFallback: {
      comments: [],
      codeClaudeDisabled: true,
      securityClaudeDisabled: true,
    },
  });
  assert.equal(forkFactoryOff.pipelineOutcome, "fail");
  assert.equal(forkFactoryOff.codeVerdict, "fail");
  assert.equal(forkFactoryOff.securityVerdict, "fail");
  assert.equal(forkFactoryOff.verifyHold, true);

  const codexFindings = reducePrPipelineVerdicts({
    headSha: SHA_A,
    ctxResult: "success",
    stage: "all",
    runCodeReview: true,
    runSecurityReview: false,
    runSpecVerify: false,
    specEnabled: false,
    specSkip: true,
    shards: ONE_SHARD,
    expectedCoverageMode: "full",
    isSameRepo: true,
    degradation: { isSameRepo: true, factoryLanesOff: true },
    codexFallback: {
      expectedBotUserId: CODEX_BOT_USER_ID,
      comments: [
        codexComment({
          code_review: {
            commit_sha: SHA_A,
            has_any_findings: true,
            has_unresolved_findings: true,
            status: "completed",
          },
          security_review: null,
        }),
      ],
      codeClaudeDisabled: true,
    },
  });
  assert.equal(codexFindings.pipelineOutcome, "fail");
  assert.equal(codexFindings.codeVerdict, "fail");

  const realFinding = reducePrPipelineVerdicts({
    headSha: SHA_A,
    ctxResult: "success",
    stage: "all",
    runCodeReview: true,
    runSecurityReview: false,
    runSpecVerify: false,
    specEnabled: false,
    specSkip: true,
    shards: ONE_SHARD,
    expectedCoverageMode: "full",
    isSameRepo: true,
    degradation: { isSameRepo: true, factoryLanesOff: true },
    codeVerdictsByShard: {
      "shard-01": {
        leg: "api-key",
        data: {
          head_sha: SHA_A,
          coverage_mode: "full",
          files_reviewed: ["src/app.ts"],
          verdict: "changes-requested",
          findings: [
            {
              severity: "error",
              path: "src/app.ts",
              line: 10,
              message: "real bug",
            },
          ],
        },
      },
    },
  });
  assert.equal(realFinding.pipelineOutcome, "fail");
  assert.equal(realFinding.codeVerdict, "changes-requested");

  const nonQuotaCrash = reducePrPipelineVerdicts({
    headSha: SHA_A,
    ctxResult: "success",
    stage: "all",
    runCodeReview: true,
    runSecurityReview: false,
    runSpecVerify: false,
    specEnabled: false,
    specSkip: true,
    shards: ONE_SHARD,
    expectedCoverageMode: "full",
    isSameRepo: true,
    degradation: { isSameRepo: true },
    codexFallback: {
      comments: [],
      codeLegOutcomes: [
        { leg: "fallback", result: "failure", failureClass: "timeout" },
      ],
    },
  });
  assert.equal(nonQuotaCrash.pipelineOutcome, "fail");
  assert.equal(nonQuotaCrash.codeVerdict, "fail");
});

test("renderPrVerdictComment highlights pre-AI deterministic-only mode, skipped stages, and high/critical merge-risk files", () => {
  const md = renderPrVerdictComment({
    outcome: "pass",
    headSha: SHA_A,
    codeVerdict: "skip",
    codeProvenance: FACTORY_OFF_DETERMINISTIC_PROVENANCE,
    securityVerdict: "skip",
    securityProvenance: DEGRADED_DETERMINISTIC_PROVENANCE,
    specStatus: "skip",
    specProvenance: FACTORY_OFF_DETERMINISTIC_PROVENANCE,
    verifyHold: false,
    riskTier: "high",
    riskScore: 65,
    degradedReasons: [
      "code-review skipped (Factory lanes OFF; pre-AI deterministic-only mode)",
      "security-review skipped (AI providers rate-limited/credit-stopped and fallback unavailable)",
    ],
    highRiskFiles: [".github/workflows/deploy.yml", "src/auth/token.ts"],
  });
  assert.match(md, /Pre-AI deterministic-only mode/u);
  assert.match(md, /Skipped AI stages \(2\)/u);
  assert.match(md, /Manual human review recommended \(high merge risk\)/u);
  assert.match(md, /`\.github\/workflows\/deploy\.yml`/u);
  assert.match(md, /`src\/auth\/token\.ts`/u);
  assert.match(md, /provenance: `factory-off-deterministic`/u);
  assert.match(md, /provenance: `degraded-deterministic`/u);
});

test("reducePrPipelineVerdicts handles pre-AI fast-path empty shards fail-safely", () => {
  const fastPathSameRepo = reducePrPipelineVerdicts({
    headSha: SHA_A,
    ctxResult: "success",
    stage: "all",
    runCodeReview: true,
    runSecurityReview: true,
    runSpecVerify: false,
    specEnabled: false,
    specSkip: true,
    shards: [],
    expectedCoverageMode: "full",
    isSameRepo: true,
    degradation: { isSameRepo: true, factoryLanesOff: true },
    codexFallback: {
      comments: [],
      codeClaudeDisabled: true,
      securityClaudeDisabled: true,
    },
  });
  assert.equal(fastPathSameRepo.pipelineOutcome, "pass");
  assert.equal(fastPathSameRepo.shouldSetFailed, false);
  assert.equal(fastPathSameRepo.codeVerdict, "skip");
  assert.equal(
    fastPathSameRepo.codeProvenance,
    FACTORY_OFF_DETERMINISTIC_PROVENANCE,
  );
  assert.equal(fastPathSameRepo.securityVerdict, "skip");
  assert.equal(
    fastPathSameRepo.securityProvenance,
    FACTORY_OFF_DETERMINISTIC_PROVENANCE,
  );

  const fastPathCodexFindings = reducePrPipelineVerdicts({
    headSha: SHA_A,
    ctxResult: "success",
    stage: "all",
    runCodeReview: true,
    runSecurityReview: false,
    runSpecVerify: false,
    specEnabled: false,
    specSkip: true,
    shards: [],
    expectedCoverageMode: "full",
    isSameRepo: true,
    degradation: { isSameRepo: true, factoryLanesOff: true },
    codexFallback: {
      expectedBotUserId: CODEX_BOT_USER_ID,
      comments: [
        codexComment({
          code_review: {
            commit_sha: SHA_A,
            has_any_findings: true,
            has_unresolved_findings: true,
            status: "completed",
          },
          security_review: null,
        }),
      ],
      codeClaudeDisabled: true,
    },
  });
  assert.equal(fastPathCodexFindings.pipelineOutcome, "fail");
  assert.equal(fastPathCodexFindings.codeVerdict, "fail");

  const fastPathFork = reducePrPipelineVerdicts({
    headSha: SHA_A,
    ctxResult: "success",
    stage: "all",
    runCodeReview: true,
    runSecurityReview: false,
    runSpecVerify: false,
    specEnabled: false,
    specSkip: true,
    shards: [],
    expectedCoverageMode: "full",
    isSameRepo: false,
    degradation: { isSameRepo: false, factoryLanesOff: true },
    codexFallback: { comments: [], codeClaudeDisabled: true },
  });
  assert.equal(fastPathFork.pipelineOutcome, "fail");
  assert.equal(fastPathFork.codeVerdict, "fail");

  const aiEnabledMissingShards = reducePrPipelineVerdicts({
    headSha: SHA_A,
    ctxResult: "success",
    stage: "all",
    runCodeReview: true,
    runSecurityReview: false,
    runSpecVerify: false,
    specEnabled: false,
    specSkip: true,
    shards: [],
    expectedCoverageMode: "full",
    isSameRepo: true,
    degradation: { isSameRepo: true, factoryLanesOff: false },
  });
  assert.equal(aiEnabledMissingShards.pipelineOutcome, "fail");
  assert.equal(aiEnabledMissingShards.codeVerdict, "fail");
  assert.ok(
    aiEnabledMissingShards.failureReasons.some((r) =>
      r.includes("no shards present in partition summary"),
    ),
  );
});
