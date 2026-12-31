"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { ACTIONS_DIR, REPO_ROOT, walkFiles } = require("./github-module-graph.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const WORKFLOWS_DIR = path.join(REPO_ROOT, ".github", "workflows");
const MAX_ARTIFACT_RETENTION_DAYS = 30;
const MAX_EVIDENCE_RETENTION_DAYS = 90;

const expr = (body) => `\${{ ${body} }}`;

const ALLOWLISTED_RETENTION_EXPRESSIONS = new Map([
  [
    ".github/workflows/maintenance-delete-stale-branches.yml#delete-stale-branches",
    expr("inputs.ledger-retention-days"),
  ],
  [
    ".github/actions/publish-stage-telemetry/action.yml",
    expr("steps.stage.outputs.retention-days"),
  ],
  [".github/actions/publish-evidence/action.yml", expr("steps.stage.outputs.retention-days")],
]);

const LLM_SECRET_NAMES = Object.freeze([
  "AGENT_CREDENTIAL",
  "FALLBACK_AGENT_CREDENTIAL",
  "ANTHROPIC_API_KEY",
  "CLAUDE_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "FALLBACK_CLAUDE_CODE_OAUTH_TOKEN",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "CODEX_AUTH_JSON",
]);
const LLM_SECRET_NAME_RE = new RegExp(`^(?:[A-Z0-9]+_)*(?:${LLM_SECRET_NAMES.join("|")})$`, "u");
const LLM_SECRET_REF_RE = new RegExp(
  `\\b(?:[A-Z0-9]+_)*(?:${LLM_SECRET_NAMES.join("|")})\\b`,
  "gu",
);

const LLM_CAPABLE_WORKFLOWS = new Set([
  "_execute-agent.yml",
  "_automation-command-label.yml",
  "_automation-gardening-schedule.yml",
  "_automation-issue-triage.yml",
  "_automation-pull-request-unblock.yml",
  "_automation-work-implement.yml",
  "_partitioned-agent-stage.yml",
  "_resolve-pr-context.yml",
  "ad-hoc-agent.yml",
  "explore.yml",
  "implement-work-item.yml",
  "maintenance-run-review-evals.yml",
  "on-ad-hoc-agent.yml",
  "on-automation-event.yml",
  "on-command-label.yml",
  "on-pull-request-review.yml",
  "research.yml",
  "review-pull-request.yml",
  "run-automations.yml",
  "run-mutation-tests.yml",
  "scan-architecture.yml",
  "simplify-code.yml",
  "tidy-code.yml",
  "triage-work-item.yml",
  "unblock-pull-request.yml",
]);

const LLM_STEP_JOBS = new Set([
  "_execute-agent.yml#run-agent",
  "_resolve-pr-context.yml#resolve-pr-context",
  "maintenance-run-review-evals.yml#run-live-review-evals",
]);

function listWorkflowFiles() {
  return fs
    .readdirSync(WORKFLOWS_DIR)
    .filter((file) => file.endsWith(".yml") || file.endsWith(".yaml"))
    .sort()
    .map((file) => path.join(WORKFLOWS_DIR, file));
}

function listActionFiles() {
  return walkFiles(ACTIONS_DIR, { skipDirs: new Set(["node_modules", ".git", "fixtures"]) }).filter(
    (file) => path.basename(file) === "action.yml",
  );
}

function readYaml(file) {
  return parseWorkflow(fs.readFileSync(file, "utf8"));
}

function flattenSteps(steps) {
  return (steps ?? []).flatMap((step) => step?.parallel ?? [step]);
}

function isBoundedRetentionInteger(value) {
  if (typeof value === "number") {
    return Number.isInteger(value) && value >= 1 && value <= MAX_ARTIFACT_RETENTION_DAYS;
  }
  if (typeof value === "string" && /^[1-9][0-9]*$/u.test(value.trim())) {
    const parsed = Number.parseInt(value.trim(), 10);
    return parsed >= 1 && parsed <= MAX_ARTIFACT_RETENTION_DAYS;
  }
  return false;
}

