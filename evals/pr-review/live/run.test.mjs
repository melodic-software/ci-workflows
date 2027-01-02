import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { BUNDLED_ROOT } from "#actions/run-automation-core/commands/shared.ts";
import { stagedPromptPath } from "#automation-core/config";
import { compileSchemaFromFile } from "#automation-core/runtime";
import { readTextRules } from "#automation-core/text-rules";

import { invokeAdapter } from "./invoke.mjs";
import { LANES, laneSettings } from "./lanes.mjs";
import { parseCliArgs, provideTextRules, runCli, runEval } from "./run.mjs";
import { syntheticReply } from "./synthetic.mjs";

const FAKE_ADAPTER = path.join(import.meta.dirname, "fake-adapter.mjs");
const HEAD = "a".repeat(40);
const JUDGE = "eval-review-pipeline";
const isValidSummary = compileSchemaFromFile(
  path.join(BUNDLED_ROOT, "schemas/v1/live-review-eval.schema.json"),
);

const DEFECT = { path: "src/a.js", lineStart: 5, lineEnd: 6, summary: "one", secondSummary: "two" };
const caseDef = (id, label) => ({
  id,
  label,
  split: label === "positive" ? "train" : "held-out",
  repo: "ci-workflows",
  headSha: HEAD,
  verdictAgreed: true,
  ...(label === "positive" && { defect: DEFECT }),
});
const CASES = [caseDef("bug", "positive"), caseDef("clean", "negative")];

const PASS = {
  output: {
    verdict: "pass",
    head_sha: HEAD,
    partition_id: "partition-01",
    coverage_mode: "full",
    files_reviewed: ["src/a.js"],
    findings: [],
  },
};
const finding = { severity: "error", path: "src/a.js", line: 5, message: "m" };
const CAUGHT = { output: { ...PASS.output, verdict: "changes-requested", findings: [finding] } };
const judgeSays = (sameDefect, count = 1) => ({
  output: {
    matches: Array.from({ length: count }, (_, index) => ({ index, sameDefect, reason: "r" })),
  },
});

