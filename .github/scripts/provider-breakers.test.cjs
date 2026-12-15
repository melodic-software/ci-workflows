"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const CORE_CLI = path.join(__dirname, "../actions/run-automation-core/cli.ts");
const WORKFLOWS = path.join(__dirname, "../workflows");
const jobsOf = (file) =>
  parseWorkflow(fs.readFileSync(path.join(WORKFLOWS, file), "utf8")).jobs;

const BREAKERS = ["ANTHROPIC", "OPENAI", "GOOGLE"].map(
  (name) => `${name}_PROVIDER_DISABLED`,
);
const RUNS_AN_AGENT = /_(?:partitioned-agent-stage|execute-agent)\.yml$/u;
const HAS_ITS_OWN_SWITCH_STEP = "review-pull-request.yml";
const LANES = fs
  .readdirSync(WORKFLOWS)
  .filter((file) => file.endsWith(".yml") && !file.startsWith("_"))
  .filter((file) =>
    Object.values(jobsOf(file) ?? {}).some(({ uses }) =>
      RUNS_AN_AGENT.test(uses ?? ""),
    ),
  )
  .filter((file) => file !== HAS_ITS_OWN_SWITCH_STEP);

const configStepOf = (file) =>
  Object.values(jobsOf(file))
    .flatMap(({ steps }) => steps ?? [])
    .find((step) => step.with?.command === "resolve-config");

/** Runs a command of the core action; returns its outputs and its step summary. */
function runCore(command, env, stage = "") {
  const dir = makeTemporaryDirectory("provider-breakers-");
  const files = {
    GITHUB_OUTPUT: path.join(dir, "output"),
    GITHUB_STEP_SUMMARY: path.join(dir, "summary"),
  };
  for (const file of Object.values(files)) fs.writeFileSync(file, "");
  execFileSync(process.execPath, [CORE_CLI], {
    env: {
      PATH: process.env.PATH,
      GITHUB_WORKSPACE: dir,
      AUTOMATION_COMMAND: command,
      AUTOMATION_STAGE: stage,
      ...files,
      ...env,
    },
  });
  const output = fs.readFileSync(files.GITHUB_OUTPUT, "utf8");
  return {
    output: (name) =>
      new RegExp(`^${name}(?:=|<<(\\S+)\\n)(.*)$`, "mu").exec(output)?.[2] ??
      "",
    raw: output,
    summary: fs.readFileSync(files.GITHUB_STEP_SUMMARY, "utf8"),
  };
}

test("every lane that runs an agent passes the three breakers to its configuration", () => {
  assert.equal(LANES.length, 10);
  for (const file of LANES) {
    const { env } = configStepOf(file);
    for (const name of BREAKERS) {
      assert.equal(env?.[name], `\${{ vars.${name} == 'true' }}`, file);
    }
  }
});

for (const file of LANES) {
  const { stage } = configStepOf(file).with;
  const name = stage.startsWith("$") ? "code-review" : stage;
  const resolve = (env) => runCore("resolve-config", env, name);

  test(`${file} starts as before while its provider is on`, () => {
    const unset = resolve({});
    for (const value of ["", "false"]) {
      const env = Object.fromEntries(BREAKERS.map((b) => [b, value]));
      assert.equal(
        resolve(env).raw.replaceAll(/ghadelimiter_\S+/gu, ""),
        unset.raw.replaceAll(/ghadelimiter_\S+/gu, ""),
      );
      assert.equal(resolve(env).summary, unset.summary);
    }
    const others = resolve({
      OPENAI_PROVIDER_DISABLED: "true",
      GOOGLE_PROVIDER_DISABLED: "true",
    });
    assert.equal(others.output("stage-enabled"), unset.output("stage-enabled"));
  });

  test(`${file} does not start while its provider is off, and says why`, () => {
    for (const env of [{}, { AUTOMATION_WRITE_SUMMARY: "false" }]) {
      const { output, summary } = resolve({
        ANTHROPIC_PROVIDER_DISABLED: "true",
        ...env,
      });
      assert.equal(output("stage-enabled"), "false");
      assert.equal(output("investigation-enabled"), "false");
      assert.match(summary, /ANTHROPIC_PROVIDER_DISABLED/u);
    }
  });
}

test("the breaker follows the provider that the stage would use", () => {
  for (const [provider, breaker] of [
    ["claude", "ANTHROPIC_PROVIDER_DISABLED"],
    ["codex", "OPENAI_PROVIDER_DISABLED"],
    ["openai-compatible", "OPENAI_PROVIDER_DISABLED"],
    ["gemini", "GOOGLE_PROVIDER_DISABLED"],
    ["ollama", ""],
  ]) {
    for (const name of BREAKERS) {
      const { output } = runCore(
        "resolve-config",
        { AUTOMATION_PROVIDER: provider, [name]: "true" },
        "code-review",
      );
      assert.equal(
        output("stage-enabled"),
        String(name !== breaker),
        `${provider} with ${name}`,
      );
    }
  }
});

/** Every step of a lane's jobs that needs the stage to be enabled, and every later job. */
test("a lane that does not start claims nothing and posts nothing", () => {
  for (const file of LANES) {
    const jobs = jobsOf(file);
    const [first] = Object.values(jobs);
    const ids = first.steps.map(({ id }) => id);
    const after = first.steps.slice(ids.indexOf("config") + 1);
    for (const step of after) {
      const changesState =
        /request-lane-token|run-automation-script/u.test(step.uses ?? "") &&
        !/investigation-plan/u.test(step.with?.script ?? "");
      if (changesState) {
        assert.match(
          step.if ?? "",
          /stage-enabled == 'true'|steps\.(?:plan|allocate|evaluate|precheck)\.outputs/u,
          `${file}: ${step.name}`,
        );
      }
    }
  }
});

