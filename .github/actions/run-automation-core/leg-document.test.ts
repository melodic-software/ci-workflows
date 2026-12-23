import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { executeCommandAsync } from "./cli.ts";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const { makeTemporaryDirectory } = createRequire(import.meta.url)(
  "../../scripts/temporary-directories.cjs",
);
const HEAD = "a".repeat(40);
const SCHEMAS = path.join(
  ROOT,
  "packages/automation-core/src/capabilities/pull-request-review",
);
const REVIEWED = {
  head_sha: HEAD,
  summary: "Reviewed.",
  coverage_mode: "full",
  files_reviewed: ["a.ts"],
  findings: [],
};
const FINDING = {
  severity: "error",
  category: "correctness",
  path: "a.ts",
  line: 1,
  message: "Broken.",
  suggestion: "Fix it.",
};
const SPEC = {
  head_sha: HEAD,
  summary: "Checked.",
  criteria_checked: [
    {
      criterion: "Works",
      status: "pass",
      exit_code: 0,
      proof_command: "npm test",
      evidence: "12 tests passed",
    },
  ],
};
const DONE = { type: "result", subtype: "success", num_turns: 2 };
const TURN_CAP = { type: "result", subtype: "error_max_turns", is_error: true };
const LIMIT = {
  type: "result",
  subtype: "success",
  is_error: true,
  api_error_status: 429,
  result: "You've hit your session limit",
};
const CRASH = {
  type: "result",
  subtype: "error_during_execution",
  is_error: true,
  errors: ["boom"],
};

interface Leg {
  readonly leg: string;
  readonly document: object;
  readonly result: object;
}

/** Runs a leg and stores its document as `_execute-agent.yml` does, and returns its outcome row. */
async function runLeg(tmp: string, stage: string, leg: Leg) {
  const stdout = [
    {
      type: "assistant",
      message: {
        content: [
          {
            type: "text",
            text: `\`\`\`json\n${JSON.stringify(leg.document)}\n\`\`\``,
          },
        ],
      },
    },
    leg.result,
  ].map((event) => JSON.stringify(event));
  const promptPath = path.join(tmp, "prompt.md");
  writeFileSync(promptPath, "Review.");
  const { outputs } = await executeCommandAsync({
    command: "invoke-agent-adapter",
    workspaceDir: tmp,
    stage,
    runProcess: async () => ({
      exitCode: leg.result === DONE ? 0 : 1,
      stdout: stdout.join("\n"),
      stderr: "",
      timedOut: false,
    }),
    payload: {
      providerId: "claude",
      promptPath,
      jsonSchemaPath: path.join(SCHEMAS, `${stage}.schema.json`),
      outputDir: path.join(tmp, leg.leg),
      workingDir: tmp,
      ...(stage === "spec-verify" ? {} : { fallbackReady: "next-credential" }),
    },
  });
  const normalized = path.join(tmp, `${leg.leg}.out`);
  execFileSync(
    "bash",
    [path.join(ROOT, ".github/scripts/agent-stage-normalize-outputs.sh")],
    {
      env: {
        PATH: process.env.PATH,
        GITHUB_OUTPUT: normalized,
        ADAPTER_STEP_OUTCOME: "success",
        ADAPTER_OUTCOME: outputs.outcome,
        ADAPTER_CLASS: outputs["failure-class"],
        ADAPTER_STRUCTURED: outputs["structured-output-file"],
        JSON_SCHEMA_FILE: "schema.json",
      },
    },
  );
  const file = /^structured-output-file=(.+)$/mu.exec(
    readFileSync(normalized, "utf8"),
  )?.[1];
  if (file !== undefined) {
    const name = `automation-structured-output-${stage}-${leg.leg}-1.json`;
    copyFileSync(file, path.join(tmp, "documents", name));
  }
  return {
    leg: leg.leg,
    result: outputs.outcome,
    failureClass: outputs["failure-class"],
    handoff: outputs.handoff === "true",
  };
}

