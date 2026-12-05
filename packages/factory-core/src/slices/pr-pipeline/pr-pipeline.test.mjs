import assert from "node:assert/strict";
import { test } from "node:test";

import { parseGitHubPrSnapshot } from "../../shared/github-reader.mjs";
import { ok } from "../../shared/result.mjs";
import { DEFAULT_FACTORY_CONFIG } from "../config/index.mjs";
import {
  assertSoundBotTriage,
  assertSoundPrVerdict,
  assertSoundStageReport,
  classifyBotThread,
  detectProtectedDomains,
  evaluatePrReadiness,
  evaluateStackFrontier,
  PROTECTED_TRIAGE_DOMAINS,
  planStageExecution,
  runPipeline,
  SoundnessViolationError,
  scoreMergeRisk,
  shouldSkipSpecVerify,
  triageBotThreads,
} from "./index.mjs";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

/** @param {Record<string, unknown>} [overrides] */
function basePr(overrides = {}) {
  return {
    number: 101,
    headSha: SHA_A,
    baseRef: "main",
    state: "OPEN",
    isDraft: false,
    mergeable: "MERGEABLE",
    reviewDecision: "",
    checks: [{ name: "CI Status", status: "COMPLETED", conclusion: "SUCCESS" }],
    reviewThreads: [],
    priorCommitRollups: ["SUCCESS"],
    ...overrides,
  };
}

test("Policy and soundness passes block REVIEW_REQUIRED from reaching READY", () => {
  const ir = parseGitHubPrSnapshot(
    basePr({ reviewDecision: "REVIEW_REQUIRED" }),
  );
  const verdict = evaluatePrReadiness(ir);
  assert.equal(verdict.status, "BLOCKED");
  assert.equal(verdict.tier, "merge-gate");
  assert.equal(verdict.exitCode, 5);

  const forged = {
    status: "READY",
    exitCode: 0,
    number: ir.number,
    headSha: ir.headSha,
    proof: {
      mergeability: "clear",
      threads: [],
      ci: { status: "clean", checks: [] },
      gate: {
        state: "OPEN",
        isDraft: false,
        ownerGatePending: false,
        reviewDecision: null,
      },
    },
  };
  assert.throws(
    () => assertSoundPrVerdict(ir, /** @type {any} */ (forged)),
    SoundnessViolationError,
  );
});

test("Policy pass enforces tier-major blocker precedence: conflicts -> threads -> ci -> merge-gate", () => {
  const conflicted = parseGitHubPrSnapshot(
    basePr({
      mergeable: "CONFLICTING",
      reviewThreads: [{ id: "t1", isResolved: false }],
      checks: [
        { name: "CI Status", status: "COMPLETED", conclusion: "FAILURE" },
      ],
    }),
  );
  const v1 = evaluatePrReadiness(conflicted);
  assert.equal(v1.status, "BLOCKED");
  assert.equal(v1.tier, "conflicts");
  assert.equal(v1.exitCode, 2);

  const threaded = parseGitHubPrSnapshot(
    basePr({
      reviewThreads: [{ id: "t1", isResolved: false, path: "src/a.mjs" }],
      checks: [
        { name: "CI Status", status: "COMPLETED", conclusion: "FAILURE" },
      ],
    }),
  );
  const v2 = evaluatePrReadiness(threaded);
  assert.equal(v2.status, "BLOCKED");
  assert.equal(v2.tier, "threads");
  assert.equal(v2.exitCode, 3);

  const failedCi = parseGitHubPrSnapshot(
    basePr({
      checks: [
        { name: "CI Status", status: "COMPLETED", conclusion: "FAILURE" },
      ],
      isDraft: true,
    }),
  );
  const v3 = evaluatePrReadiness(failedCi);
  assert.equal(v3.status, "BLOCKED");
  assert.equal(v3.tier, "ci");
  assert.equal(v3.exitCode, 4);
  assert.equal(v3.hadPreviousPassingCi, true);

  const draft = parseGitHubPrSnapshot(basePr({ isDraft: true }));
  const v4 = evaluatePrReadiness(draft);
  assert.equal(v4.status, "BLOCKED");
  assert.equal(v4.tier, "merge-gate");
  assert.equal(v4.exitCode, 5);
});

