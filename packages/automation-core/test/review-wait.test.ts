import assert from "node:assert/strict";
import { test } from "node:test";

import * as fc from "fast-check";

import { evaluateSemanticClassifierGate, reducePrPipelineVerdicts } from "../src/index.ts";
import { CODEX_BOT_USER_ID, CODEX_BOT_USER_LOGIN } from "../src/shared/code-hosting/index.ts";

const HEAD = "a".repeat(40);
const RESET = "2026-12-11T08:00:00.000Z";
const LATER = "2026-12-13T08:00:00.000Z";
const PARTITIONS = [
  { id: "01", partitionId: "p01" },
  { id: "02", partitionId: "p02" },
];
const NOTE = { severity: "warning", path: "a.ts", line: 1, message: "Rename this." };
const DEFECT = { ...NOTE, severity: "error", message: "This loses data." };

type Part = "pass" | "note" | "blocked" | "escalate" | "refused" | "crashed";
type Stage = readonly [Part, Part];
interface Setup {
  readonly code?: Stage;
  readonly security?: Stage;
  readonly spec?: "none" | "refused" | "crashed" | "unverifiable";
  readonly specDocument?: "pass" | "unverifiable";
  readonly specMode?: "enforcing" | "advisory";
  readonly classifier?: "none" | "refused" | "crashed";
  readonly policySelfEdit?: boolean;
  readonly sensitive?: boolean;
  readonly codeReset?: string;
  readonly securityReset?: string;
  readonly switchedOff?: boolean;
  readonly codex?: "clean" | "resolved";
}

const codexComment = (state: "clean" | "resolved") => {
  const review = {
    commit_sha: HEAD,
    status: "completed",
    has_any_findings: state === "resolved",
    has_unresolved_findings: false,
  };
  const states = JSON.stringify({ code_review: review, security_review: review });
  return {
    id: 1,
    user: { id: CODEX_BOT_USER_ID, login: CODEX_BOT_USER_LOGIN },
    updated_at: "2026-12-15T00:00:00Z",
    body: `<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 ${states} -->`,
  };
};

const refusedRuns = (resetsAt?: string) => [
  { leg: "primary", result: "failure", failureClass: "rate-limit", handoff: true, resetsAt },
  { leg: "fallback", result: "failure", failureClass: "rate-limit" },
];
const crashedRuns = [{ leg: "primary", result: "failure", failureClass: "shell-failed" }];

function documentOf(part: Part, isCode: boolean, partitionId: string) {
  const [verdict, findings] = {
    pass: ["pass", []],
    note: ["pass", [NOTE]],
    blocked: [isCode ? "changes-requested" : "fail", [DEFECT]],
    escalate: ["escalate", [DEFECT]],
    refused: ["", []],
    crashed: ["", []],
  }[part] as [string, object[]];
  return verdict === ""
    ? null
    : {
        leg: "primary",
        data: {
          head_sha: HEAD,
          partition_id: partitionId,
          coverage_mode: "full",
          verdict,
          findings,
        },
      };
}

function stageInput(stage: Stage, isCode: boolean, resetsAt?: string) {
  const ids = PARTITIONS.map(({ partitionId }) => partitionId);
  const missing = stage.flatMap((part, index) =>
    part === "refused" || part === "crashed" ? [[ids[index], part] as const] : [],
  );
  return {
    verdicts: Object.fromEntries(
      stage.map((part, index) => [ids[index], documentOf(part, isCode, String(ids[index]))]),
    ),
    classes: Object.fromEntries(
      missing.map(([id, part]) => [id, part === "refused" ? "rate-limit" : "shell-failed"]),
    ),
    runs: missing.length > 0 ? refusedRuns(resetsAt) : [],
  };
}

