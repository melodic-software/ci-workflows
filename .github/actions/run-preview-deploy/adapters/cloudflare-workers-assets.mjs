import process from "node:process";

import {
  ALLOWED_PERSISTENT_EVENTS,
  DEFAULT_PREVIEW_LIFECYCLE,
  DEFAULT_PUBLIC_PREVIEW_PROJECT,
  isAllowedPersistentEvent,
  isSharedEphemeralPreviewProject,
  parsePreviewLifecycle,
  validatePreviewUrl,
} from "#automation-core/capabilities/preview-deploy";

import { scanPreviewAssets } from "./content-scan.mjs";
import { collectStaticFiles } from "./static-assets.mjs";

const REQUEST_TIMEOUT_MS = 30_000;
const UPLOAD_TIMEOUT_MS = 90_000;
const DEFAULT_API_BASE = "https://api.cloudflare.com/client/v4";
const SUBDOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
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

async function fetchCloudflareJson({
  url,
  method = "GET",
  token,
  body,
  headers = {},
  timeoutMs = REQUEST_TIMEOUT_MS,
  fetchImpl,
}) {
  const res = await fetchImpl(url, {
    method,
    headers: { authorization: `Bearer ${token}`, ...headers },
    ...(body === undefined ? {} : { body }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  let parsed = null;
  try {
    parsed = JSON.parse(await res.text());
  } catch {
    parsed = null;
  }
  if (!res.ok || (typeof parsed?.success === "boolean" && !parsed.success)) {
    const firstErr = Array.isArray(parsed?.errors) ? parsed.errors[0]?.message : "";
    throw new Error(
      `Cloudflare Workers API request failed (HTTP ${res.status})${firstErr ? `: ${firstErr}` : ""}`,
    );
  }
  return parsed?.result;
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
  previewAlias,
  lifecycle,
  commitSha,
  completionJwt,
  controlConfigs,
  apiToken,
  fetchImpl,
}) {
  const shortSha = commitSha.slice(0, 12);
  const annotations =
    lifecycle === "persistent"
      ? {
          "workers/tag": shortSha,
          "workers/commit_sha": commitSha,
          "workers/message": `Persistent preview version for ${projectName} (${shortSha})`,
        }
      : {
          "workers/alias": previewAlias,
          "workers/tag": shortSha,
          "workers/commit_sha": commitSha,
          "workers/message": `Interactive preview for ${previewAlias} (${shortSha})`,
        };
  const metadata = {
    assets: {
      jwt: completionJwt,
      config: {
        html_handling: "auto-trailing-slash",
        ...controlConfigs,
      },
    },
    annotations,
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
  if (
    lifecycle === "ephemeral" &&
    typeof version?.metadata?.has_preview === "boolean" &&
    !version.metadata.has_preview
  ) {
    throw new Error(
      `Cloudflare Workers Version URLs (preview_urls) are disabled on Worker "${projectName}"`,
    );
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
    timeoutMs: REQUEST_TIMEOUT_MS,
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

export async function deployCloudflareWorkersAssets({
  projectName,
  previewAlias,
  lifecycle = DEFAULT_PREVIEW_LIFECYCLE,
  eventName = "",
  buildDir,
  workspaceDir = process.cwd(),
  commitSha,
  repositoryVisibility = "unknown",
  apiToken,
  accountId,
  allowedHostSuffixes,
  minHostnameLabels = 4,
  apiBaseUrl = DEFAULT_API_BASE,
  fetchImpl = fetch,
}) {
  if (!apiToken || !accountId) {
    throw new Error(
      "PREVIEW_DEPLOY_TOKEN and PREVIEW_DEPLOY_ACCOUNT_ID are required for deployment",
    );
  }
  const { lifecycle: resolvedLifecycle, isDeclaredPrivate } = assertSafeDeployTarget({
    lifecycle,
    projectName,
    repositoryVisibility,
    eventName,
  });
  const allFiles = collectStaticFiles(buildDir, workspaceDir);
  const { assets, controlConfigs } = partitionWorkersAssets(allFiles);
  if (assets.length === 0) {
    throw new Error(
      `Preview build directory "${buildDir}" contains no uploadable static assets after excluding control files`,
    );
  }
  scanPreviewAssets(allFiles, {
    enforceMachineScan:
      resolvedLifecycle === "persistent" ||
      !isDeclaredPrivate ||
      projectName === DEFAULT_PUBLIC_PREVIEW_PROJECT,
  });

  const { manifest, filesByHash } = buildManifestAndIndex(assets);
  const apiBase = apiBaseUrl.replace(/\/+$/u, "");
  const accountBase = `${apiBase}/accounts/${encodeURIComponent(accountId)}`;
  const scriptBase = `${accountBase}/workers/scripts/${encodeURIComponent(projectName)}`;

  if (resolvedLifecycle === "persistent") {
    await assertScriptSubdomainEnabled({ scriptBase, projectName, apiToken, fetchImpl });
  }
  const subdomain = await resolveAccountSubdomain({ accountBase, apiToken, fetchImpl });
  const rawUrl =
    resolvedLifecycle === "persistent"
      ? `https://${projectName}.${subdomain}.workers.dev/`
      : `https://${previewAlias}-${projectName}.${subdomain}.workers.dev/`;
  const urlCheck = validatePreviewUrl(rawUrl, allowedHostSuffixes, minHostnameLabels);
  if (!urlCheck.ok) {
    throw new Error(`Constructed Workers preview URL is invalid: ${urlCheck.error}`);
  }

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
  const completionJwt =
    nonEmptyBuckets.length === 0
      ? uploadJwt
      : await uploadAssetBuckets({
          accountBase,
          uploadJwt,
          buckets: nonEmptyBuckets,
          filesByHash,
          fetchImpl,
        });

  const versionId = await createWorkersVersion({
    scriptBase,
    projectName,
    previewAlias,
    lifecycle: resolvedLifecycle,
    commitSha,
    completionJwt,
    controlConfigs,
    apiToken,
    fetchImpl,
  });

  const deploymentId =
    resolvedLifecycle === "persistent"
      ? await createWorkersDeployment({
          scriptBase,
          projectName,
          versionId,
          commitSha,
          apiToken,
          fetchImpl,
        })
      : versionId;

  return {
    previewUrl: urlCheck.url,
    deploymentId,
    versionId,
    filesUploaded: assets.length,
  };
}
