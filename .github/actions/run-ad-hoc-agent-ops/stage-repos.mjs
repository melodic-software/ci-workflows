#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { buildContextManifest, parseContextRepos } from "#automation-core/capabilities/ad-hoc";
import { writeGithubOutputs } from "#automation-core/runtime";

export function cloneContextRepo({ repo, targetDir, token, serverUrl, execImpl = execFileSync }) {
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

export async function runStageRepos({ env = process.env, execImpl = execFileSync } = {}) {
  const repository = (env.GITHUB_REPOSITORY ?? "").trim();
  const contextDir = (env.CONTEXT_DIR ?? "").trim();
  const token = (env.GH_TOKEN ?? "").trim();
  const serverUrl = (env.GITHUB_SERVER_URL ?? "https://github.com").trim();
  const artifactName = (env.TARGET_ARTIFACT_NAME ?? "").trim();
  const githubOutput = env.GITHUB_OUTPUT ?? "";

  if (!contextDir) throw new Error("CONTEXT_DIR is required for stage-repos");
  const parsed = parseContextRepos(env.CONTEXT_REPOS, repository);
  if (!parsed.ok) throw new Error(`Invalid context-repos: ${parsed.error}`);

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
