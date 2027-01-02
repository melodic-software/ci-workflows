import process from "node:process";

import {
  ALLOWED_INTAKE_RELAY_PROJECTS,
  ALLOWED_INTAKE_SERVICE_NAMES,
  ALLOWED_PERSISTENT_EVENTS,
  DEFAULT_PRIVATE_PREVIEW_PROJECT,
  DEFAULT_PUBLIC_PREVIEW_PROJECT,
  DEFAULT_SHARED_PREVIEW_PROJECT,
  isAllowedPersistentEvent,
  isSharedEphemeralPreviewProject,
  parsePreviewLifecycle,
  validatePreviewUrl,
} from "#automation-core/capabilities/preview-deploy";

import { accountUrl, fetchCloudflareJson, UPLOAD_TIMEOUT_MS } from "./cloudflare-api.mjs";
import {
  createPreviewDeployment,
  deleteUnlessBehindLogin,
  listPreviews,
  requireLogin,
  savePreview,
} from "./cloudflare-previews.mjs";
import { scanPreviewAssets } from "./content-scan.mjs";
import { collectStaticFiles } from "./static-assets.mjs";

const SUBDOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const PROJECTS_BEHIND_LOGIN = new Set([
  DEFAULT_PRIVATE_PREVIEW_PROJECT,
  DEFAULT_SHARED_PREVIEW_PROJECT,
]);
const needsLogin = ({ projectName, repositoryVisibility }) =>
  PROJECTS_BEHIND_LOGIN.has(projectName) ||
  (projectName !== DEFAULT_PUBLIC_PREVIEW_PROJECT && repositoryVisibility !== "public");
const CONTROL_CONFIG_FILES = new Set(["/_headers", "/_redirects"]);

function partitionWorkersAssets(files) {
  const assets = [];
  const controlConfigs = {};
  for (const file of files) {
    if (file.manifestPath === "/_worker.js" || file.manifestPath.startsWith("/_worker.js/")) {
      throw new Error(
        "Workers Static Assets preview-deploy supports static assets only; _worker.js is not supported",
      );
    }
    if (CONTROL_CONFIG_FILES.has(file.manifestPath)) {
      controlConfigs[file.manifestPath.slice(1)] = file.content.toString("utf8");
    } else {
      assets.push(file);
    }
  }
  return { assets, controlConfigs };
}

function maskSecretInActions(secret) {
  if (secret && process.env.GITHUB_ACTIONS === "true") {
    process.stdout.write(`::add-mask::${secret}\n`);
  }
}

async function uploadAssetBuckets({ accountBase, uploadJwt, buckets, filesByHash, fetchImpl }) {
  let completionJwt = "";
  for (const bucket of buckets) {
    if (!Array.isArray(bucket) || bucket.length === 0) continue;
    const form = new FormData();
    for (const hash of bucket) {
      const file = filesByHash.get(hash);
      if (!file) {
        throw new Error(`Workers asset upload session returned unknown hash "${hash}"`);
      }
      form.append(hash, new Blob([file.base64], { type: file.contentType }), hash);
    }
    const result = await fetchCloudflareJson({
      url: `${accountBase}/workers/assets/upload?base64=true`,
      method: "POST",
      token: uploadJwt,
      body: form,
      timeoutMs: UPLOAD_TIMEOUT_MS,
      fetchImpl,
    });
    if (typeof result?.jwt === "string" && result.jwt.trim() !== "") {
      completionJwt = result.jwt.trim();
      maskSecretInActions(completionJwt);
    }
  }
  if (!completionJwt) {
    throw new Error("Workers asset upload completed without returning a completion jwt");
  }
  return completionJwt;
}

async function assertScriptSubdomainEnabled({ scriptBase, projectName, apiToken, fetchImpl }) {
  const result = await fetchCloudflareJson({
    url: `${scriptBase}/subdomain`,
    method: "GET",
    token: apiToken,
    fetchImpl,
  });
  const isEnabled = typeof result?.enabled === "boolean" && result.enabled;
  if (!isEnabled) {
    throw new Error(
      `Cloudflare Workers workers.dev route is disabled on Worker "${projectName}"; enable its workers.dev subdomain before running a persistent deploy`,
    );
  }
}

