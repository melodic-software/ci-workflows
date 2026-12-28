import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

import {
  isUpstreamPromptCommit,
  MAX_UPSTREAM_PROMPT_BYTES,
  UPSTREAM_PROMPT_CATALOG,
  UPSTREAM_PROMPTS_REPOSITORY,
} from "../src/capabilities/ad-hoc/index.ts";

const RAW_GITHUB_BASE_URL = "https://raw.githubusercontent.com";
const ALLOWED_REMOTE_CONTENT_TYPES = new Set(["text/plain", "text/markdown"]);
const REMOTE_REQUEST_TIMEOUT_MS = 15_000;
const SYNC_USER_AGENT = "melodic-ci-workflows-sync-upstream-prompts";
const GIT_SYMLINK_MODE = "120000";
const GIT_REGULAR_FILE_MODES = new Set(["100644", "100755"]);
const MAX_GIT_BLOB_BYTES = MAX_UPSTREAM_PROMPT_BYTES * 2;

function validateCommitSha(commit, flagName) {
  if (!isUpstreamPromptCommit(commit)) {
    throw new Error(
      `${flagName} must be a 40-character lowercase hex SHA (got ${JSON.stringify(commit)})`,
    );
  }
  return commit;
}

function resolveCommitFromSourceDir(sourceDir, explicitCommit) {
  if (explicitCommit) {
    const validated = validateCommitSha(explicitCommit, "--commit");
    const resolved = execFileSync(
      "git",
      ["-C", sourceDir, "rev-parse", "--verify", `${validated}^{commit}`],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    ).trim();
    if (resolved !== validated) {
      throw new Error(`Commit ${validated} did not resolve cleanly in ${sourceDir}`);
    }
    return validated;
  }
  const sha = execFileSync("git", ["-C", sourceDir, "rev-parse", "HEAD"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  return validateCommitSha(sha, "git rev-parse HEAD");
}

function readCommittedPromptFromGit(sourceDir, sourceCommit, sourcePath) {
  const treeLine = execFileSync(
    "git",
    ["-C", sourceDir, "ls-tree", sourceCommit, "--", sourcePath],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  ).trim();
  if (!treeLine) {
    throw new Error(
      `Missing canonical upstream prompt "${sourcePath}" at commit ${sourceCommit} in ${sourceDir}`,
    );
  }
  const [mode = "", objectType = ""] = treeLine.split(/\s+/u);
  if (mode === GIT_SYMLINK_MODE) {
    throw new Error(`Refusing symlink for source prompt "${sourcePath}" at commit ${sourceCommit}`);
  }
  if (objectType !== "blob" || !GIT_REGULAR_FILE_MODES.has(mode)) {
    throw new Error(
      `Canonical upstream prompt "${sourcePath}" at commit ${sourceCommit} is not a regular blob (got ${mode} ${objectType})`,
    );
  }
  const rawBuffer = execFileSync(
    "git",
    ["-C", sourceDir, "show", `${sourceCommit}:${sourcePath}`],
    {
      maxBuffer: MAX_GIT_BLOB_BYTES,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  return rawBuffer.toString("utf8");
}

export function readGitPrompts(sourceDir, commit) {
  const resolvedSourceDir = resolve(sourceDir);
  if (!existsSync(resolvedSourceDir)) {
    throw new Error(`Source directory does not exist: ${resolvedSourceDir}`);
  }
  const sourceCommit = resolveCommitFromSourceDir(resolvedSourceDir, commit);
  const prompts = UPSTREAM_PROMPT_CATALOG.map((entry) => ({
    ...entry,
    content: readCommittedPromptFromGit(resolvedSourceDir, sourceCommit, entry.sourcePath),
  }));
  return { sourceCommit, prompts };
}

function assertAllowedRemoteContentType(response, url) {
  const rawType = (response?.headers?.get?.("content-type") ?? "").trim();
  if (rawType === "") return;
  const mimeType = rawType.split(";")[0].trim().toLowerCase();
  if (!ALLOWED_REMOTE_CONTENT_TYPES.has(mimeType)) {
    throw new Error(`Upstream prompt ${url} returned disallowed Content-Type "${rawType}"`);
  }
}

async function readBoundedResponseText(response, url) {
  if (!response.body) {
    const text = await response.text();
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes > MAX_UPSTREAM_PROMPT_BYTES) {
      throw new Error(
        `Upstream prompt ${url} exceeds ${MAX_UPSTREAM_PROMPT_BYTES}-byte limit (${bytes} bytes)`,
      );
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      total += value.byteLength;
      if (total > MAX_UPSTREAM_PROMPT_BYTES) {
        throw new Error(`Upstream prompt ${url} exceeds ${MAX_UPSTREAM_PROMPT_BYTES}-byte limit`);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function readRemotePrompts(commit, fetchImpl) {
  const sourceCommit = validateCommitSha(commit, "--commit");
  const prompts = [];
  for (const entry of UPSTREAM_PROMPT_CATALOG) {
    const url = `${RAW_GITHUB_BASE_URL}/${UPSTREAM_PROMPTS_REPOSITORY}/${sourceCommit}/${entry.sourcePath}`;
    const response = await fetchImpl(url, {
      redirect: "error",
      signal: AbortSignal.timeout(REMOTE_REQUEST_TIMEOUT_MS),
      headers: {
        accept: [...ALLOWED_REMOTE_CONTENT_TYPES].join(", "),
        "user-agent": SYNC_USER_AGENT,
      },
    });
    if (!response.ok) {
      throw new Error(`Failed to fetch ${url} (HTTP ${response.status})`);
    }
    assertAllowedRemoteContentType(response, url);
    prompts.push({ ...entry, content: await readBoundedResponseText(response, url) });
  }
  return { sourceCommit, prompts };
}
