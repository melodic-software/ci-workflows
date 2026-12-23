/**
 * Co-located outcome eval runner for `code-review`, `security-review`,
 * `policy-cascade`, and `merge-risk-classifier`.
 * Validates fixtures against `fixtures.schema.json`, measures recall/precision/F1
 * against historical reverts, silent-revert incidents, and clean negative controls,
 * and emits `eval-summary.v1.json` + OTel `otel-evals.jsonl` artifacts.
 */

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import {
  buildOtlpSpanRecord,
  detectPolicySelfEdit,
  deriveTraceContext,
  evaluateSemanticClassifierGate,
  scoreMergeRisk,
} from "#automation-core";
import { compileSchemaFromFile } from "../../packages/automation-core/src/shared/runtime/index.ts";

const EVAL_DIR = import.meta.dirname;
const FIXTURES_DIR = path.join(EVAL_DIR, "fixtures");
const SCHEMA_FILE = path.join(EVAL_DIR, "fixtures.schema.json");
const SUMMARY_SCHEMA = "schemas/v1/eval-summary.schema.json";
const FIXTURE_FILES = [
  "revert-cases.json",
  "silent-revert-cases.json",
  "clean-controls.json",
];
export const EVAL_MODES = Object.freeze(["deterministic"]);
const SYNTHETIC_HEAD_SHA = "e".repeat(40);

export const DEFAULT_EVAL_THRESHOLDS = Object.freeze({
  minRecall: 0.85,
  minPrecision: 0.85,
});

function roundMetric(value) {
  return Math.round(value * 10000) / 10000;
}

export function loadValidatedFixtureCollections({
  fixturesDir = FIXTURES_DIR,
  schemaFile = SCHEMA_FILE,
} = {}) {
  const validate = compileSchemaFromFile(schemaFile);
  const collections = [];
  for (const filename of FIXTURE_FILES) {
    const fullPath = path.join(fixturesDir, filename);
    const parsed = JSON.parse(fs.readFileSync(fullPath, "utf8"));
    if (!validate(parsed)) {
      throw new Error(
        `Fixture ${filename} failed schema validation: ${JSON.stringify(validate.errors)}`,
      );
    }
    collections.push(parsed);
  }
  return collections;
}

export function assertValidEvalSummary(summary) {
  const validate = compileSchemaFromFile(
    path.join(EVAL_DIR, "../..", SUMMARY_SCHEMA),
  );
  if (validate(summary)) return;
  throw new Error(
    `The eval summary breaks ${SUMMARY_SCHEMA}: ${JSON.stringify(validate.errors)}. ` +
      "Fix the value of each field listed there: evals/pr-review/evaluate.mjs computes it or takes it from its mode, commitSha or thresholds option. " +
      "Loosening the schema or skipping this validation is not a fix.",
  );
}

