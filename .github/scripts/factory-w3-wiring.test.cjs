"use strict";

const assert = require("node:assert/strict");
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

function evalWorkflowIf(expr, { inputs = {}, vars = {}, needs = {} }) {
  const inner = String(expr)
    .replace(/^\$\{\{\s*/u, "")
    .replace(/\s*\}\}$/u, "")
    .replace(/\bneeds\.([a-z0-9-]+)\.outputs\.([a-z0-9-]+)/gu, (_, j, o) =>
      JSON.stringify(needs[j]?.outputs?.[o] ?? ""),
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

test("factory-intake.yml enforces .out-of-scope/ and SCOPE.md exclusion before triage LLM legs", async () => {
  const { doc } = readWorkflow("factory-intake.yml");
  const { executeCommand } = await import(
    path.join(REPO_ROOT, ".github", "actions", "run-factory-core", "cli.mjs")
  );

  const resolveJob = doc.jobs["resolve-config"];
  const scopeStep = resolveJob.steps.find((s) => s.id === "scope-check");
  assert.ok(scopeStep, "resolve-config must define scope-check step");
  assert.equal(scopeStep.uses, "$/.github/actions/run-factory-core");
  assert.equal(scopeStep.with?.command, "evaluate-intake-admission");
  assert.ok(
    resolveJob.outputs["scope-excluded"],
    "resolve-config must expose scope-excluded output",
  );

  const excludedNeeds = {
    "resolve-config": {
      outputs: {
        enabled: "true",
        adapter: "claude",
        "already-triaged": "false",
        "deterministic-feature": "false",
        "scope-excluded": "true",
      },
    },
  };
  assert.equal(
    evalWorkflowIf(doc.jobs["triage-issue"].if, { needs: excludedNeeds }),
    false,
    "triage-issue must skip when scope-excluded == 'true'",
  );

  const tmpDir = makeTemporaryDirectory("w3-intake-scope-");
  fs.mkdirSync(path.join(tmpDir, ".out-of-scope"), { recursive: true });
  fs.writeFileSync(
    path.join(tmpDir, ".out-of-scope", "graphql.md"),
    "keywords: graphql, federation\nreason: declined in ADR\n",
    "utf8",
  );
  const stageStep = resolveJob.steps.find((s) => s.id === "stage");
  const admissionFile = path.join(tmpDir, "admission.json");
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
              title: "Adopt GraphQL federation",
              body: "We should add graphql federation.",
              user: { login: "kyle-sexton", type: "User" },
              author_association: "OWNER",
              labels: [],
            },
          }),
          listComments: () => {},
        },
      },
    },
    context: { repo: { owner: "acme", repo: "demo" } },
    core: { setOutput: () => {} },
    env: {
      ISSUE_NUMBER: "77",
      RUN_ATTEMPT: "1",
      CONTEXT_DIR: path.join(tmpDir, "ctx"),
      DEDUP_INPUT_FILE: path.join(tmpDir, "dedup.json"),
      PRECHECK_INPUT_FILE: path.join(tmpDir, "precheck.json"),
      ADMISSION_INPUT_FILE: admissionFile,
      SCOPE_MEMORY_PATHS: '[".out-of-scope/","SCOPE.md"]',
    },
  });

  const scopeDecision = executeCommand({
    command: "evaluate-intake-admission",
    workspaceDir: tmpDir,
    payloadFile: admissionFile,
  });
  assert.equal(scopeDecision.outputs["scope-excluded"], "true");

  const applyStep = doc.jobs["apply-triage"].steps.find(
    (s) => s.id === "apply",
  );
  const applyOutputs = {};
  const addedLabels = [];
  const commentPayloadFile = path.join(tmpDir, "comment-payload.json");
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
        applyOutputs[k] = String(v);
      },
    },
    env: {
      ISSUE_NUMBER: "77",
      ENABLED: "true",
      ALREADY_TRIAGED: "false",
      DETERMINISTIC_FEATURE: "false",
      SCOPE_EXCLUDED: scopeDecision.outputs["scope-excluded"],
      SCOPE_EXCLUSION_REASON: scopeDecision.outputs["scope-exclusion-reason"],
      TRUSTED_ORG_AUTHOR: "true",
      BODY_SHA256: "c".repeat(64),
      ALLOWED_LABELS: "needs-human",
      ARTIFACT_NAME: "",
      OUTPUT_DIR: tmpDir,
      COMMENT_PAYLOAD: commentPayloadFile,
      COMMENT_OUT: path.join(tmpDir, "comment.md"),
      SUMMARY_PAYLOAD: path.join(tmpDir, "summary.json"),
    },
  });
  assert.equal(applyOutputs["triage-applied"], "true");
  assert.equal(applyOutputs["conwip-admitted"], "false");
  assert.equal(applyOutputs["needs-human"], "false");
  assert.equal(applyOutputs["should-comment"], "true");
  assert.deepEqual(addedLabels, []);
  const commentPayload = JSON.parse(
    fs.readFileSync(commentPayloadFile, "utf8"),
  );
  assert.match(commentPayload.summary, /out-of-scope|declined/iu);
});

