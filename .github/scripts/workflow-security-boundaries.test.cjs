"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { ACTIONS_DIR, REPO_ROOT, walkFiles } = require("./github-module-graph.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const WORKFLOWS_DIR = path.join(REPO_ROOT, ".github", "workflows");
const MAX_ARTIFACT_RETENTION_DAYS = 30;
const RETENTION_EXPRESSION_RE = /^\$\{\{\s*[^}]+\s*\}\}$/u;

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
const LLM_SECRET_RE = new RegExp(`\\b(?:${LLM_SECRET_NAMES.join("|")})\\b`, "gu");

const LLM_CAPABLE_WORKFLOWS = new Set([
  "_execute-agent.yml",
  "_partitioned-agent-stage.yml",
  "_resolve-pr-context.yml",
  "ad-hoc-agent.yml",
  "explore.yml",
  "implement-work-item.yml",
  "maintenance-run-review-evals.yml",
  "on-pull-request-review.yml",
  "on-pull-request-unblock.yml",
  "on-work-implement.yml",
  "research.yml",
  "review-pull-request.yml",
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
  return walkFiles(ACTIONS_DIR, {
    skipDirs: new Set(["node_modules", ".git", "fixtures"]),
  }).filter((file) => path.basename(file) === "action.yml");
}

function readYaml(file) {
  return parseWorkflow(fs.readFileSync(file, "utf8"));
}

function flattenSteps(steps) {
  return (steps ?? []).flatMap((step) => step?.parallel ?? [step]);
}

function isValidRetentionDays(value) {
  if (typeof value === "number") {
    return Number.isInteger(value) && value >= 1 && value <= MAX_ARTIFACT_RETENTION_DAYS;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^[1-9][0-9]*$/u.test(trimmed)) {
      const parsed = Number.parseInt(trimmed, 10);
      return parsed >= 1 && parsed <= MAX_ARTIFACT_RETENTION_DAYS;
    }
    return RETENTION_EXPRESSION_RE.test(trimmed);
  }
  return false;
}

function delegatesToLlmWorkflow(usesRef) {
  const ref = String(usesRef ?? "");
  const match = /\.github\/workflows\/([^/@]+\.ya?ml)(?:@|$)/u.exec(ref);
  return match !== null && LLM_CAPABLE_WORKFLOWS.has(match[1]);
}

test("every actions/upload-artifact step across workflows and composite actions sets bounded retention-days", () => {
  const violations = [];
  const checkSteps = (label, steps) => {
    for (const step of flattenSteps(steps)) {
      if (!String(step?.uses ?? "").startsWith("actions/upload-artifact@")) continue;
      const retention = step?.with?.["retention-days"];
      if (!isValidRetentionDays(retention)) {
        violations.push(
          `${label} (${step.name ?? step.id ?? "unnamed"}): invalid or missing retention-days=${JSON.stringify(retention)} (must be integer 1..${MAX_ARTIFACT_RETENTION_DAYS} or explicit bounded expression)`,
        );
      }
    }
  };

  for (const wfPath of listWorkflowFiles()) {
    const rel = path.relative(REPO_ROOT, wfPath).replaceAll("\\", "/");
    const doc = readYaml(wfPath);
    for (const [jobId, job] of Object.entries(doc.jobs ?? {})) {
      checkSteps(`${rel}#${jobId}`, job?.steps);
    }
  }
  for (const actionPath of listActionFiles()) {
    const rel = path.relative(REPO_ROOT, actionPath).replaceAll("\\", "/");
    const doc = readYaml(actionPath);
    checkSteps(rel, doc.runs?.steps);
  }

  assert.deepEqual(
    violations,
    [],
    `actions/upload-artifact steps must declare explicit retention-days (1..${MAX_ARTIFACT_RETENTION_DAYS}) instead of defaulting to 90 days:\n${violations.join("\n")}`,
  );
});

function collectJobSecretViolations({ fileName, rel, isLlmWorkflow, jobId, job }) {
  const hits = [...new Set([...JSON.stringify(job).matchAll(LLM_SECRET_RE)].map((m) => m[0]))];
  if (hits.length === 0) return [];
  if (!isLlmWorkflow) {
    return [`${rel}#${jobId} references LLM secret(s) in a zero-LLM workflow: ${hits.join(", ")}`];
  }
  const jobKey = `${fileName}#${jobId}`;
  if (LLM_STEP_JOBS.has(jobKey) || delegatesToLlmWorkflow(job?.uses)) return [];
  return [`${rel}#${jobId} is a non-agent job but references LLM secret(s): ${hits.join(", ")}`];
}

function collectWorkflowSecretViolations(wfPath) {
  const fileName = path.basename(wfPath);
  const rel = path.relative(REPO_ROOT, wfPath).replaceAll("\\", "/");
  const doc = readYaml(wfPath);
  const isLlmWorkflow = LLM_CAPABLE_WORKFLOWS.has(fileName);
  const violations = [];
  if (!isLlmWorkflow) {
    const badDeclared = Object.keys(doc.on?.workflow_call?.secrets ?? {}).filter((name) =>
      LLM_SECRET_NAMES.includes(name),
    );
    if (badDeclared.length > 0) {
      violations.push(
        `${rel} declares LLM secret(s) on a zero-LLM workflow: ${badDeclared.join(", ")}`,
      );
    }
  }
  for (const [jobId, job] of Object.entries(doc.jobs ?? {})) {
    violations.push(...collectJobSecretViolations({ fileName, rel, isLlmWorkflow, jobId, job }));
  }
  return violations;
}

test("zero-LLM workflows and non-agent jobs never declare or reference LLM credential secrets", () => {
  const violations = listWorkflowFiles().flatMap(collectWorkflowSecretViolations);
  assert.deepEqual(violations, [], `zero-LLM secret boundary violated:\n${violations.join("\n")}`);
});
