import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import process from "node:process";

import { validatePreviewUrl } from "#automation-core/capabilities/preview-deploy";

const MAX_UPLOAD_FILES = 500;
const MAX_SINGLE_FILE_BYTES = 25 * 1024 * 1024;
const MAX_TOTAL_UPLOAD_BYTES = 50 * 1024 * 1024;
const MAX_UPLOAD_BATCH_BYTES = 20 * 1024 * 1024;
const UPLOAD_BATCH_SIZE = 50;
const REQUEST_TIMEOUT_MS = 30_000;
const UPLOAD_TIMEOUT_MS = 90_000;
const DEFAULT_API_BASE = "https://api.cloudflare.com/client/v4";
const CONTROL_FORM_FILES = new Set(["/_headers", "/_redirects"]);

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

function shouldSkipEntryName(name) {
  return name === "node_modules" || (name.startsWith(".") && name !== ".well-known");
}

function assertNoSymlinkPathSegments(baseDir, targetDir) {
  const rel = path.relative(baseDir, targetDir);
  if (rel === "" || rel === "." || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(
      `Preview build directory "${targetDir}" must resolve to a subdirectory inside "${baseDir}"`,
    );
  }
  let cursor = baseDir;
  for (const segment of rel.split(path.sep)) {
    cursor = path.join(cursor, segment);
    if (!existsSync(cursor)) {
      throw new Error(
        `Preview build directory "${targetDir}" does not exist or is not a directory`,
      );
    }
    if (lstatSync(cursor).isSymbolicLink()) {
      throw new Error(`Preview build directory "${targetDir}" must not traverse symlinks`);
    }
  }
}

function assertBuildDirInsideWorkspace(rootDir, workspaceDir) {
  const realWorkspace = realpathSync(workspaceDir);
  const resolvedRoot = path.resolve(rootDir);
  const relToLogical = path.relative(path.resolve(workspaceDir), resolvedRoot);
  if (relToLogical.startsWith("..") || path.isAbsolute(relToLogical) || relToLogical === "") {
    throw new Error(
      `Preview build directory "${rootDir}" must resolve to a subdirectory inside workspace "${workspaceDir}"`,
    );
  }
  assertNoSymlinkPathSegments(realWorkspace, path.join(realWorkspace, relToLogical));
  const realBuildDir = realpathSync(resolvedRoot);
  const relReal = path.relative(realWorkspace, realBuildDir);
  if (relReal === "" || relReal === "." || relReal.startsWith("..") || path.isAbsolute(relReal)) {
    throw new Error(
      `Preview build directory "${rootDir}" must resolve to a subdirectory inside workspace "${workspaceDir}"`,
    );
  }
  if (!lstatSync(realBuildDir).isDirectory()) {
    throw new Error(`Preview build directory "${rootDir}" does not exist or is not a directory`);
  }
  return realBuildDir;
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
    rawBytes: content.byteLength,
    content,
  };
}

function collectDirectoryEntries({ rootDir, current, stack, files, budget }) {
  const entries = readdirSync(current, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    if (shouldSkipEntryName(entry.name)) continue;
    const fullPath = path.join(current, entry.name);
    const stats = lstatSync(fullPath);
    if (stats.isSymbolicLink()) continue;
    if (stats.isDirectory()) {
      stack.push(fullPath);
      continue;
    }
    if (!stats.isFile()) continue;
    budget.totalBytes += stats.size;
    if (budget.totalBytes > MAX_TOTAL_UPLOAD_BYTES) {
      throw new Error(
        `Preview build directory exceeds maximum total upload budget of ${MAX_TOTAL_UPLOAD_BYTES} bytes`,
      );
    }
    files.push(buildUploadFileEntry(rootDir, fullPath, entry.name, stats.size));
    if (files.length > MAX_UPLOAD_FILES) {
      throw new Error(`Preview build directory exceeds maximum of ${MAX_UPLOAD_FILES} files`);
    }
  }
}

function collectStaticFiles(rootDir, workspaceDir) {
  const realRootDir = assertBuildDirInsideWorkspace(rootDir, workspaceDir);
  const files = [];
  const stack = [realRootDir];
  const budget = { totalBytes: 0 };
  while (stack.length > 0) {
    collectDirectoryEntries({ rootDir: realRootDir, current: stack.pop(), stack, files, budget });
  }
  if (files.length === 0) {
    throw new Error(`Preview build directory "${rootDir}" contains no uploadable static files`);
  }
  return files;
}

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
  const missingSet = new Set(Array.isArray(missing) ? missing : []);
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

  const deployment = await fetchCloudflareJson({
    url: `${projectBase}/deployments`,
    method: "POST",
    token: apiToken,
    body: form,
    timeoutMs: UPLOAD_TIMEOUT_MS,
    fetchImpl,
  });

  if (typeof deployment?.environment === "string" && deployment.environment !== "preview") {
    throw new Error(
      `Refusing non-preview Cloudflare Pages deployment environment "${deployment.environment}"`,
    );
  }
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