async function resolveAccountSubdomain({ accountBase, apiToken, fetchImpl }) {
  const result = await fetchCloudflareJson({
    url: `${accountBase}/workers/subdomain`,
    method: "GET",
    token: apiToken,
    fetchImpl,
  });
  const subdomain =
    typeof result?.subdomain === "string" ? result.subdomain.trim().toLowerCase() : "";
  if (!SUBDOMAIN_RE.test(subdomain)) {
    throw new Error(`Cloudflare Workers account returned invalid subdomain "${subdomain}"`);
  }
  return subdomain;
}

async function createWorkersVersion({
  scriptBase,
  projectName,
  commitSha,
  completionJwt,
  controlConfigs,
  apiToken,
  fetchImpl,
}) {
  const shortSha = commitSha.slice(0, 12);
  const metadata = {
    assets: {
      jwt: completionJwt,
      config: { html_handling: "auto-trailing-slash", ...controlConfigs },
    },
    annotations: {
      "workers/tag": shortSha,
      "workers/commit_sha": commitSha,
      "workers/message": `Persistent preview version for ${projectName} (${shortSha})`,
    },
  };
  const versionForm = new FormData();
  versionForm.append(
    "metadata",
    new Blob([JSON.stringify(metadata)], { type: "application/json" }),
    "metadata",
  );
  const version = await fetchCloudflareJson({
    url: `${scriptBase}/versions`,
    method: "POST",
    token: apiToken,
    body: versionForm,
    timeoutMs: UPLOAD_TIMEOUT_MS,
    fetchImpl,
  });
  const versionId = typeof version?.id === "string" ? version.id.trim() : "";
  if (!versionId) {
    throw new Error("Cloudflare Workers version upload response missing id");
  }
  return versionId;
}

async function createWorkersDeployment({
  scriptBase,
  projectName,
  versionId,
  commitSha,
  apiToken,
  fetchImpl,
}) {
  const deployment = await fetchCloudflareJson({
    url: `${scriptBase}/deployments`,
    method: "POST",
    token: apiToken,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      strategy: "percentage",
      versions: [{ percentage: 100, version_id: versionId }],
      annotations: {
        "workers/message": `Persistent preview deploy for ${projectName} (${commitSha.slice(0, 12)})`,
      },
    }),
    fetchImpl,
  });
  const deploymentId = typeof deployment?.id === "string" ? deployment.id.trim() : "";
  if (!deploymentId) {
    throw new Error("Cloudflare Workers deployment response missing id");
  }
  return deploymentId;
}

function assertSafeDeployTarget({ lifecycle, projectName, repositoryVisibility, eventName = "" }) {
  const lifecycleCheck = parsePreviewLifecycle(lifecycle);
  if (!lifecycleCheck.ok) {
    throw new Error(`Unsupported preview lifecycle "${lifecycle}"`);
  }
  const resolvedLifecycle = lifecycleCheck.value;
  const normalizedProject = String(projectName ?? "")
    .trim()
    .toLowerCase();
  if (resolvedLifecycle === "persistent") {
    if (!isAllowedPersistentEvent(eventName)) {
      throw new Error(
        `Refusing persistent deploy on "${eventName || "(empty)"}" event; allowed events: ${ALLOWED_PERSISTENT_EVENTS.join(", ")}`,
      );
    }
    if (!normalizedProject) {
      throw new Error("Refusing persistent deploy without an explicit dedicated project-name");
    }
    if (isSharedEphemeralPreviewProject(normalizedProject)) {
      throw new Error(
        `Refusing persistent deploy to shared ephemeral preview pool "${normalizedProject}"`,
      );
    }
  }
  const isDeclaredPrivate =
    repositoryVisibility === "private" || repositoryVisibility === "internal";
  if (isDeclaredPrivate && normalizedProject === DEFAULT_PUBLIC_PREVIEW_PROJECT) {
    throw new Error(
      `Refusing to deploy ${repositoryVisibility} repository preview to public Worker "${DEFAULT_PUBLIC_PREVIEW_PROJECT}"`,
    );
  }
  return { lifecycle: resolvedLifecycle, isDeclaredPrivate };
}