test("Clean PR produces proof-carrying READY verdict and stack frontier attributes lowest bottleneck", () => {
  const ir = parseGitHubPrSnapshot(basePr({ reviewDecision: "APPROVED" }));
  const verdict = assertSoundPrVerdict(ir, evaluatePrReadiness(ir));
  assert.equal(verdict.status, "READY");
  assert.equal(verdict.exitCode, 0);
  assert.equal(verdict.proof.mergeability, "clear");
  assert.deepEqual(verdict.proof.threads, []);
  assert.equal(verdict.proof.ci.status, "clean");

  const failingIr = parseGitHubPrSnapshot(
    basePr({
      checks: [
        { name: "CI Status", status: "COMPLETED", conclusion: "FAILURE" },
      ],
    }),
  );
  const forged = {
    status: "READY",
    exitCode: 0,
    number: failingIr.number,
    headSha: failingIr.headSha,
    proof: {
      mergeability: "clear",
      threads: [],
      ci: { status: "clean", checks: [] },
      gate: {
        state: "OPEN",
        isDraft: false,
        ownerGatePending: false,
        reviewDecision: null,
      },
    },
  };
  assert.throws(
    () => assertSoundPrVerdict(failingIr, /** @type {any} */ (forged)),
    (error) => error instanceof SoundnessViolationError && error.exitCode === 2,
  );

  const bottom = parseGitHubPrSnapshot(basePr({ number: 10, headSha: SHA_A }));
  const middle = parseGitHubPrSnapshot(
    basePr({
      number: 11,
      headSha: SHA_B,
      checks: [{ name: "CI Status", status: "IN_PROGRESS", conclusion: null }],
    }),
  );
  const top = parseGitHubPrSnapshot(
    basePr({
      number: 12,
      headSha: SHA_B,
      checks: [
        { name: "CI Status", status: "COMPLETED", conclusion: "FAILURE" },
      ],
    }),
  );
  const frontier = evaluateStackFrontier([bottom, middle, top]);
  assert.equal(frontier.frontierPr, 11);
  assert.equal(frontier.verdicts[0]?.status, "READY");
  assert.equal(frontier.verdicts[1]?.status, "WAITING");
  assert.equal(frontier.verdicts[2]?.status, "BLOCKED");
});

test("runPipeline executes ordered middlewares and enforces stage report soundness", async () => {
  /** @type {string[]} */
  const order = [];
  const ctx = {
    repo: { owner: "example", name: "demo", id: "1" },
    subject: { kind: /** @type {const} */ ("pr"), number: 101, headSha: SHA_A },
    traceparent: `00-${"1".repeat(32)}-${"2".repeat(16)}-01`,
    config: DEFAULT_FACTORY_CONFIG,
  };
  const outcome = await runPipeline({
    handler: {
      stageId: "spec-verify",
      requiredEffect: "read",
      async execute() {
        order.push("handler");
        return ok({
          stageId: "spec-verify",
          status: "fail",
          summary: "contract mismatch reproduced",
          findings: [
            {
              severity: "error",
              message: "missing export",
              proofCommand: "node --test test/export.test.mjs",
            },
          ],
        });
      },
    },
    middlewares: [
      async (_ctx, next) => {
        order.push("mw1:before");
        const res = await next();
        order.push("mw1:after");
        return res;
      },
    ],
    ctx,
    requireRunProvenErrors: true,
  });
  assert.equal(outcome.ok, true);
  assert.deepEqual(order, ["mw1:before", "handler", "mw1:after"]);

  assert.throws(
    () =>
      assertSoundStageReport(
        {
          stageId: "spec-verify",
          status: "pass",
          summary: "claims pass",
          findings: [{ severity: "error", message: "hidden failure" }],
        },
        { requireRunProvenErrors: true },
      ),
    SoundnessViolationError,
  );

  await assert.rejects(
    () =>
      runPipeline({
        handler: {
          stageId: "spec-verify",
          requiredEffect: "read",
          async execute() {
            return ok({
              stageId: "spec-verify",
              status: "pass",
              summary: "handler ok",
            });
          },
        },
        middlewares: [
          async () =>
            ok({
              stageId: "spec-verify",
              status: "pass",
              summary: "middleware forged pass",
              findings: [
                { severity: "error", message: "hidden by middleware" },
              ],
            }),
        ],
        ctx,
      }),
    SoundnessViolationError,
  );
});

