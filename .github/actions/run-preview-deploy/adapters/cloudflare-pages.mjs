import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { validatePreviewUrl } from "#automation-core/capabilities/preview-deploy";

const MAX_UPLOAD_FILES = 500;
const MAX_SINGLE_FILE_BYTES = 25 * 1024 * 1024;
const UPLOAD_BATCH_SIZE = 50;
const REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_API_BASE = "https://api.cloudflare.com/client/v4";

const CONTENT_TYPES = Object.freeze({
  ".css": "text/css; charset=utf-8",
  ".gif": "image/gif",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".xml": "application/xml; charset=utf-8",
});

function inferContentType(relPath) {
  const ext = path.extname(relPath).toLowerCase();
  return CONTENT_TYPES[ext] ?? "application/octet-stream";
}

function computeAssetKey(contentBuf, ext) {
  return createHash("sha256")
    .update(contentBuf.toString("base64"))
    .update(ext.replace(/^\./u, ""))
    .digest("hex")
    .slice(0, 32);
}

function buildUploadFileEntry(rootDir, fullPath, entryName, fileSize) {
  if (fileSize > MAX_SINGLE_FILE_BYTES) {
    throw new Error(`Preview asset "${entryName}" exceeds 25 MiB single-file limit`);
  }
  const relPosix = path.relative(rootDir, fullPath).replaceAll("\\", "/");
  const content = readFileSync(fullPath);
  return {
    manifestPath: `/${relPosix}`,
    hash: computeAssetKey(content, path.extname(relPosix)),
    contentType: inferContentType(relPosix),
    base64: content.toString("base64"),
  };
}

function collectDirectoryEntries({ rootDir, current, stack, files }) {
  const entries = readdirSync(current, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    const fullPath = path.join(current, entry.name);
    const stats = lstatSync(fullPath);
    if (stats.isSymbolicLink()) continue;
    if (stats.isDirectory()) {
      stack.push(fullPath);
      continue;
    }
    if (!stats.isFile()) continue;
    files.push(buildUploadFileEntry(rootDir, fullPath, entry.name, stats.size));
    if (files.length > MAX_UPLOAD_FILES) {
      throw new Error(`Preview build directory exceeds maximum of ${MAX_UPLOAD_FILES} files`);
    }
  }
}

function collectStaticFiles(rootDir) {
  if (!existsSync(rootDir) || !lstatSync(rootDir).isDirectory()) {
    throw new Error(`Preview build directory "${rootDir}" does not exist or is not a directory`);
  }
  const files = [];
  const stack = [rootDir];
  while (stack.length > 0) {
    collectDirectoryEntries({ rootDir, current: stack.pop(), stack, files });
  }
  if (files.length === 0) {
    throw new Error(`Preview build directory "${rootDir}" contains no uploadable static files`);
  }
  return files;
}

async function fetchCloudflareJson({ url, method = "GET", token, body, headers = {}, fetchImpl }) {
  const res = await fetchImpl(url, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...headers,
    },
    ...(body === undefined ? {} : { body }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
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
  const missingSet = new Set(Array.isArray(missing) ? missing : []);
  const toUpload = files.filter((f) => missingSet.has(f.hash));
  const seenUpload = new Set();
  const uniqueUploads = toUpload.filter((f) => {
    if (seenUpload.has(f.hash)) return false;
    seenUpload.add(f.hash);
    return true;
  });

  for (let i = 0; i < uniqueUploads.length; i += UPLOAD_BATCH_SIZE) {
    const batch = uniqueUploads.slice(i, i + UPLOAD_BATCH_SIZE).map((f) => ({
      key: f.hash,
      value: f.base64,
      metadata: { contentType: f.contentType },
      base64: true,
    }));
    await fetchCloudflareJson({
      url: `${apiBase}/pages/assets/upload`,
      method: "POST",
      token: jwt,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(batch),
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

export async function deployCloudflarePages({
  projectName,
  buildDir,
  branchName,
  commitSha,
  apiToken,
  accountId,
  allowedHostSuffixes,
  apiBaseUrl = DEFAULT_API_BASE,
  fetchImpl = fetch,
}) {
  if (!apiToken || !accountId) {
    throw new Error("CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are required for deployment");
  }
  const files = collectStaticFiles(buildDir);
  const apiBase = apiBaseUrl.replace(/\/+$/u, "");
  const projectBase = `${apiBase}/accounts/${encodeURIComponent(accountId)}/pages/projects/${encodeURIComponent(projectName)}`;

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

  await uploadMissingAssets({ apiBase, jwt, files, fetchImpl });

  const manifest = Object.fromEntries(files.map((f) => [f.manifestPath, f.hash]));
  const form = new FormData();
  form.set("manifest", JSON.stringify(manifest));
  form.set("branch", branchName);
  form.set("commit_hash", commitSha);
  form.set("commit_message", `Interactive preview for ${branchName} (${commitSha.slice(0, 12)})`);

  const deployment = await fetchCloudflareJson({
    url: `${projectBase}/deployments`,
    method: "POST",
    token: apiToken,
    body: form,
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
    filesUploaded: files.length,
  };
}