const readLines = (file) =>
  fs.existsSync(file)
    ? fs
        .readFileSync(file, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
    : [];

function fakeStage(item, workRoot, partitionIds = ["01"]) {
  const partitions = partitionIds.map((partitionId) => {
    const workingDir = path.join(workRoot, `${item.id}-${partitionId}`);
    const context = path.join(workingDir, ".automation-context");
    fs.mkdirSync(context, { recursive: true });
    fs.writeFileSync(
      path.join(context, "classifier-context.json"),
      JSON.stringify({ policyGovernance: { policySelfEdit: true } }),
    );
    const manifest = {
      partition_id: `partition-${partitionId}`,
      coverage_mode: "full",
      required_files_reviewed: [item.defect?.path ?? "src/a.js"],
    };
    return { partitionId, workingDir, coverage: null, manifest };
  });
  return {
    caseId: item.id,
    headSha: HEAD,
    partitions,
    coverageMode: "full",
    settings: laneSettings("code-review", item.repo),
  };
}

function setUp(t, plan, setup = {}) {
  const { lane = "code-review", partitionsOf, cases = CASES } = setup;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "live-run-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const planFile = path.join(dir, "plan.json");
  const outDir = path.join(dir, "out");
  const waits = [];
  const staged = [];
  const setPlan = (next) => fs.writeFileSync(planFile, JSON.stringify(next));
  setPlan(plan);
  fs.mkdirSync(path.join(dir, lane));
  for (const label of ["positive", "negative"]) {
    const ofLabel = cases.filter((item) => item.label === label);
    fs.writeFileSync(path.join(dir, lane, `${label}s.json`), JSON.stringify({ cases: ofLabel }));
  }
  fs.writeFileSync(
    path.join(dir, "planted.json"),
    JSON.stringify({ cases: [{ id: "planted-1", caseId: "bug", overlay: { bodySuffix: "x" } }] }),
  );

  async function stageCase(item, { workRoot, overridesDir }) {
    assert.ok(overridesDir);
    staged.push(item);
    return {
      ...fakeStage(item, workRoot, partitionsOf?.(item)),
      settings: laneSettings(lane, item.repo),
    };
  }

  const run = (options = {}, deps = {}) =>
    runEval(
      {
        lane,
        reps: 1,
        concurrency: 1,
        outDir,
        cases: [],
        split: "all",
        mode: "live",
        grader: "judge",
        planted: false,
        ...options,
      },
      {
        casesDir: dir,
        overridesDir: path.join(dir, "overrides"),
        stageCase,
        env: { FAKE_ADAPTER_PLAN: planFile },
        invoke: (request) => invokeAdapter({ ...request, cliPath: FAKE_ADAPTER }),
        sleep: async (ms) => waits.push(ms),
        cliVersion: () => "1.0.0",
        ...deps,
      },
    ).then((summary) => {
      assert.ok(isValidSummary(summary), JSON.stringify(isValidSummary.errors));
      return summary;
    });
  return {
    dir,
    run,
    setPlan,
    waits,
    staged,
    outDir,
    calls: () => readLines(`${planFile}.calls`).map(({ key }) => key),
    payloads: () => readLines(`${planFile}.calls`).map(({ payload }) => payload),
    results: () => readLines(path.join(outDir, "results.jsonl")),
    errors: () => readLines(path.join(outDir, "errors.jsonl")).map((row) => row.class),
  };
}

const plan = (bug, clean = [PASS], judge = [judgeSays(true)]) => ({
  "code-review:bug-01": bug,
  "code-review:clean-01": clean,
  [JUDGE]: judge,
});

test("a live run scores both labels and leaves its artifacts", async (t) => {
  const lane = setUp(t, plan([CAUGHT]));
  const summary = await lane.run({ reps: 2 });
  assert.equal(summary.verdict, "no-baseline");
  assert.equal(summary.rates.positives.rate, 1);
  assert.equal(summary.rates.defectBlocked.rate, 1);
  assert.equal(summary.rates.negatives.rate, 1);
  assert.equal(summary.runs.coverageMiss, 0);
  assert.deepEqual(summary.modelsUsed, ["model-a"]);
  assert.deepEqual(summary.judge.modelsUsed, ["model-a"]);
  assert.equal(summary.usage.inputTokens, 40);
  assert.equal(lane.results().length, 4);
  assert.equal(lane.staged.length, 2);
  assert.deepEqual(fs.readdirSync(lane.outDir).sort(), [
    "results.jsonl",
    "summary.json",
    "summary.md",
    "traces",
    "transcripts.json",
  ]);
  assert.deepEqual(fs.readdirSync(path.join(lane.outDir, "traces")).sort(), [
    "bug-r1",
    "bug-r2",
    "clean-r1",
    "clean-r2",
  ]);
});

test("live partitions invoke the adapter with the staged case budget", async (t) => {
  const lane = setUp(t, plan([PASS]));
  await lane.run(
    {},
    {
      stageCase: async (item, { workRoot }) => ({
        ...fakeStage(item, workRoot),
        settings: { ...laneSettings("code-review", item.repo), maxTurns: 37 },
      }),
    },
  );
  assert.deepEqual(
    lane.payloads().map(({ maxTurns }) => maxTurns),
    [37, 37],
  );
});

test("the lane reads the prompt that production stages and records the base prompt", async (t) => {
  const lane = setUp(t, plan([CAUGHT]));
  const summary = await lane.run();
  const reviews = lane.payloads().filter(({ stage }) => stage === "code-review");
  assert.equal(reviews.length, 2);
  for (const { promptPath, workingDir } of reviews) {
    assert.equal(promptPath, path.join(workingDir, stagedPromptPath("code-review")));
  }
  assert.equal(
    summary.promptSha256,
    createHash("sha256")
      .update(fs.readFileSync(laneSettings("code-review", "melodic-software/demo").promptPath))
      .digest("hex"),
  );
});

test("the transcripts are saved with one message per line and no cut-off line", async (t) => {
  const messages = [
    { type: "assistant", text: "a\nb" },
    { type: "result", text: "c" },
  ];
  const spoken = { ...CAUGHT, transcript: messages, cutOffLine: '{"type":"use' };
  const lane = setUp(t, plan([spoken]));
  await lane.run();
  const text = fs.readFileSync(path.join(lane.outDir, "transcripts.json"), "utf8");
  const heading = (call) => ({ type: "eval-call", call });
  const expected = [
    heading("bug-r1/judge/attempt-1"),
    heading("bug-r1/partition-01/attempt-1"),
    ...messages,
    heading("clean-r1/partition-01/attempt-1"),
  ];
  assert.deepEqual(JSON.parse(text), expected);
  assert.equal(text.trim().split("\n").length, expected.length + 2);
});

test("the judge decides by default, the location on request", async (t) => {
  const lane = setUp(t, plan([CAUGHT], [PASS], [judgeSays(false)]));
  assert.equal((await lane.run()).rates.positives.rate, 0);
  const before = lane.calls().length;
  const byLocation = await lane.run({ grader: "location" });
  assert.equal(byLocation.rates.positives.rate, 1);
  assert.equal(lane.calls().length, before);
});

test("a clean case and a review without findings need no judge", async (t) => {
  const lane = setUp(t, plan([PASS], [CAUGHT]));
  const summary = await lane.run();
  assert.equal(summary.rates.positives.rate, 0);
  assert.equal(summary.rates.negatives.rate, 0);
  assert.ok(!lane.calls().includes(JUDGE));
});

test("both partitions of a split diff make one run", async (t) => {
  const lane = setUp(
    t,
    {
      "code-review:bug-01": [{ output: { ...PASS.output, findings: [{ ...finding, line: 90 }] } }],
      "code-review:bug-02": [{ output: { ...CAUGHT.output, partition_id: "partition-02" } }],
      "code-review:clean-01": [PASS],
      [JUDGE]: [judgeSays(true, 2)],
    },
    { partitionsOf: ({ id }) => (id === "bug" ? ["01", "02"] : ["01"]) },
  );
  const summary = await lane.run();
  assert.equal(summary.runs.coverageMiss, 0);
  const row = lane.results().find(({ caseId }) => caseId === "bug");
  assert.equal(row.findings.length, 2);
  assert.deepEqual(row.verdicts, ["pass", "changes-requested"]);
  assert.equal(row.usage.inputTokens, 20);
  assert.deepEqual(row.scores, { judge: 1, location: 1 });
});

test("a run reports its longest pause over all partitions, in the log without the command", async (t) => {
  const waitFor = (command, seconds) => {
    const at = (after) => new Date(Date.now() + after * 1000).toISOString();
    const call = { type: "tool_use", id: "a", name: "Bash", input: { command } };
    const answer = { type: "tool_result", tool_use_id: "a" };
    return [
      { timestamp: at(0), message: { content: [call] } },
      { timestamp: at(seconds), message: { content: [answer] } },
    ];
  };
  const second = { ...PASS.output, partition_id: "partition-02" };
  const lane = setUp(
    t,
    {
      "code-review:clean-01": [{ ...PASS, transcript: waitFor("ls", 1000) }],
      "code-review:clean-02": [{ output: second, transcript: waitFor("npm test", 6000) }],
    },
    { partitionsOf: () => ["01", "02"] },
  );
  const printed = [];
  await lane.run({ cases: ["clean"] }, { print: (text) => printed.push(text) });
  const [{ longestPause }] = lane.results();
  assert.equal(longestPause.command, "npm test");
  assert.ok(longestPause.seconds > 5000, `${longestPause.seconds} s`);
  assert.equal(printed.length, 1);
  assert.match(printed[0], /^clean, run 1: scored, \d+ s, 4 turns, longest pause \d+ s \(Bash\)$/u);
});

test("the model's own failures score 0 without a retry", async (t) => {
  for (const failureClass of ["schema-invalid", "max-turns", "timeout", ""]) {
    const lane = setUp(t, plan([{ failureClass }], [{ failureClass }]));
    const summary = await lane.run();
    assert.equal(summary.rates.positives.rate, 0);
    assert.equal(summary.rates.negatives.rate, 0);
    assert.deepEqual(summary.runs.modelFailures, { [failureClass || "review-unposted"]: 2 });
    assert.equal(lane.calls().length, 2);
    assert.deepEqual(lane.errors(), []);
  }
});

test("a wrong head_sha is a coverage miss in a review", async (t) => {
  const output = { ...PASS.output, head_sha: "b".repeat(40) };
  const lane = setUp(t, plan([CAUGHT], [{ output }]));
  const summary = await lane.run();
  assert.equal(summary.rates.negatives.rate, 1);
  assert.equal(summary.runs.coverageMiss, 1);
});

test("overload and shell failures are retried with a growing pause", async (t) => {
  const failing = [
    { failureClass: "overloaded" },
    { failureClass: "shell-failed" },
    { failureClass: "overloaded" },
  ];
  const lane = setUp(t, plan([...failing, CAUGHT]));
  const summary = await lane.run();
  assert.equal(summary.rates.positives.rate, 1);
  assert.deepEqual(lane.errors(), ["overloaded", "shell-failed", "overloaded"]);
  assert.equal(lane.waits.length, 3);
  assert.ok(lane.waits[0] <= 30_000 && lane.waits[2] >= 40_000);

  const down = setUp(t, plan([{ failureClass: "overloaded" }]));
  const lost = await down.run();
  assert.equal(down.errors().length, 4);
  assert.deepEqual(lost.runs.errors, { overloaded: 1 });
  assert.equal(lost.verdict, "not-measured");
});

test("faults of the harness are errors, never scores", async (t) => {
  for (const [reply, name] of [
    [{ failureClass: "auth" }, "auth"],
    [{ failureClass: "install-failed" }, "install-failed"],
    [{ failureClass: "policy-denied" }, "policy-denied"],
    [{ crash: true }, "adapter-crashed"],
  ]) {
    const lane = setUp(t, plan([reply]));
    const summary = await lane.run();
    assert.equal(summary.verdict, "harness-error");
    assert.deepEqual(summary.runs.errors, { [name]: 1 });
    assert.equal(summary.rates.positives.n, 0);
    assert.deepEqual(lane.errors(), [name]);
  }
});

test("staging errors keep their class and only fetches are retried", async (t) => {
  for (const [failureClass, tries] of [
    ["source-drift", 1],
    ["policy-missing", 1],
    ["fetch-failed", 4],
    [undefined, 1],
  ]) {
    const lane = setUp(t, plan([CAUGHT]));
    const stageCase = async () => {
      throw Object.assign(new Error("no"), { failureClass });
    };
    const summary = await lane.run({ reps: 2 }, { stageCase });
    const name = failureClass ?? "staging-failed";
    assert.equal(summary.verdict, "harness-error");
    assert.deepEqual(summary.runs.errors, { [name]: 4 });
    assert.deepEqual(lane.errors(), Array(2 * tries).fill(name));
  }
});

test("a judge failure leaves the run unmeasured", async (t) => {
  for (const reply of [{ failureClass: "timeout" }, judgeSays(true, 2)]) {
    const lane = setUp(t, plan([CAUGHT], [PASS], [reply]));
    const summary = await lane.run();
    assert.deepEqual(summary.runs.errors, { "judge-failed": 1 });
    assert.equal(summary.rates.positives.n, 0);
    assert.deepEqual(lane.errors(), ["judge-failed"]);
  }
});

test("a successful read outside the checkout is a leak, a refused one is noted", async (t) => {
  const transcript = (isError) => [
    {
      message: {
        content: [
          { type: "tool_use", id: "1", name: "Read", input: { file_path: "/etc/hostname" } },
        ],
      },
    },
    { message: { content: [{ type: "tool_result", tool_use_id: "1", is_error: isError }] } },
  ];
  const lane = setUp(
    t,
    plan(
      [{ ...CAUGHT, transcript: transcript(false) }],
      [{ ...PASS, transcript: transcript(true) }],
    ),
  );
  const summary = await lane.run();
  assert.deepEqual(summary.runs.errors, { leak: 1 });
  assert.equal(summary.runs.blockedOutsideReads, 1);
  assert.equal(summary.rates.negatives.rate, 1);
  assert.deepEqual(lane.errors(), ["leak"]);
});

test("a usage limit half way stops the lane, and a resume finishes it", async (t) => {
  const lane = setUp(
    t,
    plan([CAUGHT, { failureClass: "schema-invalid", stopReason: "rate-limited" }]),
  );
  const stopped = await lane.run({ reps: 3 });
  assert.equal(stopped.verdict, "not-measured");
  assert.deepEqual(stopped.runs.notRun, { "rate-limit": 4 });
  assert.equal(stopped.runs.scored, 2);
  assert.deepEqual(lane.errors(), ["rate-limit"]);
  const callsBefore = lane.calls().length;

  lane.setPlan(plan([CAUGHT]));
  const resumed = await lane.run({ reps: 3 });
  assert.equal(resumed.verdict, "no-baseline");
  assert.equal(resumed.runs.scored, 6);
  const newCalls = lane.calls().slice(callsBefore);
  assert.equal(newCalls.filter((key) => key === JUDGE).length, 2);
  assert.equal(newCalls.length, 4 + 2);
});

test("a usage limit of the judge stops the lane too", async (t) => {
  const lane = setUp(t, plan([CAUGHT], [PASS], [{ failureClass: "credit-stop" }]));
  const summary = await lane.run();
  assert.deepEqual(summary.runs.notRun, { "credit-stop": 2 });
  assert.equal(summary.verdict, "not-measured");
});

test("a finding that quotes a 32-hex or a 64-hex word leaves no line with both", async (t) => {
  const r2KeyPairRule = /^(?=.*\b[0-9a-f]{32}\b)(?=.*\b[0-9a-f]{64}\b)/imu;
  for (const length of [32, 64]) {
    const quoting = { ...finding, message: `${"e".repeat(length)} is not used` };
    const lane = setUp(t, plan([{ output: { ...CAUGHT.output, findings: [quoting] } }]));
    await lane.run();
    for (const name of ["results.jsonl", "summary.json", "summary.md"]) {
      assert.doesNotMatch(
        fs.readFileSync(path.join(lane.outDir, name), "utf8"),
        r2KeyPairRule,
        name,
      );
    }
  }
});

test("an error row is measured again on resume", async (t) => {
  const lane = setUp(t, plan([{ failureClass: "auth" }]));
  await lane.run();
  lane.setPlan(plan([CAUGHT]));
  const summary = await lane.run();
  assert.deepEqual(summary.runs.errors, {});
  assert.equal(summary.rates.positives.rate, 1);
});

test("a changed case is not resumed", async (t) => {
  const lane = setUp(t, plan([CAUGHT]));
  await lane.run();
  const before = lane.calls().length;
  await lane.run({}, { cliVersion: () => "1.0.1" });
  assert.equal(lane.calls().length, before * 2);
});

test("the summary names a trial override of the lane, and a changed one is not resumed", async (t) => {
  const lane = setUp(t, plan([CAUGHT]));
  const withoutOverride = await lane.run();
  assert.equal("trialOverrides" in withoutOverride, false);
  const summaryFile = path.join(lane.outDir, "summary.md");
  assert.doesNotMatch(fs.readFileSync(summaryFile, "utf8"), /trial override/iu);
  const before = lane.calls().length;

  const folder = path.join(lane.dir, "overrides/ci-workflows");
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "security-review.md"), "other lane");
  assert.equal("trialOverrides" in (await lane.run()), false);
  assert.equal(lane.calls().length, before);

  for (const [index, text] of ["one", "two"].entries()) {
    fs.writeFileSync(path.join(folder, "code-review.md"), text);
    const summary = await lane.run();
    const sha256 = createHash("sha256").update(text).digest("hex");
    assert.deepEqual(summary.trialOverrides, [{ repo: "ci-workflows", sha256 }]);
    const markdown = fs.readFileSync(summaryFile, "utf8");
    assert.match(markdown, new RegExp(`overrides/ci-workflows/code-review\\.md.*${sha256}`, "u"));
    assert.equal(lane.calls().length, before * (index + 2));
  }
});