test("scoreMergeRisk and shouldSkipSpecVerify stay deterministic by default and fail closed on truncation or slice prompts", () => {
  const docsOnly = [
    { filename: "docs/guide.md", additions: 12, deletions: 4, changes: 16 },
    { filename: ".changes/note.md", additions: 3, deletions: 0, changes: 3 },
  ];
  const lowRisk = scoreMergeRisk({ files: docsOnly });
  assert.equal(lowRisk.tier, "low");
  assert.equal(lowRisk.score, 0);
  assert.equal(lowRisk.escalateToLlm, false);
  assert.equal(shouldSkipSpecVerify({ files: docsOnly }).skip, true);

  const secChange = [
    {
      filename: ".github/workflows/factory-pr-pipeline.yml",
      additions: 80,
      deletions: 10,
      changes: 90,
    },
    {
      filename: "src/auth/token-broker.mjs",
      additions: 40,
      deletions: 5,
      changes: 45,
    },
  ];
  const secRisk = scoreMergeRisk({
    files: secChange,
    escalateOn: ["security-path", "billing"],
  });
  assert.equal(secRisk.escalateToLlm, true);
  assert.ok(secRisk.signals.some((s) => s.id === "security-path"));
  assert.equal(shouldSkipSpecVerify({ files: secChange }).skip, false);

  const truncatedRisk = scoreMergeRisk({
    files: docsOnly,
    filesTruncated: true,
  });
  assert.equal(truncatedRisk.escalateToLlm, true);
  assert.equal(truncatedRisk.truncated, true);
  assert.equal(
    shouldSkipSpecVerify({ files: docsOnly, filesTruncated: true }).skip,
    false,
  );

  for (const sensitiveDoc of [
    "packages/factory-core/src/slices/pr-pipeline/spec-verify.md",
    "packages/factory-core/src/slices/pr-pipeline/spec-verify.schema.json",
    ".github/prompts/spec-verify.md",
    "CLAUDE.md",
    "AGENTS.md",
    ".claude/rules/security.md",
    "plugins/review/SKILL.md",
  ]) {
    const decision = shouldSkipSpecVerify({
      files: [{ filename: sensitiveDoc }],
    });
    assert.equal(
      decision.skip,
      false,
      `${sensitiveDoc} must never skip spec-verify`,
    );
  }
});

