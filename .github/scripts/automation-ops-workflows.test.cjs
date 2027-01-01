"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { evaluate, evaluateTemplate } = require("./actions-expression.cjs");
const { NO_GIT_CONFIG, commitFiles, git } = require("./git-fixtures.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { LISTED_PERSON, STANDARDS_DIR } = require("./trusted-list-fixture.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

async function loadEsm(relPath) {
  return await import(pathToFileURL(path.join(__dirname, relPath)).href);
}

function runSwitchMatrix(env) {
  const ghOut = path.join(makeTemporaryDirectory("switch-matrix-"), "out.txt");
  execFileSync("bash", [path.join(__dirname, "automation-pr-switch-matrix.sh")], {
    env: {
      PATH: process.env.PATH,
      GITHUB_OUTPUT: ghOut,
      ORG_ON: "true",
      CODE_PROV: "claude",
      SEC_PROV: "claude",
      SPEC_PROV: "claude",
      ...env,
    },
  });
  return fs.readFileSync(ghOut, "utf8");
}

test("automation-pr-switch-matrix.sh fails closed when METERED_API_KEYS_ENABLED is unset and enables only when METERED_ON=true", () => {
  const out = runSwitchMatrix({ REPO_ON: "true", HAS_CLAUDE_KEY: "true" });
  assert.match(out, /use-metered-api-keys=false/);
  assert.match(out, /code-has-primary-key=false/);

  const outMetered = runSwitchMatrix({
    REPO_ON: "true",
    METERED_ON: "true",
    HAS_CLAUDE_KEY: "true",
  });
  assert.match(outMetered, /use-metered-api-keys=true/);
  assert.match(outMetered, /code-has-primary-key=true/);

  const outRepoUnset = runSwitchMatrix({ REPO_ON: "" });
  assert.match(outRepoUnset, /all-ai-disabled=true/);
  assert.match(outRepoUnset, /"automationOff":true/);
});

test("automation-pr-switch-matrix.sh honors OPENAI_OFF for openai/codex stages without masking unknown providers as kill switch skips", () => {
  const out = runSwitchMatrix({
    REPO_ON: "true",
    OPENAI_OFF: "true",
    CODE_PROV: "openai",
    SEC_PROV: "codex",
    SPEC_PROV: "anthropic",
  });
  assert.match(out, /code-claude-disabled=true/);
  assert.match(out, /sec-claude-disabled=true/);
  assert.match(out, /spec-claude-disabled=false/);

  const unknownOut = runSwitchMatrix({
    REPO_ON: "true",
    CODE_PROV: "gemini-cli",
    SEC_PROV: "anthropic",
    SPEC_PROV: "anthropic",
  });
  assert.match(unknownOut, /code-claude-disabled=false/);
  assert.match(unknownOut, /sec-claude-disabled=false/);
});

function readyIssue(number, labels = []) {
  return {
    number,
    author: { __typename: "User", login: "member" },
    authorAssociation: "MEMBER",
    labels: { nodes: [{ name: "run:implement" }, ...labels] },
    issueFieldValues: { nodes: [{ name: "agent-ready", field: { name: "Work status" } }] },
    comments: { nodes: [] },
  };
}

test("implement-work-item queue fetch wires PAYLOAD_FILE and allocates labeled and manual work cleanly", async () => {
  const { fetchCandidateQueue } = await loadEsm("automation-work-queue.mjs");
  const { executeCommandAsync } = await import(
    pathToFileURL(path.join(__dirname, "../actions/run-automation-core/cli.ts")).href
  );
  const workflowText = fs.readFileSync(
    path.join(__dirname, "../workflows/implement-work-item.yml"),
    "utf8",
  );
  const workflowDoc = parseWorkflow(workflowText);
  const fetchStep = workflowDoc.jobs["select-work-slot"].steps.find(
    (step) => step.name === "Fetch candidate queue and WIP counts",
  );
  assert.ok(fetchStep);
  assert.equal(fetchStep.env?.PAYLOAD_FILE, `${"$"}{{ runner.temp }}/work-alloc-input.json`);
  assert.equal(fetchStep.env?.ALLOCATION_PAYLOAD, undefined);

  const tmpDir = makeTemporaryDirectory("work-queue-alloc-");
  const payloadFile = path.join(tmpDir, "work-alloc-input.json");
  const github = {
    rest: {
      pulls: {
        list: async () => ({
          data: [
            {
              number: 70,
              head: { ref: "automation/issue-101", repo: null },
              body: "Automated PR for issue",
              user: { login: "github-actions[bot]", type: "Bot" },
              draft: false,
            },
            {
              number: 71,
              head: { ref: "feat/human-wip", repo: null },
              body: "Human work",
              user: { login: "maintainer", type: "User" },
              author_association: "MEMBER",
              draft: true,
            },
          ],
        }),
      },
      issues: {
        get: async ({ issue_number }) => ({
          data: { number: issue_number, state: "open", labels: [] },
        }),
      },
      actions: {
        getWorkflowRun: async () => ({ data: { workflow_id: 1 } }),
        listWorkflowRuns: async () => ({ data: { workflow_runs: [] } }),
      },
    },
    graphql: async () => ({
      repository: {
        issue: {
          timelineItems: { nodes: [{ label: { name: "run:implement" }, actor: LISTED_PERSON }] },
        },
        issues: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [readyIssue(101), readyIssue(102), readyIssue(103, [{ name: "priority: high" }])],
        },
        pullRequests: {
          pageInfo: { hasNextPage: false },
          nodes: [
            { number: 70, closingIssuesReferences: { nodes: [] } },
            {
              number: 71,
              closingIssuesReferences: {
                nodes: [{ number: 102, repository: { nameWithOwner: "acme/demo" } }],
              },
            },
          ],
        },
      },
    }),
  };

  await fetchCandidateQueue({
    github,
    context: { repo: { owner: "acme", repo: "demo" }, runId: 500 },
    core: { info() {} },
    env: {
      EXPLICIT_ISSUE: "",
      IS_MANUAL_DISPATCH: "false",
      MAX_CONCURRENT: "2",
      STANDARDS_DIR,
      PAYLOAD_FILE: payloadFile,
    },
  });
  const allocRes = await executeCommandAsync({
    command: "allocate-wip-slots",
    workspaceDir: tmpDir,
    payloadFile,
  });
  assert.equal(allocRes.outputs["selected-issue"], "103");
  assert.equal(allocRes.outputs["slot-id"], "slot-2");

  const manualPayloadFile = path.join(tmpDir, "work-manual-input.json");
  await fetchCandidateQueue({
    github,
    context: { repo: { owner: "acme", repo: "demo" }, runId: 501 },
    core: { info() {} },
    env: {
      EXPLICIT_ISSUE: "205",
      IS_MANUAL_DISPATCH: "true",
      MAX_CONCURRENT: "2",
      STANDARDS_DIR,
      PAYLOAD_FILE: manualPayloadFile,
    },
  });
  const manualRes = await executeCommandAsync({
    command: "allocate-wip-slots",
    workspaceDir: tmpDir,
    payloadFile: manualPayloadFile,
  });
  assert.equal(manualRes.outputs["selected-issue"], "205");
  assert.equal(manualRes.outputs["slot-id"], "slot-2");
});

