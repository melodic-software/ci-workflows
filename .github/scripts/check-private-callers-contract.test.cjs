"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { evaluate } = require("./actions-expression.cjs");
const {
  PrivateLeakError,
  assertZeroPrivateLeak,
  buildPublicStatusPayload,
  collectPrivateIndicators,
  findPrivateLeaks,
  postCommitStatus,
  sanitizePublicLine,
} = require("./check-private-callers.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");
const OWNER = "melodic-software";
const REPOSITORY = `${OWNER}/ci-workflows`;

test("mechanical leak guard detects private repo, workflow, check name, and YAML content without echoing secrets", () => {
  const indicators = collectPrivateIndicators({
    repository: REPOSITORY,
    repositories: [`${OWNER}/secret-ops-vault`],
    callers: [
      {
        repository: `${OWNER}/secret-ops-vault`,
        files: new Map([
          [
            ".github/workflows/deploy-secret-cluster.yml",
            {
              name: "Deploy Secret Cluster",
              jobs: {
                gate: {
                  name: "Secret Cluster Gate",
                  with: {
                    label: "INTERNAL_SECRET_CLUSTER_KEY",
                  },
                },
              },
            },
          ],
        ]),
        rules: [
          { context: "Secret Cluster Gate / Run Check" },
          { workflow: ".github/workflows/pr-secret-gate-workflow.yml", event: "pull_request" },
        ],
      },
    ],
  });

  for (const leakedText of [
    "failed in melodic-software/secret-ops-vault",
    "repo secret-ops-vault broke",
    "workflow .github/workflows/deploy-secret-cluster.yml broke",
    "check Secret Cluster Gate / Run Check missing",
    "value INTERNAL_SECRET_CLUSTER_KEY rejected",
    "workflow Deploy Secret Cluster failed",
    "ruleset pr-secret-gate-workflow.yml failed",
  ]) {
    assert.ok(findPrivateLeaks(leakedText, indicators).length > 0, leakedText);
    assert.throws(
      () => assertZeroPrivateLeak(leakedText, indicators, "commit status payload"),
      (error) => {
        assert.ok(error instanceof PrivateLeakError);
        assert.ok(!error.message.includes("secret-ops-vault"));
        assert.ok(!error.message.includes("INTERNAL_SECRET_CLUSTER_KEY"));
        assert.ok(!error.message.includes("deploy-secret-cluster"));
        return true;
      },
    );
    assert.equal(sanitizePublicLine(leakedText, indicators, "safe fallback"), "safe fallback");
  }

  const safePayload = buildPublicStatusPayload({ violationCount: 1 });
  assert.deepEqual(safePayload, {
    state: "failure",
    context: "Private Callers",
    description: "1 private caller compatibility violation detected; inspect private hub run logs",
  });
  assert.equal(Object.hasOwn(safePayload, "target_url"), false);
  assert.doesNotThrow(() =>
    assertZeroPrivateLeak(JSON.stringify(safePayload), indicators, "commit status payload"),
  );

  const compositeActionIndicators = collectPrivateIndicators({
    repository: REPOSITORY,
    repositories: [`${OWNER}/secret-ops-vault`],
    callers: [
      {
        repository: `${OWNER}/secret-ops-vault`,
        files: new Map([[".github/actions/secret-deploy/action.yml", {}]]),
        rules: [],
      },
    ],
  });
  assert.ok(compositeActionIndicators.includes(".github/actions/secret-deploy/action.yml"));
  assert.ok(!compositeActionIndicators.includes("action.yml"));
  assert.equal(
    sanitizePublicLine(
      ".github/actions/public-check/action.yml: it does not accept input 'foo'; this would break 1 private caller(s) on main",
      compositeActionIndicators,
      "fallback",
    ),
    ".github/actions/public-check/action.yml: it does not accept input 'foo'; this would break 1 private caller(s) on main",
  );
});

