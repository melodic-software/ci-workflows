import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { buildOtlpSpanRecord, deriveTraceContext } from "#automation-core";

import { compileSchemaFromFile } from "../../packages/automation-core/src/shared/runtime/index.ts";
import { computeEvalMetrics, evaluateFixtureCases } from "./metrics.mjs";
import {
  createDeterministicFixtureProvider,
  createRecordedVerdictProvider,
  loadRecordedVerdictsFile,
  SYNTHETIC_HEAD_SHA,
} from "./verdict-provider.mjs";

const EVAL_DIR = import.meta.dirname;
const FIXTURES_DIR = path.join(EVAL_DIR, "fixtures");
const SCHEMA_FILE = path.join(EVAL_DIR, "fixtures.schema.json");
const SUMMARY_SCHEMA = "schemas/v1/eval-summary.schema.json";
const FIXTURE_FILES = ["revert-cases.json", "silent-revert-cases.json", "clean-controls.json"];
export const EVAL_MODES = Object.freeze(["deterministic", "live"]);

export const DEFAULT_EVAL_THRESHOLDS = Object.freeze({
  minRecall: 0.85,
  minPrecision: 0.85,
});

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
  const validate = compileSchemaFromFile(path.join(EVAL_DIR, "../..", SUMMARY_SCHEMA));
  if (validate(summary)) return;
  throw new Error(
    `The eval summary breaks ${SUMMARY_SCHEMA}: ${JSON.stringify(validate.errors)}. ` +
      "Fix the value of each field listed there: evals/pr-review/evaluate.mjs computes it or takes it from its mode, commitSha or thresholds option. " +
      "Loosening the schema or skipping this validation is not a fix.",
  );
}

function resolveVerdictProvider({
  mode,
  verdictProvider,
  verdictsByCaseId,
  verdictsFile,
  expectedHeadSha,
}) {
  if (verdictProvider) {
    return verdictProvider;
  }
  if (mode === "deterministic") {
    return createDeterministicFixtureProvider({ expectedHeadSha });
  }
  const verdicts =
    verdictsByCaseId ?? (verdictsFile ? loadRecordedVerdictsFile(verdictsFile) : null);
  if (!verdicts) {
    throw new Error(
      'mode "live" requires verdictProvider, verdictsByCaseId, or --verdicts-file <path>',
    );
  }
  return createRecordedVerdictProvider({
    verdictsByCaseId: verdicts,
    expectedHeadSha,
  });
}

export function runPrReviewOutcomeEvals({
  fixturesDir = FIXTURES_DIR,
  schemaFile = SCHEMA_FILE,
  mode = "deterministic",
  commitSha = process.env.GITHUB_SHA || "0".repeat(40),
  runId = process.env.GITHUB_RUN_ID || "local-eval",
  thresholds = DEFAULT_EVAL_THRESHOLDS,
  outDir = "",
  verdictProvider = null,
  verdictsByCaseId = null,
  verdictsFile = "",
  expectedHeadSha = SYNTHETIC_HEAD_SHA,
} = {}) {
  if (!EVAL_MODES.includes(mode)) {
    throw new Error(`mode must be one of: ${EVAL_MODES.join(", ")}; got "${mode}"`);
  }
  const provider = resolveVerdictProvider({
    mode,
    verdictProvider,
    verdictsByCaseId,
    verdictsFile,
    expectedHeadSha,
  });
  const startNano = BigInt(Date.now()) * 1_000_000n;
  const collections = loadValidatedFixtureCollections({
    fixturesDir,
    schemaFile,
  });

  const scored = evaluateFixtureCases({
    collections,
    verdictProvider: provider,
  });
  const metrics = computeEvalMetrics({
    truePositives: scored.truePositives,
    falsePositives: scored.falsePositives,
    trueNegatives: scored.trueNegatives,
    falseNegatives: scored.falseNegatives,
    failureCount: scored.failures.length,
    thresholds,
  });

  const summary = {
    schemaVersion: 1,
    suite: "pr-review",
    mode,
    runAt: new Date().toISOString(),
    commitSha,
    casesEvaluated: metrics.casesEvaluated,
    truePositives: scored.truePositives,
    falsePositives: scored.falsePositives,
    trueNegatives: scored.trueNegatives,
    falseNegatives: scored.falseNegatives,
    regexOnlyFalsePositives: scored.regexOnlyFalsePositives,
    recall: metrics.recall,
    precision: metrics.precision,
    f1: metrics.f1,
    baselinePass: metrics.baselinePass,
    thresholds,
    byCategory: scored.byCategory,
    failures: scored.failures,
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
    statusCode: metrics.baselinePass ? "OK" : "ERROR",
    statusMessage: metrics.baselinePass
      ? `recall=${metrics.recall} precision=${metrics.precision} cases=${metrics.casesEvaluated}`
      : `eval baseline failed (${scored.failures.length} case failure(s))`,
    attributes: {
      "automation.stage": "eval-review-pipeline",
      "automation.capability": "evals",
      "automation.harness": mode === "deterministic" ? "deterministic-gate" : "claude-code",
      "automation.provider": provider.providerId,
      "automation.work_type": "review",
      "automation.capability_tier": mode === "deterministic" ? "none" : "frontier",
      "automation.routing_enforcement": "catalog-enforced",
      "automation.stop_reason": "completed",
      "automation.status": metrics.baselinePass ? "success" : "failure",
      "automation.turns_used": 0,
      "automation.duration_ms": Number((endNano - startNano) / 1_000_000n),
      "cicd.pipeline.run.id": String(runId),
      "eval.suite": "pr-review",
      "eval.mode": mode,
      "eval.cases_evaluated": metrics.casesEvaluated,
      "eval.recall": metrics.recall,
      "eval.precision": metrics.precision,
      "eval.f1": metrics.f1,
      "eval.baseline_pass": metrics.baselinePass,
      "eval.regex_only_false_positives": scored.regexOnlyFalsePositives,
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

function parseCliArgs(argv, env = process.env) {
  let outDir = "";
  let mode = "deterministic";
  let verdictsFile = (env.EVAL_VERDICTS_FILE || "").trim();
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--out-dir" && argv[i + 1]) {
      outDir = argv[i + 1];
      i += 1;
    } else if (argv[i] === "--mode" && argv[i + 1]) {
      mode = argv[i + 1];
      i += 1;
    } else if (argv[i] === "--verdicts-file" && argv[i + 1]) {
      verdictsFile = argv[i + 1];
      i += 1;
    }
  }
  return { outDir, mode, verdictsFile };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const { outDir, mode, verdictsFile } = parseCliArgs(process.argv.slice(2));
  const { summary } = runPrReviewOutcomeEvals({ outDir, mode, verdictsFile });
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    const md = [
      "### PR Review Outcome Evals",
      "",
      "| Metric | Value |",
      "| --- | --- |",
      `| Mode | \`${summary.mode}\` |`,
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