test("agent-stage-normalize-outputs.sh emits failure-class and stage telemetry keys matching _execute-agent.yml", () => {
  const tmpDir = makeTemporaryDirectory("normalize-outputs-");
  const scriptPath = path.join(__dirname, "agent-stage-normalize-outputs.sh");

  const adapterOut = path.join(tmpDir, "adapter-out.txt");
  execFileSync("bash", [scriptPath], {
    env: {
      PATH: process.env.PATH,
      GITHUB_OUTPUT: adapterOut,
      ADAPTER_STEP_OUTCOME: "success",
      ADAPTER_OUTCOME: "failure",
      ADAPTER_CLASS: "max-turns",
      ADAPTER_HANDOFF: "true",
      ADAPTER_HANDOFF_REASON: "quota",
      ADAPTER_RESETS: "2026-12-14T00:00:00Z",
      ADAPTER_TURNS: "12",
      ADAPTER_MODELS: "claude-sonnet-4-6",
      ADAPTER_CRED: "CLAUDE_CODE_OAUTH_TOKEN",
    },
  });
  const adapterText = fs.readFileSync(adapterOut, "utf8");
  assert.match(adapterText, /^outcome=failure$/mu);
  assert.match(adapterText, /^failure-class=max-turns$/mu);
  assert.match(adapterText, /^credential-resets=2026-12-14T00:00:00Z$/mu);
  assert.match(adapterText, /^turns-used=12$/mu);
  assert.match(adapterText, /^models-used=claude-sonnet-4-6$/mu);

  const claudeMissingSchemaOut = path.join(tmpDir, "claude-out.txt");
  execFileSync("bash", [scriptPath], {
    env: {
      PATH: process.env.PATH,
      GITHUB_OUTPUT: claudeMissingSchemaOut,
      CLAUDE_OUTCOME: "success",
      JSON_SCHEMA_FILE: "schema.json",
    },
  });
  const claudeText = fs.readFileSync(claudeMissingSchemaOut, "utf8");
  assert.match(claudeText, /^outcome=failure$/mu);
  assert.match(claudeText, /^failure-class=review-unposted$/mu);
});

