#!/usr/bin/env node

import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import {
  evaluateProviderReadiness,
  formatPreviewMarker,
  PREVIEW_RESULT_SCHEMA_VERSION,
  renderUnconfiguredSummary,
  resolvePreviewProvider,
  validatePreviewInput,
} from "#automation-core/capabilities/preview-deploy";
import { writeGithubOutputs, writeStepSummary } from "#automation-core/runtime";
import workflowCommands from "#scripts/workflow-commands";

import { deployCloudflarePages } from "./adapters/cloudflare-pages.mjs";
import { publishPreviewComment } from "./publish.mjs";

const { escapeData } = workflowCommands;

const ARTIFACT_NAME_RE = /^[A-Za-z0-9._-]{1,128}$/u;

const ADAPTER_REGISTRY = Object.freeze({
  "cloudflare-pages": ({ plan, descriptor, env, fetchImpl }) => {
    const extractDir = envStr(env, "PREVIEW_ARTIFACT_EXTRACT_DIR");
    const workspaceDir = extractDir
      ? envStr(env, "RUNNER_TEMP") || path.dirname(extractDir)
      : env.WORKSPACE_DIR || process.cwd();
    const buildDir = extractDir
      ? path.resolve(extractDir)
      : path.resolve(workspaceDir, plan.buildDir);
    const pollDelayRaw = envStr(env, "PREVIEW_POLL_DELAY_MS");
    const pollDelayMs =
      pollDelayRaw !== "" && /^\d+$/u.test(pollDelayRaw) ? Number(pollDelayRaw) : undefined;
    return deployCloudflarePages({
      projectName: plan.projectName,
      buildDir,
      workspaceDir,
      branchName: plan.branchName,
      commitSha: plan.commitSha,
      apiToken: envStr(env, "CLOUDFLARE_API_TOKEN"),
      accountId: envStr(env, "CLOUDFLARE_ACCOUNT_ID"),
      allowedHostSuffixes: descriptor.allowedHostSuffixes,
      apiBaseUrl: envStr(env, "CLOUDFLARE_API_BASE_URL") || undefined,
      ...(pollDelayMs === undefined ? {} : { pollDelayMs }),
      fetchImpl,
    });
  },
});

function envStr(env, key, fallback = "") {
  return String(env[key] ?? fallback).trim();
}

function parseOptionsJson(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return {};
  const parsed = JSON.parse(trimmed);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("options-json must be a JSON object");
  }
  return parsed;
}

function collectPresentCredentials(descriptor, env) {
  const present = new Set();
  for (const key of descriptor.requiredCredentialKeys) {
    if (envStr(env, key) !== "") present.add(key);
  }
  return present;
}

function writeOutputsIfConfigured(outputs, env) {
  const outputPath = envStr(env, "GITHUB_OUTPUT");
  if (outputPath) {
    writeGithubOutputs(outputs, outputPath);
  }
}

async function writeSummaryIfConfigured(markdown, env) {
  const summaryPath = envStr(env, "GITHUB_STEP_SUMMARY");
  if (summaryPath) {
    await writeStepSummary(markdown, summaryPath);
  }
}

function resolveValidatedPlan(env) {
  const opts = parseOptionsJson(env.OPTIONS_JSON);
  const validation = validatePreviewInput({
    provider: envStr(env, "PREVIEW_PROVIDER", "cloudflare-pages"),
    projectName: envStr(env, "PREVIEW_PROJECT_NAME"),
    buildDir: envStr(env, "PREVIEW_BUILD_DIR", "dist"),
    prNumber: envStr(env, "PREVIEW_PR_NUMBER"),
    commitSha: envStr(env, "PREVIEW_COMMIT_SHA") || envStr(env, "GITHUB_SHA"),
    branchName: envStr(env, "PREVIEW_BRANCH_NAME") || String(opts["branch-name"] ?? ""),
  });
  if (!validation.ok || !validation.plan) {
    throw new Error(`Invalid preview-deploy input: ${validation.errors.join("; ")}`);
  }
  const descriptor = resolvePreviewProvider(validation.plan.provider);
  if (!descriptor) {
    throw new Error(`Unsupported preview provider "${validation.plan.provider}"`);
  }
  const downloadArtifactName =
    typeof opts["artifact-name"] === "string" ? opts["artifact-name"].trim() : "";
  if (downloadArtifactName !== "" && !ARTIFACT_NAME_RE.test(downloadArtifactName)) {
    throw new Error(
      `Invalid options-json artifact-name "${downloadArtifactName}": must match ${ARTIFACT_NAME_RE.source}`,
    );
  }
  return { plan: validation.plan, descriptor, downloadArtifactName };
}

