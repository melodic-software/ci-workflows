const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { evaluate } = require("./actions-expression.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const readWorkflow = (name) =>
  parseWorkflow(fs.readFileSync(path.join(__dirname, "../workflows", name), "utf8"));

const loadEsm = (name) => import(pathToFileURL(path.join(__dirname, name)).href);

function evaluateOptions(expression, needs) {
  return JSON.parse(evaluate(expression, { needs }).replaceAll("\n", "\\n"));
}

test("review-pull-request.yml soft-fails an enforced stage only when the AI provider is down and reduces from verify-spec outcome", async () => {
  const { jobs } = readWorkflow("review-pull-request.yml");
  const verifyOpts = String(jobs["verify-spec"]?.with?.["options-json"] ?? "");
  for (const mode of ["advisory", "enforcing"]) {
    const outputs = { "spec-verify-mode": mode, "stage-budgets-json": '{"spec":{}}' };
    const bound = evaluateOptions(verifyOpts, { "resolve-pr-context": { outputs } });
    assert.equal(bound["soft-fail"], mode === "advisory" ? "true" : "down");
  }
  for (const enforcingJob of ["review-code", "review-security"]) {
    assert.match(
      String(jobs[enforcingJob]?.with?.["options-json"] ?? ""),
      /"soft-fail":"down"/u,
      `${enforcingJob} must fail unless its AI provider is down`,
    );
  }

  const publishStep = jobs["publish-pipeline-verdict"].steps.find((s) => s.id === "publish");
  const publishOpts = String(publishStep?.with?.["options-json"] ?? "");
  assert.ok(
    publishOpts.includes("toJSON(needs.verify-spec.outputs.outcome || needs.verify-spec.result)"),
    "publish-pipeline-verdict must pass verify-spec outcome with result fallback as verify-spec-result",
  );
  const stageOutputs = readWorkflow("_partitioned-agent-stage.yml").on.workflow_call.outputs;
  const verifySpecJob = ({
    result,
    primary = {},
    fallback = {},
    primaryResult = result,
    fallbackResult = "skipped",
  }) => {
    const legs = {
      "run-primary": { result: primaryResult, outputs: primary },
      "run-fallback": { result: fallbackResult, outputs: fallback },
    };
    const outputs =
      result === "skipped"
        ? {}
        : Object.fromEntries(
            ["outcome", "failure-class", "partition-outcomes"].map((name) => [
              name,
              String(evaluate(stageOutputs[name].value, { jobs: legs }) ?? ""),
            ]),
          );
    const options = evaluateOptions(publishOpts, { "verify-spec": { result, outputs } });
    return { specResults: options["verify-spec-result"], specLegs: options["spec-legs"] };
  };

  const { stageWorkflowPayload } = await loadEsm("stage-workflow-payload.mjs");
  const { reducePrPipelineVerdicts } = await import(
    "#automation-core/capabilities/pull-request-review"
  );
  const tmpDir = makeTemporaryDirectory("advisory-spec-");
  const summaryFile = path.join(tmpDir, "partition-summary.json");
  fs.writeFileSync(summaryFile, JSON.stringify({ coverage_mode: "full", partitions: [] }));
  const reduceFile = path.join(tmpDir, "reduce.json");
  const githubOutput = path.join(tmpDir, "github-output");

  const stageAndReduce = ({ specMode, ...job }) => {
    const { specResults, specLegs } = verifySpecJob(job);
    const skipped = specResults === "skipped";
    stageWorkflowPayload("pr-reduce-payload", {
      GITHUB_OUTPUT: githubOutput,
      REPOSITORY: "acme/demo",
      PR_NUMBER: "22895",
      HEAD_SHA: "a".repeat(40),
      CTX_RESULT: "success",
      STAGE: "all",
      RUN_CODE: "false",
      RUN_SEC: "false",
      SEC_SENSITIVE: "false",
      RUN_SPEC: String(!skipped),
      SPEC_ENABLED: "true",
      SPEC_SKIP: String(skipped),
      SPEC_MODE: specMode,
      SPEC_RESULTS: specResults,
      SPEC_LEGS: specLegs,
      SUMMARY_FILE: summaryFile,
      IS_SAME_REPO: "true",
      REDUCE_PAYLOAD: reduceFile,
    });
    const payload = JSON.parse(fs.readFileSync(reduceFile, "utf8"));
    return {
      payload,
      specLegs,
      reduced: reducePrPipelineVerdicts({
        headSha: payload.headSha,
        ctxResult: payload.ctxResult,
        stage: payload.stage,
        runCodeReview: payload.runCodeReview,
        runSecurityReview: payload.runSecurityReview,
        securitySensitive: payload.securitySensitive,
        runSpecVerify: payload.runSpecVerify,
        specEnabled: payload.specEnabled,
        specSkip: payload.specSkip,
        specMode: payload.specMode,
        partitions: [],
        expectedCoverageMode: "full",
        specResult: payload.specResult,
        specArtifactData: null,
        isSameRepo: payload.isSameRepo,
        degradation: payload.degradation,
      }),
    };
  };

  const advisorySoftFail = stageAndReduce({
    specMode: "advisory",
    result: "success",
    primary: { outcome: "failure", "failure-class": "policy-denied" },
  });
  assert.equal(
    advisorySoftFail.specLegs,
    "primary,failure,policy-denied,policy-denied,,;fallback,skipped,,,,",
  );
  assert.equal(advisorySoftFail.payload.specResult, "failure");
  assert.equal(advisorySoftFail.payload.degradation.specLegOutcomes[0].result, "failure");
  assert.equal(advisorySoftFail.reduced.specStatus, "hold");
  assert.equal(advisorySoftFail.reduced.verifyHold, false);
  assert.equal(advisorySoftFail.reduced.pipelineOutcome, "pass");
  assert.equal(advisorySoftFail.reduced.shouldSetFailed, false);
  assert.deepEqual(advisorySoftFail.reduced.advisoryReasons, [
    "spec-verify ended 'hold' (advisory: does not block)",
  ]);

  const enforcingFail = stageAndReduce({
    specMode: "enforcing",
    result: "failure",
    primary: { outcome: "failure", "failure-class": "policy-denied" },
  });
  assert.equal(enforcingFail.payload.specResult, "failure");
  assert.equal(enforcingFail.reduced.specStatus, "hold");
  assert.equal(enforcingFail.reduced.verifyHold, true);
  assert.equal(enforcingFail.reduced.pipelineOutcome, "hold");
  assert.equal(enforcingFail.reduced.shouldSetFailed, true);

  const skipped = stageAndReduce({ specMode: "advisory", result: "skipped" });
  assert.equal(skipped.specLegs, "spec-verify,skipped,,,");
  assert.equal(skipped.payload.specResult, "skipped");
  assert.equal(skipped.reduced.specStatus, "skip");
  assert.equal(skipped.reduced.pipelineOutcome, "pass");

  const crashedBeforeNormalize = stageAndReduce({ specMode: "enforcing", result: "failure" });
  assert.equal(crashedBeforeNormalize.specLegs, "spec-verify,failure,,,");
  assert.deepEqual(
    crashedBeforeNormalize.payload.degradation.specLegOutcomes.map(({ result }) => result),
    ["failure"],
  );
  assert.equal(crashedBeforeNormalize.payload.specResult, "failure");
  assert.equal(crashedBeforeNormalize.reduced.specStatus, "hold");
  assert.equal(crashedBeforeNormalize.reduced.verifyHold, true);
  assert.equal(crashedBeforeNormalize.reduced.pipelineOutcome, "hold");

  const crashedThenFallbackFailed = stageAndReduce({
    specMode: "enforcing",
    result: "failure",
    fallback: { outcome: "failure", "failure-class": "schema-invalid" },
    fallbackResult: "failure",
  });
  assert.equal(
    crashedThenFallbackFailed.specLegs,
    "primary,failure,,,,;fallback,failure,schema-invalid,schema-invalid,,",
  );
  assert.equal(crashedThenFallbackFailed.payload.specResult, "failure");
  assert.equal(crashedThenFallbackFailed.reduced.specStatus, "hold");

  const quotaThenFallbackFailed = stageAndReduce({
    specMode: "enforcing",
    result: "failure",
    primary: { outcome: "failure", "failure-class": "rate-limit", handoff: "true" },
    fallback: { outcome: "failure", "failure-class": "schema-invalid" },
  });
  assert.deepEqual(quotaThenFallbackFailed.payload.degradation.specLegOutcomes, [
    {
      leg: "primary",
      result: "failure",
      failureClass: "rate-limit",
      laneClass: "rate-limit",
      handoff: true,
    },
    {
      leg: "fallback",
      result: "failure",
      failureClass: "schema-invalid",
      laneClass: "schema-invalid",
      handoff: false,
    },
  ]);
  assert.equal(quotaThenFallbackFailed.payload.specResult, "failure");
  assert.equal(quotaThenFallbackFailed.reduced.specStatus, "hold");

  for (const fallbackResult of ["failure", "cancelled"]) {
    const quotaThenFallbackCrashed = stageAndReduce({
      specMode: "enforcing",
      result: "failure",
      primary: { outcome: "failure", "failure-class": "rate-limit", handoff: "true" },
      fallbackResult,
    });
    assert.equal(
      quotaThenFallbackCrashed.specLegs,
      `primary,failure,rate-limit,rate-limit,true,;fallback,${fallbackResult},,,,`,
    );
    assert.equal(quotaThenFallbackCrashed.reduced.specStatus, "hold");
    assert.equal(quotaThenFallbackCrashed.reduced.verifyHold, true);
    assert.equal(quotaThenFallbackCrashed.reduced.pipelineOutcome, "hold");
    assert.equal(quotaThenFallbackCrashed.reduced.shouldSetFailed, true);
  }

  const quotaOnBothLegs = stageAndReduce({
    specMode: "enforcing",
    result: "failure",
    primary: { outcome: "failure", "failure-class": "rate-limit", handoff: "true" },
    fallback: { outcome: "failure", "failure-class": "credit-stop" },
  });
  assert.equal(quotaOnBothLegs.reduced.specStatus, "waiting");
  assert.equal(quotaOnBothLegs.reduced.pipelineOutcome, "waiting");
  assert.equal(quotaOnBothLegs.reduced.shouldSetFailed, false);
});