test("review-pull-request.yml extracts selected path diffs with xargs -0 git diff instead of unsupported --pathspec-from-file", () => {
  const workflowText = fs.readFileSync(
    path.join(__dirname, "../workflows/_resolve-pr-context.yml"),
    "utf8",
  );
  const workflowDoc = parseWorkflow(workflowText);
  const extractStep = workflowDoc.jobs["resolve-pr-context"].steps.find(
    (step) => step.name === "Extract diff patches for selected paths",
  );
  assert.ok(extractStep?.run);
  assert.doesNotMatch(extractStep.run, /--pathspec-from-file/u);
  assert.match(extractStep.run, /xargs -0 -r -a "\$PATHS_FILE"/u);

  const tmpDir = makeTemporaryDirectory("pr-diff-xargs-");
  const repoDir = path.join(tmpDir, "repo");
  fs.mkdirSync(repoDir);
  const commitValue = (value) =>
    commitFiles(repoDir, {
      "src/keep file.ts": `export const a = ${value};\n`,
      "src/skip.ts": `export const b = ${value};\n`,
    });
  git(repoDir, "init", "-q", "-b", "main");
  const mergeBase = commitValue(1);
  const headSha = commitValue(2);

  const pathsFile = path.join(tmpDir, "paths.nul");
  const patchFile = path.join(tmpDir, "selected.patch");
  fs.writeFileSync(pathsFile, Buffer.from("src/keep file.ts\0", "utf8"));
  execFileSync("bash", ["-e", "-u", "-o", "pipefail", "-c", extractStep.run], {
    cwd: repoDir,
    env: {
      ...process.env,
      ...NO_GIT_CONFIG,
      MERGE_BASE: mergeBase,
      HEAD_SHA: headSha,
      PATHS_FILE: pathsFile,
      RENAMES_FILE: path.join(tmpDir, "none"),
      PATCH_FILE: patchFile,
    },
  });
  const patch = fs.readFileSync(patchFile, "utf8");
  assert.match(patch, /src\/keep file\.ts/u);
  assert.doesNotMatch(patch, /src\/skip\.ts/u);
});

test("reusable workflows never invoke .github/scripts directly from caller workspace and resolve via GITHUB_ACTION_PATH", () => {
  const wfDir = path.join(__dirname, "../workflows");
  const repoSelfTestHelpers = new Set(["_pr-test-contracts.yml"]);
  for (const entry of fs.readdirSync(wfDir)) {
    if (!entry.endsWith(".yml") || repoSelfTestHelpers.has(entry)) continue;
    const content = fs.readFileSync(path.join(wfDir, entry), "utf8");
    const doc = parseWorkflow(content);
    if (!doc.on?.workflow_call) continue;
    assert.doesNotMatch(
      content,
      /(?:^|\s)(?:node|bash)\s+\.github\/scripts\//mu,
      `${entry} must invoke bundled scripts through run-automation-script, never caller .github/scripts`,
    );
  }

  const tmpDir = makeTemporaryDirectory("action-path-payload-");
  const outFile = path.join(tmpDir, "out.txt");
  const payloadFile = path.join(tmpDir, "work-body-input.json");
  const automationAction = parseWorkflow(
    fs.readFileSync(path.join(__dirname, "../actions/run-automation-script/action.yml"), "utf8"),
  );
  const bashStep = automationAction.runs.steps.find((s) => s.id === "bash");
  assert.ok(bashStep?.run);
  execFileSync("bash", ["-c", bashStep.run], {
    cwd: tmpDir,
    env: {
      PATH: process.env.PATH,
      GITHUB_ACTION_PATH: path.join(__dirname, "../actions/run-automation-script"),
      GITHUB_OUTPUT: outFile,
      AUTOMATION_SCRIPT: "stage-workflow-payload:work-push-payload",
      NORMALIZE_INPUT: payloadFile,
      NORMALIZED_BODY_FILE: path.join(tmpDir, "body.md"),
      OUTPUT_DIR: tmpDir,
      PUSHED: "false",
    },
  });
  assert.match(fs.readFileSync(outFile, "utf8"), /^should-normalize=false$/mu);
});

test("_execute-agent.yml forwards sandbox and block-outside-reads inputs into invoke-agent-adapter", () => {
  const wf = parseWorkflow(
    fs.readFileSync(path.join(__dirname, "../workflows/_execute-agent.yml"), "utf8"),
  );
  const adapterStep = Object.values(wf.jobs)
    .flatMap((j) => j.steps || [])
    .find((s) => s.id === "adapter");
  assert.ok(adapterStep?.env, "expected adapter step env");
  assert.equal(adapterStep.env.AUTOMATION_INVOKE_SANDBOX, `\${{ steps.opts.outputs.sandbox }}`);
  assert.equal(
    adapterStep.env.AUTOMATION_INVOKE_BLOCK_OUTSIDE_READS,
    `\${{ steps.opts.outputs.block-outside-reads }}`,
  );
});

test("triage-work-item.yml should-invoke-investigation triggers on all as well as needs-exploration and needs-research", () => {
  const wf = parseWorkflow(
    fs.readFileSync(path.join(__dirname, "../workflows/triage-work-item.yml"), "utf8"),
  );
  const expr = wf.jobs["apply-triage"].outputs["should-invoke-investigation"];
  const run = (allowed, cmd) =>
    evaluate(expr, {
      steps: {
        apply: {
          outputs: { "investigation-chain-allowed": allowed, "investigation-command": cmd },
        },
      },
    });
  assert.equal(run("true", "needs-exploration"), true);
  assert.equal(run("true", "needs-research"), true);
  assert.equal(run("true", "all"), true);
  assert.equal(run("false", "all"), false);
  assert.equal(run("true", ""), false);
});