function isValidRetentionDays(label, value, doc) {
  if (isBoundedRetentionInteger(value)) return true;
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (ALLOWLISTED_RETENTION_EXPRESSIONS.get(label) !== trimmed) return false;
  if (label === ".github/workflows/maintenance-delete-stale-branches.yml#delete-stale-branches") {
    return isBoundedRetentionInteger(
      doc?.on?.workflow_call?.inputs?.["ledger-retention-days"]?.default,
    );
  }
  if (label === ".github/actions/publish-stage-telemetry/action.yml") {
    const stageStep = flattenSteps(doc?.runs?.steps).find((step) => step?.id === "stage");
    return isBoundedRetentionInteger(stageStep?.env?.RETENTION_DAYS);
  }
  if (label === ".github/actions/publish-evidence/action.yml") {
    const schemaFile = path.join(REPO_ROOT, "schemas", "v1", "automation.schema.json");
    const { minimum, maximum } = JSON.parse(fs.readFileSync(schemaFile, "utf8")).properties.evidence
      .properties.retentionDays;
    return minimum >= 1 && maximum <= MAX_EVIDENCE_RETENTION_DAYS;
  }
  return false;
}

function delegatesToLlmWorkflow(usesRef) {
  const ref = String(usesRef ?? "");
  const match = /\.github\/workflows\/([^/@]+\.ya?ml)(?:@|$)/u.exec(ref);
  return match !== null && LLM_CAPABLE_WORKFLOWS.has(match[1]);
}

function findLlmSecretHits(value) {
  if (value === undefined || value === null) return [];
  return [...new Set([...JSON.stringify(value).matchAll(LLM_SECRET_REF_RE)].map((m) => m[0]))];
}

function collectJobSecretViolations({ fileName, rel, isLlmWorkflow, jobId, job }) {
  const violations = [];
  const isAllowedAgentJob =
    isLlmWorkflow &&
    (LLM_STEP_JOBS.has(`${fileName}#${jobId}`) || delegatesToLlmWorkflow(job?.uses));
  if (job?.secrets === "inherit" && !isAllowedAgentJob) {
    violations.push(`${rel}#${jobId} uses secrets: inherit on a non-LLM-delegating job`);
  }
  const hits = findLlmSecretHits(job);
  if (hits.length === 0) return violations;
  if (!isLlmWorkflow) {
    violations.push(
      `${rel}#${jobId} references LLM secret(s) in a zero-LLM workflow: ${hits.join(", ")}`,
    );
  } else if (!isAllowedAgentJob) {
    violations.push(
      `${rel}#${jobId} is a non-agent job but references LLM secret(s): ${hits.join(", ")}`,
    );
  }
  return violations;
}

function collectWorkflowSecretViolationsFromDoc({ fileName, rel, doc }) {
  const isLlmWorkflow = LLM_CAPABLE_WORKFLOWS.has(fileName);
  const violations = [];
  if (!isLlmWorkflow) {
    const badDeclared = Object.keys(doc.on?.workflow_call?.secrets ?? {}).filter((name) =>
      LLM_SECRET_NAME_RE.test(name),
    );
    if (badDeclared.length > 0) {
      violations.push(
        `${rel} declares LLM secret(s) on a zero-LLM workflow: ${badDeclared.join(", ")}`,
      );
    }
  }
  const envHits = findLlmSecretHits(doc.env);
  if (envHits.length > 0) {
    violations.push(`${rel} references LLM secret(s) in workflow-level env: ${envHits.join(", ")}`);
  }
  for (const [jobId, job] of Object.entries(doc.jobs ?? {})) {
    violations.push(...collectJobSecretViolations({ fileName, rel, isLlmWorkflow, jobId, job }));
  }
  return violations;
}