async function runPrepare(env) {
  const { plan, descriptor, downloadArtifactName } = resolveValidatedPlan(env);
  const present = collectPresentCredentials(descriptor, env);
  const readiness = evaluateProviderReadiness(descriptor, present);

  if (!readiness.ready) {
    const summary = renderUnconfiguredSummary({
      provider: descriptor.id,
      missingCredentials: readiness.missingCredentials,
    });
    await writeSummaryIfConfigured(summary, env);
    const outputs = {
      "should-deploy": "false",
      outcome: readiness.outcome,
      provider: plan.provider,
      "project-name": plan.projectName,
      "build-dir": plan.buildDir,
      "branch-name": plan.branchName,
      "commit-sha": plan.commitSha,
      "pr-number": plan.prNumber === null ? "" : String(plan.prNumber),
      "preview-url": "",
      "deployment-id": "",
      marker: "",
      "artifact-dir": "",
      "download-artifact-name": downloadArtifactName,
      reason: `missing secrets: ${readiness.missingCredentials.join(", ")}`,
    };
    writeOutputsIfConfigured(outputs, env);
    return { outputs };
  }

  const outputs = {
    "should-deploy": "true",
    outcome: "ready",
    provider: plan.provider,
    "project-name": plan.projectName,
    "build-dir": plan.buildDir,
    "branch-name": plan.branchName,
    "commit-sha": plan.commitSha,
    "pr-number": plan.prNumber === null ? "" : String(plan.prNumber),
    "preview-url": "",
    "deployment-id": "",
    marker: "",
    "artifact-dir": "",
    "download-artifact-name": downloadArtifactName,
    reason: "",
  };
  writeOutputsIfConfigured(outputs, env);
  return { outputs };
}

async function runDeploy(env, fetchImpl) {
  const { plan, descriptor } = resolveValidatedPlan(env);
  const adapter = ADAPTER_REGISTRY[descriptor.id];
  if (!adapter) {
    throw new Error(`No deploy adapter registered for provider "${descriptor.id}"`);
  }
  const deployed = await adapter({ plan, descriptor, env, fetchImpl });
  const marker = formatPreviewMarker({
    provider: plan.provider,
    url: deployed.previewUrl,
    sha: plan.commitSha,
  });
  const artifactDir =
    envStr(env, "PREVIEW_ARTIFACT_DIR") || path.join(env.RUNNER_TEMP ?? tmpdir(), "preview-result");
  mkdirSync(artifactDir, { recursive: true });
  const record = {
    schema_version: PREVIEW_RESULT_SCHEMA_VERSION,
    outcome: "deployed",
    provider: plan.provider,
    project_name: plan.projectName,
    preview_url: deployed.previewUrl,
    deployment_id: deployed.deploymentId,
    commit_sha: plan.commitSha,
    pr_number: plan.prNumber,
    marker,
    reason: "",
  };
  writeFileSync(
    path.join(artifactDir, "preview-result.json"),
    `${JSON.stringify(record, null, 2)}\n`,
  );

  const outputs = {
    "should-deploy": "true",
    outcome: "deployed",
    provider: plan.provider,
    "project-name": plan.projectName,
    "build-dir": plan.buildDir,
    "branch-name": plan.branchName,
    "commit-sha": plan.commitSha,
    "pr-number": plan.prNumber === null ? "" : String(plan.prNumber),
    "preview-url": deployed.previewUrl,
    "deployment-id": deployed.deploymentId,
    marker,
    "artifact-dir": artifactDir,
    reason: "",
  };
  writeOutputsIfConfigured(outputs, env);
  return { outputs, record };
}

async function runPublish(env, fetchImpl) {
  const prRaw = envStr(env, "PREVIEW_PR_NUMBER");
  const prNumber = Number.parseInt(prRaw, 10);
  if (!/^[1-9][0-9]*$/u.test(prRaw) || !Number.isSafeInteger(prNumber)) {
    throw new Error(`Invalid PREVIEW_PR_NUMBER "${prRaw}" for preview comment publication`);
  }
  const serverUrl = envStr(env, "GITHUB_SERVER_URL", "https://github.com");
  const repository = envStr(env, "GITHUB_REPOSITORY");
  const runId = envStr(env, "GITHUB_RUN_ID");
  const runUrl = repository && runId ? `${serverUrl}/${repository}/actions/runs/${runId}` : "";

  const result = await publishPreviewComment({
    apiUrl: envStr(env, "GITHUB_API_URL", "https://api.github.com"),
    token: envStr(env, "GH_TOKEN"),
    repository,
    prNumber,
    provider: envStr(env, "PREVIEW_PROVIDER"),
    previewUrl: envStr(env, "PREVIEW_URL"),
    commitSha: envStr(env, "PREVIEW_COMMIT_SHA"),
    projectName: envStr(env, "PREVIEW_PROJECT_NAME"),
    deploymentId: envStr(env, "PREVIEW_DEPLOYMENT_ID"),
    runUrl,
    fetchImpl,
  });
  return { comment: result };
}

export async function runPreviewDeployOperation({ env = process.env, fetchImpl = fetch } = {}) {
  const operation = envStr(env, "PREVIEW_OPERATION");
  if (operation === "prepare") return await runPrepare(env);
  if (operation === "deploy") return await runDeploy(env, fetchImpl);
  if (operation === "publish") return await runPublish(env, fetchImpl);
  throw new Error(`Unsupported PREVIEW_OPERATION: "${operation}"`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  runPreviewDeployOperation().catch((error) => {
    const rawMsg = error instanceof Error ? error.message : String(error);
    process.stderr.write(`::error::${escapeData(rawMsg)}\n`);
    process.exitCode = 1;
  });
}