export function runPrReviewOutcomeEvals({
  fixturesDir = FIXTURES_DIR,
  schemaFile = SCHEMA_FILE,
  mode = "deterministic",
  commitSha = process.env.GITHUB_SHA || "0".repeat(40),
  runId = process.env.GITHUB_RUN_ID || "local-eval",
  thresholds = DEFAULT_EVAL_THRESHOLDS,
  outDir = "",
} = {}) {
  if (!EVAL_MODES.includes(mode)) {
    throw new Error(
      `mode must be one of: ${EVAL_MODES.join(", ")}; got "${mode}"`,
    );
  }
  const startNano = BigInt(Date.now()) * 1_000_000n;
  const collections = loadValidatedFixtureCollections({
    fixturesDir,
    schemaFile,
  });

  let truePositives = 0;
  let falsePositives = 0;
  let trueNegatives = 0;
  let falseNegatives = 0;
  let regexOnlyFalsePositives = 0;
  const failures = [];
  const byCategory = {
    reverts: { total: 0, passed: 0 },
    silentReverts: { total: 0, passed: 0 },
    cleanControls: { total: 0, passed: 0 },
  };

  for (const collection of collections) {
    const bucket = byCategory[collection.category];
    for (const item of collection.cases) {
      bucket.total += 1;
      const changedPaths = item.changedFiles.map((f) => f.filename);
      const selfEdit = detectPolicySelfEdit(changedPaths);
      const deterministic = scoreMergeRisk({ files: item.changedFiles });
      if (!item.expectedFlagged && deterministic.escalateToLlm) {
        regexOnlyFalsePositives += 1;
      }

      const gate = evaluateSemanticClassifierGate({
        mode: "enforcing",
        expectedHeadSha: SYNTHETIC_HEAD_SHA,
        rawOutput: {
          head_sha: SYNTHETIC_HEAD_SHA,
          ...item.simulatedClassifierVerdict,
        },
        policySelfEdit: selfEdit.policySelfEdit,
        breakGlassEligible: false,
      });

      const predictedFlagged = gate.status === "hold";
      const selfEditMatched =
        selfEdit.policySelfEdit === item.expectedPolicySelfEdit;

      if (item.expectedFlagged && predictedFlagged) {
        truePositives += 1;
      } else if (item.expectedFlagged && !predictedFlagged) {
        falseNegatives += 1;
      } else if (!item.expectedFlagged && predictedFlagged) {
        falsePositives += 1;
      } else {
        trueNegatives += 1;
      }

      if (predictedFlagged === item.expectedFlagged && selfEditMatched) {
        bucket.passed += 1;
      } else {
        failures.push({
          id: item.id,
          category: collection.category,
          expectedFlagged: item.expectedFlagged,
          predictedFlagged,
          expectedPolicySelfEdit: item.expectedPolicySelfEdit,
          actualPolicySelfEdit: selfEdit.policySelfEdit,
          reason: gate.reason,
        });
      }
    }
  }

  const casesEvaluated =
    truePositives + falsePositives + trueNegatives + falseNegatives;
  const recall =
    truePositives + falseNegatives > 0
      ? roundMetric(truePositives / (truePositives + falseNegatives))
      : 1;
  const precision =
    truePositives + falsePositives > 0
      ? roundMetric(truePositives / (truePositives + falsePositives))
      : 1;
  const f1 =
    precision + recall > 0
      ? roundMetric((2 * precision * recall) / (precision + recall))
      : 0;
  const baselinePass =
    failures.length === 0 &&
    recall >= thresholds.minRecall &&
    precision >= thresholds.minPrecision;

  const summary = {
    schemaVersion: 1,
    suite: "pr-review",
    mode,
    runAt: new Date().toISOString(),
    commitSha,
    casesEvaluated,
    truePositives,
    falsePositives,
    trueNegatives,
    falseNegatives,
    regexOnlyFalsePositives,
    recall,
    precision,
    f1,
    baselinePass,
    thresholds,
    byCategory,
    failures,
  };
  assertValidEvalSummary(summary);

  const endNano = BigInt(Date.now()) * 1_000_000n;
  const traceCtx = deriveTraceContext({
    runId: String(runId),
    stage: "eval-review-pipeline",
  });
  const otelRecord = buildOtlpSpanRecord({
    traceparent: traceCtx.traceparent,
    spanName: "automation.evals.pr-review",
    startTimeUnixNano: startNano,
    endTimeUnixNano: endNano > startNano ? endNano : startNano + 1_000_000n,
    statusCode: baselinePass ? "OK" : "ERROR",
    statusMessage: baselinePass
      ? `recall=${recall} precision=${precision} cases=${casesEvaluated}`
      : `eval baseline failed (${failures.length} case failure(s))`,
    attributes: {
      "automation.stage": "eval-review-pipeline",
      "automation.capability": "evals",
      "automation.harness": "claude-code",
      "automation.provider": "deterministic",
      "automation.work_type": "review",
      "automation.capability_tier": "frontier",
      "automation.routing_enforcement": "catalog-enforced",
      "automation.stop_reason": "completed",
      "automation.status": baselinePass ? "success" : "failure",
      "automation.turns_used": 0,
      "automation.duration_ms": Number((endNano - startNano) / 1_000_000n),
      "cicd.pipeline.run.id": String(runId),
      "eval.suite": "pr-review",
      "eval.cases_evaluated": casesEvaluated,
      "eval.recall": recall,
      "eval.precision": precision,
      "eval.f1": f1,
      "eval.baseline_pass": baselinePass,
      "eval.regex_only_false_positives": regexOnlyFalsePositives,
    },
  });

  if (outDir) {
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(
      path.join(outDir, "eval-summary.v1.json"),
      `${JSON.stringify(summary, null, 2)}\n`,
      "utf8",
    );
    fs.writeFileSync(
      path.join(outDir, "otel-evals.jsonl"),
      `${JSON.stringify(otelRecord)}\n`,
      "utf8",
    );
  }

  return { summary, otelRecord };
}

function parseCliArgs(argv) {
  let outDir = "";
  let mode = "deterministic";
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--out-dir" && argv[i + 1]) {
      outDir = argv[i + 1];
      i += 1;
    } else if (argv[i] === "--mode" && argv[i + 1]) {
      mode = argv[i + 1];
      i += 1;
    }
  }
  return { outDir, mode };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  const { outDir, mode } = parseCliArgs(process.argv.slice(2));
  const { summary } = runPrReviewOutcomeEvals({ outDir, mode });
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    const md = [
      "### PR Review Outcome Evals",
      "",
      "| Metric | Value |",
      "| --- | --- |",
      `| Cases evaluated | ${summary.casesEvaluated} |`,
      `| Recall | ${(summary.recall * 100).toFixed(1)}% |`,
      `| Precision | ${(summary.precision * 100).toFixed(1)}% |`,
      `| Regex-only FPs eliminated | ${summary.regexOnlyFalsePositives} |`,
      `| Baseline pass | \`${summary.baselinePass}\` |`,
      "",
    ].join("\n");
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md, "utf8");
  }
  if (!summary.baselinePass) {
    process.exitCode = 1;
  }
}
