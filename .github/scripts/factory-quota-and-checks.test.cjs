"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const { evaluate } = require("./actions-expression.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");

function readWorkflow(name) {
  const text = fs.readFileSync(
    path.join(REPO_ROOT, ".github", "workflows", name),
    "utf8",
  );
  return { text, doc: parseWorkflow(text) };
}

test("_agent-leg.yml Write leg step summary emits explicit ::error:: on non-handoff failure and exits 0 on handoff/success", () => {
  const { doc } = readWorkflow("_agent-leg.yml");
  const steps = doc.jobs["run-agent-leg"].steps;
  const summaryStep = steps.find((s) => s.name === "Write leg step summary");
  assert.ok(summaryStep?.run, "expected Write leg step summary step");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agent-leg-summary-"));
  try {
    const runSummary = (envOverrides) => {
      const summaryFile = path.join(tmp, "summary.md");
      fs.writeFileSync(summaryFile, "");
      return spawnSync("bash", ["-c", summaryStep.run], {
        encoding: "utf8",
        env: {
          ...process.env,
          GITHUB_STEP_SUMMARY: summaryFile,
          LANE: "work-resolve",
          LEG_ID: "fallback",
          ADAPTER: "claude",
          OUTCOME: "failure",
          LANE_CLASS: "rate-limit",
          REVIEW_RAN: "false",
          HANDOFF: "false",
          HANDOFF_REASON: "",
          TURNS: "0",
          MODELS: "",
          ...envOverrides,
        },
      });
    };

    const quotaFail = runSummary({});
    assert.equal(quotaFail.status, 1);
    assert.match(
      quotaFail.stdout,
      /^::error::lane=work-resolve class=rate-limit /mu,
    );

    const unknownFail = runSummary({ LANE_CLASS: "" });
    assert.equal(unknownFail.status, 1);
    assert.match(
      unknownFail.stdout,
      /^::error::lane=work-resolve class=unknown /mu,
    );

    const handoff = runSummary({
      HANDOFF: "true",
      HANDOFF_REASON: "limit-stop",
    });
    assert.equal(handoff.status, 0);
    assert.doesNotMatch(handoff.stdout, /::error::/u);

    const ok = runSummary({ OUTCOME: "success", LANE_CLASS: "" });
    assert.equal(ok.status, 0);
    assert.doesNotMatch(ok.stdout, /::error::/u);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("factory-work.yml guards push-work and publish-work when agent legs fail on quota or emit no artifacts", () => {
  const { doc } = readWorkflow("factory-work.yml");
  const pushJob = doc.jobs["push-work"];
  const publishJob = doc.jobs["publish-work"];

  const makeCtx = ({
    selectedIssue = "20309",
    apiArt = "",
    apiPatch = "",
    subArt = "",
    subPatch = "",
    fbArt = "",
    fbPatch = "",
    pushResult = "skipped",
    pushed = "false",
  } = {}) => ({
    needs: {
      "select-wip-slot": {
        result: "success",
        outputs: { "selected-issue": selectedIssue },
      },
      "resolve-issue": {
        result: apiArt || subArt || fbArt ? "success" : "failure",
        outputs: {
          "structured-output-artifact": fbArt || subArt || apiArt,
          "patch-artifact": fbPatch || subPatch || apiPatch,
        },
      },
      "push-work": {
        result: pushResult,
        outputs: { pushed },
      },
    },
  });

  const bothQuotaFailed = makeCtx();
  assert.equal(evaluate(pushJob.if, bothQuotaFailed), false);
  assert.equal(evaluate(publishJob.if, bothQuotaFailed), false);

  const idle = makeCtx({ selectedIssue: "" });
  assert.equal(evaluate(pushJob.if, idle), false);
  assert.equal(evaluate(publishJob.if, idle), false);

  const readyWithPatch = makeCtx({
    subArt: "factory-structured-output-work-resolve-subscription-1.json",
    subPatch: "factory-patch-work-resolve-subscription-1.patch",
    pushResult: "success",
    pushed: "true",
  });
  assert.equal(evaluate(pushJob.if, readyWithPatch), true);
  assert.equal(evaluate(publishJob.if, readyWithPatch), true);

  const structuredOnly = makeCtx({
    subArt: "factory-structured-output-work-resolve-subscription-1.json",
    pushResult: "skipped",
    pushed: "false",
  });
  assert.equal(evaluate(pushJob.if, structuredOnly), false);
  assert.equal(evaluate(publishJob.if, structuredOnly), true);

  const pushFailed = makeCtx({
    fbArt: "factory-structured-output-work-resolve-fallback-1.json",
    fbPatch: "factory-patch-work-resolve-fallback-1.patch",
    pushResult: "failure",
    pushed: "false",
  });
  assert.equal(evaluate(pushJob.if, pushFailed), true);
  assert.equal(evaluate(publishJob.if, pushFailed), false);
});

test("factory-pr-pipeline.yml skips all Claude legs when CLAUDE_LANES_DISABLED=true while keeping publish-pipeline-verdict active", () => {
  const { doc } = readWorkflow("factory-pr-pipeline.yml");
  const ctx = {
    needs: {
      "resolve-pr-context": {
        result: "success",
        outputs: {
          "execution-mode": "parallel",
          "run-code-review": "true",
          "run-security-review": "true",
          "run-spec-verify": "true",
          "code-claude-disabled": "true",
          "sec-claude-disabled": "true",
          "spec-claude-disabled": "true",
          "code-has-primary-key": "true",
          "sec-has-primary-key": "true",
          "spec-has-primary-key": "true",
          "code-adapter": "claude",
          "sec-adapter": "claude",
          "spec-adapter": "claude",
          "use-api-key": "false",
          "shard-count": "1",
        },
      },
      "review-code": { result: "skipped", outputs: { handoff: "" } },
      "review-security": { result: "skipped", outputs: { handoff: "" } },
      "verify-spec": { result: "skipped", outputs: { handoff: "" } },
    },
  };

  for (const jobId of ["review-code", "review-security", "verify-spec"]) {
    assert.equal(
      evaluate(doc.jobs[jobId].if, ctx),
      false,
      `${jobId} must stay skipped when CLAUDE_LANES_DISABLED=true`,
    );
  }

  const syncCtx = {
    ...ctx,
    needs: {
      ...ctx.needs,
      "resolve-pr-context": {
        ...ctx.needs["resolve-pr-context"],
        outputs: {
          ...ctx.needs["resolve-pr-context"].outputs,
          "execution-mode": "sync",
        },
      },
    },
  };
  assert.equal(evaluate(doc.jobs["review-security-sync"].if, syncCtx), false);
  assert.equal(evaluate(doc.jobs["verify-spec-sync"].if, syncCtx), false);
  assert.equal(evaluate(doc.jobs["publish-pipeline-verdict"].if, ctx), true);

  const publishSteps = doc.jobs["publish-pipeline-verdict"].steps;
  const setupIdx = publishSteps.findIndex(
    (s) => s.uses === "$/.github/actions/setup-pinned-node",
  );
  const waitIdx = publishSteps.findIndex(
    (s) =>
      s.uses === "$/.github/actions/run-factory-core" &&
      s.with?.command === "await-codex-fallback",
  );
  const reduceIdx = publishSteps.findIndex(
    (s) =>
      s.uses === "$/.github/actions/run-factory-core" &&
      s.with?.command === "reduce-pr-verdicts",
  );
  assert.ok(setupIdx >= 0 && setupIdx < waitIdx && waitIdx < reduceIdx);
  assert.equal(publishSteps[waitIdx].env?.GH_TOKEN, `\${{ github.token }}`);
});