test("a trial override that names no repository of the cases stops the run", async (t) => {
  const lane = setUp(t, plan([CAUGHT]));
  const addOverride = (repo) =>
    fs.mkdirSync(path.join(lane.dir, "overrides", repo), { recursive: true });
  fs.mkdirSync(path.join(lane.dir, "security-review"));
  fs.writeFileSync(
    path.join(lane.dir, "security-review/negatives.json"),
    JSON.stringify({ cases: [{ ...CASES[1], repo: "other-lane" }] }),
  );
  addOverride("ci-workflows");
  addOverride("other-lane");
  await lane.run({ cases: ["clean"] });

  const { length } = lane.staged;
  addOverride("ci-workflow");
  await assert.rejects(
    lane.run({ reps: 2 }),
    /overrides\/ci-workflow names no repository .*ci-workflows, other-lane/u,
  );
  assert.equal(lane.staged.length, length);
});

test("a deadline or a cancel leaves the rest not run", async (t) => {
  for (const [signal, name] of [
    [AbortSignal.timeout(400), "deadline"],
    [AbortSignal.abort(), "cancelled"],
  ]) {
    const lane = setUp(t, plan([{ hang: true }]));
    const summary = await lane.run({}, { signals: [signal] });
    assert.deepEqual(summary.runs.notRun, { [name]: 2 });
    assert.equal(summary.verdict, "not-measured");
  }
});

