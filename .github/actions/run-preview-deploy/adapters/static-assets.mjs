import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";

const MAX_UPLOAD_FILES = 500;
const MAX_SINGLE_FILE_BYTES = 25 * 1024 * 1024;
const MAX_TOTAL_UPLOAD_BYTES = 50 * 1024 * 1024;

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
    throw new Error(`Preview asset ${JSON.stringify(entryName)} exceeds 25 MiB single-file limit`);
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

export function collectStaticFiles(rootDir, workspaceDir) {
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