/** The switch step's outputs for a review whose three stages use Claude. */
function reviewSwitches(env) {
  const file = path.join(makeTemporaryDirectory("review-switches-"), "output");
  execFileSync(
    "bash",
    [path.join(__dirname, "automation-pr-switch-matrix.sh")],
    {
      env: {
        PATH: process.env.PATH,
        GITHUB_OUTPUT: file,
        ORG_ON: "true",
        REPO_ON: "true",
        CODE_PROV: "claude",
        SEC_PROV: "claude",
        SPEC_PROV: "claude",
        ...env,
      },
    },
  );
  return Object.fromEntries(
    fs
      .readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .map((line) => line.split(/=(.*)/su).slice(0, 2)),
  );
}

test("each review stage is switched off by its own provider and by the automation switch", () => {
  const stages = ["code", "sec", "spec"];
  const off = (env) => {
    const outputs = reviewSwitches(env);
    return stages.filter(
      (stage) => outputs[`${stage}-claude-disabled`] === "true",
    );
  };
  for (const value of [undefined, "", "false"]) {
    assert.deepEqual(
      off(value === undefined ? {} : { ANTHROPIC_OFF: value }),
      [],
    );
  }
  assert.deepEqual(off({ ANTHROPIC_OFF: "true" }), stages);
  assert.deepEqual(off({ ORG_ON: "false" }), stages);
  assert.deepEqual(off({ REPO_ON: "false" }), stages);
  assert.deepEqual(off({ SPEC_PROV: "codex", OPENAI_OFF: "true" }), ["spec"]);
  assert.deepEqual(off({ SPEC_PROV: "codex", ANTHROPIC_OFF: "true" }), [
    "code",
    "sec",
  ]);
});

test("each review job needs its stage to be planned and switched on", () => {
  const jobs = jobsOf("review-pull-request.yml");
  const planned = "needs.resolve-pr-context.outputs";
  for (const [job, plan, stage] of [
    ["review-code", "run-code-review", "code"],
    ["review-security", "run-security-review", "sec"],
    ["verify-spec", "run-spec-verify", "spec"],
  ]) {
    const flag = `${stage}-claude-disabled`;
    assert.equal(
      jobs[job].if,
      `\${{ ${planned}.${plan} == 'true' && ${planned}.${flag} != 'true' }}`,
    );
    assert.equal(
      jobs["resolve-pr-context"].outputs[flag],
      `\${{ steps.cred.outputs.${flag} || 'false' }}`,
    );
  }
  const action = parseWorkflow(
    fs.readFileSync(
      path.join(__dirname, "../actions/run-automation-script/action.yml"),
      "utf8",
    ),
  );
  assert.equal(
    action.outputs["spec-claude-disabled"].value,
    `\${{ steps.bash.outputs.spec-claude-disabled }}`,
  );
});

test("a spec review that did not run counts as skipped only while it is switched off", async () => {
  const { reduceSpecVerifyStage } = await import(
    "../../packages/automation-core/src/capabilities/pull-request-review/spec-verify-degradation.ts"
  );
  const statusOf = (env, result, isSameRepo = true) => {
    const flags = JSON.parse(reviewSwitches(env)["switch-flags"]);
    return reduceSpecVerifyStage({
      headSha: "a".repeat(40),
      specSkip: false,
      runSpecVerify: true,
      specResult: result,
      specArtifactData: null,
      isSameRepo,
      degradation: {
        automationDisabled: flags.automationOff,
        specProviderDisabled: flags.specProviderDisabled,
        specLegOutcomes: [{ legId: "spec-verify", result }],
      },
      failureReasons: [],
      degradedReasons: [],
    }).specStatus;
  };
  for (const env of [{ ANTHROPIC_OFF: "true" }, { ORG_ON: "false" }]) {
    assert.equal(statusOf(env, "skipped"), "skip");
    assert.equal(statusOf(env, "failure"), "hold");
    assert.equal(statusOf(env, "skipped", false), "hold");
  }
  for (const result of ["skipped", "failure", "cancelled", "success"]) {
    assert.equal(statusOf({}, result), "hold", result);
  }
});

test("a disabled unblock stage is skipped: no round, no write token, no comment, no label", async () => {
  const payload = path.join(makeTemporaryDirectory("breaker-"), "payload.json");
  fs.writeFileSync(
    payload,
    JSON.stringify({
      unblockEnabled: false,
      prNumber: 7,
      headSha: "a".repeat(40),
      maxRounds: 3,
      labels: [],
    }),
  );
  const { output } = runCore("evaluate-unblock", {
    AUTOMATION_PAYLOAD_FILE: payload,
  });
  assert.equal(output("unblock-eligible"), "false");
  assert.equal(output("unblock-should-escalate"), "false");
  assert.equal(output("unblock-round"), "0");
  assert.equal(output("unblock-status"), "skipped");

  const { stageUnblockPublish } = await import("./automation-unblock-ops.mjs");
  const outputs = {};
  await stageUnblockPublish({
    github: {},
    context: { repo: { owner: "o", repo: "r" } },
    core: {
      info() {},
      setOutput: (name, value) => {
        outputs[name] = value;
      },
    },
    env: {
      PR_NUMBER: "7",
      ELIGIBLE: output("unblock-eligible"),
      SHOULD_ESCALATE: output("unblock-should-escalate"),
      EVAL_STATUS: output("unblock-status"),
      COMMENT_PAYLOAD: path.join(path.dirname(payload), "comment.json"),
      SUMMARY_PAYLOAD: path.join(path.dirname(payload), "summary.json"),
    },
  });
  assert.equal(outputs["should-post"], "false");
  assert.equal(outputs["needs-human-label"], "false");
  assert.equal(outputs["round-marker"], "");
});
