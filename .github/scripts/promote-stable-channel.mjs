/**
 * Automated `@canary`/`@main` -> `@stable` channel promotion helper.
 * Verifies `ci-workflows` main health, checks designated canary repositories,
 * enforces fast-forward ancestry, and updates `refs/tags/<target-tag>`.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

const SHA40_RE = /^[0-9a-f]{40}$/u;
const TAG_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/iu;
const FAILING_CONCLUSIONS = new Set([
  "failure",
  "timed_out",
  "startup_failure",
  "action_required",
]);

export const DEFAULT_CANARY_REPOS = Object.freeze([
  "melodic-software/pr-pipeline-sandbox",
  "melodic-software/claude-code-plugins",
]);

/** Pure gate verifying main checks and canary repository run statuses. */
export function evaluateStablePromotionGate({
  sourceSha,
  currentStableSha = "",
  isFastForward = true,
  mainCiConclusion = "",
  canaryStatuses = [],
  targetTag = "stable",
}) {
  const sha = String(sourceSha || "")
    .trim()
    .toLowerCase();
  const tag = String(targetTag || "stable").trim();
  const reasons = [];

  if (!SHA40_RE.test(sha)) {
    reasons.push("sourceSha must be a 40-hex commit SHA");
  }
  if (!TAG_NAME_RE.test(tag)) {
    reasons.push(`invalid targetTag "${tag}"`);
  }
  if (String(mainCiConclusion || "").toLowerCase() !== "success") {
    reasons.push(
      `main CI Status conclusion is "${mainCiConclusion || "missing"}", expected "success"`,
    );
  }
  if (
    currentStableSha &&
    SHA40_RE.test(currentStableSha.toLowerCase()) &&
    currentStableSha.toLowerCase() !== sha &&
    !isFastForward
  ) {
    reasons.push(
      `refusing non-fast-forward promotion from ${currentStableSha.slice(0, 12)} to ${sha.slice(0, 12)}`,
    );
  }
  for (const canary of canaryStatuses) {
    const conclusion = String(canary?.conclusion || "").toLowerCase();
    if (FAILING_CONCLUSIONS.has(conclusion)) {
      reasons.push(
        `canary ${canary.repo} latest run concluded "${conclusion}"`,
      );
    }
  }
  const alreadyAtTarget =
    currentStableSha !== "" && currentStableSha.toLowerCase() === sha;

  return Object.freeze({
    promote: reasons.length === 0 && !alreadyAtTarget,
    alreadyAtTarget,
    targetTag: tag,
    sourceSha: sha,
    reasons: Object.freeze(reasons),
  });
}