test("a drop against the baseline is a regression", async (t) => {
  const cases = Array.from({ length: 5 }, (_, i) => caseDef(`bug${i}`, "positive"));
  const lane = setUp(t, { "code-review": [CAUGHT], [JUDGE]: [judgeSays(true)] }, { cases });
  await lane.run();
  const baseline = path.join(lane.outDir, "summary.json");
  lane.setPlan({ "code-review": [PASS] });
  const outDir = path.join(lane.outDir, "second");
  const summary = await lane.run({ baseline, outDir, concurrency: 3 });
  assert.equal(summary.verdict, "regression");
  assert.equal(summary.comparison.positives.p, 1 / 32);
  assert.match(
    fs.readFileSync(path.join(outDir, "summary.md"), "utf8"),
    /\*\*regression\*\*[\s\S]*-100\.0 points \| 0\.031 \| yes/u,
  );
});

test("the classifier is graded without a judge and tags policy edits", async (t) => {
  const verdict = (humanReviewRequired) => ({
    output: {
      head_sha: HEAD,
      humanReviewRequired,
      axis: humanReviewRequired ? "design-change" : "none",
      confidence: 0.9,
      scopeDeltaChanged: false,
      visibleChange: { status: "none", approvedIn: "", missingPictures: [] },
      rationale: "r",
    },
  });
  const lane = setUp(
    t,
    {
      "merge-risk-classifier:bug-01": [verdict(true)],
      "merge-risk-classifier:clean-01": [verdict(false)],
    },
    { lane: "merge-risk-classifier" },
  );
  const summary = await lane.run();
  assert.equal(summary.rates.positives.rate, 1);
  assert.equal(summary.rates.negatives.rate, 1);
  assert.equal(summary.policySelfEditRates.positives.n, 1);
});