test("bugbot-triage 3-way classifier never auto-dismisses security, privacy, auth, migration, or concurrency threads", () => {
  assert.deepEqual(
    [...PROTECTED_TRIAGE_DOMAINS],
    ["security", "privacy", "auth", "migration", "concurrency"],
  );

  const protectedCases = [
    {
      id: "t-sec",
      path: "src/parser.mjs",
      body: "nit: possible XSS injection vector",
      domain: /** @type {const} */ ("security"),
    },
    {
      id: "t-priv",
      path: "src/logs.mjs",
      body: "minor style: PII email logged in telemetry",
      domain: /** @type {const} */ ("privacy"),
    },
    {
      id: "t-auth",
      path: "src/auth/rbac.mjs",
      body: "nit: check OAuth token scope",
      domain: /** @type {const} */ ("auth"),
    },
    {
      id: "t-mig",
      path: "db/migrations/001.sql",
      body: "style only: irreversible schema rollback",
      domain: /** @type {const} */ ("migration"),
    },
    {
      id: "t-conc",
      path: "src/queue.mjs",
      body: "nit: potential race condition on mutex lock",
      domain: /** @type {const} */ ("concurrency"),
    },
    {
      id: "t-inflected-sec",
      path: "src/Sanitizer.ts",
      body: "nit: securing injectable vulns in sanitizer while traversing securely",
      domain: /** @type {const} */ ("security"),
    },
    {
      id: "t-inflected-priv",
      path: "src/anonymizer.ts",
      body: "nit: redactor skips anonymizing field",
      domain: /** @type {const} */ ("privacy"),
    },
    {
      id: "t-inflected-auth",
      path: "src/SessionStore.ts",
      body: "nit: AuthService and TokenProvider authenticating session_id via authenticator",
      domain: /** @type {const} */ ("auth"),
    },
    {
      id: "t-inflected-conc",
      path: "src/MutexGuard.ts",
      body: "nit: lockfile updated concurrently and atomically without idempotence or reentrance",
      domain: /** @type {const} */ ("concurrency"),
    },
    {
      id: "t-cwe-only",
      path: "src/view.ts",
      body: "nit: CWE-79 finding",
      domain: /** @type {const} */ ("security"),
    },
  ];

  for (const item of protectedCases) {
    assert.ok(
      detectProtectedDomains({ path: item.path, body: item.body }).includes(
        item.domain,
      ),
    );
    const outdatedDecision = classifyBotThread({
      id: item.id,
      authorLogin: "review-bot[bot]",
      authorType: "Bot",
      body: item.body,
      path: item.path,
      isOutdated: true,
      resolved: false,
      severity: "nit",
    });
    assert.notEqual(outdatedDecision.disposition, "auto-resolve");
    assert.equal(outdatedDecision.disposition, "escalate-human");
    assert.equal(outdatedDecision.autoResolveBlockedByInvariant, true);
  }

  /** @type {readonly [string, "security" | "privacy" | "auth" | "migration" | "concurrency"][]} */
  const tokenChecks = [
    ["SessionStore.ts", "auth"],
    ["session_id", "auth"],
    ["AuthService", "auth"],
    ["TokenProvider", "auth"],
    ["tokenize", "auth"],
    ["authorizer", "auth"],
    ["impersonating", "auth"],
    ["SecurityConfig", "security"],
    ["privileging", "security"],
    ["injector", "security"],
    ["CWE-79", "security"],
    ["CWE 89", "security"],
    ["MutexGuard", "concurrency"],
    ["lockfile", "concurrency"],
    ["locker", "concurrency"],
  ];
  for (const [text, expectedDomain] of tokenChecks) {
    assert.ok(
      detectProtectedDomains({ path: text, body: "" }).includes(expectedDomain),
      `expected ${text} to match protected domain ${expectedDomain}`,
    );
  }
  assert.deepEqual(
    detectProtectedDomains({
      path: "src/post.ts",
      body: "nit: rename author and authors variables",
    }),
    [],
  );

  const activeCweDecision = classifyBotThread({
    id: "t-cwe-active",
    authorLogin: "review-bot[bot]",
    authorType: "Bot",
    isBot: true,
    category: "CWE-79",
    path: "src/view.ts",
    body: "nit: see CWE-79",
    isOutdated: false,
    resolved: false,
    severity: "info",
  });
  assert.equal(activeCweDecision.disposition, "fix-required");
  assert.deepEqual(activeCweDecision.protectedDomains, ["security"]);
  assert.equal(activeCweDecision.autoResolveBlockedByInvariant, true);

  const summary = triageBotThreads([
    {
      id: "t-nit",
      authorLogin: "bugbot[bot]",
      authorType: "Bot",
      body: "nit: prefer const for formatting",
      path: "src/util.mjs",
      isOutdated: false,
      resolved: false,
      severity: "nit",
    },
    {
      id: "t-bug",
      authorLogin: "bugbot[bot]",
      authorType: "Bot",
      body: "Null pointer when array is empty",
      path: "src/util.mjs",
      isOutdated: false,
      resolved: false,
      severity: "warning",
    },
    {
      id: "t-human",
      authorLogin: "alice",
      authorType: "User",
      body: "nit: rename variable",
      path: "src/util.mjs",
      isOutdated: true,
      resolved: false,
      severity: "nit",
    },
    {
      id: "t-sec-active",
      authorLogin: "bugbot[bot]",
      authorType: "Bot",
      body: "Missing CSRF token verification",
      path: "src/http.mjs",
      isOutdated: false,
      resolved: false,
      severity: "warning",
    },
    {
      id: "t-bug-formatting-word",
      authorLogin: "bugbot[bot]",
      authorType: "Bot",
      body: "Date formatting crashes on leap day inputs",
      path: "src/date.mjs",
      isOutdated: false,
      resolved: false,
    },
    {
      id: "t-outdated-bug",
      authorLogin: "bugbot[bot]",
      authorType: "Bot",
      body: "Buffer offset overflows when header length exceeds 4096",
      path: "src/net.mjs",
      isOutdated: true,
      resolved: false,
    },
  ]);

  assert.deepEqual(summary.autoResolveIds, ["t-nit"]);
  assert.deepEqual(summary.fixRequiredIds, [
    "t-bug",
    "t-sec-active",
    "t-bug-formatting-word",
  ]);
  assert.deepEqual(summary.escalateHumanIds, ["t-human", "t-outdated-bug"]);

  assert.throws(
    () =>
      assertSoundBotTriage({
        threadId: "forged",
        disposition: "auto-resolve",
        reason: "forged",
        protectedDomains: ["security"],
        autoResolveBlockedByInvariant: false,
      }),
    SoundnessViolationError,
  );
});

test("planStageExecution builds parallel fan-out or sync sequential waves honoring configured stageOrder", () => {
  const parallelPlan = planStageExecution({
    executionMode: "parallel",
    stageOrder: ["security-review", "code-review", "spec-verify"],
    enabledStages: ["code-review", "security-review", "spec-verify"],
  });
  assert.equal(parallelPlan.executionMode, "parallel");
  assert.deepEqual(parallelPlan.orderedStages, [
    "security-review",
    "code-review",
    "spec-verify",
  ]);
  assert.deepEqual(parallelPlan.waves, [
    ["security-review", "code-review", "spec-verify"],
  ]);

  const syncPlan = planStageExecution({
    executionMode: "sync",
    stageOrder: ["code-review", "security-review", "spec-verify"],
    enabledStages: ["code-review", "spec-verify"],
  });
  assert.equal(syncPlan.executionMode, "sync");
  assert.deepEqual(syncPlan.orderedStages, ["code-review", "spec-verify"]);
  assert.deepEqual(syncPlan.waves, [["code-review"], ["spec-verify"]]);
});