async function githubRequest(token, urlPath, { method = "GET", body } = {}) {
  const res = await fetch(`https://api.github.com${urlPath}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (res.status === 404) return { status: 404, data: null };
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(`GitHub API ${method} ${urlPath} failed (${res.status})`);
  }
  return { status: res.status, data };
}

function isAncestor(repoDir, ancestorSha, descendantSha) {
  try {
    execFileSync(
      "git",
      [
        "-C",
        repoDir,
        "merge-base",
        "--is-ancestor",
        ancestorSha,
        descendantSha,
      ],
      { stdio: "ignore" },
    );
    return true;
  } catch {
    return false;
  }
}

async function fetchMainCiConclusion(readToken, repository, sourceSha) {
  const checkRes = await githubRequest(
    readToken,
    `/repos/${repository}/commits/${sourceSha}/check-runs?check_name=${encodeURIComponent("CI Status")}&per_page=10`,
  );
  const completedChecks = (checkRes.data?.check_runs || [])
    .filter((c) => c.status === "completed")
    .sort((a, b) =>
      String(b.completed_at || "").localeCompare(String(a.completed_at || "")),
    );
  return completedChecks[0]?.conclusion || "";
}

async function fetchCanaryStatuses(readToken, canaryRepos) {
  const canaryStatuses = [];
  for (const canaryRepo of canaryRepos) {
    try {
      const runsRes = await githubRequest(
        readToken,
        `/repos/${canaryRepo}/actions/runs?branch=main&event=push&per_page=5`,
      );
      const latest = (runsRes.data?.workflow_runs || []).find(
        (r) => r.status === "completed",
      );
      canaryStatuses.push({
        repo: canaryRepo,
        conclusion: latest?.conclusion || "unknown",
      });
    } catch {
      canaryStatuses.push({ repo: canaryRepo, conclusion: "unknown" });
    }
  }
  return canaryStatuses;
}

async function applyStableTagPromotion({
  writeToken,
  repository,
  targetTag,
  sourceSha,
  tagExists,
}) {
  if (!tagExists) {
    await githubRequest(writeToken, `/repos/${repository}/git/refs`, {
      method: "POST",
      body: { ref: `refs/tags/${targetTag}`, sha: sourceSha },
    });
    return "created";
  }
  await githubRequest(
    writeToken,
    `/repos/${repository}/git/refs/tags/${encodeURIComponent(targetTag)}`,
    {
      method: "PATCH",
      body: { sha: sourceSha, force: false },
    },
  );
  return "promoted";
}

function resolvePromotionAction({ gate, dryRun }) {
  if (gate.alreadyAtTarget) return "up-to-date";
  if (gate.promote && dryRun) return "dry-run-eligible";
  if (gate.promote) return "promote";
  return gate.reasons.length > 0 ? "blocked" : "skipped";
}

function writePromotionArtifacts({
  env,
  action,
  targetTag,
  sourceSha,
  currentStableSha,
  reasons,
}) {
  if (env.GITHUB_OUTPUT) {
    fs.appendFileSync(
      env.GITHUB_OUTPUT,
      `action=${action}\npromoted=${String(action === "promoted" || action === "created")}\ntarget-tag=${targetTag}\nsource-sha=${sourceSha}\n`,
      "utf8",
    );
  }
  if (env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(
      env.GITHUB_STEP_SUMMARY,
      `### Stable Channel Promotion (\`@${targetTag}\`)\n\n- Action: \`${action}\`\n- Source SHA: \`${sourceSha.slice(0, 12)}\`\n- Previous SHA: \`${currentStableSha ? currentStableSha.slice(0, 12) : "none"}\`\n${reasons.length > 0 ? `- Reasons: ${reasons.join("; ")}\n` : ""}`,
      "utf8",
    );
  }
}

export async function runPromoteStableChannel({
  env = process.env,
  repoDir = process.cwd(),
} = {}) {
  const readToken = String(env.READ_TOKEN || env.GH_TOKEN || "").trim();
  const writeToken = String(env.WRITE_TOKEN || env.GH_TOKEN || "").trim();
  const repository = String(
    env.GITHUB_REPOSITORY || "melodic-software/ci-workflows",
  ).trim();
  const sourceSha = String(env.SOURCE_SHA || env.GITHUB_SHA || "")
    .trim()
    .toLowerCase();
  const targetTag = String(env.TARGET_TAG || "stable").trim();
  const dryRun = String(env.DRY_RUN || "false").trim() === "true";
  const canaryRepos = String(env.CANARY_REPOS || DEFAULT_CANARY_REPOS.join(","))
    .split(",")
    .map((r) => r.trim())
    .filter(Boolean);

  const mainCiConclusion = await fetchMainCiConclusion(
    readToken,
    repository,
    sourceSha,
  );
  const canaryStatuses = await fetchCanaryStatuses(readToken, canaryRepos);
  const refRes = await githubRequest(
    readToken,
    `/repos/${repository}/git/ref/tags/${encodeURIComponent(targetTag)}`,
  );
  const currentStableSha = String(refRes.data?.object?.sha || "").toLowerCase();
  const fastForward =
    !currentStableSha || isAncestor(repoDir, currentStableSha, sourceSha);

  const gate = evaluateStablePromotionGate({
    sourceSha,
    currentStableSha,
    isFastForward: fastForward,
    mainCiConclusion,
    canaryStatuses,
    targetTag,
  });

  const planned = resolvePromotionAction({ gate, dryRun });
  const action =
    planned === "promote"
      ? await applyStableTagPromotion({
          writeToken,
          repository,
          targetTag,
          sourceSha,
          tagExists: refRes.status !== 404,
        })
      : planned;

  writePromotionArtifacts({
    env,
    action,
    targetTag,
    sourceSha,
    currentStableSha,
    reasons: gate.reasons,
  });
  if (action === "blocked") {
    throw new Error(
      `Stable channel promotion blocked: ${gate.reasons.join("; ")}`,
    );
  }
  return { action, gate };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  await runPromoteStableChannel();
}