test("implement-work-item.yml skips cleanly on kill-switch and forwards workAdmission and WORK_STATUS_FIELD config", () => {
  const wf = parseWorkflow(
    fs.readFileSync(path.join(__dirname, "../workflows/implement-work-item.yml"), "utf8"),
  );
  const steps = wf.jobs["select-work-slot"].steps;
  for (const name of [
    "Download standards",
    "Fetch candidate queue and WIP counts",
    "Allocate WIP slot",
  ]) {
    const step = steps.find((s) => s.name === name);
    assert.ok(step, `missing step ${name}`);
    assert.equal(
      evaluate(step.if, {
        steps: {
          config: { outputs: { "stage-enabled": "true" } },
          mint: { outputs: { "skip-status": "skipped-kill-switch" } },
        },
      }),
      false,
      `${name} must skip on kill-switch`,
    );
    assert.equal(
      evaluate(step.if, {
        steps: {
          config: { outputs: { "stage-enabled": "true" } },
          mint: { outputs: { "skip-status": "" } },
        },
      }),
      true,
      `${name} must run when not kill-switched`,
    );
  }

  const fetchStep = steps.find((s) => s.name === "Fetch candidate queue and WIP counts");
  assert.notEqual(fetchStep.env.MAX_CONCURRENT, "4");
  assert.match(fetchStep.env.MAX_CONCURRENT, /work-admission-high-water/u);
  assert.equal(
    evaluate(fetchStep.env.MAX_CONCURRENT, {
      steps: {
        opts: { outputs: { "max-concurrent": "" } },
        config: {
          outputs: { "work-admission-enabled": "false", "work-admission-high-water": "2" },
        },
      },
    }),
    "4",
  );
  assert.equal(
    evaluate(fetchStep.env.MAX_CONCURRENT, {
      steps: {
        opts: { outputs: { "max-concurrent": "" } },
        config: { outputs: { "work-admission-enabled": "true", "work-admission-high-water": "2" } },
      },
    }),
    "2",
  );
  assert.match(fetchStep.env.CONWIP_ENABLED, /work-admission-enabled/u);
  assert.match(fetchStep.env.LOW_WATER, /work-admission-low-water/u);
  assert.match(fetchStep.env.HIGH_WATER, /work-admission-high-water/u);
  assert.match(fetchStep.env.BYPASS_LABELS, /work-admission-bypass-tags/u);
  assert.equal(fetchStep.env.WORK_STATUS_FIELD, `\${{ steps.work-status-field.outputs.value }}`);
  assert.equal(fetchStep.env.AUTOMATION_CONFIG_PATH, `\${{ steps.opts.outputs.config-path }}`);
  const stageWorkStep = steps.find((s) => s.id === "stage");
  assert.equal(stageWorkStep.env.AUTOMATION_CONFIG_PATH, `\${{ steps.opts.outputs.config-path }}`);

  const extractStep = steps.find((s) => s.id === "work-status-field");
  assert.ok(extractStep?.run);
  const runExtract = (configJson) => {
    const outFile = path.join(makeTemporaryDirectory("work-status-field-"), "out.txt");
    execFileSync("bash", ["-euo", "pipefail", "-c", extractStep.run], {
      env: { PATH: process.env.PATH, GITHUB_OUTPUT: outFile, CONFIG_JSON: configJson },
    });
    return fs.readFileSync(outFile, "utf8").trim();
  };
  assert.equal(runExtract('{"workTracking":{"statusField":"Status"}}'), "value=");
  assert.equal(runExtract('{"workTracking":{"statusField":"Work status"}}'), "value=Work status");
  assert.equal(runExtract('{"workTracking":{"statusField":"Stage"}}'), "value=Stage");
  assert.equal(runExtract("{}"), "value=");
});

