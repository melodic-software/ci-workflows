#!/usr/bin/env node

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_PREVIEW_LIFECYCLE,
  DEFAULT_PREVIEW_PROVIDER,
  evaluateProviderReadiness,
  formatPreviewArtifactName,
  formatPreviewMarker,
  PREVIEW_RESULT_SCHEMA_VERSION,
  renderEndedPreviewDocument,
  renderPreviewDocument,
  renderUnconfiguredSummary,
  resolvePreviewIntakeRelayConfig,
  resolvePreviewProvider,
  validatePreviewInput,
  validatePreviewUrl,
} from "#automation-core/capabilities/preview-deploy";
import { CONFIG_DISCOVERY_PATHS, loadConfig } from "#automation-core/config";
import { escapeMarkdownTableCell } from "#automation-core/presentation";
import { writeGithubOutputs, writeStepSummary } from "#automation-core/runtime";
import { isRetentionOver } from "#scripts/retention-after-close.mjs";
import workflowCommands from "#scripts/workflow-commands";

import {
  checkDeletedAddress,
  deletePreview,
  listPreviews,
} from "./adapters/cloudflare-previews.mjs";
import { deployCloudflareWorkersAssets } from "./adapters/cloudflare-workers-assets.mjs";
import { resolveDocumentName } from "./document-name.mjs";
import { readTarget, resolveTargetKind } from "./resolve-target-kind.mjs";

const { escapeData } = workflowCommands;

const ARTIFACT_NAME_RE = /^[A-Za-z0-9._-]{1,128}$/u;
const MAX_DELETIONS_PER_RUN = 100;
const PREVIEW_DOCUMENT_FILE_NAME = "preview-document.md";
const ACTION_DIR = path.dirname(fileURLToPath(import.meta.url));

function resolveRelayWorkerTemplatePath() {
  const repoRoot = path.dirname(path.dirname(path.dirname(ACTION_DIR)));
  return path.join(repoRoot, "templates", "intake", "preview-relay-worker.mjs");
}

const ADAPTER_REGISTRY = Object.freeze({
  "cloudflare-workers-assets": Object.freeze({
    deploy: deployCloudflareWorkersAssets,
    list: listPreviews,
    delete: deletePreview,
    checkDeletedAddress,
  }),
});

function connect({ plan, descriptor, env, fetchImpl }) {
  const adapter = ADAPTER_REGISTRY[descriptor.id];
  if (!adapter) {
    throw new Error(`No adapter registered for provider "${descriptor.id}"`);
  }
  const connection = {
    projectName: plan.projectName,
    apiToken: envStr(env, "PREVIEW_DEPLOY_TOKEN"),
    accountId: envStr(env, "PREVIEW_DEPLOY_ACCOUNT_ID"),
    apiBaseUrl: envStr(env, "PREVIEW_DEPLOY_API_BASE_URL") || undefined,
    fetchImpl,
  };
  return { adapter, connection };
}

function resolveBuildPaths(plan, env) {
  const extractDir = envStr(env, "PREVIEW_ARTIFACT_EXTRACT_DIR");
  if (extractDir) {
    return {
      workspaceDir: envStr(env, "RUNNER_TEMP") || path.dirname(extractDir),
      buildDir: path.resolve(extractDir),
    };
  }
  const workspaceDir = env.WORKSPACE_DIR || process.cwd();
  return { workspaceDir, buildDir: path.resolve(workspaceDir, plan.buildDir) };
}

function readRepository(env) {
  return envStr(env, "GITHUB_REPOSITORY").toLowerCase();
}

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

async function writeSummaryIfConfigured(markdown, env) {
  const summaryPath = envStr(env, "GITHUB_STEP_SUMMARY");
  if (summaryPath) {
    await writeStepSummary(markdown, summaryPath);
  }
}

function parsePlan(env, opts) {
  if (opts["target-kind"] !== undefined && typeof opts["target-kind"] !== "string") {
    throw new Error("Invalid options-json target-kind: must be a string");
  }
  const validation = validatePreviewInput({
    provider: envStr(env, "PREVIEW_PROVIDER", DEFAULT_PREVIEW_PROVIDER),
    lifecycle: envStr(env, "PREVIEW_LIFECYCLE", DEFAULT_PREVIEW_LIFECYCLE),
    projectName: envStr(env, "PREVIEW_PROJECT_NAME"),
    buildDir: envStr(env, "PREVIEW_BUILD_DIR", "dist"),
    targetNumber: envStr(env, "PREVIEW_TARGET_NUMBER"),
    targetKind: envStr(env, "PREVIEW_TARGET_KIND") || opts["target-kind"],
    commitSha: envStr(env, "PREVIEW_COMMIT_SHA") || envStr(env, "GITHUB_SHA"),
    previewAlias: envStr(env, "PREVIEW_ALIAS") || String(opts["preview-alias"] ?? ""),
    repository: envStr(env, "GITHUB_REPOSITORY"),
    repositoryVisibility: envStr(env, "PREVIEW_REPO_VISIBILITY"),
    eventName: envStr(env, "GITHUB_EVENT_NAME"),
  });
  if (!validation.ok || !validation.plan) {
    throw new Error(`Invalid preview-deploy input: ${validation.errors.join("; ")}`);
  }
  return validation.plan;
}

