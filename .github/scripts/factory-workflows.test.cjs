"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const { flattenSteps } = require("./verify-actions-lock.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");
const CANONICAL_AGENT_SECRETS = [
  "CLAUDE_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CUSTOM_AGENT_TOKEN",
  "FALLBACK_CLAUDE_CODE_OAUTH_TOKEN",
  "GEMINI_API_KEY",
  "OPENAI_API_KEY",
];

function readWorkflow(name) {
  const file = path.join(REPO_ROOT, ".github", "workflows", name);
  const text = fs.readFileSync(file, "utf8");
  return { text, doc: parseWorkflow(text) };
}

test("_agent-leg.yml enforces workflow_call-only, isolation ordering, cache-mode: none, and step-summary output", () => {
  const { text, doc } = readWorkflow("_agent-leg.yml");
  assert.deepEqual(Object.keys(doc.on), ["workflow_call"]);
  assert.doesNotMatch(text, /\bsecrets:\s*inherit\b/u);
  assert.doesNotMatch(
    text,
    /\bsecrets\.(?:API_KEY|SUBSCRIPTION_TOKEN|FALLBACK_TOKEN)\b/u,
  );
  assert.doesNotMatch(text, /::(?:warning|notice)::/u);
  assert.deepEqual(
    Object.keys(doc.on.workflow_call.secrets ?? {}).sort(),
    CANONICAL_AGENT_SECRETS,
  );
  for (const secretName of CANONICAL_AGENT_SECRETS) {
    assert.equal(doc.on.workflow_call.secrets[secretName]?.required, false);
  }

  const job = doc.jobs["run-agent-leg"];
  assert.ok(job !== undefined, "_agent-leg.yml must define run-agent-leg job");
  assert.equal(job["cache-mode"], "none");
  assert.deepEqual(job.permissions, { contents: "read" });

  const usesOrder = job.steps
    .map((step) => step.uses)
    .filter((uses) => typeof uses === "string");
  const idxSettings = usesOrder.indexOf(
    "$/.github/actions/apply-claude-managed-settings",
  );
  const idxIso = usesOrder.indexOf(
    "$/.github/actions/install-subprocess-isolation",
  );
  const idxCheckout = usesOrder.findIndex((u) =>
    u.startsWith("actions/checkout@"),
  );
  const idxCli = usesOrder.indexOf("$/.github/actions/run-claude-cli");
  const idxTranscript = usesOrder.indexOf(
    "$/.github/actions/upload-lane-transcript",
  );

  assert.ok(idxSettings >= 0 && idxSettings < idxIso);
  assert.ok(idxIso < idxCheckout);
  assert.ok(idxCheckout < idxCli);
  assert.ok(idxCli < idxTranscript);

  const cliStep = job.steps.find(
    (step) => step.uses === "$/.github/actions/run-claude-cli",
  );
  assert.match(String(cliStep.with["api-key"]), /\bsecrets\.CLAUDE_API_KEY\b/u);
  assert.match(
    String(cliStep.with["subscription-token"]),
    /\bsecrets\.CLAUDE_CODE_OAUTH_TOKEN\b/u,
  );
  assert.match(
    String(cliStep.with["fallback-token"]),
    /\bsecrets\.FALLBACK_CLAUDE_CODE_OAUTH_TOKEN\b/u,
  );

  const summaryStep = job.steps[job.steps.length - 1];
  assert.match(summaryStep.run, /\$GITHUB_STEP_SUMMARY/u);
  assert.match(summaryStep.run, /::error::lane=\$LANE class=/u);
});