test("explore.yml and research.yml honor kill-switch skip and research.yml stages trusted explore.md artifact", () => {
  for (const [file, runKey, agentJob] of [
    ["explore.yml", "run-explore", "explore-issue"],
    ["research.yml", "run-research", "research-issue"],
  ]) {
    const wf = parseWorkflow(fs.readFileSync(path.join(__dirname, "../workflows", file), "utf8"));
    const resolve = wf.jobs["resolve-config"];
    assert.equal(resolve.outputs["skip-status"], `\${{ steps.mint.outputs.skip-status }}`);
    const stageStep = resolve.steps.find((s) => s.id === "stage");
    assert.equal(
      evaluate(stageStep.if, {
        steps: {
          plan: { outputs: { [runKey]: "true" } },
          mint: { outputs: { "skip-status": "skipped-kill-switch" } },
        },
      }),
      false,
      `${file}: stage must skip on kill-switch`,
    );
    assert.equal(
      evaluate(wf.jobs[agentJob].if, {
        needs: {
          "resolve-config": {
            outputs: {
              [runKey]: "true",
              "existing-fix-pivot": "false",
              "skip-status": "skipped-kill-switch",
            },
          },
        },
      }),
      false,
      `${file}: ${agentJob} must skip on kill-switch`,
    );
    assert.equal(
      evaluate(wf.jobs["publish-investigation"].if.replace("always() && !cancelled()", "true"), {
        needs: {
          "resolve-config": { outputs: { enabled: "true", "skip-status": "skipped-kill-switch" } },
        },
      }),
      false,
      `${file}: publish-investigation must skip on kill-switch`,
    );
    const pubMint = wf.jobs["publish-investigation"].steps.find((s) => s.id === "mint");
    assert.equal(pubMint.with["allow-kill-switch-skip"], "true");
    const pubStep = wf.jobs["publish-investigation"].steps.find((s) => s.id === "publish");
    assert.equal(
      evaluate(pubStep.if, {
        steps: { mint: { outputs: { "skip-status": "skipped-kill-switch" } } },
      }),
      false,
    );
  }

  const research = parseWorkflow(
    fs.readFileSync(path.join(__dirname, "../workflows/research.yml"), "utf8"),
  );
  assert.equal(
    research.jobs["resolve-config"].steps.find((s) => s.id === "explore-artifact"),
    undefined,
    "research.yml must delegate explore.md staging to collect-investigation-context / downloadIssueArtifacts instead of inline jq",
  );
  assert.equal(
    research.jobs["resolve-config"].outputs["context-artifact"],
    `\${{ steps.stage.outputs.artifact-name }}`,
  );
  const collectAction = parseWorkflow(
    fs.readFileSync(
      path.join(__dirname, "../actions/collect-investigation-context/action.yml"),
      "utf8",
    ),
  );
  const stageActionStep = collectAction.runs.steps.find((s) => s.id === "stage");
  assert.equal(stageActionStep.env.INVESTIGATION_MODE, `\${{ inputs.mode }}`);
  assert.equal(stageActionStep.env.GH_ARTIFACTS_DISABLED, `\${{ env.GH_ARTIFACTS_DISABLED }}`);
});

test("ad-hoc-agent.yml supports pr mode, hold option via env, and FALLBACK_AGENT_CREDENTIAL", () => {
  const wf = parseWorkflow(
    fs.readFileSync(path.join(__dirname, "../workflows/ad-hoc-agent.yml"), "utf8"),
  );
  assert.ok(Object.keys(wf.on.workflow_call.inputs).length <= 7);
  assert.ok(Object.hasOwn(wf.on.workflow_call.secrets, "AGENT_CREDENTIAL"));
  assert.ok(Object.hasOwn(wf.on.workflow_call.secrets, "FALLBACK_AGENT_CREDENTIAL"));
  assert.equal(
    wf.jobs["run-ad-hoc-agent"].secrets.FALLBACK_CLAUDE_CODE_OAUTH_TOKEN,
    `\${{ secrets.FALLBACK_AGENT_CREDENTIAL || secrets.FALLBACK_CLAUDE_CODE_OAUTH_TOKEN }}`,
  );

  const stageExpr = wf.jobs["run-ad-hoc-agent"].with.stage;
  for (const [mode, expected] of [
    ["readonly", "ad-hoc"],
    ["draft-pr", "ad-hoc-draft"],
    ["pr", "ad-hoc-draft"],
  ]) {
    assert.equal(
      evaluate(stageExpr, { needs: { "resolve-ad-hoc": { outputs: { mode } } } }),
      expected,
      `mode=${mode}`,
    );
  }
  const pushIf = wf.jobs["push-ad-hoc-draft"].if.replace("!cancelled()", "true");
  for (const [mode, canPublish, expected] of [
    ["pr", "true", true],
    ["draft-pr", "true", true],
    ["readonly", "true", false],
    ["pr", "false", false],
  ]) {
    assert.equal(
      evaluate(pushIf, {
        needs: {
          "resolve-ad-hoc": { outputs: { "can-publish": canPublish, mode } },
          "run-ad-hoc-agent": { outputs: { "patch-artifact": "patch.diff" } },
        },
      }),
      expected,
    );
  }
  const prepareStep = wf.jobs["resolve-ad-hoc"].steps.find((s) => s.id === "prepare");
  const publishStep = wf.jobs["publish-ad-hoc-result"].steps.find((s) => s.id === "publish");
  assert.equal(prepareStep.env.OPTIONS_JSON, `\${{ inputs.options-json }}`);
  assert.equal(
    wf.jobs["resolve-ad-hoc"].outputs.hold,
    `\${{ steps.named-issues.outputs.hold || steps.prepare.outputs.hold || 'false' }}`,
  );
  assert.equal(publishStep.env.HOLD, `\${{ needs.resolve-ad-hoc.outputs.hold }}`);
  assert.equal(publishStep.env.ISSUE_ARTIFACT_REF, `\${{ inputs.issue-artifact-ref }}`);
  assert.equal(
    wf.jobs["resolve-ad-hoc"].outputs["closes-issue"],
    `\${{ steps.prepare.outputs.closes-issue }}`,
  );
  assert.equal(publishStep.env.CLOSES_ISSUE, `\${{ needs.resolve-ad-hoc.outputs.closes-issue }}`);
});