function resolveValidatedPlan(env) {
  const opts = parseOptionsJson(env.OPTIONS_JSON);
  const plan = parsePlan(env, opts);
  const descriptor = resolvePreviewProvider(plan.provider);
  if (!descriptor) {
    throw new Error(`Unsupported preview provider "${plan.provider}"`);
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
    projectName: plan.projectName,
    enabled: opts["intake-relay"],
    serviceName: opts["intake-service"],
  });
  if (!relayResolution.ok) {
    throw new Error(`Invalid preview-deploy intake relay config: ${relayResolution.error}`);
  }
  return { plan, descriptor, downloadArtifactName, intakeRelay: relayResolution.config };
}

function describePlan(plan) {
  return {
    provider: plan.provider,
    lifecycle: plan.lifecycle,
    "project-name": plan.projectName,
    "build-dir": plan.buildDir,
    "preview-alias": plan.previewAlias,
    "commit-sha": plan.commitSha,
    "target-number": plan.targetNumber === null ? "" : String(plan.targetNumber),
    "target-kind": plan.targetKind ?? "",
  };
}

function resolveRunUrl(env) {
  const repository = envStr(env, "GITHUB_REPOSITORY");
  const runId = envStr(env, "GITHUB_RUN_ID");
  if (!repository || !runId) return "";
  return `${envStr(env, "GITHUB_SERVER_URL", "https://github.com")}/${repository}/actions/runs/${runId}`;
}

function readCallerWorkflowFile(env) {
  return /\/([^/@]+\.ya?ml)@/u.exec(envStr(env, "GITHUB_WORKFLOW_REF"))?.[1] ?? "";
}

function resolveWorkflowUrl(env, workflow) {
  if (!workflow) return "";
  return `${envStr(env, "GITHUB_SERVER_URL", "https://github.com")}/${envStr(env, "GITHUB_REPOSITORY")}/actions/workflows/${encodeURIComponent(workflow)}`;
}

function writeDocument(env, content) {
  const documentFile = path.join(env.RUNNER_TEMP ?? tmpdir(), PREVIEW_DOCUMENT_FILE_NAME);
  writeFileSync(documentFile, content);
  return documentFile;
}

function renderPlanDocument({ plan, previewUrl, deploymentId, env }) {
  return renderPreviewDocument({
    provider: plan.provider,
    lifecycle: plan.lifecycle,
    url: previewUrl,
    sha: plan.commitSha,
    projectName: plan.projectName,
    previewAlias: plan.previewAlias,
    deploymentId,
    runUrl: resolveRunUrl(env),
  });
}

async function checkReadiness(descriptor, env) {
  const present = collectPresentCredentials(descriptor, env);
  const readiness = evaluateProviderReadiness(descriptor, present);
  if (!readiness.ready) {
    const summary = renderUnconfiguredSummary({
      provider: descriptor.id,
      missingCredentials: readiness.missingCredentials,
    });
    await writeSummaryIfConfigured(summary, env);
  }
  return readiness;
}

async function runPrepare(env) {
  const { plan, descriptor, downloadArtifactName } = resolveValidatedPlan(env);
  const readiness = await checkReadiness(descriptor, env);

  const outputs = {
    "should-deploy": String(readiness.ready),
    outcome: readiness.outcome,
    ...describePlan(plan),
    "preview-url": "",
    "deployment-id": "",
    marker: "",
    "artifact-dir": "",
    "download-artifact-name": downloadArtifactName,
    reason: readiness.ready ? "" : `missing secrets: ${readiness.missingCredentials.join(", ")}`,
  };
  writeGithubOutputs(outputs, envStr(env, "GITHUB_OUTPUT"));
  return { outputs };
}

