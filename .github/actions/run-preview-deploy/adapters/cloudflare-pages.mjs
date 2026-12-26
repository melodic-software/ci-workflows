import process from "node:process";

import { validatePreviewUrl } from "#automation-core/capabilities/preview-deploy";

import { collectStaticFiles } from "./static-assets.mjs";

const MAX_UPLOAD_BATCH_BYTES = 20 * 1024 * 1024;
const UPLOAD_BATCH_SIZE = 50;
const REQUEST_TIMEOUT_MS = 30_000;
const UPLOAD_TIMEOUT_MS = 90_000;
const MAX_DEPLOYMENT_POLLS = 10;
const DEFAULT_POLL_DELAY_MS = 2_000;
const DEFAULT_API_BASE = "https://api.cloudflare.com/client/v4";
const CONTROL_FORM_FILES = new Set(["/_headers", "/_redirects"]);
const TERMINAL_FAILURE_STAGES = new Set(["failure", "canceled"]);

function groupUploadBatches(uniqueUploads) {
  const batches = [];
  let current = [];
  let currentBytes = 0;
  for (const file of uniqueUploads) {
    const payload = {
      key: file.hash,
      value: file.base64,
      metadata: { contentType: file.contentType },
      base64: true,
    };
    const itemBytes = Buffer.byteLength(payload.value, "utf8") + 160;
    if (
      current.length > 0 &&
      (current.length >= UPLOAD_BATCH_SIZE || currentBytes + itemBytes > MAX_UPLOAD_BATCH_BYTES)
    ) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(payload);
    currentBytes += itemBytes;
  }
  if (current.length > 0) {
    batches.push(current);
  }
  return batches;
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
    headers: {
      authorization: `Bearer ${token}`,
      ...headers,
    },
    ...(body === undefined ? {} : { body }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  if (!res.ok || (typeof parsed?.success === "boolean" && !parsed.success)) {
    const firstErr = Array.isArray(parsed?.errors) ? parsed.errors[0]?.message : "";
    throw new Error(
      `Cloudflare Pages API request failed (HTTP ${res.status})${firstErr ? `: ${firstErr}` : ""}`,
    );
  }
  return parsed?.result;
}

async function uploadMissingAssets({ apiBase, jwt, files, fetchImpl }) {
  const allHashes = [...new Set(files.map((f) => f.hash))];
  const missing = await fetchCloudflareJson({
    url: `${apiBase}/pages/assets/check-missing`,
    method: "POST",
    token: jwt,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ hashes: allHashes }),
    fetchImpl,
  });
  if (!Array.isArray(missing)) {
    throw new Error("Cloudflare Pages check-missing response missing hash array");
  }
  const missingSet = new Set(missing);
  const toUpload = files.filter((f) => missingSet.has(f.hash));
  const seenUpload = new Set();
  const uniqueUploads = toUpload.filter((f) => {
    if (seenUpload.has(f.hash)) return false;
    seenUpload.add(f.hash);
    return true;
  });

  for (const batch of groupUploadBatches(uniqueUploads)) {
    await fetchCloudflareJson({
      url: `${apiBase}/pages/assets/upload`,
      method: "POST",
      token: jwt,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(batch),
      timeoutMs: UPLOAD_TIMEOUT_MS,
      fetchImpl,
    });
  }

  await fetchCloudflareJson({
    url: `${apiBase}/pages/assets/upsert-hashes`,
    method: "POST",
    token: jwt,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ hashes: allHashes }),
    fetchImpl,
  });
}

function partitionPreviewAssets(files) {
  const assets = [];
  const controlFiles = [];
  for (const file of files) {
    if (file.manifestPath === "/_worker.js" || file.manifestPath.startsWith("/_worker.js/")) {
      throw new Error(
        "Cloudflare Pages preview-deploy supports static assets only; _worker.js is not supported",
      );
    }
    if (CONTROL_FORM_FILES.has(file.manifestPath)) {
      controlFiles.push(file);
    } else {
      assets.push(file);
    }
  }
  return { assets, controlFiles };
}

async function assertNotProductionBranch({ projectBase, branchName, apiToken, fetchImpl }) {
  const project = await fetchCloudflareJson({
    url: projectBase,
    method: "GET",
    token: apiToken,
    fetchImpl,
  });
  const prodBranch =
    typeof project?.production_branch === "string" ? project.production_branch.trim() : "";
  if (!prodBranch) throw new Error("Cloudflare Pages project metadata missing production_branch");
  if (prodBranch === branchName) {
    throw new Error(
      `Refusing preview deploy: branch "${branchName}" matches project production_branch "${prodBranch}"`,
    );
  }
}