function review(setup: Setup = {}) {
  const { spec = "none", classifier = "none" } = setup;
  const code = stageInput(setup.code ?? ["pass", "pass"], true, setup.codeReset ?? RESET);
  const security = stageInput(
    setup.security ?? ["pass", "pass"],
    false,
    setup.securityReset ?? RESET,
  );
  const gate = evaluateSemanticClassifierGate({
    repository: "acme/app",
    prNumber: 7,
    mode: "enforcing",
    expectedHeadSha: HEAD,
    rawOutput: null,
    policySelfEdit: setup.policySelfEdit,
    refusal:
      classifier === "refused" ? { resetsAt: RESET, failureClasses: ["rate-limit"] } : undefined,
  });
  return reducePrPipelineVerdicts({
    headSha: HEAD,
    ctxResult: "success",
    stage: "all",
    runCodeReview: true,
    runSecurityReview: true,
    runSpecVerify: spec !== "none",
    specEnabled: true,
    specSkip: spec === "none",
    specMode: setup.specMode ?? "enforcing",
    specResult: spec === "unverifiable" ? "success" : "failure",
    specArtifactData: specDocument(setup.specDocument ?? spec),
    securitySensitive: setup.sensitive ?? false,
    partitions: PARTITIONS,
    expectedCoverageMode: "full",
    codeVerdictsByPartition: code.verdicts,
    securityVerdictsByPartition: security.verdicts,
    codexFallback: {
      comments: setup.codex ? [codexComment(setup.codex)] : [],
      expectedBotUserId: CODEX_BOT_USER_ID,
      expectedBotLogin: CODEX_BOT_USER_LOGIN,
      codeLegOutcomes: code.runs,
      securityLegOutcomes: security.runs,
      codePartitionFailureClasses: code.classes,
      securityPartitionFailureClasses: security.classes,
    },
    degradation: {
      isSameRepo: true,
      codeReviewDisabled: setup.switchedOff,
      specLegOutcomes: spec === "crashed" ? crashedRuns : refusedRuns(RESET),
    },
    semanticClassifierOutcome: classifier === "none" ? undefined : gate,
  });
}

function specDocument(kind: string) {
  const checked = { criterion: "Works", proof_command: "npm test", evidence: "12 tests passed" };
  if (kind === "unverifiable") {
    const criteria_checked = [{ ...checked, status: "unverifiable" }];
    return { head_sha: HEAD, verdict: "fail", criteria_checked };
  }
  const criteria_checked = [{ ...checked, status: "pass", exit_code: 0 }];
  return kind === "pass" ? { head_sha: HEAD, verdict: "pass", criteria_checked } : null;
}

function expectedOutcome({
  code,
  security,
  spec,
  classifier,
}: Required<Pick<Setup, "code" | "security" | "spec" | "classifier">>) {
  const parts = [...code, ...security];
  if (parts.some((part) => part === "blocked" || part === "crashed")) return "fail";
  if (parts.includes("escalate") || spec === "crashed" || classifier === "crashed") return "hold";
  const isRefused = parts.includes("refused") || spec === "refused" || classifier === "refused";
  return isRefused ? "waiting" : "pass";
}

const part = fc.constantFrom<Part>("pass", "note", "blocked", "escalate", "refused", "crashed");
const stage = fc.tuple(part, part);

test("a failure comes before a hold, a hold before waiting, and waiting before a pass", async () => {
  await fc.assert(
    fc.property(
      fc.record({
        code: stage,
        security: stage,
        spec: fc.constantFrom("none", "refused", "crashed"),
        classifier: fc.constantFrom("none", "refused", "crashed"),
        sensitive: fc.boolean(),
      }),
      (setup) => {
        const reduced = review(setup);
        assert.equal(reduced.pipelineOutcome, expectedOutcome(setup));
        assert.equal(reduced.shouldSetFailed, ["fail", "hold"].includes(reduced.pipelineOutcome));
        if (reduced.pipelineOutcome === "pass") assert.equal(reduced.waiting, undefined);
        if (reduced.waiting) assert.equal(reduced.releaseBlocked, true);
      },
    ),
    { numRuns: 1000 },
  );
});

test("a refused stage waits, and the wait names the stage and the time", () => {
  const reduced = review({ code: ["refused", "refused"] });
  assert.equal(reduced.codeVerdict, "waiting");
  assert.equal(reduced.securityVerdict, "pass");
  assert.deepEqual(reduced.waiting, {
    resetsAt: RESET,
    failureClasses: ["rate-limit"],
    stages: ["code-review"],
    needsApproval: false,
  });
  assert.deepEqual(reduced.holdReasons, []);
  assert.deepEqual(reduced.failureReasons, []);
});

test("the wait of two refused stages ends with the earlier reset, and an unknown one hides none", () => {
  const both = { code: ["refused", "refused"], security: ["refused", "refused"] } as const;
  for (const [codeReset, securityReset, expected] of [
    [LATER, RESET, RESET],
    [RESET, LATER, RESET],
    ["", LATER, LATER],
    ["", "", null],
  ] as const) {
    assert.deepEqual(review({ ...both, codeReset, securityReset }).waiting, {
      resetsAt: expected,
      failureClasses: ["rate-limit"],
      stages: ["code-review", "security-review"],
      needsApproval: false,
    });
  }
});