async function runDeploy(env, fetchImpl, wait) {
  const { plan, descriptor, intakeRelay } = resolveValidatedPlan(env);
  const { adapter, connection } = connect({ plan, descriptor, env, fetchImpl });
  const deployed = await adapter.deploy({
    connection,
    plan,
    descriptor,
    eventName: envStr(env, "GITHUB_EVENT_NAME"),
    repository: readRepository(env),
    workflow: readCallerWorkflowFile(env),
    ...resolveBuildPaths(plan, env),
    intakeRelay,
    relayModuleSource: intakeRelay ? readFileSync(resolveRelayWorkerTemplatePath(), "utf8") : "",
    resolveDocumentName,
    wait,
  });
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
  const document = renderPlanDocument({
    plan,
    previewUrl: deployed.previewUrl,
    deploymentId: deployed.deploymentId,
    env,
  });
  await writeSummaryIfConfigured(document, env);

  const outputs = {
    "should-deploy": "true",
    outcome: "deployed",
    ...describePlan(plan),
    "preview-url": deployed.previewUrl,
    "deployment-id": deployed.deploymentId,
    "document-name": deployed.documentName,
    "result-artifact-name": `automation-${formatPreviewArtifactName(plan)}-${plan.provider}-${envStr(env, "GITHUB_RUN_ID")}-${envStr(env, "GITHUB_RUN_ATTEMPT")}`,
    marker,
    "artifact-dir": artifactDir,
    reason: "",
  };
  writeGithubOutputs(outputs, envStr(env, "GITHUB_OUTPUT"));
  return { outputs, record };
}

async function runRender(env, fetchImpl) {
  const { plan, descriptor } = resolveValidatedPlan(env);
  if (plan.targetNumber === null) {
    throw new Error("PREVIEW_TARGET_NUMBER is required to render a preview document");
  }
  const urlCheck = validatePreviewUrl(
    envStr(env, "PREVIEW_URL"),
    descriptor.allowedHostSuffixes,
    descriptor.minHostnameLabels,
  );
  if (!urlCheck.ok) {
    throw new Error(`Invalid preview URL: ${urlCheck.error}`);
  }
  const targetKind = await resolveTargetKind({
    requestedKind: plan.targetKind,
    targetNumber: plan.targetNumber,
    eventPullRequestNumber: envStr(env, "PREVIEW_EVENT_PULL_REQUEST_NUMBER"),
    repository: envStr(env, "GITHUB_REPOSITORY"),
    env,
    fetchImpl,
  });
  const documentFile = writeDocument(
    env,
    renderPlanDocument({
      plan,
      previewUrl: urlCheck.url,
      deploymentId: envStr(env, "PREVIEW_DEPLOYMENT_ID"),
      env,
    }),
  );

  const outputs = {
    ...describePlan(plan),
    "target-kind": targetKind,
    "document-name": envStr(env, "PREVIEW_DOCUMENT_NAME") || formatPreviewArtifactName(plan),
    "document-file": documentFile,
  };
  writeGithubOutputs(outputs, envStr(env, "GITHUB_OUTPUT"));
  return { outputs };
}

function readRetentionDays(env) {
  const folder = env.WORKSPACE_DIR || process.cwd();
  const sourcePath = CONFIG_DISCOVERY_PATHS.find((name) => existsSync(path.join(folder, name)));
  const found = sourcePath && {
    jsonText: readFileSync(path.join(folder, sourcePath), "utf8"),
    sourcePath,
  };
  return loadConfig(found || {}).previews.retentionDaysAfterClose;
}

function renderDueSummary({ rows, retentionDays, isDryRun }) {
  return [
    `### ${isDryRun ? "Previews: dry run, nothing is deleted" : "Previews"}`,
    "",
    `A preview is due ${retentionDays} day(s) after its issue or pull request closes.`,
    "",
    "| Preview | Target | Result |",
    "| --- | --- | --- |",
    ...rows.map(
      ({ preview, result }) =>
        `| ${escapeMarkdownTableCell(preview.documentName || preview.alias)} | #${preview.targetNumber} | ${result} |`,
    ),
    "",
  ].join("\n");
}

async function runSelectDue(env, fetchImpl, now) {
  const { plan, descriptor } = resolveValidatedPlan(env);
  const readiness = await checkReadiness(descriptor, env);
  if (!readiness.ready) {
    const outputs = { outcome: readiness.outcome, previews: "[]" };
    writeGithubOutputs(outputs, envStr(env, "GITHUB_OUTPUT"));
    return { outputs };
  }
  const retentionDays = readRetentionDays(env);
  const isDryRun = envStr(env, "PREVIEW_DRY_RUN") === "true";
  const { adapter, connection } = connect({ plan, descriptor, env, fetchImpl });
  const repository = readRepository(env);
  const own = (await adapter.list(connection)).filter(
    (preview) => preview.repository === repository && preview.targetNumber !== null,
  );

  const due = [];
  const rows = [];
  for (const preview of own) {
    const target = await readTarget({
      targetNumber: preview.targetNumber,
      repository,
      env,
      fetchImpl,
    });
    const isDue =
      target !== null &&
      isRetentionOver({ closedAt: target.closedAt, retentionDaysAfterClose: retentionDays, now });
    if (isDue) due.push({ ...preview, targetKind: target.kind, closedAt: target.closedAt });
    const kept = target === null ? "kept: target not found" : "kept";
    rows.push({ preview, result: isDue ? "due" : kept });
  }
  await writeSummaryIfConfigured(renderDueSummary({ rows, retentionDays, isDryRun }), env);

  const previews = isDryRun ? [] : due.slice(0, MAX_DELETIONS_PER_RUN);
  const outputs = { outcome: "ready", previews: JSON.stringify(previews) };
  writeGithubOutputs(outputs, envStr(env, "GITHUB_OUTPUT"));
  return { outputs };
}

