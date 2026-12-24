import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { readTrustedList } from "../actions/check-trusted-trigger/trusted-actors.mjs";
import { readIssueHold } from "./automation-issue-hold.mjs";
import { readIssueText, selectWorkContextComments } from "./automation-work-comments.mjs";
import { readLabelNames } from "./automation-work-markers.mjs";
import { fetchIssueComments, withBoundedRetry } from "./automation-work-queue.mjs";

export { WORK_ISSUE_COMMENTS_QUERY } from "./automation-work-queue.mjs";

export async function fetchOrgPrTemplate({ github, context, core, env = process.env }) {
  let orgTemplate = null;
  for (const orgPath of [".github/PULL_REQUEST_TEMPLATE.md", "PULL_REQUEST_TEMPLATE.md"]) {
    try {
      const res = await github.rest.repos.getContent({
        owner: context.repo.owner,
        repo: ".github",
        path: orgPath,
      });
      if (res?.data && !Array.isArray(res.data) && typeof res.data.content === "string") {
        orgTemplate = Buffer.from(res.data.content, "base64").toString("utf8");
        break;
      }
    } catch (error) {
      if (error?.status !== 404) {
        core.info(`Org PR template lookup (${orgPath}) skipped: ${error?.message || error}`);
      }
    }
  }
  fs.writeFileSync(env.TEMPLATE_PAYLOAD, JSON.stringify({ orgTemplate }), "utf8");
}

function collectRelativeFiles(rootDir, currentDir = rootDir) {
  if (!fs.existsSync(currentDir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
    const full = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectRelativeFiles(rootDir, full));
    } else if (entry.isFile()) {
      results.push(path.relative(rootDir, full).split(path.sep).join("/"));
    }
  }
  return results.sort((a, b) => a.localeCompare(b));
}

function resolveArtifactRepoFull(repo) {
  if (typeof repo === "string") return repo.trim();
  return repo?.owner && repo?.repo ? `${repo.owner}/${repo.repo}` : "";
}

function runGhArtifactDownload({
  runner,
  ghBin,
  issueNumber,
  repoFull,
  artifactsDir,
  resolvedToken,
  core,
}) {
  try {
    runner(
      ghBin,
      [
        "issue",
        "artifact",
        "download",
        String(issueNumber),
        "--repo",
        repoFull,
        "--dir",
        artifactsDir,
        "--clobber",
      ],
      {
        env: resolvedToken ? { ...process.env, GH_TOKEN: resolvedToken } : process.env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
  } catch (error) {
    const stderr = String(error?.stderr || error?.message || error).trim();
    if (/no artifacts|not found|404/iu.test(stderr)) {
      core?.info?.(`No issue artifacts staged for #${issueNumber}: ${stderr}`);
    } else {
      core?.warning?.(
        `Could not download issue artifacts for #${issueNumber} (continuing fail-soft): ${stderr}`,
      );
    }
  }
}

export function downloadIssueArtifacts({
  issueNumber,
  repo,
  artifactsDir,
  token,
  disabled = false,
  ghBin = "gh",
  execFileSyncFn,
  core,
}) {
  if (disabled || !Number.isInteger(issueNumber) || issueNumber <= 0) return [];
  const resolvedToken = String(token || "").trim();
  if (!resolvedToken && typeof execFileSyncFn !== "function") return [];
  const repoFull = resolveArtifactRepoFull(repo);
  if (!repoFull || !artifactsDir) return [];
  const runner = typeof execFileSyncFn === "function" ? execFileSyncFn : execFileSync;
  fs.mkdirSync(artifactsDir, { recursive: true });
  runGhArtifactDownload({
    runner,
    ghBin,
    issueNumber,
    repoFull,
    artifactsDir,
    resolvedToken,
    core,
  });
  const files = collectRelativeFiles(artifactsDir);
  if (files.length === 0) {
    try {
      fs.rmSync(artifactsDir, { recursive: true, force: true });
    } catch {}
  }
  return files;
}

export async function stageWorkContext({
  github,
  context,
  core,
  env = process.env,
  execFileSyncFn,
}) {
  const issueNumber = Number(env.SELECTED_ISSUE);
  const [issueRes, rawComments, corePkg] = await Promise.all([
    withBoundedRetry(() =>
      github.rest.issues.get({
        ...context.repo,
        issue_number: issueNumber,
        mediaType: { format: "full" },
      }),
    ),
    fetchIssueComments(github, context.repo, issueNumber),
    import("#automation-core"),
  ]);
  const issue = issueRes.data;
  const trustedList = readTrustedList(env, (message) => core.warning(message));
  const { reason, current } =
    env.IS_MANUAL_DISPATCH === "true"
      ? { reason: "" }
      : await withBoundedRetry(() =>
          readIssueHold({
            github,
            repo: context.repo,
            number: issueNumber,
            author: issue.user,
            association: issue.author_association,
            trustedList,
          }),
        );
  if (reason) {
    throw new Error(`Issue #${issueNumber} is held for a person: ${reason}.`);
  }
  const { title, body } = readIssueText(corePkg, issue, core, trustedList, current);
  const selectedComments = selectWorkContextComments(rawComments, corePkg, trustedList);
  let requiredSections = ["Summary", "Fix", "Verification", "Related"];
  try {
    const parsed = JSON.parse(env.REQUIRED_SECTIONS || "[]");
    if (Array.isArray(parsed) && parsed.length > 0) requiredSections = parsed;
  } catch {}
  fs.mkdirSync(env.CONTEXT_DIR, { recursive: true });
  const stagedArtifacts = downloadIssueArtifacts({
    issueNumber,
    repo: context.repo,
    artifactsDir: path.join(env.CONTEXT_DIR, "artifacts"),
    token: env.GH_TOKEN,
    disabled: env.GH_ARTIFACTS_DISABLED === "true",
    ghBin: env.GH_BIN || "gh",
    execFileSyncFn,
    core,
  });
  const payload = {
    kind: "work-implementation",
    issue_number: issueNumber,
    slot_id: env.SLOT_ID,
    pre_push_simplify: env.PRE_PUSH_SIMPLIFY === "true",
    existing_fix_pivot: env.EXISTING_FIX_PIVOT === "true",
    existing_fix_mode: env.EXISTING_FIX_MODE || "author-fix",
    existing_fix_evidence: (env.EXISTING_FIX_EVIDENCE || "").split(",").filter(Boolean),
    title,
    body,
    labels: readLabelNames(issue.labels),
    comments: selectedComments.comments,
    comments_omitted: selectedComments.omittedCount,
    staged_artifacts: stagedArtifacts,
    pr_template: env.PR_TEMPLATE || "",
    required_sections: requiredSections,
  };
  fs.writeFileSync(
    path.join(env.CONTEXT_DIR, "context.json"),
    JSON.stringify(payload, null, 2),
    "utf8",
  );
  core.setOutput("artifact-name", `automation-work-context-${issueNumber}-${env.RUN_ATTEMPT}`);
}
