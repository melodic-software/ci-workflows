import assert from "node:assert/strict";
import test from "node:test";

import {
  AD_HOC_MODES,
  evaluateAdHocResult,
  prepareAdHocContext,
  renderAdHocPrBody,
} from "./index.ts";

test("evaluateAdHocResult sanitizes mentions, HTML comments, and closing keywords and reflects pushStatus failures", () => {
  const sanitized = evaluateAdHocResult({
    capability: "doc-ablation",
    mode: "readonly",
    agentOutcome: "success",
    hasNonEmptyPatch: false,
    rawOutput: {
      status: "findings-reported",
      capability: "doc-ablation",
      mode: "readonly",
      summary:
        "Ping @everyone <!-- hidden --> Fixes: #123, Closes GH-456, and Resolves https://github.com/o/r/issues/789.",
      findings: [
        {
          severity: "low",
          path: "README`bad`.md",
          title: "@admin check",
          detail: "fixes org/repo#999 <!-- comment -->",
        },
      ],
      files_changed: [],
      verification_command: "npm `test`",
      verification_passed: true,
      harness_problems: ["slow @runner"],
    },
  });
  assert.doesNotMatch(sanitized.reportMarkdown, /@everyone|@admin|@runner/u);
  assert.doesNotMatch(sanitized.reportMarkdown, /<!--/u);
  assert.doesNotMatch(
    sanitized.reportMarkdown,
    /Fixes:\s*#123|Closes\s+GH-456|Resolves\s+https:\/\/github\.com\/o\/r\/issues\/789|fixes\s+org\/repo#999/iu,
  );
  assert.match(sanitized.reportMarkdown, /Fixes \(ref 123\)/u);
  assert.match(sanitized.reportMarkdown, /Closes \(ref 456\)/u);
  assert.match(sanitized.reportMarkdown, /Resolves \(ref 789\)/u);

  const failedPush = evaluateAdHocResult({
    capability: "simplify-code",
    mode: "draft-pr",
    agentOutcome: "success",
    hasNonEmptyPatch: true,
    patchText: "diff --git a/src/a.ts b/src/a.ts\n",
    pushStatus: "failed",
    rawOutput: {
      status: "changes-proposed",
      capability: "simplify-code",
      mode: "draft-pr",
      summary: "Simplified helper.",
      findings: [],
      files_changed: ["src/a.ts"],
      verification_command: "npm test",
      verification_passed: true,
      harness_problems: [],
    },
  });
  assert.equal(failedPush.shouldPublishPr, false);
  assert.equal(failedPush.outcome, "failed");
  assert.match(failedPush.publishBlockedReason, /push job failed/u);
});