async function verdictOf(
  t: TestContext,
  stage: string,
  legs: readonly Leg[],
  {
    isSameRepo = true,
    securitySensitive = false,
  }: {
    readonly isSameRepo?: boolean;
    readonly securitySensitive?: boolean;
  } = {},
) {
  const token = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  t.after(() => {
    if (token === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    else process.env.CLAUDE_CODE_OAUTH_TOKEN = token;
  });
  process.env.CLAUDE_CODE_OAUTH_TOKEN = "made-up-value";
  const tmp = makeTemporaryDirectory("leg-document-");
  mkdirSync(path.join(tmp, "documents"));
  const rows = [];
  for (const leg of legs) rows.push(await runLeg(tmp, stage, leg));
  const { outputs } = await executeCommandAsync({
    command: "reduce-pr-verdicts",
    workspaceDir: tmp,
    payload: {
      headSha: HEAD,
      ctxResult: "success",
      stage: "all",
      runCodeReview: stage === "code-review",
      runSecurityReview: stage === "security-review",
      runSpecVerify: stage === "spec-verify",
      specEnabled: stage === "spec-verify",
      specSkip: stage !== "spec-verify",
      securitySensitive,
      specResult: rows[0]?.result,
      codeLegOutcomes: rows,
      securityLegOutcomes: rows,
      comments: [],
      degradation: { isSameRepo, specLegOutcomes: rows },
      structuredOutputsDir: path.join(tmp, "documents"),
      partitionSummary: {
        coverage_mode: "full",
        partitions: [
          { id: "01", partitionId: "p01", requiredFilesReviewed: ["a.ts"] },
        ],
      },
    },
  });
  return JSON.parse(outputs["result-json"] ?? "{}");
}

const LANES = [
  ["code-review", "p01-primary", REVIEWED, "codeVerdict", "fail", "skip"],
  [
    "security-review",
    "p01-primary",
    REVIEWED,
    "securityVerdict",
    "fail",
    "skip",
  ],
  ["spec-verify", "spec-verify-primary", SPEC, "specStatus", "hold", "hold"],
] as const;

for (const [stage, leg, document, field, failed, limited] of LANES) {
  for (const [name, result, outcome] of [
    ["finished", DONE, "pass"],
    ["reached its turn cap", TURN_CAP, failed],
    ["hit a limit", LIMIT, limited],
    ["crashed", CRASH, failed],
  ] as const) {
    test(`${stage} is ${outcome} after a leg that ${name}`, async (t) => {
      const reduced = await verdictOf(t, stage, [
        { leg, document: { ...document, verdict: "pass" }, result },
      ]);
      assert.equal(reduced[field], outcome);
      assert.equal(
        reduced.pipelineOutcome,
        outcome === "skip" ? "pass" : outcome,
      );
    });
  }
}

test("security-review is hold after a leg that hit a limit on a sensitive change", async (t) => {
  const reduced = await verdictOf(
    t,
    "security-review",
    [
      {
        leg: "p01-primary",
        document: { ...REVIEWED, verdict: "pass" },
        result: LIMIT,
      },
    ],
    { securitySensitive: true },
  );
  assert.equal(reduced.securityVerdict, "hold");
  assert.equal(reduced.pipelineOutcome, "hold");
});

test("a fork's review fails after a leg that hit a limit", async (t) => {
  const document = { ...REVIEWED, verdict: "pass" };
  const reduced = await verdictOf(
    t,
    "code-review",
    [{ leg: "p01-primary", document, result: LIMIT }],
    { isSameRepo: false },
  );
  assert.equal(reduced.codeVerdict, "fail");
  assert.equal(reduced.pipelineOutcome, "fail");
});

const REQUESTED = {
  ...REVIEWED,
  verdict: "changes-requested",
  findings: [FINDING],
};

test("findings of a leg that did not succeed still count", async (t) => {
  for (const result of [TURN_CAP, LIMIT]) {
    const reduced = await verdictOf(t, "code-review", [
      { leg: "p01-primary", document: REQUESTED, result },
    ]);
    assert.equal(reduced.codeVerdict, "changes-requested");
    assert.equal(reduced.codeFindingsCount, 1);
    assert.equal(reduced.pipelineOutcome, "fail");
  }
});

test("a fallback leg that finished counts after a primary that did not", async (t) => {
  for (const [fallback, outcome] of [
    [{ ...REVIEWED, verdict: "pass" }, "pass"],
    [REQUESTED, "fail"],
  ] as const) {
    const reduced = await verdictOf(t, "code-review", [
      {
        leg: "p01-primary",
        document: { ...REVIEWED, verdict: "pass" },
        result: LIMIT,
      },
      { leg: "p01-fallback", document: fallback, result: DONE },
    ]);
    assert.equal(reduced.pipelineOutcome, outcome);
  }
});