async function hasTargetChanged({ record, plan, env, fetchImpl }) {
  if (record?.closedAt === undefined) return false;
  const { targetNumber } = plan;
  const target = await readTarget({
    targetNumber,
    repository: readRepository(env),
    env,
    fetchImpl,
  });
  return target?.closedAt !== record.closedAt;
}

async function findPreview({ adapter, connection, plan, record, env }) {
  const isWanted = (preview) =>
    preview.alias === plan.previewAlias && preview.repository === readRepository(env);
  const hosted = (await adapter.list(connection)).find(isWanted);
  if (hosted !== undefined) return { preview: hosted, isHosted: true };
  return { preview: record, isHosted: false };
}

async function runDelete(env, fetchImpl, wait) {
  const { plan, descriptor } = resolveValidatedPlan(env);
  if (plan.targetNumber === null || plan.lifecycle === "persistent") {
    throw new Error("delete needs a target number and removes only ephemeral previews");
  }
  const record = JSON.parse(envStr(env, "PREVIEW_RECORD") || "null");
  if (await hasTargetChanged({ record, plan, env, fetchImpl })) {
    const outputs = { ...describePlan(plan), outcome: "kept" };
    writeGithubOutputs(outputs, envStr(env, "GITHUB_OUTPUT"));
    return { outputs };
  }
  const { adapter, connection } = connect({ plan, descriptor, env, fetchImpl });
  const { preview, isHosted } = await findPreview({ adapter, connection, plan, record, env });
  if (preview === null) {
    const outputs = { ...describePlan(plan), outcome: "not-found" };
    writeGithubOutputs(outputs, envStr(env, "GITHUB_OUTPUT"));
    return { outputs };
  }
  if (preview.targetNumber !== plan.targetNumber) {
    throw new Error(
      `Preview "${preview.alias}" belongs to #${preview.targetNumber}, not #${plan.targetNumber}`,
    );
  }
  if (isHosted) await adapter.delete(connection, preview);

  const addressState = await adapter.checkDeletedAddress({ url: preview.url, fetchImpl, wait });
  if (addressState === "reachable") {
    process.stdout.write(
      `::warning title=Deleted preview still reachable::${escapeData(preview.url)}\n`,
    );
  }
  const targetKind = await resolveTargetKind({
    requestedKind: plan.targetKind,
    targetNumber: plan.targetNumber,
    eventPullRequestNumber: envStr(env, "PREVIEW_EVENT_PULL_REQUEST_NUMBER"),
    repository: envStr(env, "GITHUB_REPOSITORY"),
    env,
    fetchImpl,
  });
  const document = renderEndedPreviewDocument({
    url: preview.url,
    addressState,
    targetKind,
    workflowUrl: resolveWorkflowUrl(env, preview.workflow),
  });
  await writeSummaryIfConfigured(document, env);
  const outputs = {
    ...describePlan(plan),
    outcome: "deleted",
    "address-state": addressState,
    "target-kind": targetKind,
    "document-name": preview.documentName || formatPreviewArtifactName(plan),
    "document-file": writeDocument(env, document),
  };
  writeGithubOutputs(outputs, envStr(env, "GITHUB_OUTPUT"));
  return { outputs };
}

export async function runPreviewDeployOperation({
  env = process.env,
  fetchImpl = fetch,
  wait = sleep,
  now = Date.now(),
} = {}) {
  const operation = envStr(env, "PREVIEW_OPERATION");
  if (operation === "prepare") return await runPrepare(env);
  if (operation === "deploy") return await runDeploy(env, fetchImpl, wait);
  if (operation === "render") return await runRender(env, fetchImpl);
  if (operation === "select-due") return await runSelectDue(env, fetchImpl, now);
  if (operation === "delete") return await runDelete(env, fetchImpl, wait);
  throw new Error(`Unsupported PREVIEW_OPERATION: "${operation}"`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  runPreviewDeployOperation().catch((error) => {
    const rawMsg = error instanceof Error ? error.message : String(error);
    process.stderr.write(`::error::${escapeData(rawMsg)}\n`);
    process.exitCode = 1;
  });
}
