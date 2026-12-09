"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;

function readWorkflow(name) {
  const file = path.join(REPO_ROOT, ".github", "workflows", name);
  const text = fs.readFileSync(file, "utf8");
  return { text, doc: parseWorkflow(text) };
}

function runGithubScript(script, { github, context, core, env }) {
  const prev = {};
  for (const [k, v] of Object.entries(env)) {
    prev[k] = process.env[k];
    process.env[k] = v;
  }
  const fn = new AsyncFunction("require", "github", "context", "core", script);
  return Promise.resolve(fn(require, github, context, core)).finally(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

function evalWorkflowIf(
  expr,
  { inputs = {}, vars = {}, needs = {}, steps = {} },
) {
  const inner = String(expr)
    .replace(/^\$\{\{\s*/u, "")
    .replace(/\s*\}\}$/u, "")
    .replace(/\bneeds\.([a-z0-9-]+)\.outputs\.([a-z0-9-]+)/gu, (_, j, o) =>
      JSON.stringify(needs[j]?.outputs?.[o] ?? ""),
    )
    .replace(/\bsteps\.([a-z0-9-]+)\.outputs\.([a-z0-9-]+)/gu, (_, s, o) =>
      JSON.stringify(steps[s]?.outputs?.[o] ?? ""),
    )
    .replace(/\binputs\.([a-z0-9-]+)/gu, (_, k) =>
      JSON.stringify(inputs[k] ?? ""),
    )
    .replace(/\bvars\.([A-Z0-9_]+)/gu, (_, k) => JSON.stringify(vars[k] ?? ""));
  return new Function("always", "cancelled", `return (${inner});`)(
    () => true,
    () => false,
  );
}

test("Q3 fail-closed: factory-intake emits dossier handoff artifact strictly for trusted org actors without nesting factory-dossier", async () => {
  const { doc } = readWorkflow("factory-intake.yml");
  const { executeCommand } = await import(
    path.join(REPO_ROOT, ".github", "actions", "run-factory-core", "cli.mjs")
  );

  assert.equal(
    doc.jobs["chain-dossier"],
    undefined,
    "factory-intake.yml must not nest chain-dossier job",
  );
  const stageHandoffStep = doc.jobs["apply-triage"].steps.find(
    (s) => s.id === "stage-dossier-handoff",
  );
  assert.ok(
    stageHandoffStep,
    "apply-triage must define stage-dossier-handoff step",
  );
  assert.equal(stageHandoffStep.uses, "$/.github/actions/run-factory-core");
  assert.equal(stageHandoffStep.with?.command, "build-intake-dossier-handoff");

  const stageStep = doc.jobs["resolve-config"].steps.find(
    (s) => s.id === "stage",
  );
  const applyStep = doc.jobs["apply-triage"].steps.find(
    (s) => s.id === "apply",
  );
  const tmpDir = makeTemporaryDirectory("w3-q3-chain-");

  async function runIntakeHandoffScenario({
    authorLogin,
    authorType,
    authorAssociation,
    issueLabels = [],
    dossierEnabled = "true",
  }) {
    const scenarioDir = makeTemporaryDirectory("w3-q3-case-");
    const contextDir = path.join(scenarioDir, "ctx");
    const dedupFile = path.join(scenarioDir, "dedup.json");
    const precheckFile = path.join(scenarioDir, "precheck.json");
    const commentPayloadFile = path.join(scenarioDir, "comment-payload.json");
    const commentOutFile = path.join(scenarioDir, "comment.md");
    const summaryFile = path.join(scenarioDir, "summary.json");
    const handoffInputFile = path.join(scenarioDir, "handoff-input.json");
    const handoffOutFile = path.join(scenarioDir, "handoff.json");
    const artifactName = "triage.json";

    await runGithubScript(stageStep.with.script, {
      github: {
        paginate: async () => [],
        graphql: async () => ({
          repository: { issue: { issueFieldValues: { nodes: [] } } },
        }),
        rest: {
          issues: {
            get: async () => ({
              data: {
                title: "Investigate parser slowdown",
                body: "Details",
                user: { login: authorLogin, type: authorType },
                author_association: authorAssociation,
                labels: issueLabels.map((name) => ({ name })),
              },
            }),
            listComments: () => {},
          },
        },
      },
      context: { repo: { owner: "melodic-software", repo: "demo" } },
      core: { setOutput: () => {} },
      env: {
        ISSUE_NUMBER: "91",
        RUN_ATTEMPT: "1",
        CONTEXT_DIR: contextDir,
        DEDUP_INPUT_FILE: dedupFile,
        PRECHECK_INPUT_FILE: precheckFile,
      },
    });

    const precheck = executeCommand({
      command: "preclassify-intake",
      workspaceDir: tmpDir,
      payloadFile: precheckFile,
    });

    fs.writeFileSync(
      path.join(scenarioDir, artifactName),
      JSON.stringify({
        issue_type: "Bug",
        labels: ["bug", "needs-exploration"],
        needs_human: false,
        conwip_eligible: true,
        triage_summary: "Needs exploration before fix.",
      }),
      "utf8",
    );

    const addedLabels = [];
    const applyOutputs = {};
    await runGithubScript(applyStep.with.script, {
      github: {
        paginate: async () => [
          { name: "bug" },
          { name: "needs-exploration" },
          { name: "needs-human" },
        ],
        rest: {
          issues: {
            listLabelsForRepo: () => {},
            addLabels: async ({ labels }) => addedLabels.push(...labels),
          },
        },
      },
      context: { repo: { owner: "melodic-software", repo: "demo" } },
      core: {
        setOutput: (k, v) => {
          applyOutputs[k] = String(v);
        },
      },
      env: {
        ISSUE_NUMBER: "91",
        ENABLED: "true",
        ALREADY_TRIAGED: "false",
        DETERMINISTIC_FEATURE: precheck.outputs["deterministic-feature"],
        PRECLASSIFY_REASON: precheck.outputs["preclassify-reason"],
        TRUSTED_ORG_AUTHOR: precheck.outputs["trusted-org-author"],
        TRUSTED_ACTOR_REASON: precheck.outputs["trusted-actor-reason"],
        DOSSIER_ENABLED: dossierEnabled,
        BODY_SHA256: "a".repeat(64),
        ALLOWED_LABELS: "bug,needs-exploration,needs-human",
        ARTIFACT_NAME: artifactName,
        OUTPUT_DIR: scenarioDir,
        COMMENT_PAYLOAD: commentPayloadFile,
        COMMENT_OUT: commentOutFile,
        SUMMARY_PAYLOAD: summaryFile,
        HANDOFF_INPUT: handoffInputFile,
        HANDOFF_OUT: handoffOutFile,
      },
    });

    const willStageHandoff = evalWorkflowIf(stageHandoffStep.if, {
      needs: {
        "resolve-config": {
          outputs: {
            enabled: "true",
            "already-triaged": "false",
            "trusted-org-author": precheck.outputs["trusted-org-author"],
            "dossier-enabled": dossierEnabled,
          },
        },
      },
      steps: {
        apply: { outputs: applyOutputs },
      },
    });

    const commentPayload = JSON.parse(
      fs.readFileSync(commentPayloadFile, "utf8"),
    );
    const handoffInput = fs.existsSync(handoffInputFile)
      ? JSON.parse(fs.readFileSync(handoffInputFile, "utf8"))
      : null;
    return {
      precheck,
      applyOutputs,
      addedLabels,
      willStageHandoff,
      commentPayload,
      handoffInput,
    };
  }

  const ownerAllowed = await runIntakeHandoffScenario({
    authorLogin: "kyle-sexton",
    authorType: "User",
    authorAssociation: "OWNER",
  });
  assert.equal(ownerAllowed.applyOutputs["dossier-chain-allowed"], "true");
  assert.equal(ownerAllowed.willStageHandoff, true);
  assert.deepEqual(ownerAllowed.addedLabels, ["bug", "needs-exploration"]);
  assert.equal(ownerAllowed.commentPayload.dossierRecommendation, "");
  assert.equal(ownerAllowed.handoffInput?.issueNumber, 91);
  assert.equal(ownerAllowed.handoffInput?.commandLabel, "needs-exploration");

  const orgBotAllowed = await runIntakeHandoffScenario({
    authorLogin: "melodic-automation-lanes[bot]",
    authorType: "Bot",
    authorAssociation: "NONE",
  });
  assert.equal(orgBotAllowed.applyOutputs["dossier-chain-allowed"], "true");
  assert.equal(orgBotAllowed.willStageHandoff, true);

  for (const untrusted of [
    {
      authorLogin: "external-user",
      authorType: "User",
      authorAssociation: "NONE",
    },
    {
      authorLogin: "outside-collab",
      authorType: "User",
      authorAssociation: "COLLABORATOR",
    },
    {
      authorLogin: "random-bot[bot]",
      authorType: "Bot",
      authorAssociation: "NONE",
    },
    {
      authorLogin: "kyle-sexton",
      authorType: "User",
      authorAssociation: "OWNER",
      issueLabels: ["provenance: untrusted"],
    },
  ]) {
    const denied = await runIntakeHandoffScenario(untrusted);
    assert.equal(denied.applyOutputs["dossier-chain-allowed"], "false");
    assert.equal(denied.willStageHandoff, false);
    assert.equal(denied.handoffInput, null);
    assert.deepEqual(
      denied.addedLabels,
      ["bug"],
      "untrusted authors must not auto-apply dossier command labels",
    );
    assert.equal(
      denied.commentPayload.dossierRecommendation,
      "needs-exploration",
      "untrusted authors must stay comment-recommendation only",
    );
  }

  const dossierDisabled = await runIntakeHandoffScenario({
    authorLogin: "kyle-sexton",
    authorType: "User",
    authorAssociation: "OWNER",
    dossierEnabled: "false",
  });
  assert.equal(dossierDisabled.applyOutputs["dossier-chain-allowed"], "false");
  assert.equal(
    dossierDisabled.applyOutputs["dossier-chain-reason"],
    "dossier-stage-disabled",
  );
  assert.equal(dossierDisabled.willStageHandoff, false);
  assert.equal(dossierDisabled.handoffInput, null);
});

test("factory-intake.yml resolves effective dossier-enabled from routing.stages.dossier, stages.dossier, or conveyor.dossier", async () => {
  const { doc } = readWorkflow("factory-intake.yml");
  const { executeCommand } = await import(
    path.join(REPO_ROOT, ".github", "actions", "run-factory-core", "cli.mjs")
  );

  const resolveJob = doc.jobs["resolve-config"];
  const dossierConfigStep = resolveJob.steps.find(
    (s) => s.id === "dossier-config",
  );
  assert.ok(
    dossierConfigStep,
    "resolve-config must include dossier-config step",
  );
  assert.equal(dossierConfigStep.uses, "$/.github/actions/run-factory-core");
  assert.equal(dossierConfigStep.with?.command, "resolve-config");
  assert.equal(dossierConfigStep.with?.stage, "dossier");

  function evalStepsExpr(expr, steps) {
    const inner = String(expr)
      .replace(/^\$\{\{\s*/u, "")
      .replace(/\s*\}\}$/u, "")
      .replace(/\bsteps\.([a-z0-9-]+)\.outputs\.([a-z0-9-]+)/gu, (_, s, o) =>
        JSON.stringify(steps[s]?.outputs?.[o] ?? ""),
      );
    return new Function(`return (${inner});`)();
  }

  const cases = [
    {
      name: "stages.dossier.enabled: true with conveyor.dossier.enabled: false",
      config: {
        stages: { intake: { enabled: true }, dossier: { enabled: true } },
        conveyor: { dossier: { enabled: false } },
      },
      expected: "true",
    },
    {
      name: "routing.stages.dossier.enabled: true overrides stages.dossier.enabled: false",
      config: {
        stages: { intake: { enabled: true }, dossier: { enabled: false } },
        routing: { stages: { dossier: { enabled: true } } },
        conveyor: { dossier: { enabled: false } },
      },
      expected: "true",
    },
    {
      name: "conveyor.dossier.enabled: true with stages.dossier.enabled: false",
      config: {
        stages: { intake: { enabled: true }, dossier: { enabled: false } },
        conveyor: { dossier: { enabled: true } },
      },
      expected: "true",
    },
    {
      name: "routing.stages.dossier.enabled: false overrides stages.dossier.enabled: true",
      config: {
        stages: { intake: { enabled: true }, dossier: { enabled: true } },
        routing: { stages: { dossier: { enabled: false } } },
        conveyor: { dossier: { enabled: false } },
      },
      expected: "false",
    },
    {
      name: "all dossier toggles disabled",
      config: {
        stages: { intake: { enabled: true }, dossier: { enabled: false } },
        conveyor: { dossier: { enabled: false } },
      },
      expected: "false",
    },
  ];

  for (const tc of cases) {
    const tmpDir = makeTemporaryDirectory("w3-intake-dossier-cfg-");
    fs.writeFileSync(
      path.join(tmpDir, ".factory.json"),
      JSON.stringify({ schemaVersion: 1, ...tc.config }),
      "utf8",
    );
    const intakeCfg = executeCommand({
      command: "resolve-config",
      workspaceDir: tmpDir,
      configPath: ".factory.json",
      stage: "intake",
    });
    const dossierCfg = executeCommand({
      command: "resolve-config",
      workspaceDir: tmpDir,
      configPath: ".factory.json",
      stage: "dossier",
    });
    const effective = evalStepsExpr(resolveJob.outputs["dossier-enabled"], {
      config: { outputs: intakeCfg.outputs },
      "dossier-config": { outputs: dossierCfg.outputs },
    });
    assert.equal(effective, tc.expected, tc.name);
  }
});

test("deterministic Feature pre-classifier skips intake LLM legs and escalates cleanly", async () => {
  const { doc } = readWorkflow("factory-intake.yml");
  const featNeeds = {
    "resolve-config": {
      outputs: {
        enabled: "true",
        adapter: "claude",
        "already-triaged": "false",
        "deterministic-feature": "true",
      },
    },
  };
  assert.equal(
    evalWorkflowIf(doc.jobs["triage-issue"].if, { needs: featNeeds }),
    false,
    "triage-issue must skip when deterministic-feature == 'true'",
  );

  const applyStep = doc.jobs["apply-triage"].steps.find(
    (s) => s.id === "apply",
  );
  const tmpDir = makeTemporaryDirectory("w3-det-feature-");
  const addedLabels = [];
  const outputs = {};
  await runGithubScript(applyStep.with.script, {
    github: {
      paginate: async () => [{ name: "needs-human" }],
      rest: {
        issues: {
          listLabelsForRepo: () => {},
          addLabels: async ({ labels }) => addedLabels.push(...labels),
        },
      },
    },
    context: { repo: { owner: "acme", repo: "demo" } },
    core: {
      setOutput: (k, v) => {
        outputs[k] = String(v);
      },
    },
    env: {
      ISSUE_NUMBER: "55",
      ENABLED: "true",
      ALREADY_TRIAGED: "false",
      DETERMINISTIC_FEATURE: "true",
      PRECLASSIFY_REASON: "native-issue-type-feature",
      TRUSTED_ORG_AUTHOR: "true",
      BODY_SHA256: "b".repeat(64),
      ALLOWED_LABELS: "needs-human",
      ARTIFACT_NAME: "",
      OUTPUT_DIR: tmpDir,
      COMMENT_PAYLOAD: path.join(tmpDir, "comment-payload.json"),
      COMMENT_OUT: path.join(tmpDir, "comment.md"),
      SUMMARY_PAYLOAD: path.join(tmpDir, "summary.json"),
    },
  });
  assert.deepEqual(addedLabels, ["needs-human"]);
  assert.equal(outputs["triage-applied"], "true");
  assert.equal(outputs["needs-human"], "true");
  assert.equal(outputs["conwip-admitted"], "false");
});

test("deterministic verify-existing-fix pre-check skips dossier LLM legs and sets pivot", async () => {
  const { doc } = readWorkflow("factory-dossier.yml");
  const pivotNeeds = {
    "resolve-config": {
      outputs: {
        "run-explore": "true",
        "run-research": "true",
        adapter: "claude",
        "existing-fix-pivot": "true",
      },
    },
    "collect-exploration": { outputs: { handoff: "true" } },
    "collect-exploration-subscription": { outputs: { handoff: "true" } },
    "collect-research": { outputs: { handoff: "true" } },
    "collect-research-subscription": { outputs: { handoff: "true" } },
  };
  for (const leg of [
    "collect-exploration",
    "collect-exploration-subscription",
    "collect-exploration-fallback",
    "collect-research",
    "collect-research-subscription",
    "collect-research-fallback",
  ]) {
    assert.equal(
      evalWorkflowIf(doc.jobs[leg].if, { needs: pivotNeeds }),
      false,
      `${leg} must skip when existing-fix-pivot == 'true'`,
    );
  }
  const stagePublish = doc.jobs["publish-dossier"].steps.find(
    (s) => s.id === "stage",
  );
  const tmpDir = makeTemporaryDirectory("w3-dossier-pivot-");
  const out = {};
  await runGithubScript(stagePublish.with.script, {
    github: {},
    context: {},
    core: {
      setOutput: (k, v) => {
        out[k] = String(v);
      },
    },
    env: {
      EXPLORE_ART: "",
      RESEARCH_ART: "",
      PRECHECK_PIVOT: "true",
      ARTIFACT_DIR: tmpDir,
      STAGE_DIR: path.join(tmpDir, "staged"),
    },
  });
  assert.equal(out.pivot, "true");
});

test("factory-sweep.yml checks .factory.json enabled before fetch-depth: 50 checkout", async () => {
  const { doc } = readWorkflow("factory-sweep.yml");
  const steps = doc.jobs["select-sweep-window"].steps;
  const preflightIdx = steps.findIndex((s) => s.id === "preflight");
  const checkoutIdx = steps.findIndex((s) =>
    String(s.uses ?? "").startsWith("actions/checkout@"),
  );
  assert.ok(preflightIdx >= 0 && preflightIdx < checkoutIdx);
  assert.equal(
    steps[checkoutIdx].if,
    `\${{ steps.preflight.outputs.enabled == 'true' }}`,
  );

  const runPreflight = async (getContentImpl) => {
    const out = {};
    await runGithubScript(steps[preflightIdx].with.script, {
      github: { rest: { repos: { getContent: getContentImpl } } },
      context: { repo: { owner: "acme", repo: "demo" } },
      core: {
        setOutput: (k, v) => {
          out[k] = String(v);
        },
      },
      env: { CONFIG_PATH: ".factory.json", BASE_BRANCH: "main" },
    });
    return out.enabled;
  };

  assert.equal(
    await runPreflight(async () => ({
      data: {
        content: Buffer.from(
          JSON.stringify({ stages: { sweep: { enabled: false } } }),
          "utf8",
        ).toString("base64"),
      },
    })),
    "false",
  );
  assert.equal(
    await runPreflight(async () => {
      throw Object.assign(new Error("Not Found"), { status: 404 });
    }),
    "false",
  );
  assert.equal(
    await runPreflight(async () => ({
      data: {
        content: Buffer.from(
          JSON.stringify({ stages: { sweep: { enabled: true } } }),
          "utf8",
        ).toString("base64"),
      },
    })),
    "true",
  );
  assert.equal(
    await runPreflight(async () => ({
      data: {
        content: Buffer.from(
          JSON.stringify({
            stages: { sweep: { enabled: false } },
            routing: { stages: { sweep: { enabled: true } } },
          }),
          "utf8",
        ).toString("base64"),
      },
    })),
    "true",
    "routing.stages.sweep.enabled: true must take precedence over stages.sweep.enabled: false",
  );
  assert.equal(
    await runPreflight(async () => ({
      data: {
        content: Buffer.from(
          JSON.stringify({
            stages: { sweep: { enabled: true } },
            routing: { stages: { sweep: { enabled: false } } },
          }),
          "utf8",
        ).toString("base64"),
      },
    })),
    "false",
    "routing.stages.sweep.enabled: false must override stages.sweep.enabled: true",
  );
});

test("include-rollup: 'true' is consistently propagated across _agent-leg and non-PR factory workflows", () => {
  for (const wf of [
    "_agent-leg.yml",
    "factory-intake.yml",
    "factory-dossier.yml",
    "factory-work.yml",
    "factory-sweep.yml",
    "factory-checks.yml",
    "factory-pr-pipeline.yml",
    "factory-pr-pipeline-unblock.yml",
  ]) {
    const { doc } = readWorkflow(wf);
    const publishSteps = Object.values(doc.jobs)
      .flatMap((j) => (Array.isArray(j.steps) ? j.steps : []))
      .filter((s) => s.uses === "$/.github/actions/publish-stage-telemetry");
    assert.ok(
      publishSteps.length > 0,
      `${wf} must emit telemetry through publish-stage-telemetry`,
    );
    for (const step of publishSteps) {
      assert.equal(
        step.with?.["include-rollup"],
        "true",
        `${wf} step "${step.name}" must set include-rollup: 'true'`,
      );
    }
  }
});

test("factory-work.yml publish-work opens ready PRs (draft: false) via run-factory-core normalize-pr-body", async () => {
  const { doc } = readWorkflow("factory-work.yml");
  const { executeCommand } = await import(
    path.join(REPO_ROOT, ".github", "actions", "run-factory-core", "cli.mjs")
  );
  const prepareStep = doc.jobs["publish-work"].steps.find(
    (s) => s.id === "prepare-pr-body",
  );
  const normalizeStep = doc.jobs["publish-work"].steps.find(
    (s) => s.id === "normalize-pr-body",
  );
  const publishStep = doc.jobs["publish-work"].steps.find(
    (s) => s.id === "publish",
  );
  assert.ok(prepareStep?.run, "expected prepare-pr-body step");
  assert.equal(normalizeStep?.uses, "$/.github/actions/run-factory-core");
  assert.equal(normalizeStep?.with?.command, "normalize-pr-body");
  assert.equal(publishStep?.uses, "$/.github/actions/publish-factory-work");
  const publishModulePath = path.join(
    REPO_ROOT,
    ".github",
    "actions",
    "publish-factory-work",
    "publish.cjs",
  );
  const publishSource = fs.readFileSync(publishModulePath, "utf8");
  assert.doesNotMatch(publishSource, /draft:\s*true/u);
  assert.doesNotMatch(publishSource, /hasNonEmptySection|stripNonProse/u);
  const { publishWork } = require(publishModulePath);

  const tmp = makeTemporaryDirectory("factory-work-publish-");
  const runCase = async (data, requiredSections = "") => {
    const artifactName = "work-output.json";
    fs.writeFileSync(
      path.join(tmp, artifactName),
      JSON.stringify(data),
      "utf8",
    );
    const normalizeInput = path.join(tmp, "pr-body-input.json");
    const normalizedBodyFile = path.join(tmp, "pr-body.md");
    const ghOut = path.join(tmp, "gh-out");
    fs.writeFileSync(ghOut, "", "utf8");
    const prep = spawnSync("bash", ["-c", prepareStep.run], {
      encoding: "utf8",
      env: {
        ...process.env,
        SELECTED_ISSUE: "42",
        REQUIRED_SECTIONS: requiredSections,
        ARTIFACT_NAME: artifactName,
        OUTPUT_DIR: tmp,
        PUSHED: "true",
        BRANCH: "factory/issue-42",
        NORMALIZE_INPUT: normalizeInput,
        NORMALIZED_BODY_FILE: normalizedBodyFile,
        GITHUB_OUTPUT: ghOut,
      },
    });
    assert.equal(prep.status, 0, prep.stderr);
    if (fs.readFileSync(ghOut, "utf8").includes("should-normalize=true")) {
      executeCommand({
        command: "normalize-pr-body",
        workspaceDir: tmp,
        payloadFile: normalizeInput,
      });
    }
    let createdPayload = null;
    const outputs = {};
    await publishWork({
      github: {
        rest: {
          pulls: {
            list: async () => ({ data: [] }),
            create: async (params) => {
              createdPayload = params;
              return { data: { number: 999 } };
            },
          },
        },
      },
      context: { repo: { owner: "acme", repo: "demo" } },
      core: {
        setOutput: (k, v) => {
          outputs[k] = v;
        },
      },
      env: {
        SELECTED_ISSUE: "42",
        SLOT_ID: "slot-1",
        ARTIFACT_NAME: artifactName,
        OUTPUT_DIR: tmp,
        PUSHED: "true",
        BRANCH: "factory/issue-42",
        DEFAULT_BRANCH: "main",
        NORMALIZED_BODY_FILE: normalizedBodyFile,
        SUMMARY_PAYLOAD: path.join(tmp, "summary.json"),
      },
    });
    return { createdPayload, outputs };
  };

  const missingHeadingsCase = await runCase({
    status: "ready",
    summary: "Fixes null dereference in parser",
    pr_title: "fix: guard null parser input",
    pr_body: "Resolves issue #42 by checking for null input.",
    tdd_proof: {
      applicable: true,
      failed_before_fix: true,
      passed_after_fix: true,
      proof_command: "npm test",
    },
    tidy_diff_applied: true,
  });
  assert.equal(missingHeadingsCase.createdPayload.draft, false);
  assert.match(missingHeadingsCase.createdPayload.body, /^## Summary$/mu);
  assert.match(missingHeadingsCase.createdPayload.body, /^## Fix$/mu);
  assert.match(missingHeadingsCase.createdPayload.body, /^## Verification$/mu);
  assert.match(missingHeadingsCase.createdPayload.body, /^## Related$/mu);
  assert.match(missingHeadingsCase.createdPayload.body, /^Closes #42$/mu);
  assert.match(missingHeadingsCase.createdPayload.body, /Resolves issue #42/u);
  assert.match(missingHeadingsCase.createdPayload.body, /npm test/u);

  const emptyRelatedCase = await runCase({
    status: "ready",
    summary: "Adds retry jitter",
    pr_body:
      "## Summary\n\nAdds jitter (`Closes #42`).\n\n## Fix\n\nUpdated backoff.\n\n## Verification\n\nUnit tests pass.\n\n## Related\n",
  });
  assert.equal(emptyRelatedCase.createdPayload.draft, false);
  assert.match(
    emptyRelatedCase.createdPayload.body,
    /^## Related\n\nCloses #42$/mu,
  );

  const conforming =
    "## Summary\n\nFixes race.\n\n## Fix\n\nAdded lock.\n\n## Verification\n\n`node --test` green.\n\n## Related\n\nCloses #42";
  const conformingCase = await runCase({
    status: "ready",
    summary: "Fixes race",
    pr_body: conforming,
  });
  assert.equal(conformingCase.createdPayload.draft, false);
  assert.equal(conformingCase.createdPayload.body, `${conforming}\n`);
});
