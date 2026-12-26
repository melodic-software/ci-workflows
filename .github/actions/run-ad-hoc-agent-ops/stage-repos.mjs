#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { buildContextManifest, parseContextRepos } from "#automation-core/capabilities/ad-hoc";
import { isAgentInstructionPath } from "#automation-core/code-hosting";
import { writeGithubOutputs } from "#automation-core/runtime";

import { isSiblingVisibilityAllowed } from "./prepare-prefetch.mjs";

function stripSymlinksAndInstructions(rootDir) {
  if (!existsSync(rootDir)) return 0;
  let removed = 0;
  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name);
      const relPath = path.relative(rootDir, fullPath).replaceAll("\\", "/");
      const stats = lstatSync(fullPath);
      if (stats.isSymbolicLink()) {
        unlinkSync(fullPath);
        removed += 1;
      } else if (isAgentInstructionPath(relPath)) {
        rmSync(fullPath, { recursive: true, force: true });
        removed += 1;
      } else if (stats.isDirectory()) {
        stack.push(fullPath);
      }
    }
  }
  return removed;
}

async function verifySingleRepoId({
  base,
  headers,
  id,
  expected,
  seen,
  callerVisibility,
  fetchImpl,
}) {
  const res = await fetchImpl(`${base}/repositories/${encodeURIComponent(String(id))}`, {
    headers,
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    throw new Error(`Failed to verify context repository id ${id} (HTTP ${res.status})`);
  }
  const data = await res.json();
  const fullName = typeof data?.full_name === "string" ? data.full_name.toLowerCase() : "";
  if (!expected.has(fullName) || seen.has(fullName)) {
    throw new Error(
      `Verified context repository id ${id} ("${fullName || "unknown"}") does not match validated context-repos`,
    );
  }
  if (
    !isSiblingVisibilityAllowed({
      callerVisibility,
      siblingPrivate: data?.private,
      siblingVisibility: data?.visibility,
    })
  ) {
    throw new Error(
      `Refusing to stage context repository "${fullName}" (visibility "${String(data?.visibility || "private")}") for caller visibility "${callerVisibility || "unknown"}"`,
    );
  }
  seen.add(fullName);
}

async function verifyRepoIdsMatchSlugs({
  apiUrl,
  token,
  repoIds,
  repos,
  callerVisibility = "",
  fetchImpl = fetch,
}) {
  if (!repoIds || repoIds.length === 0) return;
  if (repoIds.length !== repos.length) {
    throw new Error(
      `context-repo-ids count (${repoIds.length}) must match context-repos count (${repos.length})`,
    );
  }
  const expected = new Set(repos.map((r) => r.toLowerCase()));
  const seen = new Set();
  const headers = {
    accept: "application/vnd.github+json",
    "user-agent": "melodic-ci-workflows-ad-hoc-agent",
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  };
  const base = (apiUrl || "https://api.github.com").replace(/\/+$/u, "");
  for (const id of repoIds) {
    await verifySingleRepoId({
      base,
      headers,
      id,
      expected,
      seen,
      callerVisibility,
      fetchImpl,
    });
  }
}

function cloneContextRepo({ repo, targetDir, token, serverUrl, execImpl = execFileSync }) {
  mkdirSync(path.dirname(targetDir), { recursive: true });
  rmSync(targetDir, { recursive: true, force: true });
  const base = (serverUrl || "https://github.com").replace(/\/+$/u, "");
  const cloneUrl = `${base}/${repo}.git`;
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  if (token) {
    const basic = Buffer.from(`x-access-token:${token}`, "utf8").toString("base64");
    if (process.env.GITHUB_ACTIONS === "true") {
      process.stdout.write(`::add-mask::${basic}\n`);
    }
    env.GIT_CONFIG_COUNT = "1";
    env.GIT_CONFIG_KEY_0 = `http.${base}/.extraheader`;
    env.GIT_CONFIG_VALUE_0 = `AUTHORIZATION: basic ${basic}`;
  }
  const args = [
    "-c",
    "credential.helper=",
    "-c",
    "core.symlinks=false",
    "clone",
    "--depth",
    "1",
    "--no-tags",
    cloneUrl,
    targetDir,
  ];
  try {
    execImpl("git", args, {
      encoding: "utf8",
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    throw new Error(`Failed to clone read-only context repository "${repo}"`);
  }
  const sha = execImpl("git", ["-C", targetDir, "rev-parse", "HEAD"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  rmSync(path.join(targetDir, ".git"), { recursive: true, force: true });
  stripSymlinksAndInstructions(targetDir);
  return sha;
}

function readExistingPrefetched(contextDir) {
  const manifestPath = path.join(contextDir, "MANIFEST.json");
  if (!existsSync(manifestPath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
    return Array.isArray(parsed?.prefetched_urls) ? parsed.prefetched_urls : [];
  } catch {
    return [];
  }
}

export async function runStageRepos({
  env = process.env,
  execImpl = execFileSync,
  fetchImpl = fetch,
} = {}) {
  const repository = (env.GITHUB_REPOSITORY ?? "").trim();
  const contextDir = (env.CONTEXT_DIR ?? "").trim();
  const token = (env.GH_TOKEN ?? "").trim();
  const serverUrl = (env.GITHUB_SERVER_URL ?? "https://github.com").trim();
  const apiUrl = (env.GITHUB_API_URL ?? "https://api.github.com").trim();
  const callerVisibility = (env.CALLER_REPO_VISIBILITY ?? "").trim();
  const artifactName = (env.TARGET_ARTIFACT_NAME ?? "").trim();
  const githubOutput = env.GITHUB_OUTPUT ?? "";

  if (!contextDir) throw new Error("CONTEXT_DIR is required for stage-repos");
  const parsed = parseContextRepos(env.CONTEXT_REPOS, repository);
  if (!parsed.ok) throw new Error(`Invalid context-repos: ${parsed.error}`);

  const repoIds = (env.CONTEXT_REPO_IDS ?? "")
    .split(/[\s,]+/u)
    .map((s) => s.trim())
    .filter(Boolean);
  if (repoIds.length > 0) {
    await verifyRepoIdsMatchSlugs({
      apiUrl,
      token,
      repoIds,
      repos: parsed.repos,
      callerVisibility,
      fetchImpl,
    });
  }

  mkdirSync(contextDir, { recursive: true });
  const stagedRepos = [];
  for (const repo of parsed.repos) {
    const [owner, name] = repo.split("/");
    const relPath = `repos/${owner}/${name}`;
    const dest = path.join(contextDir, relPath);
    const sha = cloneContextRepo({
      repo,
      targetDir: dest,
      token,
      serverUrl,
      execImpl,
    });
    stagedRepos.push({
      repository: repo,
      sha,
      path: `.automation-context/${relPath}`,
    });
  }

  const manifest = buildContextManifest({
    contextRepos: stagedRepos,
    prefetchedUrls: readExistingPrefetched(contextDir),
  });
  writeFileSync(path.join(contextDir, "MANIFEST.json"), `${JSON.stringify(manifest, null, 2)}\n`);

  const outputs = {
    "context-dir": contextDir,
    "artifact-name": artifactName,
  };
  if (githubOutput) {
    writeGithubOutputs(outputs, githubOutput);
  }
  return { manifest, outputs };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  runStageRepos().catch((error) => {
    process.stderr.write(`::error::${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
