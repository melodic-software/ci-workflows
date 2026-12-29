import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import {
  DEFAULT_WORK_STATUS_FIELD,
  normalizeWorkSize,
} from "#automation-core/capabilities/work-admission";
import { normalizeBotBaseLogin, TRUSTED_ORG_BOT_BASE_LOGINS } from "#automation-core/code-hosting";

import { readTrustedList } from "../actions/check-trusted-trigger/trusted-actors.mjs";
import { readIssueHold } from "./automation-issue-hold.mjs";
import {
  isTrustedAuthor,
  isUntrustedFeedbackBody,
  readIssueText,
  selectWorkContextComments,
} from "./automation-work-comments.mjs";
import { readParentIssue } from "./automation-work-eligibility.mjs";
import { readLabelNames } from "./automation-work-markers.mjs";
import {
  fetchExplicitIssueNode,
  fetchIssueComments,
  loadQueuePolicyConfig,
  withBoundedRetry,
} from "./automation-work-queue.mjs";
import { stageOwnerStops } from "./stage-owner-stops.mjs";

export { WORK_ISSUE_COMMENTS_QUERY } from "./automation-work-queue.mjs";

const ALLOWED_ISSUE_ARTIFACTS = new Set(["explore.md", "research.md"]);
const TRUSTED_ARTIFACT_BOTS = new Set(TRUSTED_ORG_BOT_BASE_LOGINS);
const MAX_ARTIFACT_CHARS = 32_000;
const ARTIFACT_TRUNCATION_SUFFIX = "\n[text after this point removed]";
const HTML_COMMENT_RE = /<!--[\s\S]*?(?:-->|$)/gu;

export const ISSUE_FIELDS_QUERY = `query($owner: String!, $repo: String!) {
  repository(owner: $owner, name: $repo) {
    issueFields(first: 50) {
      nodes {
        ... on IssueFieldSingleSelect {
          fullDatabaseId
          name
          options { name }
        }
      }
    }
  }
}`;

function matchOptionName(options, wanted) {
  if (typeof wanted !== "string" || wanted.trim() === "") return null;
  const norm = wanted.trim().toLowerCase();
  const found = (options || []).find((opt) => String(opt?.name || "").toLowerCase() === norm);
  return found ? String(found.name) : null;
}

function buildOrgFieldValues(
  nodes,
  data = {},
  workStatus = "",
  statusField = DEFAULT_WORK_STATUS_FIELD,
) {
  const statusKey = String(statusField || DEFAULT_WORK_STATUS_FIELD)
    .trim()
    .toLowerCase();
  const normalizedSize =
    typeof data.size === "string" ? normalizeWorkSize(data.size) || data.size : "";
  const desired = {
    [statusKey]: workStatus,
    priority: typeof data.priority === "string" ? data.priority : "",
    size: normalizedSize,
    complexity: typeof data.complexity === "string" ? data.complexity : "",
    uncertainty: typeof data.uncertainty === "string" ? data.uncertainty : "",
  };
  const values = [];
  for (const node of nodes) {
    const key = String(node?.name || "").toLowerCase();
    const fieldId = Number(node?.fullDatabaseId);
    if (!Number.isInteger(fieldId) || fieldId <= 0 || !desired[key]) continue;
    const matched = matchOptionName(node?.options, desired[key]);
    if (matched) values.push({ field_id: fieldId, value: matched });
  }
  return values;
}

export async function fetchOrgIssueFieldNodes({ github, context }) {
  const res = await withBoundedRetry(() =>
    github.graphql(ISSUE_FIELDS_QUERY, {
      owner: context.repo.owner,
      repo: context.repo.repo,
    }),
  );
  return res?.repository?.issueFields?.nodes || [];
}

export async function applyOrgIssueFields({
  github,
  context,
  core,
  issueNumber,
  data = {},
  workStatus = "",
  statusField = DEFAULT_WORK_STATUS_FIELD,
  issueFieldNodes,
  requireWorkStatusMatch = false,
}) {
  if (typeof github.graphql !== "function" || typeof github.request !== "function") {
    return !requireWorkStatusMatch;
  }
  try {
    const nodes = Array.isArray(issueFieldNodes)
      ? issueFieldNodes
      : await fetchOrgIssueFieldNodes({ github, context });
    const values = buildOrgFieldValues(nodes, data, workStatus, statusField);
    if (values.length === 0) {
      if (requireWorkStatusMatch) {
        core?.warning?.(
          `Org issue field '${statusField}' with option '${workStatus}' not found; could not update #${issueNumber}.`,
        );
        return false;
      }
      return true;
    }
    await withBoundedRetry(() =>
      github.request("POST /repos/{owner}/{repo}/issues/{issue_number}/issue-field-values", {
        owner: context.repo.owner,
        repo: context.repo.repo,
        issue_number: issueNumber,
        headers: { "X-GitHub-Api-Version": "2026-03-10" },
        issue_field_values: values,
      }),
    );
    return true;
  } catch (err) {
    core?.warning?.(`Could not apply org issue fields on #${issueNumber}: ${err?.message || err}`);
    return false;
  }
}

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