test("unblock-pull-request.yml enforces non-public budget-tier guard and passes an explicit round limit on", () => {
  const { evaluateUnblockGate } = require("./automation-unblock-resolve-pr.mjs");
  const wf = parseWorkflow(
    fs.readFileSync(path.join(__dirname, "../workflows/unblock-pull-request.yml"), "utf8"),
  );
  const gateStep = wf.jobs["resolve-unblock"].steps.find((s) => s.id === "gate");
  assert.equal(gateStep?.with?.operation, "unblock:validate-gate");
  assert.equal(
    gateStep.env.BUDGET_TIER,
    `${"$"}{{ needs.resolve-pr.outputs.budget-tier || steps.opts.outputs.budget-tier }}`,
  );
  const runs = ({ eventName, visibility, budgetTier }) =>
    evaluateUnblockGate({
      prNumber: "42",
      eventName,
      verifyProceed: eventName === "workflow_dispatch" ? "true" : "false",
      repoVisibility: visibility,
      budgetTier,
    }).proceed;
  assert.equal(
    runs({ eventName: "workflow_run", visibility: "private", budgetTier: "tier-1-overflow" }),
    false,
  );
  assert.equal(
    runs({ eventName: "workflow_run", visibility: "private", budgetTier: "pause" }),
    false,
  );
  assert.equal(
    runs({ eventName: "workflow_run", visibility: "private", budgetTier: "tier-0-ghec" }),
    true,
  );
  assert.equal(runs({ eventName: "workflow_run", visibility: "private", budgetTier: "" }), true);
  assert.equal(
    runs({ eventName: "workflow_run", visibility: "public", budgetTier: "tier-1-overflow" }),
    true,
  );
  assert.equal(
    runs({ eventName: "workflow_dispatch", visibility: "private", budgetTier: "tier-1-overflow" }),
    true,
  );

  const collectStep = wf.jobs["resolve-unblock"].steps.find((s) => s.id === "collect");
  const renderMaxRounds = (explicit) =>
    JSON.parse(
      evaluate(collectStep.with["options-json"], {
        needs: { "resolve-pr": { outputs: { "head-sha": "" } } },
        steps: {
          config: { outputs: { "stage-enabled": "true", "reviewers-trusted-bots": "[]" } },
          opts: { outputs: { "max-rounds": explicit } },
        },
      }),
    )["max-rounds"];
  assert.equal(renderMaxRounds(""), "");
  assert.equal(renderMaxRounds("4"), "4");
});