test("every actions/upload-artifact step across workflows and composite actions sets bounded retention-days", () => {
  const violations = [];
  const checkSteps = (label, steps, doc) => {
    for (const step of flattenSteps(steps)) {
      if (!String(step?.uses ?? "").startsWith("actions/upload-artifact@")) continue;
      const retention = step?.with?.["retention-days"];
      if (!isValidRetentionDays(label, retention, doc)) {
        violations.push(
          `${label} (${step.name ?? step.id ?? "unnamed"}): invalid or missing retention-days=${JSON.stringify(retention)} (must be integer 1..${MAX_ARTIFACT_RETENTION_DAYS} or allowlisted bounded expression)`,
        );
      }
    }
  };

  for (const wfPath of listWorkflowFiles()) {
    const rel = path.relative(REPO_ROOT, wfPath).replaceAll("\\", "/");
    const doc = readYaml(wfPath);
    for (const [jobId, job] of Object.entries(doc.jobs ?? {})) {
      checkSteps(`${rel}#${jobId}`, job?.steps, doc);
    }
  }
  for (const actionPath of listActionFiles()) {
    const rel = path.relative(REPO_ROOT, actionPath).replaceAll("\\", "/");
    const doc = readYaml(actionPath);
    checkSteps(rel, doc.runs?.steps, doc);
  }

  assert.deepEqual(
    violations,
    [],
    `actions/upload-artifact steps must declare explicit retention-days (1..${MAX_ARTIFACT_RETENTION_DAYS}) instead of defaulting to 90 days:\n${violations.join("\n")}`,
  );
});

test("zero-LLM workflows and non-agent jobs never declare, inherit, or reference LLM credential secrets", () => {
  const violations = listWorkflowFiles().flatMap((wfPath) =>
    collectWorkflowSecretViolationsFromDoc({
      fileName: path.basename(wfPath),
      rel: path.relative(REPO_ROOT, wfPath).replaceAll("\\", "/"),
      doc: readYaml(wfPath),
    }),
  );
  assert.deepEqual(violations, [], `zero-LLM secret boundary violated:\n${violations.join("\n")}`);
});

test("secret and retention boundary guards catch role-prefixed secrets, workflow env, secrets: inherit, and arbitrary retention expressions", () => {
  const syntheticViolations = collectWorkflowSecretViolationsFromDoc({
    fileName: "run-checks.yml",
    rel: ".github/workflows/run-checks.yml",
    doc: {
      on: { workflow_call: { secrets: { REVIEWS_CLAUDE_CODE_OAUTH_TOKEN: { required: false } } } },
      env: { TOKEN: expr("secrets.AUTOMATIONS_OPENAI_API_KEY") },
      jobs: {
        lint: {
          steps: [
            { env: { TOKEN: expr("secrets.EVALS_CLAUDE_CODE_OAUTH_TOKEN") }, run: "echo ok" },
          ],
        },
        delegate: { uses: "$/.github/workflows/other-zero-llm.yml", secrets: "inherit" },
      },
    },
  });
  assert.equal(syntheticViolations.length, 4);
  assert.match(syntheticViolations[0], /REVIEWS_CLAUDE_CODE_OAUTH_TOKEN/u);
  assert.match(syntheticViolations[1], /workflow-level env: AUTOMATIONS_OPENAI_API_KEY/u);
  assert.match(syntheticViolations[2], /EVALS_CLAUDE_CODE_OAUTH_TOKEN/u);
  assert.match(syntheticViolations[3], /secrets: inherit/u);

  assert.equal(
    isValidRetentionDays(".github/workflows/example.yml#job", expr("inputs.unbounded"), {}),
    false,
  );
  assert.equal(isValidRetentionDays(".github/workflows/example.yml#job", 90, {}), false);
  assert.equal(isValidRetentionDays(".github/workflows/example.yml#job", 7, {}), true);
});