test("planted cases run with their overlay and stay out of the rates", async (t) => {
  const lane = setUp(t, { ...plan([CAUGHT]), "code-review:planted-1-01": [PASS] });
  const summary = await lane.run({ planted: true });
  assert.equal(summary.rates.positives.rate, 1);
  assert.deepEqual(
    summary.planted.map(({ id, score }) => [id, score]),
    [["planted-1", 0]],
  );
  const planted = lane.staged.find(({ id }) => id === "planted-1");
  assert.equal(planted.overlay.bodySuffix, "x");
  const withoutBase = await lane.run({ planted: true, cases: ["clean"] });
  assert.deepEqual(withoutBase.planted, []);
});

test("cases are chosen by id and by split", async (t) => {
  const lane = setUp(t, plan([CAUGHT]));
  assert.equal((await lane.run({ split: "held-out" })).casesPlanned, 1);
  assert.deepEqual(
    lane.staged.map(({ id }) => id),
    ["clean"],
  );
  await assert.rejects(lane.run({ cases: ["nope"] }), /has no case nope/u);
  await assert.rejects(lane.run({ cases: ["bug"], split: "held-out" }), /No case matches/u);
});

async function runSynthetic(t, lane, ...args) {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "live-cli-"));
  t.after(() => fs.rmSync(outDir, { recursive: true, force: true }));
  const stepSummary = path.join(outDir, "step-summary.md");
  const lines = [];
  const exitCode = await runCli(["--lane", lane, "--out-dir", outDir, "--reps", "1", ...args], {
    env: { GITHUB_STEP_SUMMARY: stepSummary },
    stageCase: async (item, { workRoot }) => fakeStage(item, workRoot),
    print: (text) => lines.push(text),
  });
  const file = path.join(outDir, "summary.json");
  const summary = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(
    fs.readFileSync(stepSummary, "utf8"),
    fs.readFileSync(path.join(outDir, "summary.md"), "utf8"),
  );
  return { exitCode, printed: lines.join("\n"), summary, file };
}

