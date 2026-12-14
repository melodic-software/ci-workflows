"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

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

test("factory-work.yml guards push-work when no patch exists while always running publish-work on selected issue failures", () => {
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
  assert.equal(evaluate(publishJob.if, bothQuotaFailed), true);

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
  assert.equal(evaluate(publishJob.if, pushFailed), true);
});

test("factory-pr-pipeline.yml skips all Claude legs when Factory is off while keeping publish-pipeline-verdict active", () => {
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
      `${jobId} must stay skipped when stage is disabled`,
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

test("autonomous write workflows halt fail-closed when Factory is OFF and honor per-provider circuit breakers", () => {
  const writeWorkflows = [
    {
      file: "factory-work.yml",
      entryJob: "select-wip-slot",
      aiJob: "resolve-issue",
      ctxJob: "select-wip-slot",
      aiCtxOutputs: { "selected-issue": "42", adapter: "claude" },
    },
    {
      file: "factory-intake.yml",
      entryJob: "resolve-config",
      aiJob: "triage-issue",
      tailJob: "apply-triage",
      ctxJob: "resolve-config",
      aiCtxOutputs: {
        enabled: "true",
        "already-triaged": "false",
        "deterministic-feature": "false",
        adapter: "claude",
      },
    },
    {
      file: "factory-dossier.yml",
      entryJob: "resolve-config",
      aiJob: "collect-exploration",
      ctxJob: "resolve-config",
      aiCtxOutputs: {
        "run-explore": "true",
        "existing-fix-pivot": "false",
        adapter: "claude",
      },
    },
    {
      file: "factory-sweep.yml",
      entryJob: "select-sweep-window",
      aiJob: "simplify-batch",
      tailJob: "report-sweep",
      ctxJob: "select-sweep-window",
      aiCtxOutputs: { "run-simplify": "true", adapter: "claude" },
    },
    {
      file: "factory-pr-pipeline-unblock.yml",
      entryJob: "resolve-unblock",
      aiJob: "unblock-pr",
      tailJob: "publish-unblock",
      ctxJob: "resolve-unblock",
      aiCtxOutputs: { eligible: "true", adapter: "claude" },
    },
  ];

  const offCases = [
    {},
    { FACTORY_LANES_ENABLED: "" },
    { FACTORY_LANES_ENABLED: "false" },
    { FACTORY_LANES_ENABLED: "off" },
    { FACTORY_LANES_ENABLED: "TRUE" },
    { FACTORY_LANES_ENABLED: "true", FACTORY_LANES_REPO_ENABLED: "false" },
    { FACTORY_LANES_ENABLED: "true", FACTORY_LANES_REPO_ENABLED: "off" },
  ];

  for (const wf of writeWorkflows) {
    const { doc } = readWorkflow(wf.file);
    const entryIf = doc.jobs[wf.entryJob].if;
    assert.ok(entryIf, `${wf.file}:${wf.entryJob} must guard Factory ON`);
    assert.equal(
      evaluate(entryIf, {
        vars: {
          FACTORY_LANES_ENABLED: "true",
        },
      }),
      true,
      `${wf.file} ON when org enabled and repo switch unset`,
    );
    assert.equal(
      evaluate(entryIf, {
        vars: {
          FACTORY_LANES_ENABLED: "true",
          FACTORY_LANES_REPO_ENABLED: "",
        },
      }),
      true,
      `${wf.file} ON when org enabled and repo switch empty`,
    );
    assert.equal(
      evaluate(entryIf, {
        vars: {
          FACTORY_LANES_ENABLED: "true",
          FACTORY_LANES_REPO_ENABLED: "true",
        },
      }),
      true,
      `${wf.file} explicit ON`,
    );
    for (const vars of offCases) {
      assert.equal(
        evaluate(entryIf, { vars }),
        false,
        `${wf.file}:${wf.entryJob} must halt fail-closed for ${JSON.stringify(vars)}`,
      );
    }

    if (wf.tailJob) {
      assert.equal(
        evaluate(doc.jobs[wf.tailJob].if, {
          needs: { [wf.entryJob]: { result: "skipped", outputs: {} } },
        }),
        false,
        `${wf.file}:${wf.tailJob} must not run when entry job is skipped`,
      );
    }

    const aiIf = doc.jobs[wf.aiJob].if;
    const claudeCtx = {
      needs: { [wf.ctxJob]: { result: "success", outputs: wf.aiCtxOutputs } },
    };
    assert.equal(
      evaluate(aiIf, {
        ...claudeCtx,
        vars: { CLAUDE_PROVIDER_DISABLED: "true" },
      }),
      false,
      `${wf.file}:${wf.aiJob} must skip when CLAUDE_PROVIDER_DISABLED=true`,
    );
    assert.equal(
      evaluate(aiIf, {
        ...claudeCtx,
        vars: { CODEX_PROVIDER_DISABLED: "true" },
      }),
      true,
      `${wf.file}:${wf.aiJob} must not skip claude adapter when CODEX_PROVIDER_DISABLED=true`,
    );
    const codexCtx = {
      needs: {
        [wf.ctxJob]: {
          result: "success",
          outputs: { ...wf.aiCtxOutputs, adapter: "codex" },
        },
      },
    };
    assert.equal(
      evaluate(aiIf, {
        ...codexCtx,
        vars: { CLAUDE_PROVIDER_DISABLED: "true" },
      }),
      true,
      `${wf.file}:${wf.aiJob} must keep codex adapter active when CLAUDE_PROVIDER_DISABLED=true`,
    );
    assert.equal(
      evaluate(aiIf, {
        ...codexCtx,
        vars: { CODEX_PROVIDER_DISABLED: "true" },
      }),
      false,
      `${wf.file}:${wf.aiJob} must skip codex adapter when CODEX_PROVIDER_DISABLED=true`,
    );
  }
});

test("factory-pr-pipeline.yml wires vendor-decoupled switches, stale verifier promotion, and verified isSameRepo", () => {
  const { text, doc } = readWorkflow("factory-pr-pipeline.yml");
  for (const token of [
    "FACTORY_LANES_ENABLED",
    "FACTORY_LANES_REPO_ENABLED",
    "CLAUDE_PROVIDER_DISABLED",
    "CODEX_PROVIDER_DISABLED",
    "GEMINI_PROVIDER_DISABLED",
    "FACTORY_REVIEW_DISABLED",
    "FACTORY_SECURITY_REVIEW_DISABLED",
    "promote-stale-verifiers: 'true'",
    "is-same-repo",
    "high-risk-files",
    "pr-verdict-comment-payload",
  ]) {
    assert.ok(
      text.includes(token),
      `factory-pr-pipeline.yml must include ${token}`,
    );
  }
  const prPayloadsText = fs.readFileSync(
    path.join(REPO_ROOT, ".github", "scripts", "stage-pr-payloads.mjs"),
    "utf8",
  );
  assert.ok(
    prPayloadsText.includes("degradedReasons"),
    "stage-pr-payloads.mjs must forward degradedReasons",
  );

  const credStep = doc.jobs["resolve-pr-context"].steps.find(
    (s) => s.id === "cred",
  );
  assert.ok(credStep?.env?.FACTORY_OFF, "cred step must compute FACTORY_OFF");
  assert.equal(
    evaluate(credStep.env.FACTORY_OFF, {
      vars: {
        FACTORY_LANES_ENABLED: "",
        FACTORY_LANES_REPO_ENABLED: "",
      },
    }),
    true,
  );
  assert.equal(
    evaluate(credStep.env.FACTORY_OFF, {
      vars: {
        FACTORY_LANES_ENABLED: "true",
        FACTORY_LANES_REPO_ENABLED: "",
      },
    }),
    false,
  );
  assert.equal(
    evaluate(credStep.env.FACTORY_OFF, {
      vars: {
        FACTORY_LANES_ENABLED: "true",
        FACTORY_LANES_REPO_ENABLED: "true",
      },
    }),
    false,
  );
  assert.equal(
    evaluate(credStep.env.FACTORY_OFF, {
      vars: {
        FACTORY_LANES_ENABLED: "false",
        FACTORY_LANES_REPO_ENABLED: "true",
      },
    }),
    true,
  );
  assert.equal(
    evaluate(credStep.env.FACTORY_OFF, {
      vars: {
        FACTORY_LANES_ENABLED: "true",
        FACTORY_LANES_REPO_ENABLED: "false",
      },
    }),
    true,
  );
  assert.equal(
    evaluate(credStep.env.FACTORY_OFF, {
      vars: {
        FACTORY_LANES_ENABLED: "true",
        FACTORY_LANES_REPO_ENABLED: "off",
      },
    }),
    true,
  );
});

test("factory-pr-pipeline.yml passes the partition shard count to the verdict comment payload", () => {
  const { doc } = readWorkflow("factory-pr-pipeline.yml");
  const stageSteps = Object.values(doc.jobs).flatMap((job) =>
    (job.steps ?? []).filter(
      (s) => s.name === "Stage PR verdict comment payload",
    ),
  );
  assert.equal(
    stageSteps.length,
    1,
    "expected one Stage PR verdict comment payload step",
  );
  assert.equal(
    evaluate(String(stageSteps[0].env?.SHARD_COUNT), {
      needs: { "resolve-pr-context": { outputs: { "shard-count": "3" } } },
    }),
    "3",
  );

  const context = doc.jobs["resolve-pr-context"];
  assert.equal(
    evaluate(String(context.outputs?.["shard-count"]), {
      steps: { partition: { outputs: { "shard-count": "3" } } },
    }),
    "3",
  );
  assert.ok(
    context.steps.some((s) => s.id === "partition"),
    "expected a partition step in resolve-pr-context",
  );
});

test("factory verdict comment shows the staged shard count", async () => {
  const { runPrPayloadAction } = await import(
    pathToFileURL(path.join(__dirname, "stage-pr-payloads.mjs")).href
  );
  const { renderPrVerdictComment } = await import(
    pathToFileURL(
      path.join(
        REPO_ROOT,
        "packages",
        "factory-core",
        "src",
        "slices",
        "observability",
        "index.mjs",
      ),
    ).href
  );
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "factory-shard-cell-"));
  try {
    const payloadFile = path.join(tmpDir, "payload.json");
    runPrPayloadAction("pr-verdict-comment-payload", {
      REDUCED_JSON: JSON.stringify({ pipelineOutcome: "pass" }),
      HEAD_SHA: "abcdef123456",
      SHARD_COUNT: "3",
      COVERAGE_MODE: "sharded",
      COMMENT_PAYLOAD: payloadFile,
    });
    const body = renderPrVerdictComment(
      JSON.parse(fs.readFileSync(payloadFile, "utf8")),
    );
    assert.match(body, /`sharded` \(3 shard\(s\)\)/u);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