test("evaluateAdHocResult enforces readonly zero-publish, mandatory harnessProblems, and perf-hill-climb >=10% & >=3σ gates", () => {
  const readonlyEval = evaluateAdHocResult({
    capability: "doc-ablation",
    mode: "readonly",
    agentOutcome: "success",
    hasNonEmptyPatch: true,
    rawOutput: {
      status: "changes-proposed",
      capability: "doc-ablation",
      mode: "readonly",
      summary: "Identified 2 stale sections.",
      findings: [
        {
          severity: "low",
          path: "README.md",
          title: "Stale list",
          detail: "Restates CLI",
        },
      ],
      files_changed: ["README.md"],
      verification_command: "npm test",
      verification_passed: true,
      harness_problems: ["slow test runner"],
    },
  });
  assert.equal(readonlyEval.shouldPublishPr, false);
  assert.equal(readonlyEval.outcome, "findings-reported");
  assert.deepEqual(readonlyEval.harnessProblems, ["slow test runner"]);
  assert.deepEqual(readonlyEval.resultJson.harnessProblems, ["slow test runner"]);

  const passingPerf = evaluateAdHocResult({
    capability: "perf-hill-climb",
    mode: "draft-pr",
    agentOutcome: "success",
    hasNonEmptyPatch: true,
    rawOutput: {
      status: "changes-proposed",
      capability: "perf-hill-climb",
      mode: "draft-pr",
      summary: "Eliminated redundant JSON parse in hot loop.",
      findings: [],
      files_changed: ["src/hot.ts"],
      verification_command: "npm test",
      verification_passed: true,
      benchmark: {
        command: "node bench/hot.mjs",
        samples: 7,
        baseline_median_ms: 100,
        candidate_median_ms: 82,
        baseline_p95_ms: 112,
        candidate_p95_ms: 91,
        improvement_pct: 18,
        sigma_separation: 4.2,
      },
      harness_problems: [],
    },
  });
  assert.equal(passingPerf.shouldPublishPr, true);
  assert.equal(passingPerf.benchmarkGate.passed, true);
  assert.equal(passingPerf.benchmarkGate.computedImprovementPct, 18);
  assert.match(passingPerf.reportMarkdown, /Gate: `PASS`/u);

  const noisyPerf = evaluateAdHocResult({
    capability: "perf-hill-climb",
    mode: "draft-pr",
    agentOutcome: "success",
    hasNonEmptyPatch: true,
    rawOutput: {
      status: "changes-proposed",
      capability: "perf-hill-climb",
      mode: "draft-pr",
      summary: "Small 5% tweak.",
      findings: [],
      files_changed: ["src/hot.ts"],
      verification_command: "npm test",
      verification_passed: true,
      benchmark: {
        command: "node bench/hot.mjs",
        samples: 7,
        baseline_median_ms: 100,
        candidate_median_ms: 95,
        improvement_pct: 5,
        sigma_separation: 4.0,
      },
      harness_problems: [],
    },
  });
  assert.equal(noisyPerf.shouldPublishPr, false);
  assert.equal(noisyPerf.benchmarkGate.passed, false);
  assert.match(noisyPerf.publishBlockedReason, />=10%/u);

  const lowSigmaPerf = evaluateAdHocResult({
    capability: "perf-hill-climb",
    mode: "draft-pr",
    agentOutcome: "success",
    hasNonEmptyPatch: true,
    rawOutput: {
      status: "changes-proposed",
      capability: "perf-hill-climb",
      mode: "draft-pr",
      summary: "High variance gain.",
      findings: [],
      files_changed: ["src/hot.ts"],
      verification_command: "npm test",
      verification_passed: true,
      benchmark: {
        command: "node bench/hot.mjs",
        samples: 7,
        baseline_median_ms: 100,
        candidate_median_ms: 80,
        improvement_pct: 20,
        sigma_separation: 2.1,
      },
      harness_problems: [],
    },
  });
  assert.equal(lowSigmaPerf.shouldPublishPr, false);
  assert.match(lowSigmaPerf.publishBlockedReason, />=3/u);

  const fabricatedPct = evaluateAdHocResult({
    capability: "perf-hill-climb",
    mode: "draft-pr",
    agentOutcome: "success",
    hasNonEmptyPatch: true,
    rawOutput: {
      status: "changes-proposed",
      capability: "perf-hill-climb",
      mode: "draft-pr",
      summary: "Inflated claim.",
      findings: [],
      files_changed: ["src/hot.ts"],
      verification_command: "npm test",
      verification_passed: true,
      benchmark: {
        command: "node bench/hot.mjs",
        samples: 7,
        baseline_median_ms: 100,
        candidate_median_ms: 96,
        improvement_pct: 25,
        sigma_separation: 5,
      },
      harness_problems: [],
    },
  });
  assert.equal(fabricatedPct.shouldPublishPr, false);
  assert.match(fabricatedPct.publishBlockedReason, /does not match computed median delta/u);

  const unverifiedNonPerf = evaluateAdHocResult({
    capability: "simplify-code",
    mode: "draft-pr",
    agentOutcome: "success",
    hasNonEmptyPatch: true,
    patchText: "diff --git a/src/a.ts b/src/a.ts\n",
    rawOutput: {
      status: "changes-proposed",
      capability: "simplify-code",
      mode: "draft-pr",
      summary: "Refactored helper without passing tests.",
      findings: [],
      files_changed: ["src/a.ts"],
      verification_command: "npm test",
      verification_passed: false,
      harness_problems: [],
    },
  });
  assert.equal(unverifiedNonPerf.shouldPublishPr, false);
  assert.match(unverifiedNonPerf.publishBlockedReason, /verification_passed/u);

  const fewSamplesPerf = evaluateAdHocResult({
    capability: "perf-hill-climb",
    mode: "draft-pr",
    agentOutcome: "success",
    hasNonEmptyPatch: true,
    rawOutput: {
      status: "changes-proposed",
      capability: "perf-hill-climb",
      mode: "draft-pr",
      summary: "Too few samples.",
      findings: [],
      files_changed: ["src/hot.ts"],
      verification_command: "npm test",
      verification_passed: true,
      benchmark: {
        command: "node bench/hot.mjs",
        samples: 4,
        baseline_median_ms: 100,
        candidate_median_ms: 80,
        improvement_pct: 20,
        sigma_separation: 4.5,
      },
      harness_problems: [],
    },
  });
  assert.equal(fewSamplesPerf.shouldPublishPr, false);
  assert.match(fewSamplesPerf.publishBlockedReason, />=5 samples/u);

  const missingBenchPerf = evaluateAdHocResult({
    capability: "perf-hill-climb",
    mode: "draft-pr",
    agentOutcome: "success",
    hasNonEmptyPatch: true,
    rawOutput: {
      status: "changes-proposed",
      capability: "perf-hill-climb",
      mode: "draft-pr",
      summary: "Missing benchmark evidence.",
      findings: [],
      files_changed: ["src/hot.ts"],
      verification_command: "npm test",
      verification_passed: true,
      harness_problems: [],
    },
  });
  assert.equal(missingBenchPerf.shouldPublishPr, false);
  assert.match(missingBenchPerf.publishBlockedReason, /benchmark measurements/u);
});

