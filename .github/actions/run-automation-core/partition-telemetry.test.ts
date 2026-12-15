import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { type TestContext, test } from "node:test";
import { reducePrPipelineVerdicts } from "#automation-core";
import { executeCommandAsync } from "./cli.ts";
import { loadPrVerdictArtifacts } from "./commands/pr-verdict-artifacts.ts";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const STAGE = "code-review";

interface Leg {
  readonly partition: string;
  readonly leg: "primary" | "fallback";
  readonly failureClass?: string;
  readonly handoff?: boolean;
  readonly fallbackReason?: string;
  readonly attempt?: number;
}

const { parseWorkflow } = createRequire(import.meta.url)(
  path.join(ROOT, ".github/scripts/workflow-yaml.cjs"),
);
const telemetryInputs: Record<string, string> = parseWorkflow(
  readFileSync(path.join(ROOT, ".github/workflows/_execute-agent.yml"), "utf8"),
).jobs["run-agent"].steps.find(
  (step: { id?: string }) => step.id === "emit-telemetry",
).with;

/** Writes the telemetry artifact a leg uploads, with the inputs the workflow passes. */
async function emit(otelDir: string, leg: Leg) {
  const legId = `p${leg.partition}-${leg.leg}`;
  const attempt = String(leg.attempt ?? 1);
  const artifact = path.join(
    otelDir,
    `automation-otel-${STAGE}-${legId}-${attempt}`,
  );
  const input = (name: string) =>
    (telemetryInputs[name] ?? "").replace(/^.*inputs\.leg-id.*$/u, legId);
  const payloadFile = path.join(artifact, "payload.json");
  const staged = spawnSync(
    process.execPath,
    [
      path.join(
        ROOT,
        ".github/actions/publish-stage-telemetry/stage-payload.mjs",
      ),
    ],
    {
      env: {
        PIPELINE_NAME: "run-agent-stage",
        STAGE,
        LEG_ID: input("leg-id"),
        PARTITION_ID: input("partition-id"),
        TASK_RESULT: "failure",
        FAILURE_CLASS: leg.failureClass ?? "",
        HANDOFF: String(leg.handoff ?? leg.leg === "primary"),
        HANDOFF_REASON: "limit-stop",
        FALLBACK_REASON: leg.fallbackReason ?? "",
        RUN_ID: "1",
        RUN_ATTEMPT: attempt,
        GITHUB_REPOSITORY: "example/repo",
        OTEL_FILE: path.join(artifact, "telemetry.jsonl"),
        LIFECYCLE_FILE: path.join(artifact, "lifecycle-event.v1.jsonl"),
        ROLLUP_FILE: path.join(artifact, "rollup.jsonl"),
        PAYLOAD_FILE: payloadFile,
      },
      encoding: "utf8",
    },
  );
  assert.equal(staged.status, 0, staged.stderr);
  await executeCommandAsync({
    command: "emit-telemetry",
    workspaceDir: ROOT,
    payloadFile,
  });
}

async function emitAll(t: TestContext, legs: readonly Leg[]) {
  const otelDir = mkdtempSync(path.join(os.tmpdir(), "partition-telemetry-"));
  t.after(() => rmSync(otelDir, { recursive: true, force: true }));
  for (const leg of legs) {
    await emit(otelDir, leg);
  }
  return otelDir;
}

const primary = (partition: string, failureClass?: string, more = {}): Leg => ({
  partition,
  leg: "primary",
  ...(failureClass ? { failureClass } : {}),
  ...more,
});
const fallback = (
  partition: string,
  failureClass?: string,
  more = {},
): Leg => ({
  partition,
  leg: "fallback",
  fallbackReason: "limit-stop",
  ...(failureClass ? { failureClass } : {}),
  ...more,
});

test("every handed-off partition of a split review gets a fallback leg", async (t) => {
  const otelDir = await emitAll(t, [
    primary("01", "rate-limit"),
    primary("02", "shell-failed", { handoff: false }),
    primary("03", "schema-invalid"),
  ]);
  const { selectPendingPartitionsPlan } = await import(
    String(path.join(ROOT, ".github/scripts/partitioned-leg-ops.mjs"))
  );
  const plan = selectPendingPartitionsPlan({
    stage: STAGE,
    priorLeg: "primary",
    priorResult: "failure",
    partitionMatrixJson: JSON.stringify({
      partition: [{ id: "01" }, { id: "02" }, { id: "03" }],
    }),
    otelDir,
  });
  assert.deepEqual(plan.pending, [{ id: "01" }, { id: "03" }]);
  assert.equal(plan.fallbackReason, "limit-stop");
});