function buildManifestAndIndex(assets) {
  const manifest = {};
  const filesByHash = new Map();
  for (const file of assets) {
    manifest[file.manifestPath] = { hash: file.hash, size: file.rawBytes };
    if (!filesByHash.has(file.hash)) {
      filesByHash.set(file.hash, file);
    }
  }
  return { manifest, filesByHash };
}

function assertValidRelayDeploymentInput({ intakeRelay, projectName, relayModuleSource }) {
  if (!intakeRelay) return;
  const normalizedProject = projectName.trim().toLowerCase();
  if (!ALLOWED_INTAKE_RELAY_PROJECTS.includes(normalizedProject)) {
    throw new Error(
      `Refusing to attach intake relay module to preview project "${normalizedProject}"; permitted pools: ${ALLOWED_INTAKE_RELAY_PROJECTS.join(", ")}`,
    );
  }
  const normalizedService = String(intakeRelay.serviceName ?? "")
    .trim()
    .toLowerCase();
  if (!ALLOWED_INTAKE_SERVICE_NAMES.includes(normalizedService)) {
    throw new Error(
      `Refusing to bind intake relay to unallowlisted service "${normalizedService}"; permitted services: ${ALLOWED_INTAKE_SERVICE_NAMES.join(", ")}`,
    );
  }
  if (typeof relayModuleSource !== "string" || relayModuleSource.trim() === "") {
    throw new Error("Intake relay deployment requires a non-empty relay module source");
  }
}

async function uploadStaticAssetsSession({
  scriptBase,
  accountBase,
  manifest,
  filesByHash,
  apiToken,
  fetchImpl,
}) {
  const session = await fetchCloudflareJson({
    url: `${scriptBase}/assets-upload-session`,
    method: "POST",
    token: apiToken,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ manifest }),
    fetchImpl,
  });
  const uploadJwt = typeof session?.jwt === "string" ? session.jwt.trim() : "";
  if (!uploadJwt) {
    throw new Error("Cloudflare Workers assets-upload-session response missing jwt");
  }
  maskSecretInActions(uploadJwt);
  if (!Array.isArray(session?.buckets)) {
    throw new Error("Cloudflare Workers assets-upload-session response missing buckets array");
  }

  const nonEmptyBuckets = session.buckets.filter(
    (bucket) => Array.isArray(bucket) && bucket.length > 0,
  );
  if (nonEmptyBuckets.length === 0) {
    return uploadJwt;
  }
  return uploadAssetBuckets({
    accountBase,
    uploadJwt,
    buckets: nonEmptyBuckets,
    filesByHash,
    fetchImpl,
  });
}

function buildPreviewDeployment({
  previewAlias,
  commitSha,
  completionJwt,
  controlConfigs,
  intakeRelay,
  relayModuleSource,
}) {
  const shortSha = commitSha.slice(0, 12);
  const metadata = {
    ...(intakeRelay && {
      main_module: intakeRelay.moduleName,
      compatibility_date: intakeRelay.compatibilityDate,
      env: {
        [intakeRelay.assetsBindingName]: { type: "assets" },
        [intakeRelay.bindingName]: { type: "service", service: intakeRelay.serviceName },
      },
    }),
    assets: {
      jwt: completionJwt,
      config: {
        html_handling: "auto-trailing-slash",
        ...(intakeRelay && { run_worker_first: [...intakeRelay.runWorkerFirstPaths] }),
      },
    },
    annotations: {
      "workers/tag": shortSha,
      "workers/commit_sha": commitSha,
      "workers/message": `Interactive preview for ${previewAlias} (${shortSha})`,
    },
  };
  const modules = Object.entries(controlConfigs).map(([name, content]) => ({
    name,
    type: "text/plain",
    content,
  }));
  if (intakeRelay) {
    modules.push({
      name: intakeRelay.moduleName,
      type: "application/javascript+module",
      content: relayModuleSource,
    });
  }
  return { metadata, modules };
}

