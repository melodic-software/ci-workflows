import { tmpdir } from "node:os";
import path from "node:path";

const DEFAULT_BRANCH = "main";

function resolveOptionField(env, envKey, optKeys) {
  if (env[envKey] !== undefined && env[envKey] !== "") return env[envKey];
  const rawOpts = (env.OPTIONS_JSON ?? "").trim();
  if (!rawOpts) return undefined;
  try {
    const parsed = JSON.parse(rawOpts);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    for (const key of optKeys) {
      if (parsed[key] !== undefined && parsed[key] !== null) return parsed[key];
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function envStr(env, key, fallback = "") {
  return (env[key] ?? fallback).trim();
}

function parseStrictHoldOption(raw) {
  if (typeof raw === "boolean") return raw;
  if (raw === undefined || raw === null || raw === "" || raw === "false") {
    return false;
  }
  if (raw === "true") {
    return true;
  }
  throw new Error(
    `Invalid hold option: expected true, false, or empty; got ${JSON.stringify(raw)}`,
  );
}

export function readPrepareParams(env) {
  const defaultTemp = path.join(env.RUNNER_TEMP ?? tmpdir(), "ad-hoc-context");
  const rawHold = envStr(env, "HOLD_INPUT") || resolveOptionField(env, "HOLD", ["hold"]);
  return {
    repository: envStr(env, "GITHUB_REPOSITORY"),
    apiUrl: envStr(env, "GITHUB_API_URL", "https://api.github.com"),
    token: envStr(env, "GH_TOKEN"),
    eventName: env.EVENT_NAME ?? env.GITHUB_EVENT_NAME ?? "",
    capability: envStr(env, "CAPABILITY", "simplify-code"),
    mode: envStr(env, "MODE", "readonly"),
    hold: parseStrictHoldOption(rawHold),
    baseBranch: envStr(env, "BASE_BRANCH", DEFAULT_BRANCH) || DEFAULT_BRANCH,
    defaultBranch: envStr(env, "DEFAULT_BRANCH", DEFAULT_BRANCH) || DEFAULT_BRANCH,
    headSha: envStr(env, "HEAD_SHA") || envStr(env, "GITHUB_SHA"),
    runId: envStr(env, "GITHUB_RUN_ID") || envStr(env, "RUN_ID", "0"),
    runAttempt: envStr(env, "GITHUB_RUN_ATTEMPT") || envStr(env, "RUN_ATTEMPT", "1"),
    taskInstructions: env.TASK_INSTRUCTIONS,
    issueArtifactRef: env.ISSUE_ARTIFACT_REF,
    closesIssue: String(resolveOptionField(env, "CLOSES_ISSUE", ["closes-issue"]) ?? ""),
    issueOfTurn: env.ISSUE_OF_TURN ?? "",
    excludePaths: env.EXCLUDE_PATHS,
    contextRepos: resolveOptionField(env, "CONTEXT_REPOS", [
      "context-repos",
      "contextRepos",
      "context_repos",
    ]),
    contextRepoIds: resolveOptionField(env, "CONTEXT_REPO_IDS", [
      "context-repo-ids",
      "contextRepoIds",
      "context_repo_ids",
    ]),
    prefetchUrls: resolveOptionField(env, "PREFETCH_URLS", [
      "prefetch-urls",
      "prefetchUrls",
      "prefetch_urls",
    ]),
    allowedPrefetchHosts: envStr(env, "ALLOWED_PREFETCH_HOSTS"),
    allowVerifyShell: envStr(env, "ALLOW_VERIFY_SHELL").toLowerCase() !== "false",
    maxOpenPrs: resolveOptionField(env, "MAX_OPEN_PRS", ["max-open-prs", "maxOpenPrs"]),
    callerVisibility: envStr(env, "CALLER_REPO_VISIBILITY"),
    hasBroker: Boolean(envStr(env, "BROKER_URL") && envStr(env, "BROKER_AUDIENCE")),
    contextDir: envStr(env, "CONTEXT_DIR", defaultTemp),
    githubOutput: env.GITHUB_OUTPUT ?? "",
  };
}