function reduce(
  otelDir: string,
  ids: readonly string[],
  legClasses: readonly string[] = [],
) {
  const partitions = ids.map((id) => ({ id, partitionId: `p${id}` }));
  const { codePartitionFailureClasses } = loadPrVerdictArtifacts({
    partitions,
    outputsDir: "",
    otelDir,
    runAttempt: "2",
  });
  const { pipelineOutcome } = reducePrPipelineVerdicts({
    headSha: "a".repeat(40),
    ctxResult: "success",
    stage: STAGE,
    runCodeReview: true,
    runSecurityReview: false,
    runSpecVerify: false,
    specEnabled: false,
    specSkip: true,
    partitions,
    expectedCoverageMode: "full",
    isSameRepo: true,
    codexFallback: {
      codePartitionFailureClasses,
      codeLegOutcomes: legClasses.map((failureClass, index) => ({
        leg: index === 0 ? "primary" : "fallback",
        result: "failure",
        failureClass,
      })),
    },
    degradation: { isSameRepo: true },
  });
  return { classes: codePartitionFailureClasses, pipelineOutcome };
}

const LIMITED = [primary("02", "rate-limit"), fallback("02", "rate-limit")];

test("a split review whose every leg hit a limit counts as a limit stop", async (t) => {
  const otelDir = await emitAll(t, [
    primary("01", "rate-limit"),
    fallback("01", "credit-stop"),
    ...LIMITED,
  ]);
  assert.deepEqual(reduce(otelDir, ["01", "02"]), {
    classes: { p01: "credit-stop", p02: "rate-limit" },
    pipelineOutcome: "pass",
  });
});

const BLOCKING: readonly [string, readonly Leg[], string | undefined][] = [
  [
    "a refused primary and a limited fallback",
    [primary("01", "schema-invalid"), fallback("01", "rate-limit")],
    "schema-invalid",
  ],
  [
    "a limited primary and a failed fallback",
    [primary("01", "rate-limit"), fallback("01", "auth")],
    "auth",
  ],
  [
    "a failed primary that never handed off",
    [primary("01", "shell-failed", { handoff: false })],
    "shell-failed",
  ],
  ["no record", [], undefined],
  [
    "a primary record with no class",
    [primary("01"), fallback("01", "rate-limit")],
    undefined,
  ],
  [
    "a fallback record with no class",
    [primary("01", "rate-limit"), fallback("01")],
    undefined,
  ],
  ["no fallback record", [primary("01", "rate-limit")], undefined],
  ["no primary record", [fallback("01", "rate-limit")], undefined],
  [
    "a fallback record older than the primary one",
    [
      primary("01", "rate-limit", { attempt: 2 }),
      fallback("01", "rate-limit", { attempt: 1 }),
    ],
    undefined,
  ],
  [
    "a refused primary on an earlier attempt than the fallback",
    [
      primary("01", "schema-invalid", { attempt: 1 }),
      fallback("01", "rate-limit", { attempt: 2 }),
    ],
    "schema-invalid",
  ],
];

for (const [name, legs, failureClass] of BLOCKING) {
  test(`one partition with ${name} fails a split review`, async (t) => {
    const otelDir = await emitAll(t, [...legs, ...LIMITED]);
    const { classes, pipelineOutcome } = reduce(otelDir, ["01", "02"]);
    assert.equal(classes.p01, failureClass);
    assert.equal(pipelineOutcome, "fail");
  });
}

test("the latest attempt of each leg up to this run's counts", async (t) => {
  const otelDir = await emitAll(t, [
    primary("01", "shell-failed", { attempt: 1, handoff: false }),
    primary("01", "rate-limit", { attempt: 2 }),
    fallback("01", "rate-limit", { attempt: 2 }),
    primary("01", "auth", { attempt: 3 }),
  ]);
  assert.equal(reduce(otelDir, ["01"]).classes.p01, "rate-limit");
});

test("a fallback that ran because the first credential is missing counts alone", async (t) => {
  const otelDir = await emitAll(t, [
    fallback("01", "rate-limit", { fallbackReason: "no-key" }),
  ]);
  assert.equal(reduce(otelDir, ["01"]).classes.p01, "rate-limit");
});

test("with one partition an incomplete record leaves the decision to the leg outcomes", async (t) => {
  const otelDir = await emitAll(t, [primary("01", "rate-limit")]);
  for (const [fallbackClass, outcome] of [
    ["rate-limit", "pass"],
    ["auth", "fail"],
  ] as const) {
    const reduced = reduce(otelDir, ["01"], ["rate-limit", fallbackClass]);
    assert.equal(reduced.pipelineOutcome, outcome);
  }
});
