#!/usr/bin/env node

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_PREVIEW_LIFECYCLE,
  DEFAULT_PREVIEW_PROVIDER,
  evaluateProviderReadiness,
  formatPreviewMarker,
  PREVIEW_RESULT_SCHEMA_VERSION,
  renderUnconfiguredSummary,
  resolvePreviewIntakeRelayConfig,
  resolvePreviewProvider,
  validatePreviewInput,
} from "#automation-core/capabilities/preview-deploy";
import { writeGithubOutputs, writeStepSummary } from "#automation-core/runtime";
import workflowCommands from "#scripts/workflow-commands";

import { deployCloudflareWorkersAssets } from "./adapters/cloudflare-workers-assets.mjs";
import { publishPreviewComment } from "./publish.mjs";

const { escapeData } = workflowCommands;

const ARTIFACT_NAME_RE = /^[A-Za-z0-9._-]{1,128}$/u;
const ACTION_DIR = path.dirname(fileURLToPath(import.meta.url));
const RELAY_WORKER_RELATIVE_PATH = path.join("templates", "intake", "preview-relay-worker.mjs");

function resolveRelayWorkerTemplatePath(startDir = ACTION_DIR) {
  let cursor = path.resolve(startDir);
  while (true) {
    const candidate = path.join(cursor, RELAY_WORKER_RELATIVE_PATH);
    if (existsSync(candidate)) {
      return candidate;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      throw new Error(`Unable to locate ${RELAY_WORKER_RELATIVE_PATH} from ${startDir}`);
    }
    cursor = parent;
  }
}

const RELAY_WORKER_TEMPLATE_PATH = resolveRelayWorkerTemplatePath();