export async function deployCloudflareWorkersAssets({
  connection,
  plan,
  eventName = "",
  repository,
  workflow,
  buildDir,
  workspaceDir = process.cwd(),
  descriptor,
  intakeRelay = null,
  relayModuleSource = "",
  resolveDocumentName,
  wait,
}) {
  const { apiToken, fetchImpl } = connection;
  const { projectName, previewAlias, commitSha } = plan;
  const accountBase = accountUrl(connection);
  assertValidRelayDeploymentInput({ intakeRelay, projectName, relayModuleSource });
  const { lifecycle, isDeclaredPrivate } = assertSafeDeployTarget({
    lifecycle: plan.lifecycle,
    projectName,
    repositoryVisibility: plan.repositoryVisibility,
    eventName,
  });
  const isPersistent = lifecycle === "persistent";
  const allFiles = collectStaticFiles(buildDir, workspaceDir);
  const { assets, controlConfigs } = partitionWorkersAssets(allFiles);
  if (assets.length === 0) {
    throw new Error(
      `Preview build directory "${buildDir}" contains no uploadable static assets after excluding control files`,
    );
  }
  scanPreviewAssets(allFiles, {
    enforceMachineScan:
      isPersistent || !isDeclaredPrivate || projectName === DEFAULT_PUBLIC_PREVIEW_PROJECT,
  });

  const { manifest, filesByHash } = buildManifestAndIndex(assets);
  const scriptBase = `${accountBase}/workers/scripts/${encodeURIComponent(projectName)}`;
  const previews = isPersistent ? [] : await listPreviews(connection);
  const documentName = resolveDocumentName({ files: assets, plan, repository, previews });

  let rawUrl;
  if (isPersistent) {
    await assertScriptSubdomainEnabled({ scriptBase, projectName, apiToken, fetchImpl });
    const subdomain = await resolveAccountSubdomain({ accountBase, apiToken, fetchImpl });
    rawUrl = `https://${projectName}.${subdomain}.workers.dev/`;
  } else {
    rawUrl = await savePreview(connection, {
      alias: previewAlias,
      record: { repository, targetNumber: plan.targetNumber, documentName, workflow },
      exists: previews.some((preview) => preview.alias === previewAlias),
    });
  }
  const urlCheck = validatePreviewUrl(
    rawUrl,
    descriptor.allowedHostSuffixes,
    descriptor.minHostnameLabels,
  );
  if (!urlCheck.ok) {
    throw new Error(`Workers preview URL is invalid: ${urlCheck.error}`);
  }
  const isBehindLogin = !isPersistent && needsLogin(plan);
  if (isBehindLogin) await requireLogin({ url: urlCheck.url, fetchImpl, wait });

  const completionJwt = await uploadStaticAssetsSession({
    scriptBase,
    accountBase,
    manifest,
    filesByHash,
    apiToken,
    fetchImpl,
  });
  if (!isPersistent) {
    const { deploymentId, urls } = await createPreviewDeployment(connection, {
      alias: previewAlias,
      ...buildPreviewDeployment({
        previewAlias,
        commitSha,
        completionJwt,
        controlConfigs,
        intakeRelay,
        relayModuleSource,
      }),
    });
    if (isBehindLogin) {
      await deleteUnlessBehindLogin(connection, { alias: previewAlias, urls, wait });
    }
    return { previewUrl: urlCheck.url, deploymentId, documentName };
  }

  const versionId = await createWorkersVersion({
    scriptBase,
    projectName,
    commitSha,
    completionJwt,
    controlConfigs,
    apiToken,
    fetchImpl,
  });
  const deploymentId = await createWorkersDeployment({
    scriptBase,
    projectName,
    versionId,
    commitSha,
    apiToken,
    fetchImpl,
  });
  return { previewUrl: urlCheck.url, deploymentId, documentName };
}