test("factory-sweep.yml promote-conwip emits marker-deduped root-cause proposal issues", async () => {
  const { doc } = readWorkflow("factory-sweep.yml");
  const promoteJob = doc.jobs["promote-conwip"];
  assert.equal(promoteJob.permissions.issues, "write");
  assert.equal(promoteJob.permissions["id-token"], "write");

  const renderStep = promoteJob.steps.find((s) => s.id === "render-proposals");
  assert.equal(renderStep?.uses, "$/.github/actions/run-factory-core");
  assert.equal(renderStep?.with?.command, "render-findings-proposals");

  const mintStep = promoteJob.steps.find((s) => s.id === "mint-replenish");
  assert.equal(mintStep?.uses, "$/.github/actions/request-lane-token");
  assert.equal(mintStep?.with?.lane, "factory-sweep");
  assert.equal(mintStep?.with?.activity, "replenish");

  const emitStep = promoteJob.steps.find((s) => s.id === "emit-proposals");
  assert.ok(emitStep, "promote-conwip must define emit-proposals step");

  const createdIssues = [];
  const outputs = {};
  const existingMarker = "<!-- factory-findings-proposal:1111111111111111 -->";
  const newMarker = "<!-- factory-findings-proposal:2222222222222222 -->";
  const thirdMarker = "<!-- factory-findings-proposal:3333333333333333 -->";
  await runGithubScript(emitStep.with.script, {
    github: {
      paginate: async (fn) => fn(),
      rest: {
        issues: {
          listForRepo: async () => [
            { number: 90, title: "Existing", body: `body\n${existingMarker}` },
          ],
          create: async (args) => {
            createdIssues.push(args);
            return { data: { number: 91 } };
          },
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
      MAX_PROPOSALS: "1",
      PROPOSALS_JSON: JSON.stringify([
        {
          marker: existingMarker,
          title: "chore(sweep): existing rule",
          body: `Existing\n${existingMarker}`,
        },
        {
          marker: newMarker,
          title: "chore(sweep): new root-cause rule",
          body: `New\n${newMarker}`,
        },
        {
          marker: thirdMarker,
          title: "chore(sweep): third rule capped",
          body: `Third\n${thirdMarker}`,
        },
      ]),
    },
  });
  assert.equal(createdIssues.length, 1);
  assert.equal(createdIssues[0].title, "chore(sweep): new root-cause rule");
  assert.equal(createdIssues[0].labels, undefined);
  assert.equal(outputs["proposals-opened"], "1");
  assert.equal(outputs["proposals-deduped"], "1");
});

test("factory-work.yml runs deterministic verify-existing-fix pre-check and stages pivot into context.json", async () => {
  const { doc } = readWorkflow("factory-work.yml");
  const selectJob = doc.jobs["select-wip-slot"];
  const precheckStep = selectJob.steps.find((s) => s.id === "precheck");
  assert.equal(precheckStep?.uses, "$/.github/actions/run-factory-core");
  assert.equal(precheckStep?.with?.command, "evaluate-existing-fix-precheck");
  assert.ok(
    selectJob.outputs["existing-fix-pivot"],
    "select-wip-slot must expose existing-fix-pivot output",
  );

  const stageStep = selectJob.steps.find((s) => s.id === "stage");
  const tmpDir = makeTemporaryDirectory("w3-work-pivot-");
  const contextDir = path.join(tmpDir, "ctx");
  await runGithubScript(stageStep.with.script, {
    github: {
      rest: {
        issues: {
          get: async () => ({
            data: {
              title: "Fix widget crash",
              body: "Details",
              labels: [{ name: "bug" }],
            },
          }),
        },
      },
    },
    context: { repo: { owner: "acme", repo: "demo" } },
    core: { setOutput: () => {} },
    env: {
      SELECTED_ISSUE: "123",
      SLOT_ID: "slot-1",
      PRE_PUSH_SIMPLIFY: "true",
      EXISTING_FIX_PIVOT: "true",
      EXISTING_FIX_MODE: "verify-existing-fix",
      EXISTING_FIX_EVIDENCE: "open-pr:#456",
      PR_TEMPLATE: "",
      REQUIRED_SECTIONS: '["Summary","Fix","Verification","Related"]',
      RUN_ATTEMPT: "1",
      CONTEXT_DIR: contextDir,
    },
  });

  const staged = JSON.parse(
    fs.readFileSync(path.join(contextDir, "context.json"), "utf8"),
  );
  assert.equal(staged.existing_fix_pivot, true);
  assert.equal(staged.existing_fix_mode, "verify-existing-fix");
  assert.deepEqual(staged.existing_fix_evidence, ["open-pr:#456"]);

  const promptText = fs.readFileSync(
    path.join(
      REPO_ROOT,
      "packages",
      "factory-core",
      "src",
      "slices",
      "work",
      "work-resolve.md",
    ),
    "utf8",
  );
  assert.match(promptText, /verify-existing-fix/u);
  assert.match(promptText, /already-fixed/u);
});

test("factory-dossier.yml wires plan-dossier-compensation and rolls back labels on partial tracker failure", async () => {
  const { doc } = readWorkflow("factory-dossier.yml");
  const { executeCommand } = await import(
    path.join(REPO_ROOT, ".github", "actions", "run-factory-core", "cli.mjs")
  );
  const publishJob = doc.jobs["publish-dossier"];
  const emitStep = publishJob.steps.find((s) => s.id === "emit");
  const planStep = publishJob.steps.find((s) => s.id === "plan-compensation");
  const compStep = publishJob.steps.find((s) => s.id === "compensate-tracker");

  assert.equal(planStep?.uses, "$/.github/actions/run-factory-core");
  assert.equal(planStep?.with?.command, "plan-dossier-compensation");
  assert.ok(compStep, "publish-dossier must define compensate-tracker step");

  const tmpDir = makeTemporaryDirectory("w3-dossier-comp-");
  const compPayloadFile = path.join(tmpDir, "comp-payload.json");
  const emitOutputs = {};
  await runGithubScript(emitStep.with.script, {
    github: {
      paginate: async (fn) => fn(),
      rest: {
        issues: {
          listLabelsForRepo: async () => [
            { name: "explored" },
            { name: "researched" },
          ],
          listLabelsOnIssue: async () => [{ name: "explored" }],
          addLabels: async () => {},
          removeLabel: async () => {
            const err = new Error("API 503");
            err.status = 503;
            throw err;
          },
        },
      },
    },
    context: { repo: { owner: "acme", repo: "demo" } },
    core: {
      setOutput: (k, v) => {
        emitOutputs[k] = String(v);
      },
    },
    env: {
      ISSUE_NUMBER: "88",
      COMMAND_LABEL: "needs-research",
      DOSSIER_BRANCH: "dossier/issue-88",
      BRANCH_PUSHED: "true",
      EVENTS: "explored,researched",
      PIVOT: "false",
      PRUNED: "false",
      SUMMARY_PAYLOAD: path.join(tmpDir, "summary.json"),
      COMPENSATION_PAYLOAD: compPayloadFile,
    },
  });
  assert.equal(emitOutputs["compensation-needed"], "true");

  const plan = executeCommand({
    command: "plan-dossier-compensation",
    workspaceDir: tmpDir,
    payloadFile: compPayloadFile,
  });
  assert.equal(plan.outputs["compensation-required"], "true");

  const removedLabels = [];
  const restoredLabels = [];
  await assert.rejects(
    () =>
      runGithubScript(compStep.with.script, {
        github: {
          rest: {
            issues: {
              removeLabel: async ({ name }) => removedLabels.push(name),
              addLabels: async ({ labels }) => restoredLabels.push(...labels),
            },
          },
        },
        context: { repo: { owner: "acme", repo: "demo" } },
        core: { warning: () => {} },
        env: {
          ISSUE_NUMBER: "88",
          COMPENSATION_ACTIONS: plan.outputs["compensation-actions"],
          COMPENSATION_SUMMARY: plan.outputs["compensation-summary"],
        },
      }),
    /compensation/iu,
  );
  assert.deepEqual(
    removedLabels,
    ["researched"],
    "compensation must revert only newly added labels, preserving pre-existing explored",
  );
  assert.deepEqual(restoredLabels, []);
});

test("factory-work.yml and factory-sweep.yml select ready issues strictly via GraphQL issueFieldValues without legacy agent-ready label fallback", async () => {
  const workDoc = readWorkflow("factory-work.yml").doc;
  const fetchStep = workDoc.jobs["select-wip-slot"].steps.find(
    (s) => s.name === "Fetch candidate queue with bounded retry",
  );
  assert.ok(fetchStep?.with?.script);

  const page1Nodes = [
    {
      number: 10,
      labels: { nodes: [] },
      issueFieldValues: {
        nodes: [
          { name: "agent-ready", field: { name: "Work status" } },
          { name: "high", field: { name: "Priority" } },
        ],
      },
    },
    {
      number: 11,
      labels: { nodes: [{ name: "agent-ready" }] },
      issueFieldValues: { nodes: [] },
    },
  ];
  const page2Nodes = [
    {
      number: 12,
      labels: { nodes: [{ name: "bug" }] },
      issueFieldValues: {
        nodes: [{ name: "backlog", field: { name: "Work status" } }],
      },
    },
    {
      number: 14,
      labels: { nodes: [{ name: "bug" }] },
      issueFieldValues: {
        nodes: [
          { name: "agent-ready", field: { name: "Work status" } },
          { name: "medium", field: { name: "Priority" } },
        ],
      },
    },
  ];
  const makeGraphql = () => async (query, vars) => {
    assert.match(query, /issueFieldValues/u);
    if (!vars.cursor) {
      return {
        repository: {
          issues: {
            pageInfo: { hasNextPage: true, endCursor: "cursor-2" },
            nodes: page1Nodes,
          },
        },
      };
    }
    assert.equal(vars.cursor, "cursor-2");
    return {
      repository: {
        issues: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: page2Nodes,
        },
      },
    };
  };

  const tmpDir = makeTemporaryDirectory("w12a-native-ready-");
  const workPayloadFile = path.join(tmpDir, "work-candidates.json");
  await runGithubScript(fetchStep.with.script, {
    github: {
      graphql: makeGraphql(),
      rest: {
        pulls: { list: async () => ({ data: [] }) },
        actions: {
          getWorkflowRun: async () => ({ data: { workflow_id: 1 } }),
          listWorkflowRuns: async () => ({ data: { workflow_runs: [] } }),
        },
      },
    },
    context: { repo: { owner: "acme", repo: "demo" }, runId: 500 },
    core: { info: () => {} },
    env: {
      EXPLICIT_ISSUE: "",
      MAX_CONCURRENT: "4",
      CONWIP_ENABLED: "true",
      LOW_WATER: "10",
      HIGH_WATER: "25",
      BYPASS_LABELS: "[]",
      PAYLOAD_FILE: workPayloadFile,
    },
  });
  const workPayload = JSON.parse(fs.readFileSync(workPayloadFile, "utf8"));
  assert.deepEqual(
    workPayload.candidates.map((c) => ({
      number: c.number,
      priority: c.priority,
    })),
    [
      { number: 10, priority: "high" },
      { number: 14, priority: "medium" },
    ],
  );

  const sweepDoc = readWorkflow("factory-sweep.yml").doc;
  const windowStep = sweepDoc.jobs["select-sweep-window"].steps.find(
    (s) => s.id === "window",
  );
  assert.ok(windowStep?.with?.script);
  const conwipFile = path.join(tmpDir, "sweep-conwip.json");
  await runGithubScript(windowStep.with.script, {
    github: {
      graphql: makeGraphql(),
      rest: {
        repos: { listCommits: async () => ({ data: [] }) },
        pulls: { list: async () => ({ data: [] }) },
      },
    },
    context: { repo: { owner: "acme", repo: "demo" } },
    core: { setOutput: () => {} },
    env: {
      BASE_BRANCH: "main",
      CONWIP_ENABLED: "true",
      LOW_WATER: "10",
      HIGH_WATER: "25",
      BYPASS_LABELS: "[]",
      RUN_ATTEMPT: "1",
      CONWIP_FILE: conwipFile,
      CADENCE_FILE: path.join(tmpDir, "sweep-cadence.json"),
      CONTEXT_FILE: path.join(tmpDir, "sweep-context.json"),
    },
  });
  const sweepConwip = JSON.parse(fs.readFileSync(conwipFile, "utf8"));
  assert.equal(sweepConwip.readyCount, 2);
});