test("ad-hoc supports 4-state mode (readonly, verify, draft-pr, pr + hold) and PR contract body rendering", () => {
  assert.deepEqual(AD_HOC_MODES, ["readonly", "verify", "draft-pr", "pr"]);

  const verifyProposed = evaluateAdHocResult({
    capability: "custom",
    mode: "verify",
    agentOutcome: "success",
    hasNonEmptyPatch: false,
    rawOutput: {
      status: "changes-proposed",
      capability: "custom",
      mode: "verify",
      summary: "Reported test results.",
      findings: [{ severity: "info", title: "Tests ran", detail: "12 passed" }],
      files_changed: [],
      verification_command: "node --test",
      verification_passed: true,
      harness_problems: [],
    },
  });
  assert.equal(verifyProposed.outcome, "findings-reported");
  assert.equal(verifyProposed.shouldPublishPr, false);
  assert.equal(verifyProposed.publishBlockedReason, "");

  const verifyFailedCheck = evaluateAdHocResult({
    capability: "custom",
    mode: "verify",
    agentOutcome: "success",
    hasNonEmptyPatch: false,
    rawOutput: {
      status: "clean",
      capability: "custom",
      mode: "verify",
      summary: "Unit test failed.",
      findings: [],
      files_changed: [],
      verification_command: "node --test",
      verification_passed: false,
      harness_problems: [],
    },
  });
  assert.equal(verifyFailedCheck.outcome, "findings-reported");
  assert.equal(verifyFailedCheck.shouldPublishPr, false);
  assert.equal(verifyFailedCheck.publishBlockedReason, "");

  const verifyEmptyCommand = evaluateAdHocResult({
    capability: "custom",
    mode: "verify",
    agentOutcome: "success",
    hasNonEmptyPatch: false,
    rawOutput: {
      status: "clean",
      capability: "custom",
      mode: "verify",
      summary: "No command executed.",
      findings: [],
      files_changed: [],
      verification_command: "",
      verification_passed: true,
      harness_problems: [],
    },
  });
  assert.equal(verifyEmptyCommand.outcome, "findings-reported");
  assert.equal(verifyEmptyCommand.shouldPublishPr, false);
  assert.equal(verifyEmptyCommand.publishBlockedReason, "");

  const verifyCleanPass = evaluateAdHocResult({
    capability: "custom",
    mode: "verify",
    agentOutcome: "success",
    hasNonEmptyPatch: false,
    rawOutput: {
      status: "clean",
      capability: "custom",
      mode: "verify",
      summary: "All checks passed.",
      findings: [],
      files_changed: [],
      verification_command: "node --test",
      verification_passed: true,
      harness_problems: [],
    },
  });
  assert.equal(verifyCleanPass.outcome, "clean");
  assert.equal(verifyCleanPass.shouldPublishPr, false);
  assert.equal(verifyCleanPass.publishBlockedReason, "");

  const prHoldPrepared = prepareAdHocContext({
    eventName: "workflow_dispatch",
    capability: "tidy-code",
    mode: "pr",
    hold: true,
    headSha: "d".repeat(40),
    repository: "melodic-software/ci-workflows",
    runId: "4242",
  });
  assert.equal(prHoldPrepared.ok, true);
  assert.equal(prHoldPrepared.shouldRun, true);
  assert.equal(prHoldPrepared.context?.mode, "pr");
  assert.equal(prHoldPrepared.context?.hold, true);
  assert.equal(prHoldPrepared.context?.target_branch, "automation/ad-hoc-tidy-code-4242");

  const evalPrHold = evaluateAdHocResult({
    capability: "tidy-code",
    mode: "pr",
    hold: true,
    agentOutcome: "success",
    hasNonEmptyPatch: true,
    patchText: "diff --git a/src/a.ts b/src/a.ts\n",
    rawOutput: {
      status: "changes-proposed",
      capability: "tidy-code",
      mode: "pr",
      summary: "Removed unused helper.",
      findings: [],
      files_changed: ["src/a.ts"],
      verification_command: "npm test",
      verification_passed: true,
      harness_problems: [],
    },
  });
  assert.equal(evalPrHold.shouldPublishPr, true);
  assert.equal(evalPrHold.isDraftPr, false);
  assert.equal(evalPrHold.applyHoldLabel, true);

  const bodyNoIssue = renderAdHocPrBody({
    capability: "tidy-code",
    mode: "pr",
    hold: true,
    output: evalPrHold.output,
  });
  assert.match(bodyNoIssue, /^## Summary$/mu);
  assert.match(bodyNoIssue, /^## Fix$/mu);
  assert.match(bodyNoIssue, /^## Verification$/mu);
  assert.match(bodyNoIssue, /^## Related$/mu);
  assert.match(bodyNoIssue, /No related issue: ad-hoc dispatch \(tidy-code\)/u);

  const bodyWithIssue = renderAdHocPrBody({
    capability: "simplify-code",
    mode: "draft-pr",
    output: evalPrHold.output,
    relatedIssueNumber: 99,
  });
  assert.match(bodyWithIssue, /Refs: #99/u);

  assert.ok(evalPrHold.output, "expected parsed ad-hoc output");
  const manyFiles = Array.from({ length: 30 }, (_, idx) => `src/module-${idx}.ts`);
  const largePrBody = renderAdHocPrBody({
    capability: "simplify-code",
    mode: "pr",
    hold: true,
    output: {
      ...evalPrHold.output,
      files_changed: manyFiles,
    },
  });
  assert.match(largePrBody, /\.\.\. and 18 more file\(s\)/u);
  assert.match(largePrBody, /^## Verification$/mu);
  assert.match(largePrBody, /^## Related$/mu);
  assert.match(largePrBody, /No related issue: ad-hoc dispatch \(simplify-code\)/u);

  const unPublishedHold = evaluateAdHocResult({
    capability: "tidy-code",
    mode: "pr",
    hold: true,
    agentOutcome: "success",
    hasNonEmptyPatch: false,
    rawOutput: {
      status: "clean",
      capability: "tidy-code",
      mode: "pr",
      summary: "Nothing to change.",
      findings: [],
      files_changed: [],
      verification_command: "npm test",
      verification_passed: true,
      harness_problems: [],
    },
  });
  assert.match(unPublishedHold.reportMarkdown, /Hold requested/u);
  assert.doesNotMatch(unPublishedHold.reportMarkdown, /needs-human` applied/u);
});
