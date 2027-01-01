"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { evaluate } = require("./actions-expression.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

function readWorkflow(name) {
  return parseWorkflow(fs.readFileSync(path.join(__dirname, "..", "workflows", name), "utf8"));
}

async function loadEsm(name) {
  return import(pathToFileURL(path.join(__dirname, name)).href);
}

test("_resolve-pr-context.yml folds optional review trigger resolution before checkout and review-pull-request.yml gates verdict on trigger-proceed", () => {
  const resolveDoc = readWorkflow("_resolve-pr-context.yml");
  const reviewDoc = readWorkflow("review-pull-request.yml");

  assert.equal(resolveDoc.on.workflow_call.inputs["pr-number"].required, false);
  assert.equal(reviewDoc.on.workflow_call.inputs["pr-number"].required, false);

  const steps = resolveDoc.jobs["resolve-pr-context"].steps;
  const optsIdx = steps.findIndex((s) => s.id === "opts");
  const triggerIdx = steps.findIndex((s) => s.id === "trigger");
  const checkoutIdx = steps.findIndex((s) => s.name === "Check out trusted base branch");
  assert.ok(optsIdx >= 0 && triggerIdx > optsIdx && checkoutIdx > triggerIdx);
  const triggerStep = steps[triggerIdx];
  assert.equal(triggerStep.uses, "$/.github/actions/resolve-pr-review-trigger");
  assert.equal(String(triggerStep.with["allow-workflow-run"]), "false");

  assert.equal(
    Boolean(
      evaluate(triggerStep.if, {
        steps: { opts: { outputs: { "resolve-trigger": "false" } } },
        inputs: { "pr-number": "42" },
      }),
    ),
    false,
    "legacy callers passing pr-number without resolve-trigger skip trigger resolution",
  );
  assert.equal(
    Boolean(
      evaluate(triggerStep.if, {
        steps: { opts: { outputs: { "resolve-trigger": "true" } } },
        inputs: { "pr-number": "42" },
      }),
    ),
    true,
    "callers opting into resolve-trigger run inline trigger resolution",
  );
  assert.equal(
    Boolean(
      evaluate(triggerStep.if, {
        steps: { opts: { outputs: { "resolve-trigger": "false" } } },
        inputs: { "pr-number": "" },
      }),
    ),
    true,
    "callers omitting pr-number resolve the trigger inline",
  );

  for (const step of steps.slice(checkoutIdx).flatMap((s) => s.parallel ?? [s])) {
    assert.ok(
      String(step.if ?? "").includes("steps.trigger.outputs.proceed != 'false'"),
      `step "${step.name}" must skip when inline trigger resolution stops`,
    );
  }

  const jobOutputs = resolveDoc.jobs["resolve-pr-context"].outputs;
  assert.equal(
    evaluate(jobOutputs["trigger-proceed"], {
      steps: { trigger: { outcome: "skipped", outputs: {} } },
    }),
    "true",
  );
  assert.equal(
    evaluate(jobOutputs["trigger-proceed"], {
      steps: { trigger: { outcome: "success", outputs: { proceed: "false" } } },
    }),
    "false",
  );
  assert.equal(
    evaluate(jobOutputs["trigger-proceed"], {
      steps: { trigger: { outcome: "success", outputs: { proceed: "true" } } },
    }),
    "true",
  );

  const verdictIf = reviewDoc.jobs["publish-pipeline-verdict"].if;
  assert.equal(
    Boolean(
      evaluate(verdictIf, {
        needs: {
          "resolve-pr-context": {
            outputs: { "workflow-modified-skip": "false", "trigger-proceed": "false" },
          },
        },
      }),
    ),
    false,
    "publish-pipeline-verdict must skip when inline trigger resolution returns false",
  );
  assert.equal(
    Boolean(
      evaluate(verdictIf, {
        needs: {
          "resolve-pr-context": {
            outputs: { "workflow-modified-skip": "false", "trigger-proceed": "true" },
          },
        },
      }),
    ),
    true,
  );
});

test("fetchPrMetadataAndThreads writes metadata and thread inputs under RUNNER_TEMP when explicit file env vars are omitted", async () => {
  const { fetchPrMetadataAndThreads } = await loadEsm("automation-pr-review-ops.mjs");
  const runnerTemp = makeTemporaryDirectory("fetch-pr-runner-temp-");
  const outputs = {};
  await fetchPrMetadataAndThreads({
    github: {
      rest: {
        pulls: {
          get: async () => ({
            data: {
              number: 42,
              title: "feat: test",
              body: "",
              user: { id: 1, login: "kyle-sexton" },
              base: {
                ref: "main",
                sha: "b".repeat(40),
                repo: { id: 10, full_name: "melodic-software/demo", default_branch: "main" },
              },
              head: {
                ref: "feat/demo",
                sha: "a".repeat(40),
                repo: { id: 10, full_name: "melodic-software/demo" },
              },
              commits: 1,
            },
          }),
        },
      },
      graphql: async (query) => {
        if (query.includes("closingIssuesReferences")) {
          return {
            repository: { pullRequest: { closingIssuesReferences: { totalCount: 0, nodes: [] } } },
          };
        }
        return {
          repository: {
            pullRequest: {
              reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
            },
          },
        };
      },
    },
    context: { repo: { owner: "melodic-software", repo: "demo" }, payload: {} },
    core: {
      setOutput: (key, value) => {
        outputs[key] = value;
      },
      warning: () => {},
    },
    env: {
      PR_NUMBER: "42",
      HEAD_SHA: "a".repeat(40),
      RUN_ATTEMPT: "1",
      GITHUB_REPOSITORY_ID: "10",
      RUNNER_TEMP: runnerTemp,
    },
  });
  assert.equal(outputs["is-same-repo"], "true");
  assert.equal(fs.existsSync(path.join(runnerTemp, "pr-meta.json")), true);
  assert.equal(fs.existsSync(path.join(runnerTemp, "pr-threads-input.json")), true);
  const meta = JSON.parse(fs.readFileSync(path.join(runnerTemp, "pr-meta.json"), "utf8"));
  assert.deepEqual([meta.pullNumber, meta.headRef], [42, "feat/demo"]);
});