function resolveArtifactRepoFull(repo) {
  if (typeof repo === "string") return repo.trim();
  return repo?.owner && repo?.repo ? `${repo.owner}/${repo.repo}` : "";
}

function isTrustedArtifactActor(actor) {
  const rawLogin = typeof actor === "string" ? actor.trim() : String(actor?.login || "").trim();
  const actorObj = typeof actor === "object" && actor !== null ? actor : null;
  const actorType = actorObj?.__typename ?? actorObj?.type ?? "";
  const isBotActor =
    actorType === "Bot" ||
    (typeof actorObj?.is_bot === "boolean" && actorObj.is_bot) ||
    /\[bot\]$/iu.test(rawLogin) ||
    /^app\//iu.test(rawLogin);
  if (!isBotActor) return false;
  const login = normalizeBotBaseLogin(rawLogin.replace(/^app\//iu, ""));
  return login !== "" && TRUSTED_ARTIFACT_BOTS.has(login);
}

function sanitizeArtifactBody(rawBody) {
  const cleaned = String(rawBody ?? "")
    .replaceAll("\0", "")
    .replace(HTML_COMMENT_RE, "[HTML comment removed]")
    .trim();
  if (cleaned.length <= MAX_ARTIFACT_CHARS) return cleaned;
  let cut = MAX_ARTIFACT_CHARS - ARTIFACT_TRUNCATION_SUFFIX.length;
  const code = cleaned.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  return `${cleaned.slice(0, cut)}${ARTIFACT_TRUNCATION_SUFFIX}`;
}

export function hasTrustedArtifactProvenance(entry) {
  if (!isTrustedArtifactActor(entry?.creator)) return false;
  return entry?.updatedByActor == null || isTrustedArtifactActor(entry.updatedByActor);
}

function indexLatestTrustedArtifacts(entries, core, allowedNames = ALLOWED_ISSUE_ARTIFACTS) {
  const latestByName = new Map();
  for (const entry of entries) {
    const name = typeof entry?.name === "string" ? entry.name.trim() : "";
    if (!allowedNames.has(name)) continue;
    if (!hasTrustedArtifactProvenance(entry)) {
      core?.warning?.(
        `Dropped issue artifact '${name}' due to untrusted creator or editor provenance.`,
      );
      continue;
    }
    const prev = latestByName.get(name);
    if (!prev || Number(entry?.number ?? 0) >= Number(prev.number ?? 0)) {
      latestByName.set(name, entry);
    }
  }
  return latestByName;
}

function selectTrustedIssueArtifacts(entries, core, allowedNames = ALLOWED_ISSUE_ARTIFACTS) {
  if (!Array.isArray(entries)) return [];
  const verified = [];
  for (const [name, entry] of indexLatestTrustedArtifacts(entries, core, allowedNames)) {
    const body = sanitizeArtifactBody(entry?.body);
    if (body !== "") verified.push({ name, body });
  }
  return verified.sort((a, b) => a.name.localeCompare(b.name));
}

function fetchRawIssueArtifacts({ runner, ghBin, issueNumber, repoFull, resolvedToken, core }) {
  try {
    const raw = runner(
      ghBin,
      [
        "issue",
        "artifact",
        "list",
        String(issueNumber),
        "--repo",
        repoFull,
        "--json",
        "number,name,body,creator,updatedByActor",
      ],
      {
        env: resolvedToken ? { ...process.env, GH_TOKEN: resolvedToken } : process.env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const parsed = JSON.parse(String(raw || "[]"));
    return Array.isArray(parsed) ? parsed : [];
  } catch (error) {
    const stderr = String(error?.stderr || error?.message || error).trim();
    if (/no artifacts|not found|404/iu.test(stderr)) {
      core?.info?.(`No issue artifacts staged for #${issueNumber}: ${stderr}`);
    } else {
      core?.warning?.(
        `Could not read issue artifacts for #${issueNumber} (continuing fail-soft): ${stderr}`,
      );
    }
    return [];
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
  allowedNames = ALLOWED_ISSUE_ARTIFACTS,
}) {
  if (disabled || !Number.isInteger(issueNumber) || issueNumber <= 0) return [];
  const resolvedToken = String(token || "").trim();
  if (!resolvedToken && typeof execFileSyncFn !== "function") return [];
  const repoFull = resolveArtifactRepoFull(repo);
  if (!repoFull || !artifactsDir) return [];
  const runner = typeof execFileSyncFn === "function" ? execFileSyncFn : execFileSync;
  const rawEntries = fetchRawIssueArtifacts({
    runner,
    ghBin,
    issueNumber,
    repoFull,
    resolvedToken,
    core,
  });
  const verified = selectTrustedIssueArtifacts(rawEntries, core, allowedNames);
  if (verified.length === 0) return [];
  fs.mkdirSync(artifactsDir, { recursive: true });
  for (const item of verified) {
    fs.writeFileSync(path.join(artifactsDir, item.name), `${item.body}\n`, "utf8");
  }
  return verified.map((item) => item.name);
}

async function fetchSameRepoParentIssue(github, repo, parentNumber) {
  try {
    const parentRes = await withBoundedRetry(() =>
      github.rest.issues.get({
        ...repo,
        issue_number: parentNumber,
        mediaType: { format: "full" },
      }),
    );
    if (parentRes?.data && Number(parentRes.data.number) === parentNumber) {
      return parentRes.data;
    }
  } catch {}
  return null;
}

async function evaluateParentTrust({ github, repo, parentData, trustedList, statusField }) {
  if (
    !isUntrustedFeedbackBody(parentData.body) &&
    isTrustedAuthor(parentData.user, parentData.author_association, trustedList)
  ) {
    return { allowed: true, current: undefined };
  }
  try {
    const { reason, current } = await withBoundedRetry(() =>
      readIssueHold({
        github,
        repo,
        number: parentData.number,
        author: parentData.user,
        association: parentData.author_association,
        body: parentData.body,
        trustedList,
        statusField,
      }),
    );
    return { allowed: reason === "", current };
  } catch {
    return { allowed: false, current: undefined };
  }
}

async function resolveParentIssueContext({
  github,
  repo,
  corePkg,
  core,
  trustedList,
  explicitNode,
  statusField,
}) {
  const rawParent = readParentIssue(explicitNode);
  if (!rawParent) return null;
  const expectedRepo = `${repo.owner}/${repo.repo}`.toLowerCase();
  if (rawParent.repository && rawParent.repository.toLowerCase() !== expectedRepo) {
    core?.info?.(
      `Skipping cross-repository parent issue ${rawParent.repository}#${rawParent.number}.`,
    );
    return null;
  }
  const parentData = await fetchSameRepoParentIssue(github, repo, rawParent.number);
  if (!parentData) {
    return { number: rawParent.number };
  }
  const { allowed, current } = await evaluateParentTrust({
    github,
    repo,
    parentData,
    trustedList,
    statusField,
  });
  if (!allowed) {
    core?.info?.(
      `Parent issue #${rawParent.number} is untrusted or held; staging parent number only.`,
    );
    return { number: rawParent.number };
  }
  const sanitizedParent = readIssueText(corePkg, parentData, core, trustedList, current);
  const parentTitle = sanitizedParent.title || corePkg.sanitizePlainTitle(rawParent.title);
  const trimmed = sanitizedParent.body.trim();
  const parentSummary =
    trimmed.length > 1500 ? `${trimmed.slice(0, 1500)}\n[text after this point removed]` : trimmed;
  return {
    number: rawParent.number,
    title: parentTitle,
    ...(parentSummary ? { summary: parentSummary } : {}),
  };
}

export async function stageWorkContext({
  github,
  context,
  core,
  env = process.env,
  execFileSyncFn,
}) {
  const issueNumber = Number(env.SELECTED_ISSUE);
  const policyConfig = loadQueuePolicyConfig(env, core);
  const [issueRes, rawComments, corePkg, explicitNode] = await Promise.all([
    withBoundedRetry(() =>
      github.rest.issues.get({
        ...context.repo,
        issue_number: issueNumber,
        mediaType: { format: "full" },
      }),
    ),
    fetchIssueComments(github, context.repo, issueNumber),
    import("#automation-core"),
    fetchExplicitIssueNode(github, context.repo, issueNumber).catch(() => null),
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
            body: issue.body,
            trustedList,
            statusField: policyConfig.statusField,
          }),
        );
  if (reason) {
    throw new Error(`Issue #${issueNumber} is held for a person: ${reason}.`);
  }
  const { title, body } = readIssueText(corePkg, issue, core, trustedList, current);
  const parentIssue = await resolveParentIssueContext({
    github,
    repo: context.repo,
    corePkg,
    core,
    trustedList,
    explicitNode,
    statusField: policyConfig.statusField,
  });
  const selectedComments = selectWorkContextComments(rawComments, corePkg, trustedList);
  let requiredSections = ["Summary", "Fix", "Verification", "Related"];
  try {
    const parsed = JSON.parse(env.REQUIRED_SECTIONS || "[]");
    if (Array.isArray(parsed) && parsed.length > 0) requiredSections = parsed;
  } catch {}
  stageOwnerStops(env);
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
    ...(parentIssue ? { parent_issue: parentIssue } : {}),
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
  const wipBranchSha = String(env.WIP_BRANCH_SHA || "").trim();
  if (/^[0-9a-f]{40}$/u.test(wipBranchSha)) {
    const resumeDoc = [
      "# Prior WIP Checkpoint Resume Context",
      "",
      `This workspace was checked out directly from the verified WIP checkpoint branch \`automation/issue-${issueNumber}\` at commit \`${wipBranchSha}\`.`,
      "Continue from this existing progress rather than restarting from scratch. If the existing commits already complete and verify the fix with no further edits needed, report `ready` cleanly.",
      "",
    ].join("\n");
    fs.writeFileSync(path.join(env.CONTEXT_DIR, "RESUME_CONTEXT.md"), resumeDoc, "utf8");
  }
  core.setOutput("artifact-name", `automation-work-context-${issueNumber}-${env.RUN_ATTEMPT}`);
}