test("unblock-pull-request.yml skips resolve-pr for an explicit pull request without bypassing the lane, trigger, or budget guards", () => {
  const { REVIEW_CALLER_PATH } = require("#automation-core/code-hosting");
  const { evaluateUnblockGate } = require("./automation-unblock-resolve-pr.mjs");
  const read = (file) =>
    parseWorkflow(fs.readFileSync(path.join(__dirname, "../workflows", file), "utf8"));
  const wf = read("unblock-pull-request.yml");
  const lanesOn = { AUTOMATION_LANES_ENABLED: "true", AUTOMATION_LANES_REPO_ENABLED: "true" };
  const context = ({
    eventName = "workflow_run",
    runEvent = "pull_request",
    runPath = ".github/workflows/pr-require-checks.yml",
    visibility = "private",
    prNumber = "42",
    proceed = "false",
    budgetTier = "",
    resolvePr = { result: "skipped", outputs: { "pr-number": "", "budget-tier": "" } },
    vars = lanesOn,
  } = {}) => ({
    github: {
      event_name: eventName,
      event: { repository: { visibility }, workflow_run: { event: runEvent, path: runPath } },
    },
    inputs: { "pr-number": prNumber, "verify-proceed": proceed, "options-json": "{}" },
    needs: { "resolve-pr": resolvePr },
    steps: { opts: { outputs: { "budget-tier": budgetTier } } },
    vars,
  });
  const resolvesPr = (overrides) => Boolean(evaluate(wf.jobs["resolve-pr"].if, context(overrides)));
  const job = wf.jobs["resolve-unblock"];
  const gateStep = job.steps.find((s) => s.id === "gate");
  const unblocks = (overrides) => {
    const ctx = context(overrides);
    if (!evaluate(job.if, ctx)) return false;
    return evaluateUnblockGate({
      prNumber: evaluateTemplate(gateStep.env.PR_NUMBER, ctx),
      eventName: evaluateTemplate(gateStep.env.EVENT_NAME, ctx),
      verifyProceed: evaluateTemplate(gateStep.env.VERIFY_PROCEED, ctx),
      repoVisibility: evaluateTemplate(gateStep.env.REPO_VISIBILITY, ctx),
      budgetTier: evaluateTemplate(gateStep.env.BUDGET_TIER, ctx),
    }).proceed;
  };

  assert.equal(resolvesPr({}), false, "an explicit pull request needs no resolve-pr runner");
  for (const runEvent of ["workflow_run", "workflow_dispatch", "pull_request"]) {
    const review = { prNumber: "", runEvent, runPath: REVIEW_CALLER_PATH };
    assert.equal(resolvesPr(review), true, runEvent);
    assert.equal(resolvesPr({ ...review, vars: {} }), false, runEvent);
    const stopped = { ...lanesOn, WORKFLOWS_DISABLED: "true" };
    assert.equal(resolvesPr({ ...review, vars: stopped }), false, runEvent);
  }
  assert.equal(resolvesPr({ prNumber: "", runEvent: "merge_group" }), true);
  assert.equal(resolvesPr({ prNumber: "", runEvent: "merge_group", vars: {} }), false);
  assert.equal(resolvesPr({ prNumber: "", runEvent: "pull_request" }), false);
  assert.equal(
    resolvesPr({ prNumber: "", eventName: "workflow_dispatch", proceed: "true" }),
    false,
  );

  assert.equal(unblocks({ budgetTier: "tier-0-ghec" }), true);
  assert.equal(unblocks({ budgetTier: "" }), true);
  assert.equal(unblocks({}), true);
  assert.equal(unblocks({ budgetTier: "tier-1-overflow" }), false, "budget guard holds");
  assert.equal(unblocks({ budgetTier: "pause" }), false, "budget guard holds");
  assert.equal(unblocks({ visibility: "public", budgetTier: "pause" }), true);
  assert.equal(unblocks({ vars: {} }), false, "lane switches hold");
  assert.equal(unblocks({ vars: { AUTOMATION_LANES_ENABLED: "true" } }), false);
  assert.equal(unblocks({ eventName: "workflow_dispatch" }), false, "unverified manual run");
  assert.equal(unblocks({ eventName: "workflow_dispatch", proceed: "true" }), true);
  assert.equal(unblocks({ eventName: "schedule" }), false);
  assert.equal(unblocks({ prNumber: "" }), false);
  assert.equal(unblocks({ prNumber: "0" }), false, "zero PR number rejected");
  assert.equal(unblocks({ prNumber: "42;evil" }), false, "non-integer PR number rejected");
  const resolver = read("_unblock-resolve-pr.yml");
  const unblocksAfter = (result, prNumber) => {
    const resolve = { result, outputs: { "pr-number": prNumber } };
    const template = resolver.on.workflow_call.outputs["pr-number"].value;
    const outputs = { "pr-number": evaluateTemplate(template, { jobs: { resolve } }) };
    return unblocks({ prNumber: "", resolvePr: { result, outputs } });
  };
  assert.equal(unblocksAfter("success", "42"), true);
  assert.equal(unblocksAfter("success", ""), false);
  assert.equal(unblocksAfter("failure", "42"), false, "a failed resolver names no pull request");
  assert.equal(unblocksAfter("cancelled", "42"), false, "a cancelled resolver names none");

  const coalesced = `\${{ inputs.pr-number || needs.resolve-pr.outputs.pr-number }}`;
  assert.equal(
    evaluateTemplate(job.concurrency.group, {
      ...context({ eventName: "workflow_run", prNumber: "42" }),
      github: { ...context().github, run_id: 99 },
    }),
    "pull-request-unblocking-pr-42",
  );
  assert.equal(
    evaluateTemplate(job.concurrency.group, {
      ...context({ eventName: "workflow_dispatch", prNumber: "42", proceed: "true" }),
      github: { ...context({ eventName: "workflow_dispatch" }).github, run_id: 99 },
    }),
    "pull-request-unblocking-pr-42",
  );
  assert.equal(
    evaluateTemplate(job.concurrency.group, {
      ...context({ eventName: "workflow_dispatch", prNumber: "42", proceed: "false" }),
      github: { ...context({ eventName: "workflow_dispatch" }).github, run_id: 99 },
    }),
    "pull-request-unblocking-pr-42-refused-99",
  );
  assert.equal(
    evaluateTemplate(job.concurrency.group, {
      ...context({ eventName: "schedule", prNumber: "42", proceed: "false" }),
      github: { ...context({ eventName: "schedule" }).github, run_id: 99 },
    }),
    "pull-request-unblocking-pr-42-refused-99",
  );
  assert.equal(gateStep.env.PR_NUMBER, coalesced);
  assert.equal(job.outputs["pr-number"], `\${{ steps.gate.outputs.pr-number }}`);
  assert.equal(job.outputs["entity-id"], `\${{ steps.gate.outputs.pr-number }}`);
  const gateIdx = job.steps.indexOf(gateStep);
  const later = JSON.stringify(job.steps.slice(gateIdx + 1));
  assert.doesNotMatch(later, /needs\.resolve-pr\.outputs\.pr-number|inputs\.pr-number/u);
  for (const stepId of [
    "config",
    "trace",
    "mint",
    "standards",
    "collect",
    "evaluate",
    "finalize",
  ]) {
    const step = job.steps.find((s) => s.id === stepId);
    assert.match(step.if, /steps\.gate\.outputs\.enabled == 'true'/u, `${stepId} gated on gate`);
  }

  for (const [jobId, downstream] of Object.entries(wf.jobs)) {
    if (jobId === "resolve-pr") continue;
    assert.match(
      String(downstream.if ?? ""),
      /\b(?:always|cancelled)\(\)/u,
      `${jobId} depends transitively on skippable resolve-pr and must override implicit success()`,
    );
  }
  assert.equal(
    wf.jobs["unblock-pr"].if,
    `\${{ !cancelled() && needs.resolve-unblock.result == 'success' && needs.resolve-unblock.outputs.eligible == 'true' }}`,
  );

  for (const [file, jobId] of [
    ["unblock-pull-request.yml", "resolve-pr"],
    ["unblock-pull-request.yml", "resolve-unblock"],
    ["_unblock-resolve-pr.yml", "resolve"],
  ]) {
    assert.equal(read(file).jobs[jobId].permissions["pull-requests"], "read", `${file} ${jobId}`);
  }
});

