const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { parseWorkflow } = require("./workflow-yaml.cjs");

async function loadEsm(name) {
  return import(pathToFileURL(path.join(__dirname, name)).href);
}

test("review-pull-request.yml and _commit-investigation.yml wire required payload env vars for overlap, verdict, and event summary steps", async (t) => {
  const reviewWf = parseWorkflow(
    fs.readFileSync(
      path.join(__dirname, "../workflows/review-pull-request.yml"),
      "utf8",
    ),
  );
  const overlapStep = reviewWf.jobs["resolve-pr-context"].steps.find(
    (s) => s.name === "Stage open PR overlap payload",
  );
  assert.ok(overlapStep?.env, "expected overlap staging step env");
  assert.equal(overlapStep.env.META_FILE, `\${{ runner.temp }}/pr-meta.json`);
  assert.equal(overlapStep.env.RAW_FILE, `\${{ runner.temp }}/pr-raw.tsv`);
  assert.equal(
    overlapStep.env.OVERLAP_OPEN_PRS_FILE,
    `\${{ runner.temp }}/pr-open-files.json`,
  );
  assert.equal(
    overlapStep.env.OVERLAP_PAYLOAD,
    `\${{ runner.temp }}/pr-overlap-payload.json`,
  );

  const publishStep = reviewWf.jobs["publish-pipeline-verdict"].steps.find(
    (s) => s.id === "publish",
  );
  assert.ok(publishStep?.env, "expected publish step env");
  assert.equal(
    publishStep.env.CTX_RESULT,
    `\${{ needs.resolve-pr-context.result }}`,
  );
  assert.equal(
    publishStep.env.HEAD_SHA,
    `\${{ needs.resolve-pr-context.outputs.head-sha }}`,
  );
  assert.equal(
    publishStep.env.INVARIANT_COUNT,
    `\${{ needs.resolve-pr-context.outputs.triage-invariant-protected-count }}`,
  );
  assert.equal(
    publishStep.env.SUMMARY_PAYLOAD,
    `\${{ runner.temp }}/pr-review-summary-payload.json`,
  );

  const invWf = parseWorkflow(
    fs.readFileSync(
      path.join(__dirname, "../workflows/_commit-investigation.yml"),
      "utf8",
    ),
  );
  const emitStep = Object.values(invWf.jobs)
    .flatMap((j) => j.steps || [])
    .find((s) => s.id === "emit");
  assert.ok(emitStep?.env, "expected investigation emit step env");
  assert.equal(
    emitStep.env.SUMMARY_PAYLOAD,
    `\${{ runner.temp }}/investigation-summary-payload.json`,
  );

  const prOps = await loadEsm("automation-pr-review-ops.mjs");
  const outputs = {};
  const tmpDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "publish-verdict-summary-"),
  );
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const summaryFile = path.join(tmpDir, "summary.json");
  await prOps.publishPrVerdict({
    github: {},
    context: { repo: { owner: "acme", repo: "demo" } },
    core: {
      setOutput: (k, v) => {
        outputs[k] = v;
      },
      setFailed: () => {},
    },
    env: {
      PR_NUMBER: "42",
      HEAD_SHA: "a".repeat(40),
      CTX_RESULT: "success",
      REDUCED_JSON: JSON.stringify({
        pipelineOutcome: "pass",
        codeVerdict: "pass",
        securityVerdict: "pass",
        specStatus: "skip",
        verifyHold: false,
      }),
      INVARIANT_COUNT: "2",
      SUMMARY_PAYLOAD: summaryFile,
    },
  });
  assert.equal(outputs["pipeline-outcome"], "pass");
  const written = JSON.parse(fs.readFileSync(summaryFile, "utf8"));
  assert.equal(written.status, "pass");
  assert.match(written.metrics.botThreadsResolved, /invariant-protected: 2/u);
});

test("review-pull-request.yml always blocks reads outside the checkout on the code, security and spec legs", () => {
  const reviewWf = parseWorkflow(
    fs.readFileSync(
      path.join(__dirname, "../workflows/review-pull-request.yml"),
      "utf8",
    ),
  );
  for (const jobId of ["review-code", "review-security", "verify-spec"]) {
    assert.equal(
      reviewWf.jobs[jobId]?.with?.["block-outside-reads"],
      true,
      jobId,
    );
  }
});

test("publishPrVerdict fails the step on hold and fail, and not on pass", async () => {
  const prOps = await loadEsm("automation-pr-review-ops.mjs");
  const cases = [
    ["pass", { holdReasons: [] }, []],
    ["hold", { verifyHold: true, holdReasons: ["spec held"] }, ["spec held"]],
    ["fail", { failureReasons: ["code failed"] }, ["code failed"]],
    ["", {}, ["fail-closed policy gate"]],
  ];
  for (const [outcome, extra, expectedReasons] of cases) {
    const failed = [];
    await prOps.publishPrVerdict({
      github: {},
      context: { repo: { owner: "acme", repo: "demo" } },
      core: { setOutput: () => {}, setFailed: (msg) => failed.push(msg) },
      env: {
        PR_NUMBER: "42",
        HEAD_SHA: "a".repeat(40),
        CTX_RESULT: "success",
        REDUCED_JSON:
          outcome === ""
            ? ""
            : JSON.stringify({ pipelineOutcome: outcome, ...extra }),
      },
    });
    assert.equal(failed.length, outcome === "pass" ? 0 : 1, outcome);
    for (const reason of expectedReasons) {
      assert.match(failed[0], new RegExp(reason, "u"), outcome);
    }
  }
});
