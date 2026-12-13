"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const { runFactoryScriptStep } = require("./factory-script-test-helper.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");

function readIntakeWorkflow() {
  const file = path.join(
    REPO_ROOT,
    ".github",
    "workflows",
    "factory-intake.yml",
  );
  const text = fs.readFileSync(file, "utf8");
  return { text, doc: parseWorkflow(text) };
}

function evalWorkflowIf(expr, { vars = {}, needs = {} }) {
  const inner = String(expr)
    .replace(/^\$\{\{\s*/u, "")
    .replace(/\s*\}\}$/u, "")
    .replace(/\bneeds\.([a-z0-9-]+)\.outputs\.([a-z0-9-]+)/gu, (_, j, o) =>
      JSON.stringify(needs[j]?.outputs?.[o] ?? ""),
    )
    .replace(/\bvars\.([A-Z0-9_]+)/gu, (_, k) => JSON.stringify(vars[k] ?? ""));
  return new Function("always", "cancelled", `return (${inner});`)(
    () => true,
    () => false,
  );
}

test("factory-intake.yml enforces needs-human, blocks agent-ready, posts sticky comment without touching retired needs-triage label, and skips duplicates", async () => {
  const { text, doc } = readIntakeWorkflow();
  const { executeCommand } = await import(
    path.join(REPO_ROOT, ".github", "actions", "run-factory-core", "cli.mjs")
  );

  assert.doesNotMatch(
    text,
    /\u2014/u,
    "factory-intake.yml must contain zero em-dashes",
  );
  assert.doesNotMatch(
    text,
    /removeLabel|needs-triage/u,
    "factory-intake.yml must not reference retired needs-triage label or removeLabel",
  );
  assert.equal(
    doc.concurrency?.group,
    `intake-triage-exec-\${{ inputs.issue-number }}`,
  );
  assert.equal(doc.concurrency?.["cancel-in-progress"], false);

  const stageStep = doc.jobs["resolve-config"].steps.find(
    (s) => s.id === "stage",
  );
  const applyStep = doc.jobs["apply-triage"].steps.find(
    (s) => s.id === "apply",
  );
  const commentStep = doc.jobs["apply-triage"].steps.find(
    (s) => s.id === "comment",
  );
  assert.ok(stageStep?.with?.script);
  assert.ok(applyStep?.with?.script);
  assert.ok(commentStep?.with?.script);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "factory-intake-life-"));
  try {
    const contextDir = path.join(tmp, "ctx");
    const dedupInputFile = path.join(tmp, "dedup-input.json");
    const issueComments = [];
    const issueLabels = [];
    let issueWorkStatus = "";
    const issueTitle = "Support custom webhook retry";
    let issueBody = "Please support custom retry backoff for webhooks.";

    const makeStageGithub = () => ({
      paginate: async () => issueComments,
      graphql: async (query, vars) => {
        assert.match(query, /issueFieldValues/u);
        assert.equal(vars.number, 42);
        return {
          repository: {
            issue: {
              issueFieldValues: {
                nodes: issueWorkStatus
                  ? [
                      {
                        name: issueWorkStatus,
                        field: { name: "Work status" },
                      },
                    ]
                  : [],
              },
            },
          },
        };
      },
      rest: {
        issues: {
          get: async () => ({
            data: {
              title: issueTitle,
              body: issueBody,
              user: { login: "human-author" },
              labels: issueLabels.map((name) => ({ name })),
            },
          }),
          listComments: () => {},
        },
      },
    });

    await runFactoryScriptStep(stageStep, {
      github: makeStageGithub(),
      context: { repo: { owner: "acme", repo: "demo" } },
      core: { setOutput: () => {} },
      env: {
        ISSUE_NUMBER: "42",
        RUN_ATTEMPT: "1",
        CONTEXT_DIR: contextDir,
        DEDUP_INPUT_FILE: dedupInputFile,
        ALLOWED_LABELS: " enhancement, needs-human,,area: security ",
      },
    });
    assert.equal(
      stageStep.env?.ALLOWED_LABELS,
      `\${{ inputs.allowed-labels }}`,
      "the triage leg must see the same allowlist the apply job enforces",
    );
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(contextDir, "context.json"), "utf8"))
        .allowed_labels,
      ["enhancement", "needs-human", "area: security"],
    );

    const dedup1 = executeCommand({
      command: "evaluate-intake-dedup",
      workspaceDir: tmp,
      payloadFile: dedupInputFile,
    });
    assert.equal(dedup1.outputs["already-triaged"], "false");
    const bodySha = dedup1.outputs["body-sha256"];
    assert.match(bodySha, /^[0-9a-f]{64}$/u);

    const artifactName = "triage-out.json";
    fs.writeFileSync(
      path.join(tmp, artifactName),
      JSON.stringify({
        issue_type: "Feature",
        priority: "medium",
        size: "m",
        labels: [
          "enhancement",
          "agent-ready",
          "work-class: feature",
          "status: triaged",
        ],
        duplicate_of: null,
        needs_human: false,
        escalation_reason:
          "Feature requests need owner approval \u2014 see Q2.",
        conwip_eligible: true,
        triage_summary:
          "Feature requested by @alice \u2014 needs human design sign-off.",
        comment: "Reviewed repo conventions.",
      }),
      "utf8",
    );

    const addedLabels = [];
    const removedLabels = [];
    const applyOutputs = {};
    const commentPayloadFile = path.join(tmp, "comment-payload.json");
    const commentOutFile = path.join(tmp, "comment.md");
    const summaryPayloadFile = path.join(tmp, "summary.json");

    await runFactoryScriptStep(applyStep, {
      github: {
        paginate: async () => [
          { name: "enhancement" },
          { name: "needs-human" },
          { name: "agent-ready" },
          { name: "work-class: feature" },
        ],
        rest: {
          issues: {
            listLabelsForRepo: () => {},
            addLabels: async ({ labels }) => {
              addedLabels.push(...labels);
            },
            removeLabel: async ({ name }) => {
              removedLabels.push(name);
            },
          },
        },
      },
      context: { repo: { owner: "acme", repo: "demo" } },
      core: {
        setOutput: (k, v) => {
          applyOutputs[k] = v;
        },
      },
      env: {
        ISSUE_NUMBER: "42",
        ENABLED: "true",
        ALREADY_TRIAGED: "false",
        BODY_SHA256: bodySha,
        ALLOWED_LABELS:
          "enhancement,needs-human,agent-ready,work-class: feature",
        ARTIFACT_NAME: artifactName,
        OUTPUT_DIR: tmp,
        COMMENT_PAYLOAD: commentPayloadFile,
        COMMENT_OUT: commentOutFile,
        SUMMARY_PAYLOAD: summaryPayloadFile,
      },
    });

    assert.deepEqual(addedLabels, ["enhancement", "needs-human"]);
    assert.deepEqual(removedLabels, []);
    assert.equal(applyOutputs["triage-applied"], "true");
    assert.equal(applyOutputs["needs-human"], "true");
    assert.equal(applyOutputs["conwip-admitted"], "false");
    assert.equal(applyOutputs["should-comment"], "true");
    assert.equal(
      commentStep.if,
      `\${{ steps.apply.outputs.should-comment == 'true' }}`,
    );

    executeCommand({
      command: "render-intake-comment",
      workspaceDir: tmp,
      payloadFile: commentPayloadFile,
    });
    const renderedComment = fs.readFileSync(commentOutFile, "utf8");
    assert.equal(renderedComment.includes("\u2014"), false);
    assert.equal(renderedComment.includes("@alice"), false);
    assert.equal(renderedComment.includes("@\u200balice"), true);
    assert.match(renderedComment, /<!-- factory-intake-triage -->/u);
    assert.match(
      renderedComment,
      /^### Factory Intake: Feature \(needs-human\)$/mu,
    );
    assert.match(
      renderedComment,
      new RegExp(`<!-- factory-intake-body-sha256: ${bodySha} -->`, "u"),
    );

    const createdComments = [];
    const updatedComments = [];
    const firstRunOrder = [];
    await runFactoryScriptStep(commentStep, {
      github: {
        rest: {
          issues: {
            createComment: async (params) => {
              firstRunOrder.push("createComment");
              createdComments.push(params);
            },
            updateComment: async (params) => {
              firstRunOrder.push("updateComment");
              updatedComments.push(params);
            },
            removeLabel: async ({ name }) => {
              firstRunOrder.push(`removeLabel:${name}`);
              removedLabels.push(name);
            },
          },
        },
      },
      context: { repo: { owner: "acme", repo: "demo" } },
      core: {},
      env: {
        ISSUE_NUMBER: "42",
        EXISTING_COMMENT_ID: "",
        COMMENT_OUT: commentOutFile,
      },
    });
    assert.equal(createdComments.length, 1);
    assert.equal(updatedComments.length, 0);
    assert.deepEqual(firstRunOrder, ["createComment"]);
    assert.deepEqual(removedLabels, []);

    issueLabels.splice(0, issueLabels.length, "enhancement", "needs-human");
    issueWorkStatus = "backlog";
    issueComments.push({
      id: 5001,
      user: { login: "github-actions[bot]", type: "Bot" },
      body: createdComments[0].body,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    await runFactoryScriptStep(stageStep, {
      github: makeStageGithub(),
      context: { repo: { owner: "acme", repo: "demo" } },
      core: { setOutput: () => {} },
      env: {
        ISSUE_NUMBER: "42",
        RUN_ATTEMPT: "1",
        CONTEXT_DIR: contextDir,
        DEDUP_INPUT_FILE: dedupInputFile,
      },
    });
    const dedup2 = executeCommand({
      command: "evaluate-intake-dedup",
      workspaceDir: tmp,
      payloadFile: dedupInputFile,
    });
    assert.equal(dedup2.outputs["already-triaged"], "true");
    assert.equal(dedup2.outputs["existing-comment-id"], "5001");

    const dupNeeds = {
      "resolve-config": {
        outputs: {
          enabled: "true",
          adapter: "claude",
          "already-triaged": "true",
        },
      },
    };
    assert.equal(
      evalWorkflowIf(doc.jobs["triage-issue"].if, { needs: dupNeeds }),
      false,
    );

    issueBody = `${issueBody}\nAdded concrete API spec.`;
    await runFactoryScriptStep(stageStep, {
      github: makeStageGithub(),
      context: { repo: { owner: "acme", repo: "demo" } },
      core: { setOutput: () => {} },
      env: {
        ISSUE_NUMBER: "42",
        RUN_ATTEMPT: "2",
        CONTEXT_DIR: contextDir,
        DEDUP_INPUT_FILE: dedupInputFile,
      },
    });
    const dedup3 = executeCommand({
      command: "evaluate-intake-dedup",
      workspaceDir: tmp,
      payloadFile: dedupInputFile,
    });
    assert.equal(dedup3.outputs["already-triaged"], "false");
    assert.equal(dedup3.outputs["existing-comment-id"], "5001");

    await runFactoryScriptStep(applyStep, {
      github: {
        paginate: async () => [
          { name: "enhancement" },
          { name: "needs-human" },
        ],
        rest: {
          issues: {
            listLabelsForRepo: () => {},
            addLabels: async () => {},
            removeLabel: async () => {
              throw Object.assign(new Error("Label does not exist"), {
                status: 404,
              });
            },
          },
        },
      },
      context: { repo: { owner: "acme", repo: "demo" } },
      core: { setOutput: () => {} },
      env: {
        ISSUE_NUMBER: "42",
        ENABLED: "true",
        ALREADY_TRIAGED: "false",
        BODY_SHA256: dedup3.outputs["body-sha256"],
        ALLOWED_LABELS: "enhancement,needs-human",
        ARTIFACT_NAME: artifactName,
        OUTPUT_DIR: tmp,
        COMMENT_PAYLOAD: commentPayloadFile,
        COMMENT_OUT: commentOutFile,
        SUMMARY_PAYLOAD: summaryPayloadFile,
      },
    });
    executeCommand({
      command: "render-intake-comment",
      workspaceDir: tmp,
      payloadFile: commentPayloadFile,
    });
    const retriageOrder = [];
    await runFactoryScriptStep(commentStep, {
      github: {
        rest: {
          issues: {
            createComment: async (params) => {
              retriageOrder.push("createComment");
              createdComments.push(params);
            },
            updateComment: async (params) => {
              retriageOrder.push("updateComment");
              updatedComments.push(params);
            },
            removeLabel: async ({ name }) => {
              retriageOrder.push(`removeLabel:${name}`);
              throw Object.assign(new Error("Label does not exist"), {
                status: 404,
              });
            },
          },
        },
      },
      context: { repo: { owner: "acme", repo: "demo" } },
      core: {},
      env: {
        ISSUE_NUMBER: "42",
        EXISTING_COMMENT_ID: "5001",
        COMMENT_OUT: commentOutFile,
      },
    });
    assert.equal(createdComments.length, 1);
    assert.equal(updatedComments.length, 1);
    assert.equal(updatedComments[0].comment_id, 5001);
    assert.deepEqual(retriageOrder, ["updateComment"]);

    const failedOrder = [];
    await assert.rejects(
      runFactoryScriptStep(commentStep, {
        github: {
          rest: {
            issues: {
              createComment: async () => {
                failedOrder.push("createComment:fail");
                throw Object.assign(new Error("GitHub 500"), { status: 500 });
              },
              updateComment: async () => {},
              removeLabel: async ({ name }) => {
                failedOrder.push(`removeLabel:${name}`);
              },
            },
          },
        },
        context: { repo: { owner: "acme", repo: "demo" } },
        core: {},
        env: {
          ISSUE_NUMBER: "42",
          EXISTING_COMMENT_ID: "",
          COMMENT_OUT: commentOutFile,
        },
      }),
      /GitHub 500/u,
    );
    assert.deepEqual(failedOrder, ["createComment:fail"]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("factory-intake apply-triage reports a failed triage leg as fail, and a provider-disabled leg as skip", async () => {
  const { doc } = readIntakeWorkflow();
  const applyStep = doc.jobs["apply-triage"].steps.find(
    (s) => s.id === "apply",
  );
  assert.equal(
    applyStep.env?.TRIAGE_RESULT,
    `\${{ needs.triage-issue.result }}`,
  );
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "factory-intake-fail-"));
  const runApply = async (triageResult) => {
    const summaryFile = path.join(tmp, `summary-${triageResult}.json`);
    const outputs = {};
    await runFactoryScriptStep(applyStep, {
      github: { rest: { issues: {} } },
      context: { repo: { owner: "acme", repo: "demo" } },
      core: {
        setOutput: (k, v) => {
          outputs[k] = v;
        },
      },
      env: {
        ISSUE_NUMBER: "42",
        ENABLED: "true",
        ALREADY_TRIAGED: "false",
        TRIAGE_RESULT: triageResult,
        ARTIFACT_NAME: "",
        OUTPUT_DIR: tmp,
        SUMMARY_PAYLOAD: summaryFile,
      },
    });
    return {
      outputs,
      summary: JSON.parse(fs.readFileSync(summaryFile, "utf8")),
    };
  };
  try {
    const failed = await runApply("failure");
    assert.equal(
      failed.summary.status,
      "fail",
      "a triage leg that failed with no artifact must not be summarized as pass",
    );
    assert.match(failed.summary.summary, /not triaged/u);
    assert.equal(failed.outputs["triage-applied"], "false");

    const disabled = await runApply("skipped");
    assert.equal(disabled.summary.status, "skip");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