test("factory-checks.yml runs composite checks sequentially after comment_lint and writes $GITHUB_STEP_SUMMARY", () => {
  const { text, doc } = readWorkflow("factory-checks.yml");
  assert.deepEqual(Object.keys(doc.on), ["workflow_call"]);
  assert.equal(doc.on.workflow_call.inputs.runner.required, true);
  assert.doesNotMatch(text, /::(?:error|warning|notice)::/u);

  const steps = doc.jobs["run-checks"].steps;
  const commentIndex = steps.findIndex((step) => step.id === "comment_lint");
  const parallelIndex = steps.findIndex((step) => Array.isArray(step.parallel));
  assert.ok(commentIndex >= 0, "factory-checks.yml must run comment_lint");
  assert.equal(parallelIndex, -1, "factory-checks.yml must not use parallel:");

  const stageIndex = steps.findIndex((step) => step.id === "stage-outcome");
  const checkSteps = steps
    .slice(commentIndex + 1, stageIndex)
    .filter((s) => s.id);
  assert.equal(checkSteps.length, 15);
  const checkIds = checkSteps.map((step) => step.id);
  for (const id of ["max_file_lines", "factory_ratchets", "static_analysis"]) {
    assert.equal(checkIds.includes(id), true, `missing check step ${id}`);
  }
  const staticAnalysisStep = checkSteps.find(
    (step) => step.id === "static_analysis",
  );
  assert.equal(
    staticAnalysisStep?.with?.tools,
    "osv-scanner,biome,ruff,knip,vulture",
  );
  for (const step of checkSteps) {
    assert.equal(String(step["continue-on-error"]), "true");
    assert.ok(
      typeof step.uses === "string" &&
        step.uses.startsWith("$/.github/actions/"),
      `check step ${step.id} must call a self-repo composite`,
    );
  }

  const allFlat = flattenSteps(steps);
  const stageStep = allFlat.find((step) => step.id === "stage-outcome");
  const joinStep = allFlat.find((step) => step.id === "outcome");
  assert.ok(
    stageStep !== undefined,
    "factory-checks.yml must stage check outcomes payload",
  );
  assert.ok(
    joinStep !== undefined,
    "factory-checks.yml must have outcome step",
  );
  assert.equal(joinStep.uses, "$/.github/actions/run-factory-core");
  assert.equal(joinStep.with?.command, "evaluate-checks");

  const nodeCacheStep = allFlat.find(
    (step) =>
      String(step.uses ?? "").startsWith("actions/cache/") &&
      String(step.with?.path ?? "").includes("runner.tool_cache"),
  );
  assert.equal(
    nodeCacheStep,
    undefined,
    "factory-checks.yml must not restore or save unverified executables in runner.tool_cache",
  );

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "factory-checks-join-"));
  try {
    const outFile = path.join(tmp, "out");
    const summaryFile = path.join(tmp, "summary");
    const payloadFile = path.join(tmp, "outcome-payload.json");
    fs.writeFileSync(outFile, "");
    fs.writeFileSync(summaryFile, "");

    const cliPath = path.join(
      REPO_ROOT,
      ".github",
      "actions",
      "run-factory-core",
      "cli.mjs",
    );
    const baseEnv = {
      ...process.env,
      CONFIG_PATH: ".factory.json",
      OUTCOME_PAYLOAD: payloadFile,
      ...Object.fromEntries(
        Object.keys(stageStep.env)
          .filter((k) => k !== "CONFIG_PATH" && k !== "OUTCOME_PAYLOAD")
          .map((k) => [k, "success"]),
      ),
    };
    const stagePass = spawnSync("bash", ["-c", stageStep.run], {
      encoding: "utf8",
      env: baseEnv,
    });
    assert.equal(stagePass.status, 0, stagePass.stderr);
    const evalPass = spawnSync(process.execPath, [cliPath], {
      encoding: "utf8",
      env: {
        ...process.env,
        FACTORY_COMMAND: "evaluate-checks",
        FACTORY_PAYLOAD_FILE: payloadFile,
        GITHUB_OUTPUT: outFile,
        GITHUB_STEP_SUMMARY: summaryFile,
      },
    });
    assert.equal(evalPass.status, 0, evalPass.stderr);
    assert.match(fs.readFileSync(outFile, "utf8"), /^outcome=success$/mu);
    assert.match(
      fs.readFileSync(summaryFile, "utf8"),
      /### Factory Stage: `factory-checks \(\.factory\.json\)`/u,
    );

    fs.writeFileSync(outFile, "");
    const stageFail = spawnSync("bash", ["-c", stageStep.run], {
      encoding: "utf8",
      env: { ...baseEnv, MARKDOWN: "failure" },
    });
    assert.equal(stageFail.status, 0, stageFail.stderr);
    const evalFail = spawnSync(process.execPath, [cliPath], {
      encoding: "utf8",
      env: {
        ...process.env,
        FACTORY_COMMAND: "evaluate-checks",
        FACTORY_PAYLOAD_FILE: payloadFile,
        GITHUB_OUTPUT: outFile,
        GITHUB_STEP_SUMMARY: summaryFile,
      },
    });
    assert.equal(evalFail.status, 0, evalFail.stderr);
    assert.match(fs.readFileSync(outFile, "utf8"), /^outcome=failure$/mu);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("validate-prompts.mjs validates co-located slice prompts and rejects BiDi/oversize prompts", async () => {
  const validatorPath = path.join(
    REPO_ROOT,
    "packages",
    "factory-core",
    "scripts",
    "validate-prompts.mjs",
  );
  const validator = spawnSync(process.execPath, [validatorPath], {
    encoding: "utf8",
  });
  assert.equal(validator.status, 0, validator.stderr);
  assert.match(validator.stdout, /9 prompt\(s\) valid under budget/u);

  const { validatePrompts } = await import(validatorPath);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "factory-prompts-"));
  try {
    fs.mkdirSync(path.join(tmp, "schemas"), { recursive: true });
    fs.mkdirSync(
      path.join(tmp, "packages", "factory-core", "src", "slices", "demo"),
      { recursive: true },
    );
    fs.writeFileSync(path.join(tmp, "schemas", "out.json"), "{}\n");
    fs.writeFileSync(
      path.join(
        tmp,
        "packages",
        "factory-core",
        "src",
        "slices",
        "demo",
        "bad.md",
      ),
      `Safe text \u202E reversed\n`,
    );
    fs.writeFileSync(
      path.join(
        tmp,
        "packages",
        "factory-core",
        "src",
        "slices",
        "demo",
        "bad.manifest.json",
      ),
      JSON.stringify({
        schemaVersion: 1,
        lane: "bad",
        effect: "read",
        outputSchema: "schemas/out.json",
        maxBytes: 512,
      }),
    );
    const bad = validatePrompts({
      repoRoot: tmp,
      promptsDir: path.join(tmp, "packages", "factory-core", "src", "slices"),
    });
    assert.equal(bad.ok, false);
    assert.ok(
      bad.errors.some((e) => e.includes("BiDi/invisible Unicode")),
      bad.errors.join("\n"),
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("all six public factory workflow facades enforce workflow_call, least-privilege, _agent-leg, and step-summary contracts", () => {
  const facades = [
    "factory-intake.yml",
    "factory-dossier.yml",
    "factory-work.yml",
    "factory-pr-pipeline.yml",
    "factory-pr-pipeline-unblock.yml",
    "factory-sweep.yml",
  ];
  for (const name of facades) {
    const { text, doc } = readWorkflow(name);
    assert.deepEqual(
      Object.keys(doc.on),
      ["workflow_call"],
      `${name} must be workflow_call-only`,
    );
    assert.equal(
      doc.on.workflow_call.inputs.runner.required,
      true,
      `${name} must require runner input`,
    );
    assert.deepEqual(
      doc.permissions,
      { contents: "read" },
      `${name} must declare minimal top-level contents: read permissions`,
    );
    assert.doesNotMatch(
      text,
      /\bsecrets:\s*inherit\b/u,
      `${name} must never inherit secrets`,
    );
    assert.doesNotMatch(
      text,
      /\bsecrets\.(?:API_KEY|SUBSCRIPTION_TOKEN|FALLBACK_TOKEN)\b/u,
      `${name} must not reference legacy secret names`,
    );
    const expectedSecrets =
      name === "factory-pr-pipeline.yml"
        ? [...CANONICAL_AGENT_SECRETS, "AUTO_MERGE_TOKEN"].sort()
        : name === "factory-pr-pipeline-unblock.yml"
          ? [...CANONICAL_AGENT_SECRETS, "PUSH_TOKEN"].sort()
          : CANONICAL_AGENT_SECRETS;
    assert.deepEqual(
      Object.keys(doc.on.workflow_call.secrets ?? {}).sort(),
      expectedSecrets,
      `${name} must declare canonical workflow_call.secrets keys`,
    );
    for (const secretName of expectedSecrets) {
      assert.equal(
        doc.on.workflow_call.secrets[secretName]?.required,
        false,
        `${name} secret ${secretName} must be optional`,
      );
    }
    assert.doesNotMatch(
      text,
      /::(?:error|warning|notice)::/u,
      `${name} must not use workflow annotations as machine IPC`,
    );
    assert.match(
      text,
      /command:\s*(?:render-summary|evaluate-checks)/u,
      `${name} must route step summaries through factory-core step-summary-renderer`,
    );
    const DELEGATED_LEG_WORKFLOWS = new Set([
      "$/" + ".github/workflows/_agent-leg.yml",
      "$/" + ".github/workflows/_three-leg-stage.yml",
      "$/" + ".github/workflows/_sharded-three-leg-stage.yml",
    ]);
    const agentLegJobs = Object.entries(doc.jobs).filter(([, job]) =>
      DELEGATED_LEG_WORKFLOWS.has(job.uses),
    );
    assert.ok(
      agentLegJobs.length > 0,
      `${name} must delegate model legs to _agent-leg.yml or _three-leg-stage.yml`,
    );
    for (const [jobId, job] of agentLegJobs) {
      const passedSecrets = Object.entries(job.secrets ?? {});
      assert.ok(
        passedSecrets.length > 0,
        `${name} job ${jobId} must pass an explicit credential secret`,
      );
      for (const [key, value] of passedSecrets) {
        assert.ok(
          CANONICAL_AGENT_SECRETS.includes(key),
          `${name} job ${jobId} secret ${key} must be canonical`,
        );
        assert.equal(
          value,
          `\${{ secrets.${key} }}`,
          `${name} job ${jobId} must pass secrets.${key} under ${key}`,
        );
      }
    }
  }

  const prText = readWorkflow("factory-pr-pipeline.yml").text;
  const prDoc = readWorkflow("factory-pr-pipeline.yml").doc;
  const readScript = (name) =>
    fs.readFileSync(path.join(REPO_ROOT, ".github", "scripts", name), "utf8");
  const prOpsText = readScript("factory-pr-pipeline-ops.cjs");
  assert.doesNotMatch(prText, /pulls\.listFiles/u);
  assert.doesNotMatch(prOpsText, /pulls\.listFiles/u);
  assert.match(prOpsText, /core\.setFailed\(/u);
  const shardedStageDoc = readWorkflow("_sharded-three-leg-stage.yml").doc;
  const threeLegStageDoc = readWorkflow("_three-leg-stage.yml").doc;
  assert.equal(
    prDoc.jobs["review-code"].uses,
    "$/" + ".github/workflows/_sharded-three-leg-stage.yml",
  );
  assert.equal(
    prDoc.jobs["review-security"].uses,
    "$/" + ".github/workflows/_sharded-three-leg-stage.yml",
  );
  assert.equal(
    prDoc.jobs["verify-spec"].uses,
    "$/" + ".github/workflows/_three-leg-stage.yml",
  );
  for (const leg of ["run-api-key", "run-subscription", "run-fallback"]) {
    assert.equal(
      shardedStageDoc.jobs[leg].uses,
      "$/" + ".github/workflows/_agent-leg.yml",
    );
    assert.equal(shardedStageDoc.jobs[leg].with["trusted-prompts-only"], true);
    assert.equal(
      threeLegStageDoc.jobs[leg].uses,
      "$/" + ".github/workflows/_agent-leg.yml",
    );
  }
  assert.equal(
    shardedStageDoc.jobs["run-subscription"].with["fallback-ready"],
    "next-leg",
  );
  assert.equal(
    threeLegStageDoc.jobs["run-subscription"].with["fallback-ready"],
    "next-leg",
  );
  assert.equal(
    prDoc.jobs["publish-pipeline-verdict"].concurrency.group,
    `pr-pipeline-write-\${{ inputs.pr-number }}`,
  );
  assert.equal(
    prDoc.jobs["publish-pipeline-verdict"].concurrency["cancel-in-progress"],
    false,
  );
  assert.equal(prDoc.jobs["review-code"].concurrency, undefined);
  assert.equal(prDoc.jobs["review-security"].concurrency, undefined);
  assert.equal(prDoc.jobs["verify-spec"].concurrency, undefined);
  assert.equal(prDoc.jobs["verify-spec"].with["trusted-prompts-only"], true);
  assert.match(String(prDoc.jobs["verify-spec"].with.tools), /\bBash\b/u);
  assert.equal(
    prDoc.jobs["resolve-pr-context"].steps[0].with.ref,
    `\${{ inputs.base-ref || github.event.pull_request.base.ref || github.event.repository.default_branch }}`,
  );
  const autoMergeJob = prDoc.jobs["enable-auto-merge"];
  assert.ok(
    autoMergeJob !== undefined,
    "factory-pr-pipeline.yml must define enable-auto-merge job",
  );
  assert.deepEqual(autoMergeJob.needs, [
    "resolve-pr-context",
    "publish-pipeline-verdict",
  ]);
  assert.equal(
    prDoc.on.workflow_call.secrets.AUTO_MERGE_TOKEN?.required,
    false,
  );
  assert.deepEqual(autoMergeJob.permissions, {
    contents: "read",
  });
  assert.match(autoMergeJob.if, /run-auto-merge == 'true'/u);
  assert.match(
    autoMergeJob.if,
    /publish-pipeline-verdict\.result == 'success'/u,
  );
  assert.match(
    autoMergeJob.if,
    /publish-pipeline-verdict\.result == 'failure'/u,
  );
  assert.match(
    autoMergeJob.if,
    /head\.repo\.full_name == github\.event\.pull_request\.base\.repo\.full_name/u,
  );
  assert.equal(
    prDoc.on.workflow_call.outputs["merge-enabled"]?.value,
    `\${{ jobs.resolve-pr-context.outputs.merge-enabled || 'false' }}`,
  );
  const reconcileStep = autoMergeJob.steps.find(
    (step) =>
      step.id === "reconcile" &&
      step.uses === "$/.github/actions/reconcile-auto-merge",
  );
  assert.ok(
    reconcileStep !== undefined,
    "enable-auto-merge must delegate to $/.github/actions/reconcile-auto-merge",
  );
  assert.equal(reconcileStep.with?.token, `\${{ secrets.AUTO_MERGE_TOKEN }}`);
  assert.deepEqual(Object.keys(reconcileStep.with ?? {}).sort(), [
    "base-ref",
    "head-sha",
    "is-draft",
    "is-fork",
    "merge-enabled",
    "pipeline-outcome",
    "pr-number",
    "token",
    "verify-hold",
  ]);
  assert.equal(
    autoMergeJob.outputs["auto-merge-status"],
    `\${{ steps.reconcile.outputs.status || 'skipped' }}`,
  );

  const reconcileDir = path.join(
    REPO_ROOT,
    ".github/actions/reconcile-auto-merge",
  );
  const actionText = fs.readFileSync(
    path.join(reconcileDir, "action.yml"),
    "utf8",
  );
  const actionDoc = parseWorkflow(actionText);
  assert.deepEqual(Object.keys(actionDoc.inputs ?? {}).sort(), [
    "base-ref",
    "head-sha",
    "is-draft",
    "is-fork",
    "merge-enabled",
    "pipeline-outcome",
    "pr-number",
    "token",
    "verify-hold",
  ]);
  assert.deepEqual(Object.keys(actionDoc.outputs ?? {}).sort(), [
    "reason",
    "status",
  ]);
  assert.doesNotMatch(actionText, /::(?:error|warning|notice)::/u);
  const actionSteps = actionDoc.runs.steps;
  const preflightStep = actionSteps.find((step) => step.id === "preflight");
  assert.ok(
    preflightStep !== undefined,
    "reconcile-auto-merge must define preflight step",
  );
  assert.match(String(preflightStep.run), /no-auto-merge-token/u);
  assert.match(String(preflightStep.run), /fork-pr/u);
  assert.ok(
    actionSteps.some(
      (step) =>
        step.id === "eval" &&
        step.uses === "$/.github/actions/run-factory-core" &&
        step.with?.command === "evaluate-auto-merge",
    ),
  );
  const reconcileOpsText = fs.readFileSync(
    path.join(reconcileDir, "reconcile.cjs"),
    "utf8",
  );
  for (const [id, flag, mutation] of [
    ["arm", "should-enable", "enablePullRequestAutoMerge"],
    ["enqueue", "should-enqueue", "enqueuePullRequest"],
    ["merge", "should-merge", "mergePullRequest"],
    ["dequeue", "should-dequeue", "dequeuePullRequest"],
    ["disarm", "should-disable", "disablePullRequestAutoMerge"],
  ]) {
    const step = actionSteps.find((item) => item.id === id);
    assert.ok(step, `reconcile-auto-merge must define ${id} step`);
    assert.match(String(step.if), new RegExp(`${flag} == 'true'`, "u"));
    assert.match(
      String(step.with?.script),
      new RegExp(`reconcile\\.${id}\\(`, "u"),
    );
    assert.match(reconcileOpsText, new RegExp(mutation, "u"));
  }

  const intakeOpsText = readScript("factory-intake-ops.cjs");
  assert.match(intakeOpsText, /allow\.size > 0/u);
  assert.match(intakeOpsText, /work-class:/u);
  assert.match(intakeOpsText, /issue_type === "Feature"/u);
  assert.match(prText, /command:\s*render-verdict-comment/u);

  const workDoc = readWorkflow("factory-work.yml").doc;
  assert.equal(workDoc.jobs["resolve-issue"].with["export-patch"], true);
  assert.match(String(workDoc.jobs["resolve-issue"].with.tools), /\bBash\b/u);

  const sweepDoc = readWorkflow("factory-sweep.yml").doc;
  assert.equal(sweepDoc.jobs["simplify-batch"].with["export-patch"], true);
  assert.match(String(sweepDoc.jobs["simplify-batch"].with.tools), /\bBash\b/u);

  const dossierDoc = readWorkflow("factory-dossier.yml").doc;
  assert.equal(
    dossierDoc.jobs["publish-dossier"].concurrency.group,
    `dossier-issue-\${{ inputs.issue-number }}`,
  );
  assert.equal(
    dossierDoc.jobs["publish-dossier"].concurrency["cancel-in-progress"],
    false,
  );

  const unblockWorkflow = readWorkflow("factory-pr-pipeline-unblock.yml");
  const unblockDoc = unblockWorkflow.doc;
  assert.equal(
    unblockDoc.concurrency.group,
    `factory-unblock-exec-\${{ inputs.pr-number }}`,
  );
  assert.equal(unblockDoc.concurrency["cancel-in-progress"], false);
  assert.equal(unblockDoc.jobs["unblock-pr"].with["export-patch"], true);
  assert.equal(
    unblockDoc.jobs["unblock-pr"].with["trusted-prompts-only"],
    true,
  );
  assert.ok(unblockDoc.on.workflow_call.secrets?.PUSH_TOKEN !== undefined);
  assert.equal(
    unblockDoc.on.workflow_call.secrets?.PUSH_TOKEN?.required,
    false,
  );
  assert.ok(
    unblockDoc.jobs["resolve-unblock"].steps.some(
      (step) =>
        step.uses === "$/.github/actions/run-factory-core" &&
        step.with?.command === "evaluate-unblock",
    ),
  );
  const pushStep = unblockDoc.jobs["publish-unblock"].steps.find(
    (s) => s.id === "push",
  );
  const publishStep = unblockDoc.jobs["publish-unblock"].steps.find(
    (s) => s.id === "publish",
  );
  assert.ok(pushStep, "expected push step");
  assert.equal(pushStep.uses, "$/.github/actions/publish-verified-commit");
  assert.match(String(pushStep.with?.token), /secrets\.PUSH_TOKEN/u);
  assert.equal(
    pushStep.with?.["expected-head-oid"],
    `\${{ needs.resolve-unblock.outputs.head-sha }}`,
  );
  assert.equal(publishStep?.if, `\${{ !cancelled() }}`);
  const unblockOpsText = readScript("factory-unblock-ops.cjs");
  assert.match(unblockOpsText, /needs-human/u);
  assert.match(unblockOpsText, /<!-- factory-pr-pipeline-unblock -->/u);
  assert.match(unblockWorkflow.text, /command:\s*render-unblock-comment/u);
  assert.match(unblockOpsText, /updateComment/u);

  for (const [wfFile, jobId] of [
    ["factory-pr-pipeline-unblock.yml", "publish-unblock"],
    ["factory-work.yml", "push-work"],
    ["factory-sweep.yml", "push-sweep"],
    ["factory-dossier.yml", "publish-dossier"],
  ]) {
    const wf = readWorkflow(wfFile);
    const commitStep = wf.doc.jobs[jobId].steps.find(
      (s) => s.uses === "$/.github/actions/publish-verified-commit",
    );
    assert.ok(
      commitStep,
      `${wfFile} (${jobId}) must push via $/.github/actions/publish-verified-commit`,
    );
    assert.doesNotMatch(
      wf.text,
      /\bgit\s+(?:commit|push)\b/u,
      `${wfFile} must not run raw unsigned git commit/push`,
    );
  }
});

test("no workflow combines actions/upload-artifact name: with archive: false", () => {
  const workflowsDir = path.join(REPO_ROOT, ".github", "workflows");
  const files = fs
    .readdirSync(workflowsDir)
    .filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"));
  assert.ok(files.includes("_agent-leg.yml"));
  for (const file of files) {
    const { doc } = readWorkflow(file);
    for (const [jobId, job] of Object.entries(doc.jobs ?? {})) {
      const steps = Array.isArray(job?.steps) ? flattenSteps(job.steps) : [];
      for (const step of steps) {
        if (
          typeof step?.uses === "string" &&
          step.uses.startsWith("actions/upload-artifact@") &&
          step.with?.name !== undefined
        ) {
          assert.notEqual(
            step.with.archive,
            false,
            `${file} job ${jobId} step "${step.name ?? "<unnamed>"}" sets both name: and archive: false (v7 ignores name when archive: false)`,
          );
        }
      }
    }
  }
});

test("all eight factory facades and _agent-leg.yml wire W3C traceparent propagation and OTel telemetry", () => {
  const agentLeg = readWorkflow("_agent-leg.yml").doc;
  assert.equal(
    agentLeg.on.workflow_call.inputs["otel-receiver"].default,
    "true",
  );
  assert.ok(agentLeg.on.workflow_call.inputs.traceparent !== undefined);
  assert.notEqual(agentLeg.on.workflow_call.inputs.traceparent.required, true);
  assert.ok(agentLeg.on.workflow_call.outputs.traceparent !== undefined);

  for (const name of [
    "factory-checks.yml",
    "factory-intake.yml",
    "factory-dossier.yml",
    "factory-work.yml",
    "factory-pr-pipeline.yml",
    "factory-pr-pipeline-merge.yml",
    "factory-pr-pipeline-unblock.yml",
    "factory-sweep.yml",
  ]) {
    const { text, doc } = readWorkflow(name);
    assert.ok(
      doc.on.workflow_call.inputs.traceparent !== undefined,
      `${name} must expose optional traceparent input`,
    );
    assert.notEqual(
      doc.on.workflow_call.inputs.traceparent.required,
      true,
      `${name} traceparent input must stay optional`,
    );
    assert.ok(
      doc.on.workflow_call.outputs?.traceparent !== undefined,
      `${name} must expose traceparent output`,
    );
    assert.match(
      text,
      /derive-trace-context/u,
      `${name} must derive trace context`,
    );
    assert.match(text, /emit-telemetry/u, `${name} must emit OTel telemetry`);
  }
});

test("factory-pr-pipeline-merge.yml enforces workflow_call, id-token OIDC mint, and reconcile-auto-merge delegation", () => {
  const { text, doc } = readWorkflow("factory-pr-pipeline-merge.yml");
  assert.deepEqual(Object.keys(doc.on), ["workflow_call"]);
  assert.equal(doc.on.workflow_call.inputs.runner.required, true);
  assert.equal(doc.on.workflow_call.inputs.runner.default, undefined);
  assert.equal(doc.on.workflow_call.inputs["pr-number"].required, true);
  assert.equal(doc.on.workflow_call.inputs["head-sha"].required, true);
  assert.equal(doc.on.workflow_call.inputs["pipeline-outcome"].required, true);
  assert.deepEqual(Object.keys(doc.on.workflow_call.secrets ?? {}), [
    "AUTO_MERGE_TOKEN",
  ]);
  assert.equal(doc.on.workflow_call.secrets.AUTO_MERGE_TOKEN.required, false);
  assert.deepEqual(doc.permissions, {
    contents: "read",
    "id-token": "write",
  });
  assert.doesNotMatch(text, /\bsecrets:\s*inherit\b/u);
  assert.doesNotMatch(text, /::(?:error|warning|notice)::/u);

  const job = doc.jobs["reconcile-merge"];
  assert.ok(job !== undefined, "must define reconcile-merge job");
  assert.equal(job["cache-mode"], "none");
  assert.deepEqual(job.permissions, {
    contents: "read",
    "id-token": "write",
  });
  const mintStep = job.steps.find((step) => step.id === "mint");
  assert.ok(mintStep !== undefined, "must define mint step");
  assert.equal(mintStep.uses, "$/.github/actions/request-lane-token");
  assert.equal(mintStep.with?.lane, "factory-pr-pipeline-merge");
  assert.equal(mintStep.with?.activity, "merge");
  assert.equal(mintStep.with?.["pr-number"], undefined);
  assert.equal(
    mintStep.with?.["existing-token"],
    `\${{ secrets.AUTO_MERGE_TOKEN }}`,
  );
  assert.equal(mintStep.with?.["allow-kill-switch-skip"], "true");
  const mintScript = fs.readFileSync(
    path.join(REPO_ROOT, ".github", "actions", "request-lane-token", "mint.sh"),
    "utf8",
  );
  assert.match(mintScript, /::add-mask::\$tok/u);

  const reconcileStep = job.steps.find((step) => step.id === "reconcile");
  assert.equal(reconcileStep?.uses, "$/.github/actions/reconcile-auto-merge");
  assert.equal(
    reconcileStep?.with?.token,
    `\${{ secrets.AUTO_MERGE_TOKEN || steps.mint.outputs.token }}`,
  );
  assert.equal(
    doc.on.workflow_call.outputs["auto-merge-status"]?.value,
    `\${{ jobs.reconcile-merge.outputs.auto-merge-status || 'skipped' }}`,
  );
  assert.equal(
    doc.on.workflow_call.outputs["auto-merge-reason"]?.value,
    `\${{ jobs.reconcile-merge.outputs.auto-merge-reason || '' }}`,
  );
  assert.equal(
    doc.on.workflow_call.outputs.traceparent?.value,
    `\${{ jobs.reconcile-merge.outputs.traceparent }}`,
  );
  const telemetryStep = job.steps.find((step) => step.id === "emit-telemetry");
  assert.equal(
    telemetryStep?.uses,
    "$/.github/actions/publish-stage-telemetry",
  );
  assert.equal(
    telemetryStep?.with?.["pipeline-name"],
    "factory-pr-pipeline-merge",
  );
  assert.equal(telemetryStep?.with?.stage, "merge");
  assert.equal(telemetryStep?.with?.lane, "factory-pr-pipeline-merge");
  assert.equal(
    telemetryStep?.with?.["verify-hold"],
    `\${{ inputs.verify-hold }}`,
  );
});

test("run-factory-core and factory workflows ensure node before running node commands on self-hosted runners", () => {
  const rfcAction = parseWorkflow(
    fs.readFileSync(
      path.join(
        REPO_ROOT,
        ".github",
        "actions",
        "run-factory-core",
        "action.yml",
      ),
      "utf8",
    ),
  );
  const ensureIdx = rfcAction.runs.steps.findIndex((s) =>
    String(s.run ?? "").includes("setup-pinned-node/ensure-node.sh"),
  );
  const cliIdx = rfcAction.runs.steps.findIndex((s) =>
    String(s.run ?? "").includes("cli.mjs"),
  );
  assert.ok(
    ensureIdx >= 0 && ensureIdx < cliIdx,
    "run-factory-core must run ensure-node.sh before cli.mjs",
  );

  const jobsNeedingSetup = [
    ["_agent-leg.yml", "run-agent-leg", "apply-claude-managed-settings"],
    ["_sharded-three-leg-stage.yml", "select-subscription-shards", "node -e"],
    ["_sharded-three-leg-stage.yml", "select-fallback-shards", "node -e"],
    ["factory-checks.yml", "run-checks", "run-factory-core"],
    ["factory-pr-pipeline.yml", "resolve-pr-context", "run-factory-core"],
    ["factory-pr-pipeline.yml", "publish-pipeline-verdict", "node -e"],
    ["factory-pr-pipeline-merge.yml", "reconcile-merge", "run-factory-core"],
    ["factory-pr-pipeline-unblock.yml", "publish-unblock", "run-factory-core"],
    ["factory-dossier.yml", "publish-dossier", "run-factory-core"],
    ["factory-intake.yml", "apply-triage", "run-factory-core"],
    ["factory-work.yml", "publish-work", "node -e"],
    ["factory-sweep.yml", "report-sweep", "node -e"],
  ];

  for (const [workflowFile, jobId, marker] of jobsNeedingSetup) {
    const steps = readWorkflow(workflowFile).doc.jobs[jobId].steps;
    const setupIdx = steps.findIndex(
      (s) =>
        s.uses === "$/.github/actions/setup-pinned-node" &&
        s.with?.["allow-preinstalled"] === "true",
    );
    const firstUseIdx = steps.findIndex(
      (s) =>
        String(s.uses ?? "").includes(marker) ||
        String(s.run ?? "").includes(marker),
    );
    assert.ok(
      setupIdx >= 0 && setupIdx < firstUseIdx,
      `${workflowFile}:${jobId} must set up node with allow-preinstalled before ${marker}`,
    );
  }
});

test("factory-pr-pipeline.yml classifies Dependabot policy tier and exposes dependabot-tier output", () => {
  const { text, doc } = readWorkflow("factory-pr-pipeline.yml");
  assert.equal(
    doc.on.workflow_call.outputs["dependabot-tier"]?.value,
    `\${{ jobs.resolve-pr-context.outputs.dependabot-tier || 'not-dependabot' }}`,
  );
  const steps = doc.jobs["resolve-pr-context"].steps;
  const classifyStep = steps.find((step) => step.id === "dependabot");
  assert.equal(classifyStep?.uses, "$/.github/actions/run-factory-core");
  assert.equal(classifyStep?.with?.command, "classify-dependabot-tier");
  assert.match(text, /"\$DEPENDABOT_TIER" == "auto"/u);
  assert.match(text, /"\$DEPENDABOT_TIER" == "review"/u);
});

test("_agent-leg.yml, factory-pr-pipeline.yml, and factory-sweep.yml wire multi-agent AgentAdapter, sync/parallel DAG, and simplify cadence", () => {
  const legDoc = readWorkflow("_agent-leg.yml").doc;
  const legSteps = legDoc.jobs["run-agent-leg"].steps;
  const prepareLeg = legSteps.find((s) => s.id === "prepare-leg");
  const invokeAdapter = legSteps.find((s) => s.id === "agent-adapter");
  const claudeSettings = legSteps.find(
    (s) => s.uses === "$/.github/actions/apply-claude-managed-settings",
  );
  assert.equal(prepareLeg?.with?.command, "batch");
  assert.match(
    String(prepareLeg?.with?.["payload-json"] ?? ""),
    /resolve-adapter/u,
  );
  assert.equal(invokeAdapter?.with?.command, "invoke-agent-adapter");
  assert.match(
    String(claudeSettings?.if ?? ""),
    /inputs\.adapter == '' \|\| inputs\.adapter == 'claude'/u,
  );
  for (const [envKey, secret] of [
    ["FACTORY_OPENAI_CREDENTIAL", /secrets\.OPENAI_API_KEY/u],
    ["FACTORY_GEMINI_CREDENTIAL", /secrets\.GEMINI_API_KEY/u],
    ["FACTORY_CUSTOM_CREDENTIAL", /secrets\.CUSTOM_AGENT_TOKEN/u],
  ]) {
    assert.match(String(invokeAdapter?.env?.[envKey] ?? ""), secret);
  }
  assert.doesNotMatch(
    String(invokeAdapter?.env?.FACTORY_OPENAI_CREDENTIAL ?? ""),
    /GEMINI_API_KEY|CUSTOM_AGENT_TOKEN/u,
  );
  assert.ok(
    legSteps.some((s) => s.name === "Ensure provider CLI and credential"),
  );

  const prDoc = readWorkflow("factory-pr-pipeline.yml").doc;
  const dagStep = prDoc.jobs["resolve-pr-context"].steps.find(
    (s) => s.id === "dag",
  );
  assert.equal(dagStep?.with?.command, "plan-stage-dag");
  assert.ok(prDoc.jobs["review-security-sync"] !== undefined);
  assert.ok(prDoc.jobs["verify-spec-sync"] !== undefined);
  assert.ok(
    prDoc.jobs["publish-pipeline-verdict"].needs.includes(
      "review-security-sync",
    ),
  );
  assert.ok(
    prDoc.jobs["publish-pipeline-verdict"].needs.includes("verify-spec-sync"),
  );

  const sweepDoc = readWorkflow("factory-sweep.yml").doc;
  const cadenceStep = sweepDoc.jobs["select-sweep-window"].steps.find(
    (s) => s.id === "cadence",
  );
  assert.equal(cadenceStep?.with?.command, "evaluate-simplify-cadence");
});

test("reusable workflow_call workflows never collide with caller concurrency groups using their filename prefix", () => {
  const workflowsDir = path.join(REPO_ROOT, ".github", "workflows");
  const files = fs
    .readdirSync(workflowsDir)
    .filter((f) => /\.ya?ml$/u.test(f))
    .sort();
  for (const file of files) {
    const { doc } = readWorkflow(file);
    if (!doc.on || typeof doc.on !== "object" || !("workflow_call" in doc.on)) {
      continue;
    }
    const group =
      typeof doc.concurrency === "string"
        ? doc.concurrency
        : typeof doc.concurrency?.group === "string"
          ? doc.concurrency.group
          : "";
    if (!group) continue;
    const stem = file.replace(/\.ya?ml$/u, "");
    assert.equal(
      group === stem || group.startsWith(`${stem}-`),
      false,
      `${file} top-level concurrency.group (${group}) must not use its own filename prefix "${stem}-" (deadlocks caller workflows using the same group)`,
    );
  }

  const unblockDoc = readWorkflow("factory-pr-pipeline-unblock.yml").doc;
  assert.equal(
    unblockDoc.concurrency?.group,
    `factory-unblock-exec-\${{ inputs.pr-number }}`,
  );
  assert.equal(
    unblockDoc.jobs["unblock-pr"]?.with?.["config-path"],
    `\${{ inputs.config-path }}`,
  );
  const threeLegDoc = readWorkflow("_three-leg-stage.yml").doc;
  assert.equal(
    threeLegDoc.jobs["run-subscription"]?.with?.["config-path"],
    `\${{ inputs.config-path }}`,
  );
  assert.equal(
    threeLegDoc.jobs["run-fallback"]?.with?.["config-path"],
    `\${{ inputs.config-path }}`,
  );

  const readScript = (n) =>
    fs.readFileSync(path.join(REPO_ROOT, ".github/scripts", n), "utf8");
  for (const [wf, file] of [
    ["factory-work.yml", "factory-work-ops.cjs"],
    ["factory-sweep.yml", "factory-sweep-ops.cjs"],
  ]) {
    const wfText = readWorkflow(wf).text;
    const ops = readScript(file);
    assert.doesNotMatch(wfText, /labels:\s*'agent-ready'/u);
    assert.doesNotMatch(ops, /labels:\s*['"]agent-ready['"]/u);
    assert.doesNotMatch(wfText, /l\.toLowerCase\(\) === 'agent-ready'/u);
    assert.match(ops, /github\.graphql\(/u);
    assert.match(ops, /issueFieldValues\(first:\s*20\)/u);
    assert.match(ops, /work status/iu);
  }
  const intakeOps = readScript("factory-intake-ops.cjs");
  assert.match(intakeOps, /issueFieldValues\(first:\s*20\)/u);
  assert.doesNotMatch(readWorkflow("factory-sweep.yml").text, /needs-triage/u);
  assert.doesNotMatch(readScript("factory-sweep-ops.cjs"), /needs-triage/u);
  const workOps = readScript("factory-work-ops.cjs");
  assert.match(workOps, /readIssueField\(item,\s*"priority"\)/u);
});