test("postCommitStatus rejects private indicators in custom descriptions, context substrings, or immutable repo names", () => {
  const hubRepo = "secret-control-hub";
  const customContext = "Private Callers Contract";
  const hubIndicators = [hubRepo, customContext, "secret-billing"];
  const validSha = "0123456789abcdef0123456789abcdef01234567";

  assert.throws(
    () =>
      postCommitStatus({
        repository: REPOSITORY,
        sha: validSha,
        payload: {
          state: "failure",
          context: customContext,
          description: `Failed for ${hubRepo}`,
        },
        indicators: hubIndicators,
        immutableIndicators: [hubRepo],
        configuredContext: customContext,
      }),
    PrivateLeakError,
  );
  assert.throws(
    () =>
      postCommitStatus({
        repository: REPOSITORY,
        sha: validSha,
        payload: {
          state: "failure",
          context: customContext,
          description: `Violation in ${customContext}`,
        },
        indicators: hubIndicators,
        immutableIndicators: [hubRepo],
        configuredContext: customContext,
      }),
    PrivateLeakError,
  );
  assert.throws(
    () =>
      postCommitStatus({
        repository: REPOSITORY,
        sha: validSha,
        payload: {
          state: "failure",
          context: `${customContext} (${hubRepo})`,
          description: "All private callers are compatible",
        },
        indicators: hubIndicators,
        immutableIndicators: [hubRepo],
        configuredContext: customContext,
      }),
    PrivateLeakError,
  );
  assert.throws(
    () =>
      postCommitStatus({
        repository: REPOSITORY,
        sha: validSha,
        payload: {
          state: "success",
          context: hubRepo,
          description: "All private callers are compatible",
        },
        indicators: hubIndicators,
        immutableIndicators: [hubRepo],
        configuredContext: hubRepo,
      }),
    PrivateLeakError,
  );
  assert.throws(
    () =>
      postCommitStatus({
        repository: REPOSITORY,
        sha: validSha,
        payload: {
          state: "success",
          context: customContext,
          description: "All private callers are compatible",
        },
        indicators: [],
        immutableIndicators: [],
        configuredContext: customContext,
      }),
    PrivateLeakError,
  );
});

test("check-private-callers action and workflow honor input/comment/run-line ratchets", () => {
  const actionDoc = parseWorkflow(
    fs.readFileSync(
      path.join(REPO_ROOT, ".github/actions/check-private-callers/action.yml"),
      "utf8",
    ),
  );
  const actionInputs = Object.keys(actionDoc.inputs ?? {});
  assert.ok(
    actionInputs.length <= 7,
    `check-private-callers action has ${actionInputs.length} inputs (max 7): ${actionInputs.join(", ")}`,
  );
  for (const step of actionDoc.runs.steps) {
    if (!step.run) continue;
    const lines = String(step.run).trim().split("\n").length;
    assert.ok(lines <= 3, `action step "${step.name}" has ${lines} inline run lines (max 3)`);
  }

  const wfRaw = fs.readFileSync(
    path.join(REPO_ROOT, ".github/workflows/pr-check-contract-private-callers.yml"),
    "utf8",
  );
  assert.doesNotMatch(wfRaw, /^\s*#/mu, "workflow must have zero comments");
  const wfDoc = parseWorkflow(wfRaw);
  const wfInputs = Object.keys(wfDoc.on.workflow_call.inputs ?? {});
  assert.ok(
    wfInputs.length <= 7,
    `pr-check-contract-private-callers.yml has ${wfInputs.length} inputs (max 7)`,
  );
  const step = wfDoc.jobs["check-private-callers"].steps[0];
  assert.deepEqual(
    JSON.parse(
      evaluate(step.with["options-json"], {
        inputs: { "report-status": true, "status-context": "Private Callers" },
        runner: { temp: "/tmp/runner" },
      }),
    ),
    {
      "report-status": true,
      "status-context": "Private Callers",
      "detail-file": "/tmp/runner/private-caller-details.json",
    },
  );
  const uploadStep = wfDoc.jobs["check-private-callers"].steps[1];
  assert.match(uploadStep.if, /always\(\) && inputs\.upload-details/u);
  assert.equal(uploadStep["continue-on-error"], true);
  assert.equal(uploadStep.with["retention-days"], 1);
  assert.match(uploadStep.uses, /^actions\/upload-artifact@[0-9a-f]{40}$/u);
});
