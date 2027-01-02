import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { BUNDLED_ROOT } from "#actions/run-automation-core/commands/shared.ts";
import { compileSchemaFromFile } from "#automation-core/runtime";

import { laneSettings, SPEC_LANE } from "./lanes.mjs";
import { runEval } from "./run.mjs";
import "#scripts/use-text-rules-fixture.cjs";

const HEAD = "a".repeat(40);
const PLANTED_HEAD = "b".repeat(40);
const CRITERION = "The limit is 80 characters.";
const OTHER = "The help names each option.";
const ISSUE = `## Acceptance criteria\n\n- [ ] ${CRITERION} Proof: a test.\n- [ ] ${OTHER} Proof: a test.\n`;
const isValidSummary = compileSchemaFromFile(
  path.join(BUNDLED_ROOT, "schemas/v1/live-review-eval.schema.json"),
);

const fault = { criterion: `${CRITERION} Proof: a test.` };
const caseOf = (id, label) => ({
  id,
  label,
  repo: "demo",
  headSha: HEAD,
  split: "held-out",
  ...(label === "positive" && { fault }),
});
const CASES = {
  found: caseOf("found", "positive"),
  missed: caseOf("missed", "positive"),
  "other-criterion": caseOf("other-criterion", "positive"),
  stopped: caseOf("stopped", "negative"),
  passed: caseOf("passed", "negative"),
  open: caseOf("open", "negative"),
};

const reply = (verdict, criterion, status = verdict) => ({
  outcome: "success",
  failureClass: "",
  modelsUsed: ["model-a"],
  usage: {},
  turnsUsed: 1,
  transcriptPath: "",
  durationMs: 1,
  structuredOutput: {
    verdict,
    summary: "s",
    criteria_checked: [
      { criterion, status, proof_command: "npm test", exit_code: 0, evidence: "e" },
    ],
  },
});
const REPLIES = {
  found: reply("fail", CRITERION),
  missed: reply("pass", CRITERION),
  "other-criterion": reply("fail", OTHER),
  stopped: reply("fail", OTHER),
  passed: reply("pass", CRITERION),
  open: reply("skip", CRITERION, "unverifiable"),
};
const USAGE_LIMIT = { ...reply("pass", CRITERION), failureClass: "rate-limit" };

function setUp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "live-spec-run-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, SPEC_LANE));
  for (const label of ["positive", "negative"]) {
    const cases = Object.values(CASES).filter((item) => item.label === label);
    fs.writeFileSync(path.join(dir, SPEC_LANE, `${label}s.json`), JSON.stringify({ cases }));
  }
  const requests = [];
  const stagings = [];
  const printed = [];
  async function stageCase(item, { workRoot }) {
    stagings.push(item.id);
    const workingDir = path.join(workRoot, String(stagings.length), item.id);
    const context = path.join(workingDir, ".automation-context");
    fs.mkdirSync(context, { recursive: true });
    const prContext = { linked_issues: [{ number: 7, body: ISSUE }] };
    fs.writeFileSync(path.join(context, "pr-context.json"), JSON.stringify(prContext));
    return {
      headSha: item.fault ? PLANTED_HEAD : HEAD,
      partitions: [{ partitionId: "01", workingDir, manifest: null, env: { PATH: "/prepared" } }],
      settings: laneSettings(SPEC_LANE, item.repo),
    };
  }
  const run = async (replies, options = {}) => {
    const summary = await runEval(
      {
        lane: SPEC_LANE,
        reps: 1,
        concurrency: 1,
        outDir: path.join(dir, "out"),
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
        env: { PATH: "/usr/bin" },
        cliVersion: () => "1.0.0",
        print: (text) => printed.push(text),
        invoke: async (request) => {
          requests.push(request);
          const id = path.basename(request.partition.workingDir);
          const { structuredOutput, ...rest } = replies[id];
          const head_sha = CASES[id].fault ? PLANTED_HEAD : HEAD;
          return { ...rest, structuredOutput: { ...structuredOutput, head_sha } };
        },
      },
    );
    assert.ok(isValidSummary(summary), JSON.stringify(isValidSummary.errors));
    return summary;
  };
  const markdown = () => fs.readFileSync(path.join(dir, "out/summary.md"), "utf8");
  return { run, requests, stagings, printed, markdown };
}

test("the summary counts each result of the verification apart", async (t) => {
  const { run, markdown } = setUp(t);
  const { spec } = await run(REPLIES);
  assert.deepEqual(spec, {
    faultsFound: 1,
    faultsMissed: 2,
    correctStopped: 1,
    correctPassed: 1,
    notDecided: 1,
    notCounted: [],
    faults: 3,
    correct: 3,
    decision: "limits-missed",
  });
  for (const row of [
    "| Fault found at the right criterion | 1 of 3 |",
    "| Fault missed | 2 of 3 |",
    "| Correct change stopped | 1 of 3 |",
    "| Not decided | 1 of 6 |",
  ]) {
    assert.ok(markdown().includes(row), row);
  }
});

test("a case that a usage limit stops is not counted and runs again", async (t) => {
  const { run } = setUp(t);
  const stopped = await run({ ...REPLIES, passed: USAGE_LIMIT });
  assert.equal(stopped.spec.decision, "incomplete");
  assert.ok(stopped.spec.notCounted.includes("passed"));
  assert.equal(stopped.spec.correctPassed, 0);
  const { spec } = await run(REPLIES);
  assert.deepEqual([spec.notCounted, spec.correctPassed], [[], 1]);
});

test("the verification gets its own prompt and the prepared environment, and no case name or answer", async (t) => {
  const { run, requests } = setUp(t);
  await run(REPLIES, { cases: ["found"] });
  const [{ settings, env, partition }] = requests;
  assert.equal(settings.promptPath, laneSettings(SPEC_LANE, "demo").promptPath);
  assert.equal(env.PATH, "/prepared");
  assert.deepEqual(Object.keys(partition), ["workingDir", "env"]);
  assert.doesNotMatch(JSON.stringify(settings), /fault|planted|limit is 80/iu);
});

test("a perfect verifier meets the limits and one that always passes does not", async (t) => {
  const { run } = setUp(t);
  assert.equal((await run({}, { mode: "oracle" })).spec.decision, "limits-met");
  const { spec } = await run({}, { mode: "null" });
  assert.deepEqual([spec.faultsMissed, spec.decision], [3, "limits-missed"]);
});

test("each repeat gets its own checkout, because the verification can change files", async (t) => {
  const { run, requests, stagings } = setUp(t);
  const { spec } = await run(REPLIES, { cases: ["found"], reps: 2 });
  assert.deepEqual(stagings, ["found", "found"]);
  assert.equal(new Set(requests.map(({ partition }) => partition.workingDir)).size, 2);
  assert.equal(spec.decision, "partial");
});

test("a run that broke off after the agent had worked is not repeated in the same checkout", async (t) => {
  const { run, requests } = setUp(t);
  const broken = { ...reply("fail", CRITERION), failureClass: "overloaded", turnsUsed: 4 };
  const { spec } = await run({ ...REPLIES, found: broken }, { cases: ["found"] });
  assert.equal(requests.length, 1);
  assert.deepEqual(spec.notCounted, ["found"]);
});

test("a line in the log tells for each case how long it took", async (t) => {
  const { run, printed } = setUp(t);
  const slow = { ...reply("pass", CRITERION), turnsUsed: 13, durationMs: 1_811_000 };
  await run({ ...REPLIES, passed: slow }, { cases: ["passed"] });
  assert.deepEqual(printed, ["passed, run 1: scored, 1811 s, 13 turns"]);
});