test("a split review of which one part was refused keeps the result of the other part", () => {
  const noted = review({ code: ["note", "refused"] });
  assert.equal(noted.codeVerdict, "waiting");
  assert.equal(noted.pipelineOutcome, "waiting");
  assert.equal(noted.findingsSummary.length, 1);

  const blocked = review({ code: ["blocked", "refused"] });
  assert.equal(blocked.pipelineOutcome, "fail");
  assert.equal(blocked.findingsSummary.length, 1);

  const escalated = review({ code: ["escalate", "refused"] });
  assert.equal(escalated.codeVerdict, "escalate");
  assert.equal(escalated.pipelineOutcome, "hold");
  assert.deepEqual(escalated.waiting?.stages, ["code-review"]);
  assert.equal(escalated.releaseBlocked, true);
});

test("a finished Codex review covers the refused part, and the escalation of the other part stays", () => {
  for (const setup of [
    { code: ["escalate", "refused"], codex: "clean" },
    { code: ["escalate", "refused"], codex: "resolved" },
    { security: ["escalate", "refused"], codex: "clean", sensitive: true },
    { security: ["escalate", "refused"], codex: "resolved" },
  ] as const) {
    const reduced = review(setup);
    assert.equal(reduced.pipelineOutcome, "hold");
    assert.equal(reduced.waiting, undefined);
    assert.equal(reduced.releaseBlocked, false);
    assert.deepEqual(reduced.degradedReasons, []);
  }
});

test("a sensitive change without a security review waits and records no hold", () => {
  const reduced = review({ security: ["refused", "refused"], sensitive: true });
  assert.equal(reduced.pipelineOutcome, "waiting");
  assert.equal(reduced.securityFindingsCount, null);
  assert.deepEqual(reduced.holdReasons, []);
});

test("a sensitive change needs approval while its security review or merge risk check is unfinished", () => {
  const stopped = ["refused", "refused"] as const;
  for (const [setup, expected] of [
    [{ security: stopped, sensitive: true }, true],
    [{ security: stopped, sensitive: false }, false],
    [{ code: stopped, sensitive: true }, false],
    [{ code: stopped, security: stopped, sensitive: true }, true],
    [{ classifier: "refused", sensitive: true }, true],
    [{ classifier: "refused", sensitive: false }, false],
  ] as const) {
    assert.equal(review(setup).waiting?.needsApproval, expected, JSON.stringify(setup));
  }
});

test("a reviewer that was switched off is no wait", () => {
  const reduced = review({ code: ["refused", "refused"], switchedOff: true });
  assert.equal(reduced.codeVerdict, "skip");
  assert.equal(reduced.pipelineOutcome, "pass");
  assert.equal(reduced.waiting, undefined);
});

test("a refused spec verification waits where it is enforced and holds nothing where it advises", () => {
  const enforced = review({ spec: "refused" });
  assert.equal(enforced.specStatus, "waiting");
  assert.deepEqual(enforced.waiting?.stages, ["spec-verify"]);

  const advisory = review({ spec: "refused", specMode: "advisory" });
  assert.equal(advisory.specStatus, "skip");
  assert.equal(advisory.pipelineOutcome, "pass");
  assert.equal(advisory.waiting, undefined);
  assert.deepEqual(advisory.degradedReasons, []);
  assert.match(advisory.advisoryReasons.join("\n"), /did not run because its AI provider is down/u);
});

test("a spec verification that the limit ended waits only when its document reports no problem", () => {
  assert.equal(review({ spec: "refused", specDocument: "pass" }).specStatus, "waiting");
  const reported = review({ spec: "refused", specDocument: "unverifiable" });
  assert.equal(reported.specStatus, "hold");
  assert.equal(reported.pipelineOutcome, "hold");
});

test("a criterion that the verifier cannot check stays a failure", () => {
  const reduced = review({ spec: "unverifiable" });
  assert.equal(reduced.specStatus, "fail");
  assert.equal(reduced.pipelineOutcome, "fail");
});

test("a refused merge risk check waits, but a changed review rule still needs a person", () => {
  const ordinary = review({ classifier: "refused" });
  assert.equal(ordinary.pipelineOutcome, "waiting");
  assert.equal(ordinary.mergeRiskHold, false);
  assert.deepEqual(ordinary.waiting?.stages, ["merge-risk-classifier"]);
  assert.equal(review({ classifier: "refused", policySelfEdit: true }).pipelineOutcome, "hold");
});
