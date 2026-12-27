"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { evaluate } = require("./actions-expression.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");
const WORKFLOW_PATH = path.join(REPO_ROOT, ".github", "workflows", "ad-hoc-agent.yml");

test("ad-hoc-agent.yml enforces verify-trigger without raw options-json, default-branch policy checkout, and mode-scoped effects", () => {
  const raw = fs.readFileSync(WORKFLOW_PATH, "utf8");
  const wf = parseWorkflow(raw);

  assert.equal(wf.name, "Ad Hoc Agent");
  assert.deepEqual(wf.permissions, {});
  assert.equal(wf.jobs["verify-trigger"].uses, "$/.github/workflows/verify-trigger.yml");
  assert.equal(wf.jobs["verify-trigger"].with["allow-schedule"], true);
  assert.notEqual(
    String(wf.jobs["verify-trigger"].with["options-json"] ?? "").trim(),
    "$" + "{{ inputs.options-json }}",
    "verify-trigger must never receive raw caller options-json",
  );
  assert.match(String(wf.jobs["verify-trigger"].with["options-json"] ?? ""), /"traceparent"/u);

  const plan = wf.jobs["resolve-ad-hoc"];
  assert.match(plan.if, /github\.event_name == 'workflow_dispatch'/u);
  assert.match(plan.if, /github\.event_name == 'schedule'/u);
  assert.equal(plan["runs-on"], "$" + "{{ vars.RUNNER_ROLE_HOSTED_LIGHT || 'ubuntu-slim' }}");
  const checkoutStep = plan.steps.find((s) => String(s.uses ?? "").startsWith("actions/checkout@"));
  assert.equal(checkoutStep.with.ref, "$" + "{{ github.event.repository.default_branch }}");
  const prepareStep = plan.steps.find((s) => s.id === "prepare");
  assert.equal(
    prepareStep.env.ALLOWED_PREFETCH_HOSTS,
    "$" + "{{ steps.config.outputs.ad-hoc-allowed-prefetch-hosts }}",
    "ALLOWED_PREFETCH_HOSTS must come strictly from trusted default-branch automation.json config",
  );
  assert.equal(
    plan.permissions["id-token"],
    undefined,
    "read-only resolve-ad-hoc must not request id-token: write",
  );
  assert.equal(
    plan.steps.some((s) => s.uses === "$/.github/actions/request-lane-token"),
    false,
    "read-only resolve-ad-hoc must not mint a broker token (broker enforces effect-read)",
  );

  const runJob = wf.jobs["run-ad-hoc-agent"];
  assert.equal(runJob.uses, "$/.github/workflows/_partitioned-agent-stage.yml");
  assert.match(String(runJob.with.stage), /'ad-hoc-draft' \|\| 'ad-hoc'/u);
  assert.match(runJob.with["options-json"], /"trusted-prompts-only":true/u);
  assert.match(runJob.with["options-json"], /"block-outside-reads":/u);
  assert.match(
    runJob.with["options-json"],
    /"prompt-file":"packages\/automation-core\/src\/capabilities\/ad-hoc\/ad-hoc\.md"/u,
  );
  assert.match(runJob.with["options-json"], /"tool-profile":/u);
  assert.doesNotMatch(
    runJob.with["options-json"],
    /WebFetch|WebSearch|Read\\nGrep/u,
    "ad-hoc-agent.yml must delegate tool lists to harness drivers via abstract tool-profile",
  );
  for (const secretName of ["CODEX_AUTH_JSON", "OPENAI_API_KEY", "GEMINI_API_KEY"]) {
    assert.ok(Object.hasOwn(wf.on.workflow_call.secrets, secretName), secretName);
    assert.equal(runJob.secrets[secretName], `\${{ secrets.${secretName} }}`, secretName);
  }

  for (const job of Object.values(wf.jobs)) {
    for (const step of job.steps ?? []) {
      if (typeof step.run === "string") {
        assert.doesNotMatch(
          step.run,
          /\$\{\{\s*inputs\./u,
          `step "${step.name}" must pass inputs via env, not shell interpolation`,
        );
      }
      if (step.uses === "$/.github/actions/request-lane-token") {
        assert.equal(step.with.lane, "ad-hoc-agent");
        assert.equal(
          Object.hasOwn(step.with, "pr-number"),
          false,
          "ad-hoc-agent broker policy forbids pr-number",
        );
      }
    }
  }
});

test("ad-hoc-agent.yml gates branch push and PR open on can-publish, enforces exclude_paths, and uploads 7-day report artifact", () => {
  const wf = parseWorkflow(fs.readFileSync(WORKFLOW_PATH, "utf8"));
  const stageReposJob = wf.jobs["stage-context-repos"];
  assert.ok(stageReposJob, "stage-context-repos conditional job must exist");
  assert.match(stageReposJob.if, /context-repos != '\[\]'/u);
  assert.equal(stageReposJob.permissions["id-token"], "write");
  const mintCrossRepo = stageReposJob.steps.find((s) => s.id === "mint");
  assert.equal(mintCrossRepo.with.activity, "cross-repo-read");
  assert.ok(
    stageReposJob.steps.some((s) => s.uses === "$/.github/actions/delete-lane-token"),
    "stage-context-repos must revoke cross-repo read token before agent execution",
  );

  const pushJob = wf.jobs["push-ad-hoc-draft"];
  assert.match(pushJob.if, /needs\.resolve-ad-hoc\.outputs\.can-publish == 'true'/u);
  const pushEval = pushJob.steps.find((s) => s.id === "evaluate");
  assert.equal(pushEval.uses, "$/.github/actions/run-ad-hoc-agent-ops");
  assert.equal(
    pushEval.env.EXCLUDE_PATHS_JSON,
    "$" + "{{ needs.resolve-ad-hoc.outputs.exclude-paths }}",
  );

  const publishJob = wf.jobs["publish-ad-hoc-result"];
  const mintPrStep = publishJob.steps.find((s) => s.id === "mint");
  assert.match(mintPrStep.if, /needs\.resolve-ad-hoc\.outputs\.can-publish == 'true'/u);
  assert.match(mintPrStep.if, /needs\.push-ad-hoc-draft\.outputs\.pushed == 'true'/u);
  assert.equal(mintPrStep.with.activity, "open-pr");

  const publishStep = publishJob.steps.find((s) => s.id === "publish");
  assert.equal(
    publishStep.env.EXCLUDE_PATHS_JSON,
    "$" + "{{ needs.resolve-ad-hoc.outputs.exclude-paths }}",
  );
  assert.equal(publishStep.env.FINAL_REPORT, "true");

  const uploadStep = publishJob.steps.find(
    (s) => s.name === "Upload canonical ad-hoc report and evidence artifact",
  );
  assert.ok(uploadStep);
  assert.match(uploadStep.uses, /^actions\/upload-artifact@[0-9a-f]{40}$/u);
  assert.equal(uploadStep.with["retention-days"], 7);
});

test("ad-hoc-agent.yml renders valid options-json with capability tool-profile for readonly, draft-pr, and pr", () => {
  const wf = parseWorkflow(fs.readFileSync(WORKFLOW_PATH, "utf8"));
  const template = wf.jobs["run-ad-hoc-agent"].with["options-json"];
  const escapeGithubActionsSingleQuotedBackslashes = (expr) =>
    expr.replace(/'(?:''|[^'])*'/gu, (lit) => lit.replaceAll("\\", "\\\\"));
  const ghaRawTemplate = escapeGithubActionsSingleQuotedBackslashes(template);

  for (const [mode, harness, expectedProfile, expectedExport, expectedBlockOutsideReads] of [
    ["readonly", "claude-code", "readonly-inspect", false, true],
    ["draft-pr", "claude-code", "workspace-edit", true, true],
    ["pr", "codex", "workspace-edit", true, false],
    ["readonly", "gemini", "readonly-inspect", false, false],
  ]) {
    const rendered = evaluate(ghaRawTemplate, {
      github: { sha: "a".repeat(40) },
      needs: {
        "resolve-ad-hoc": {
          outputs: {
            mode,
            harness,
            "head-sha": "b".repeat(40),
            capability: "simplify-code",
            "context-artifact": "ctx-base",
          },
        },
        "stage-context-repos": {
          outputs: {
            "context-artifact": "",
          },
        },
      },
    });
    const parsed = JSON.parse(rendered);
    assert.equal(parsed["export-patch"], expectedExport);
    assert.equal(parsed["tool-profile"], expectedProfile);
    assert.equal(parsed["block-outside-reads"], expectedBlockOutsideReads);
    assert.equal(parsed.tools, undefined);
    assert.equal(parsed["allowed-tools"], undefined);
    assert.equal(parsed["disallowed-tools"], undefined);
  }
});