async function waitForDeploymentReady({
  projectBase,
  deployment,
  apiToken,
  pollDelayMs,
  fetchImpl,
}) {
  let current = deployment;
  const deploymentId = typeof current?.id === "string" ? current.id.trim() : "";
  for (let attempt = 0; attempt <= MAX_DEPLOYMENT_POLLS; attempt += 1) {
    const status =
      typeof current?.latest_stage?.status === "string"
        ? current.latest_stage.status.trim().toLowerCase()
        : "";
    if (status === "" || status === "success") return current;
    if (TERMINAL_FAILURE_STAGES.has(status)) {
      throw new Error(`Cloudflare Pages preview deployment "${deploymentId}" failed (${status})`);
    }
    if (!deploymentId || attempt === MAX_DEPLOYMENT_POLLS) {
      throw new Error(
        `Cloudflare Pages preview deployment "${deploymentId}" did not reach success (${status})`,
      );
    }
    if (pollDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, pollDelayMs));
    current = await fetchCloudflareJson({
      url: `${projectBase}/deployments/${encodeURIComponent(deploymentId)}`,
      method: "GET",
      token: apiToken,
      fetchImpl,
    });
  }
  return current;
}

export async function deployCloudflarePages({
  projectName,
  buildDir,
  workspaceDir = process.cwd(),
  branchName,
  commitSha,
  apiToken,
  accountId,
  allowedHostSuffixes,
  apiBaseUrl = DEFAULT_API_BASE,
  pollDelayMs = DEFAULT_POLL_DELAY_MS,
  fetchImpl = fetch,
}) {
  if (!apiToken || !accountId) {
    throw new Error("CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are required for deployment");
  }
  const { assets, controlFiles } = partitionPreviewAssets(
    collectStaticFiles(buildDir, workspaceDir),
  );
  const apiBase = apiBaseUrl.replace(/\/+$/u, "");
  const projectBase = `${apiBase}/accounts/${encodeURIComponent(accountId)}/pages/projects/${encodeURIComponent(projectName)}`;

  await assertNotProductionBranch({ projectBase, branchName, apiToken, fetchImpl });

  const tokenResult = await fetchCloudflareJson({
    url: `${projectBase}/upload-token`,
    method: "GET",
    token: apiToken,
    fetchImpl,
  });
  const jwt = typeof tokenResult?.jwt === "string" ? tokenResult.jwt.trim() : "";
  if (!jwt) {
    throw new Error("Cloudflare Pages upload-token response missing jwt");
  }
  if (process.env.GITHUB_ACTIONS === "true") {
    process.stdout.write(`::add-mask::${jwt}\n`);
  }

  await uploadMissingAssets({ apiBase, jwt, files: assets, fetchImpl });

  const manifest = Object.fromEntries(assets.map((f) => [f.manifestPath, f.hash]));
  const form = new FormData();
  form.set("manifest", JSON.stringify(manifest));
  form.set("branch", branchName);
  form.set("commit_hash", commitSha);
  form.set("commit_message", `Interactive preview for ${branchName} (${commitSha.slice(0, 12)})`);
  for (const control of controlFiles) {
    const fieldName = control.manifestPath.slice(1);
    form.set(
      fieldName,
      new Blob([control.content], { type: "text/plain; charset=utf-8" }),
      fieldName,
    );
  }

  const created = await fetchCloudflareJson({
    url: `${projectBase}/deployments`,
    method: "POST",
    token: apiToken,
    body: form,
    timeoutMs: UPLOAD_TIMEOUT_MS,
    fetchImpl,
  });

  if (created?.environment !== "preview") {
    throw new Error(
      `Cloudflare Pages created a non-preview deployment (environment=${JSON.stringify(created?.environment ?? null)})`,
    );
  }
  const deployment = await waitForDeploymentReady({
    projectBase,
    deployment: created,
    apiToken,
    pollDelayMs,
    fetchImpl,
  });
  const rawUrl = typeof deployment?.url === "string" ? deployment.url : "";
  const urlCheck = validatePreviewUrl(rawUrl, allowedHostSuffixes);
  if (!urlCheck.ok) {
    throw new Error(`Provider returned invalid preview URL: ${urlCheck.error}`);
  }
  const deploymentId = typeof deployment?.id === "string" ? deployment.id.trim() : "";
  return {
    previewUrl: urlCheck.url,
    deploymentId,
    filesUploaded: assets.length,
  };
}