test("unblock-pull-request.yml hands the failed test merge and its base commit from the resolver to the collector", () => {
  const read = (file) =>
    parseWorkflow(fs.readFileSync(path.join(__dirname, "../workflows", file), "utf8"));
  const collected = (resolved, options) => {
    const resolver = read("_unblock-resolve-pr.yml");
    const action = read("../actions/run-github-operation/action.yml");
    const scriptStep = action.runs.steps.find(({ uses }) =>
      uses?.startsWith("actions/github-script@"),
    );
    const actionOutputs = Object.fromEntries(
      Object.entries(action.outputs).map(([name, { value }]) => [
        name,
        evaluateTemplate(value, { steps: { [scriptStep.id]: { outputs: resolved } } }),
      ]),
    );
    const jobOutputs = Object.fromEntries(
      Object.entries(resolver.jobs.resolve.outputs).map(([name, template]) => [
        name,
        evaluateTemplate(template, { steps: { "resolve-pr": { outputs: actionOutputs } } }),
      ]),
    );
    const outputs = Object.fromEntries(
      Object.entries(resolver.on.workflow_call.outputs).map(([name, { value }]) => [
        name,
        evaluateTemplate(value, { jobs: { resolve: { result: "success", outputs: jobOutputs } } }),
      ]),
    );
    const steps = read("unblock-pull-request.yml").jobs["resolve-unblock"].steps;
    const template = steps.find(({ id }) => id === "collect").with["options-json"];
    const payload = evaluate(template, {
      needs: { "resolve-pr": { outputs } },
      steps: { config: { outputs: {} }, opts: { outputs: options } },
    });
    const { "failed-head-sha": failed, "merge-group-base-sha": base } = JSON.parse(payload);
    return { failed, base };
  };
  const resolved = { "pr-number": "255", "head-sha": "queue", "merge-group-base-sha": "base" };
  assert.deepEqual(collected(resolved, { "failed-head-sha": "queue" }), {
    failed: "queue",
    base: "base",
  });
  assert.deepEqual(
    collected({}, { "failed-head-sha": "given", "merge-group-base-sha": "given-base" }),
    { failed: "given", base: "given-base" },
  );
});

test("admit-work-items.yml keeps issues: read and promotes admitted items", () => {
  const admit = parseWorkflow(
    fs.readFileSync(path.join(__dirname, "../workflows/admit-work-items.yml"), "utf8"),
  );
  assert.equal(admit.jobs["admit-work-items"].permissions.issues, "read");
  const promoteStep = admit.jobs["admit-work-items"].steps.find((s) => s.id === "promote");
  assert.ok(promoteStep, "admit-work-items.yml must include promote step");
  assert.equal(promoteStep.with.operation, "admission:promote-admitted");
  assert.equal(promoteStep.with["github-token"], `\${{ steps.mint.outputs.token }}`);
  assert.equal(promoteStep.env.ADMITTED_IDS_JSON, `\${{ steps.evaluate.outputs.admitted-ids }}`);
  assert.equal(promoteStep.env.AUTOMATION_CONFIG_PATH, `\${{ steps.opts.outputs.config-path }}`);
  const runsPromote = ({ enabled = "true", skip = "", count = "1", token = "tok" }) =>
    evaluate(promoteStep.if, {
      steps: {
        config: { outputs: { "stage-enabled": enabled } },
        mint: { outputs: { "skip-status": skip, token } },
        evaluate: { outputs: { "admitted-count": count } },
      },
    });
  assert.equal(runsPromote({}), true);
  assert.equal(runsPromote({ count: "0" }), false);
  assert.equal(runsPromote({ count: "" }), false);
  assert.equal(runsPromote({ token: "" }), false);
  assert.equal(runsPromote({ skip: "skipped-kill-switch" }), false);
  assert.equal(runsPromote({ enabled: "false" }), false);
});