const ADAPTER_REGISTRY = Object.freeze({
  "cloudflare-workers-assets": ({ plan, descriptor, intakeRelay, env, fetchImpl }) => {
    const extractDir = envStr(env, "PREVIEW_ARTIFACT_EXTRACT_DIR");
    const workspaceDir = extractDir
      ? envStr(env, "RUNNER_TEMP") || path.dirname(extractDir)
      : env.WORKSPACE_DIR || process.cwd();
    const buildDir = extractDir
      ? path.resolve(extractDir)
      : path.resolve(workspaceDir, plan.buildDir);
    const relayModuleSource = intakeRelay ? readFileSync(RELAY_WORKER_TEMPLATE_PATH, "utf8") : "";
    return deployCloudflareWorkersAssets({
      projectName: plan.projectName,
      previewAlias: plan.previewAlias,
      lifecycle: plan.lifecycle,
      eventName: envStr(env, "GITHUB_EVENT_NAME"),
      buildDir,
      workspaceDir,
      commitSha: plan.commitSha,
      repositoryVisibility: plan.repositoryVisibility,
      apiToken: envStr(env, "PREVIEW_DEPLOY_TOKEN"),
      accountId: envStr(env, "PREVIEW_DEPLOY_ACCOUNT_ID"),
      allowedHostSuffixes: descriptor.allowedHostSuffixes,
      minHostnameLabels: descriptor.minHostnameLabels,
      apiBaseUrl: envStr(env, "PREVIEW_DEPLOY_API_BASE_URL") || undefined,
      intakeRelay,
      relayModuleSource,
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
    provider: envStr(env, "PREVIEW_PROVIDER", DEFAULT_PREVIEW_PROVIDER),
    lifecycle: envStr(env, "PREVIEW_LIFECYCLE", DEFAULT_PREVIEW_LIFECYCLE),
    projectName: envStr(env, "PREVIEW_PROJECT_NAME"),
    buildDir: envStr(env, "PREVIEW_BUILD_DIR", "dist"),
    targetNumber: envStr(env, "PREVIEW_TARGET_NUMBER"),
    commitSha: envStr(env, "PREVIEW_COMMIT_SHA") || envStr(env, "GITHUB_SHA"),
    previewAlias: envStr(env, "PREVIEW_ALIAS") || String(opts["preview-alias"] ?? ""),
    repository: envStr(env, "GITHUB_REPOSITORY"),
    repositoryVisibility: envStr(env, "PREVIEW_REPO_VISIBILITY"),
    eventName: envStr(env, "GITHUB_EVENT_NAME"),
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
  if (opts["intake-relay"] !== undefined && typeof opts["intake-relay"] !== "boolean") {
    throw new Error("Invalid options-json intake-relay: must be a boolean");
  }
  if (opts["intake-service"] !== undefined && typeof opts["intake-service"] !== "string") {
    throw new Error("Invalid options-json intake-service: must be a string");
  }
  const relayResolution = resolvePreviewIntakeRelayConfig({
    projectName: validation.plan.projectName,
    enabled: opts["intake-relay"],
    serviceName: opts["intake-service"],
  });
  if (!relayResolution.ok) {
    throw new Error(`Invalid preview-deploy intake relay config: ${relayResolution.error}`);
  }
  return {
    plan: validation.plan,
    descriptor,
    downloadArtifactName,
    intakeRelay: relayResolution.config,
  };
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
      lifecycle: plan.lifecycle,
      "project-name": plan.projectName,
      "build-dir": plan.buildDir,
      "preview-alias": plan.previewAlias,
      "commit-sha": plan.commitSha,
      "target-number": plan.targetNumber === null ? "" : String(plan.targetNumber),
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
    lifecycle: plan.lifecycle,
    "project-name": plan.projectName,
    "build-dir": plan.buildDir,
    "preview-alias": plan.previewAlias,
    "commit-sha": plan.commitSha,
    "target-number": plan.targetNumber === null ? "" : String(plan.targetNumber),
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
  const { plan, descriptor, intakeRelay } = resolveValidatedPlan(env);
  const adapter = ADAPTER_REGISTRY[descriptor.id];
  if (!adapter) {
    throw new Error(`No deploy adapter registered for provider "${descriptor.id}"`);
  }
  const deployed = await adapter({ plan, descriptor, intakeRelay, env, fetchImpl });
  const marker = formatPreviewMarker({
    provider: plan.provider,
    url: deployed.previewUrl,
    sha: plan.commitSha,
    lifecycle: plan.lifecycle,
  });
  const artifactDir =
    envStr(env, "PREVIEW_ARTIFACT_DIR") || path.join(env.RUNNER_TEMP ?? tmpdir(), "preview-result");
  mkdirSync(artifactDir, { recursive: true });
  const record = {
    schema_version: PREVIEW_RESULT_SCHEMA_VERSION,
    outcome: "deployed",
    provider: plan.provider,
    lifecycle: plan.lifecycle,
    project_name: plan.projectName,
    preview_alias: plan.previewAlias,
    preview_url: deployed.previewUrl,
    deployment_id: deployed.deploymentId,
    commit_sha: plan.commitSha,
    target_number: plan.targetNumber,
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
    lifecycle: plan.lifecycle,
    "project-name": plan.projectName,
    "build-dir": plan.buildDir,
    "preview-alias": plan.previewAlias,
    "commit-sha": plan.commitSha,
    "target-number": plan.targetNumber === null ? "" : String(plan.targetNumber),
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
  const targetRaw = envStr(env, "PREVIEW_TARGET_NUMBER");
  const targetNumber = Number.parseInt(targetRaw, 10);
  if (!/^[1-9][0-9]*$/u.test(targetRaw) || !Number.isSafeInteger(targetNumber)) {
    throw new Error(`Invalid PREVIEW_TARGET_NUMBER "${targetRaw}" for preview comment publication`);
  }
  const serverUrl = envStr(env, "GITHUB_SERVER_URL", "https://github.com");
  const repository = envStr(env, "GITHUB_REPOSITORY");
  const runId = envStr(env, "GITHUB_RUN_ID");
  const runUrl = repository && runId ? `${serverUrl}/${repository}/actions/runs/${runId}` : "";

  const result = await publishPreviewComment({
    apiUrl: envStr(env, "GITHUB_API_URL", "https://api.github.com"),
    token: envStr(env, "GH_TOKEN"),
    repository,
    targetNumber,
    provider: envStr(env, "PREVIEW_PROVIDER"),
    lifecycle: envStr(env, "PREVIEW_LIFECYCLE", DEFAULT_PREVIEW_LIFECYCLE),
    previewUrl: envStr(env, "PREVIEW_URL"),
    commitSha: envStr(env, "PREVIEW_COMMIT_SHA"),
    projectName: envStr(env, "PREVIEW_PROJECT_NAME"),
    previewAlias: envStr(env, "PREVIEW_ALIAS"),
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