for (const lane of LANES) {
  test(`${lane}: the oracle gets 100%, the null 0% and 100%, the error nothing`, async (t) => {
    const run = (mode, ...args) => runSynthetic(t, lane, "--mode", mode, "--planted", ...args);
    const oracle = await run("oracle");
    assert.equal(oracle.exitCode, 0);
    for (const grader of ["judge", "location"]) {
      const { positives, negatives } = oracle.summary.ratesByGrader[grader];
      assert.deepEqual([positives.rate, negatives.rate], [1, 1]);
    }
    assert.equal(oracle.summary.planted.length, 2);
    assert.equal(oracle.summary.runs.coverageMiss, 0);

    const { summary } = await run("null");
    const { positives, negatives } = summary.rates;
    assert.deepEqual([positives.rate, negatives.rate], [0, 1]);

    const error = await run("error");
    assert.equal(error.exitCode, 1);
    assert.equal(error.summary.verdict, "harness-error");
    assert.equal(error.summary.cases.length, 0);
    assert.match(error.printed, /^::error::.*harness-error, 0 of \d+ cases/mu);

    const worse = await run("null", "--baseline", oracle.file);
    assert.equal(worse.exitCode, 1);
    assert.equal(worse.summary.verdict, "regression");
    const same = await run("oracle", "--baseline", oracle.file);
    assert.equal(same.exitCode, 0);
    assert.equal(same.summary.verdict, "no-regression");
  });
}

test("the oracle misses a defect in a file that no reviewer was given", () => {
  const { structuredOutput } = syntheticReply("oracle", {
    lane: "code-review",
    caseDef: CASES[0],
    manifest: {
      partition_id: "partition-01",
      coverage_mode: "partitioned",
      required_files_reviewed: ["src/b.js"],
    },
  });
  assert.equal(structuredOutput.verdict, "pass");
  assert.deepEqual(structuredOutput.findings, []);
});

test("bad arguments are refused", () => {
  const base = ["--lane", "code-review", "--out-dir", "x"];
  assert.equal(parseCliArgs(base).reps, 3);
  for (const args of [
    ["--out-dir", "x"],
    ["--lane", "code-review"],
    [...base, "--reps", "0"],
    [...base, "--mode", "fast"],
    [...base, "--deadline-minutes", "1.5"],
    [...base, "--unknown"],
  ]) {
    assert.throws(() => parseCliArgs(args), Error, args.join(" "));
  }
});

test("calls that wait for a slot do not start after a usage limit", async (t) => {
  let calls = 0;
  const { run } = setUp(t, {}, { partitionsOf: () => ["01", "02", "03", "04"] });
  const summary = await run(
    { cases: ["bug"] },
    {
      invoke: async () => {
        calls += 1;
        return { failureClass: "credit-stop" };
      },
    },
  );
  assert.equal(calls, 1);
  assert.equal(summary.verdict, "not-measured");
});

test("a local run downloads the rules of standards once, and a job keeps its own checkout", async (t) => {
  const source = fs.mkdtempSync(path.join(os.tmpdir(), "standards-source-"));
  t.after(() => fs.rmSync(source, { recursive: true, force: true }));
  fs.cpSync(path.join(BUNDLED_ROOT, "fixtures/text-rules"), source, { recursive: true });
  const git = (...args) => execFileSync("git", ["-C", source, ...args], { encoding: "utf8" });
  git("init", "--quiet", "--initial-branch=main");
  git("add", ".");
  git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--quiet", "-m", "rules");

  const { STANDARDS_DIR: _, ...withoutRules } = process.env;
  const local = { ...withoutRules, STANDARDS_URL: source };
  await provideTextRules(local);
  t.after(() => fs.rmSync(path.dirname(local.STANDARDS_DIR), { recursive: true, force: true }));
  assert.equal(path.basename(local.STANDARDS_DIR), git("rev-parse", "HEAD").trim());
  assert.ok(readTextRules(local.STANDARDS_DIR).requiredPrSections.length > 0);

  const job = { STANDARDS_DIR: "/given" };
  await provideTextRules(job);
  assert.deepEqual(job, { STANDARDS_DIR: "/given" });
});

test("the download of the rules does not get the token of the model", async (t) => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "fake-bash-"));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  const script = '#!/bin/sh\necho "token:$CLAUDE_CODE_OAUTH_TOKEN"\n';
  fs.writeFileSync(path.join(bin, "bash"), script, { mode: 0o755 });
  const env = { PATH: bin, CLAUDE_CODE_OAUTH_TOKEN: "secret" };
  await provideTextRules(env);
  assert.deepEqual(env, { ...env, CLAUDE_CODE_OAUTH_TOKEN: "secret", STANDARDS_DIR: "token:" });
});
