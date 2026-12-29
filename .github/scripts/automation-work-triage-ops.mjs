import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { isTrustedAutomationBotComment, upsertIssueComment } from "#automation-core/code-hosting";

import { readTrustedList } from "../actions/check-trusted-trigger/trusted-actors.mjs";
import {
  isTrustedPerson,
  readCommentText,
  readIssueText,
  selectReporterContextComments,
} from "./automation-work-comments.mjs";
import { readIssueFieldValue, readIssueState, readLabelNames } from "./automation-work-markers.mjs";
import { applyOrgIssueFields } from "./automation-work-ops.mjs";
import {
  fetchIssueComments,
  listAllOpenPullRequests,
  loadQueuePolicyConfig,
} from "./automation-work-queue.mjs";
import {
  assessTriage,
  buildTriageComment,
  describeSkippedTriage,
  hasTrustedOrgAuthor,
  INVESTIGATION_COMMAND_LABELS,
  judgeTriageStage,
  planInvestigation,
  scopeExclusionReason,
} from "./automation-work-triage-plan.mjs";
import { stageOwnerStops } from "./stage-owner-stops.mjs";

const ISSUE_WORK_STATUS_QUERY =
  "query($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) { issue(number: $number) { issueFieldValues(first: 20) { nodes { ... on IssueFieldSingleSelectValue { name field { ... on IssueFieldSingleSelect { name } } } } } } } }";

const FORBIDDEN_EXACT = new Set(["agent-ready", "provenance: untrusted"]);
const FORBIDDEN_PREFIXES = ["work-class:", "status:", "post-merge:"];

export function isForbiddenLabel(label) {
  const lower = label.toLowerCase();
  return (
    FORBIDDEN_EXACT.has(lower) || FORBIDDEN_PREFIXES.some((prefix) => lower.startsWith(prefix))
  );
}

function writeJson(file, value, indent) {
  fs.writeFileSync(file, JSON.stringify(value, null, indent), "utf8");
}

function repositoryOf(context) {
  const { owner, repo } = context?.repo ?? {};
  return owner && repo ? `${owner}/${repo}` : "";
}

function defaultIssueUrl(context, issueNumber) {
  const repository = repositoryOf(context);
  return repository ? `https://github.com/${repository}/issues/${issueNumber}` : "";
}

function readAllowedLabels(env) {
  return (env.ALLOWED_LABELS || "")
    .split(",")
    .map((label) => label.trim())
    .filter(Boolean);
}

async function listPullRequestsForDedup({ github, context, core, trustedList }) {
  if (typeof github.rest?.pulls?.list !== "function") return [];
  try {
    return await listAllOpenPullRequests(github, context.repo, trustedList);
  } catch (error) {
    core?.warning?.(
      `Could not list open pull requests for triage deduplication (${error?.message || error}); skipping active-open-pr dedup.`,
    );
    return [];
  }
}

function readTriageIssue({ issue, issueNumber, context, trustedList }) {
  const htmlUrl = typeof issue.html_url === "string" ? issue.html_url.trim() : "";
  return {
    issueNumber,
    title: issue.title || "",
    body: issue.body || "",
    state: readIssueState(issue),
    issueTypeName: issue.type?.name || "",
    url: htmlUrl || defaultIssueUrl(context, issueNumber),
    labels: readLabelNames(issue.labels),
    authorLogin: issue.user?.login || "",
    authorTrusted: isTrustedPerson(issue.user, issue.author_association, trustedList),
  };
}

function toDedupComment(comment) {
  const actor = comment.author ?? comment.user;
  return {
    id: comment.databaseId ?? comment.id ?? "",
    authorLogin: actor?.login || "",
    authorType: actor?.__typename ?? actor?.type ?? "User",
    authorTrusted: isTrustedAutomationBotComment(comment),
    body: comment.body || "",
    createdAt: comment.createdAt ?? comment.created_at ?? "",
    updatedAt: comment.lastEditedAt ?? comment.updated_at ?? "",
  };
}

function writeAgentContext({ env, core, corePkg, trustedList, issue, facts, comments }) {
  const shown = selectReporterContextComments(comments, issue.user, corePkg, trustedList).slice(
    0,
    30,
  );
  stageOwnerStops(env);
  writeJson(
    path.join(env.CONTEXT_DIR, "context.json"),
    {
      kind: "work-triage",
      issue_number: facts.issueNumber,
      ...readIssueText(corePkg, issue, core, trustedList),
      author_login: facts.authorLogin,
      labels: facts.labels,
      allowed_labels: readAllowedLabels(env),
      comments: shown.map((comment) => {
        const author = comment.author ?? comment.user;
        return {
          author_login: author.login,
          author_type: author.__typename ?? author.type,
          body: readCommentText(corePkg, comment, trustedList),
        };
      }),
      comments_not_shown: comments.length - shown.length,
    },
    2,
  );
}

function readScopeMemoryPaths(env) {
  try {
    const parsed = JSON.parse(env.SCOPE_MEMORY_PATHS || "[]");
    if (Array.isArray(parsed)) return parsed;
  } catch {}
  return [".out-of-scope/", "SCOPE.md"];
}

export async function stageWorkTriageContext({ github, context, core, env = process.env }) {
  const issueNumber = Number(env.ISSUE_NUMBER);
  const { statusField } = loadQueuePolicyConfig(env, core);
  const trustedList = readTrustedList(env, (message) => core.warning(message));
  const [corePkg, issueRes, fieldData, threaded, openPullRequests] = await Promise.all([
    import("#automation-core"),
    github.rest.issues.get({
      ...context.repo,
      issue_number: issueNumber,
      mediaType: { format: "full" },
    }),
    github.graphql(ISSUE_WORK_STATUS_QUERY, {
      owner: context.repo.owner,
      repo: context.repo.repo,
      number: issueNumber,
    }),
    fetchIssueComments(github, context.repo, issueNumber),
    listPullRequestsForDedup({ github, context, core, trustedList }),
  ]);
  const issue = issueRes.data;
  const facts = readTriageIssue({ issue, issueNumber, context, trustedList });
  const { title, body, state, issueTypeName, url, labels, authorLogin, authorTrusted } = facts;
  writeAgentContext({ env, core, corePkg, trustedList, issue, facts, comments: threaded });
  const repository = repositoryOf(context) || String(env.GITHUB_REPOSITORY || "").trim();
  writeJson(env.DEDUP_INPUT_FILE, {
    issueNumber,
    title,
    body,
    state,
    workStatus: readIssueFieldValue(fieldData?.repository?.issue, statusField.toLowerCase()),
    url,
    ...(repository ? { repository } : {}),
    openPullRequests,
    comments: threaded.filter((c) => c && typeof c === "object").map(toDedupComment),
  });
  if (env.PRECHECK_INPUT_FILE) {
    writeJson(env.PRECHECK_INPUT_FILE, {
      issueNumber,
      title,
      issueTypeName,
      labels,
      state,
      url,
      authorLogin,
      authorType: issue.user?.type || "User",
      authorTrusted,
    });
  }
  if (env.ADMISSION_INPUT_FILE) {
    // Only people count here: github-actions[bot] is any GITHUB_TOKEN workflow, which can copy an
    // outsider's text into an issue (https://docs.github.com/en/actions/concepts/security/github_token).
    writeJson(env.ADMISSION_INPUT_FILE, {
      issueNumber,
      title,
      body,
      labels,
      state,
      issueTypeName,
      url,
      authorLogin,
      authorTrusted,
      needsHuman: false,
      scopeMemoryPaths: readScopeMemoryPaths(env),
    });
  }
  core.setOutput(
    "artifact-name",
    `automation-work-triage-context-${issueNumber}-${env.RUN_ATTEMPT}`,
  );
}

/** Decides which triage jobs run. A person's manual dispatch overrides a hold. */
export function planWorkTriage({ core, env = process.env }) {
  const held = env.HELD === "true" && env.EVENT_NAME !== "workflow_dispatch";
  const runApply = env.ENABLED === "true" && env.ALREADY_TRIAGED !== "true" && !held;
  const runAgent =
    runApply && env.DETERMINISTIC_FEATURE !== "true" && env.SCOPE_EXCLUDED !== "true";
  if (held) core.notice(`Issue #${env.ISSUE_NUMBER} has a hold label; not triaged.`);
  core.setOutput("run-apply", String(runApply));
  core.setOutput("run-agent", String(runAgent));
}

function loadTriageData(env) {
  if (env.ENABLED !== "true" || env.ALREADY_TRIAGED === "true") return null;
  if (env.SCOPE_EXCLUDED === "true") {
    const reason = scopeExclusionReason(env);
    return {
      issue_type: "Task",
      labels: [],
      needs_human: false,
      conwip_eligible: false,
      escalation_reason: "",
      triage_summary: `Excluded by repository out-of-scope knowledge base (${reason}); skipped LLM triage and CONWIP admission.`,
    };
  }
  if (env.DETERMINISTIC_FEATURE === "true") {
    const reason = env.PRECLASSIFY_REASON || "deterministic-feature-label";
    return {
      issue_type: "Feature",
      labels: [],
      needs_human: true,
      conwip_eligible: false,
      escalation_reason:
        "Feature issues require human design approval before autonomous work (deterministic pre-classification).",
      triage_summary: `Deterministically classified as Feature (${reason}); escalated for human approval without starting an agent.`,
    };
  }
  if (env.ARTIFACT_NAME) {
    const filePath = path.join(env.OUTPUT_DIR, env.ARTIFACT_NAME);
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, "utf8"));
    }
  }
  return null;
}

const VALID_ISSUE_TYPES = new Set(["Bug", "Feature", "Task", "Chore", "Docs", "Decision"]);

async function applyNativeIssueType({ github, context, core, issueNumber, issueType }) {
  if (!VALID_ISSUE_TYPES.has(issueType) || typeof github.rest?.issues?.update !== "function") {
    return;
  }
  try {
    await github.rest.issues.update({
      ...context.repo,
      issue_number: issueNumber,
      type: issueType,
    });
  } catch (err) {
    core?.warning?.(
      `Could not set native issue type '${issueType}' on #${issueNumber}: ${err?.message || err}`,
    );
  }
}

async function applyNativeIssueTypeAndFields({
  github,
  context,
  core,
  issueNumber,
  data,
  needsHuman,
  conwipAdmitted,
  investigationCommand = "",
  statusField = "Work status",
}) {
  await applyNativeIssueType({
    github,
    context,
    core,
    issueNumber,
    issueType: data.issue_type,
  });
  const workStatus = needsHuman
    ? "needs-owner-decision"
    : conwipAdmitted && !investigationCommand
      ? "ready"
      : "needs-triage";
  return applyOrgIssueFields({
    github,
    context,
    core,
    issueNumber,
    data,
    workStatus,
    statusField,
  });
}

async function selectTriageLabels({ github, context, env, data }) {
  const allowed = new Set(readAllowedLabels(env));
  if (allowed.size === 0) return [];
  const repoLabels = await github.paginate(github.rest.issues.listLabelsForRepo, {
    ...context.repo,
    per_page: 100,
  });
  const existing = new Set(repoLabels.map(({ name }) => name));
  const proposed = new Set(Array.isArray(data.labels) ? data.labels : []);
  return [...proposed].filter(
    (label) =>
      typeof label === "string" &&
      !isForbiddenLabel(label) &&
      allowed.has(label) &&
      existing.has(label),
  );
}

function writeInvestigationHandoff({ context, env, investigation }) {
  if (!investigation.isAllowed || !env.HANDOFF_INPUT) return;
  const issueNumber = Number(env.ISSUE_NUMBER);
  writeJson(env.HANDOFF_INPUT, {
    issueNumber,
    commandLabel: investigation.command,
    nextAction: investigation.action,
    bodySha256: env.BODY_SHA256 || "",
    url: String(env.ISSUE_URL || "").trim() || defaultIssueUrl(context, issueNumber),
    outputFile: env.HANDOFF_OUT || "",
  });
}

async function applyTriageData({ github, context, core, env, data }) {
  const proposed = await selectTriageLabels({ github, context, env, data });
  const investigation = planInvestigation(proposed, env);
  const labels = hasTrustedOrgAuthor(env)
    ? proposed
    : proposed.filter((label) => !INVESTIGATION_COMMAND_LABELS.has(label));
  const issueNumber = Number(env.ISSUE_NUMBER);
  const { statusField } = loadQueuePolicyConfig(env, core);
  const triage = {
    ...assessTriage(data, env),
    issueType: String(data.issue_type || "unknown"),
    summary: String(data.triage_summary || "triage completed")
      .replace(/\s*\u2014\s*/gu, " - ")
      .replaceAll(/@(?!\u200b)/gu, "@\u200b"),
  };
  writeInvestigationHandoff({ context, env, investigation });
  if (labels.length > 0) {
    await github.rest.issues.addLabels({ ...context.repo, issue_number: issueNumber, labels });
  }
  const fieldsApplied = await applyNativeIssueTypeAndFields({
    github,
    context,
    core,
    issueNumber,
    data,
    needsHuman: triage.needsHuman,
    conwipAdmitted: triage.conwipAdmitted,
    investigationCommand: investigation.command,
    statusField,
  });
  writeJson(
    env.COMMENT_PAYLOAD,
    buildTriageComment({ data, env, triage, investigation, labels, fieldsApplied }),
  );
  return { ...triage, applied: true, investigation, labelsApplied: labels.length };
}

export async function applyWorkTriage({ github, context, core, env = process.env }) {
  const data = loadTriageData(env);
  const result = data
    ? await applyTriageData({ github, context, core, env, data })
    : describeSkippedTriage(env);
  const { investigation, conwipAdmitted, needsHuman, issueType, labelsApplied } = result;

  core.setOutput("triage-applied", String(result.applied));
  core.setOutput("needs-human", String(needsHuman));
  core.setOutput("work-admission-admitted", String(conwipAdmitted));
  core.setOutput("investigation-command", investigation.command);
  core.setOutput("investigation-chain-allowed", String(investigation.isAllowed));
  core.setOutput("investigation-chain-reason", investigation.reason);
  core.setOutput("should-comment", String(result.applied));

  writeJson(env.SUMMARY_PAYLOAD, {
    stageId: `triage-work-item (#${env.ISSUE_NUMBER})`,
    ...judgeTriageStage(env, result),
    metrics: {
      enabled: env.ENABLED === "true",
      alreadyTriaged: env.ALREADY_TRIAGED === "true",
      deterministicFeature: env.DETERMINISTIC_FEATURE === "true",
      trustedOrgAuthor: hasTrustedOrgAuthor(env),
      investigationChainAllowed: investigation.isAllowed,
      issueType,
      labelsApplied,
      needsHuman,
      conwipAdmitted,
    },
  });
}

export async function postWorkTriageComment({ github, context, env = process.env }) {
  const issueNumber = Number(env.ISSUE_NUMBER);
  const body = fs.readFileSync(env.COMMENT_OUT, "utf8");
  const existingId = Number.parseInt(env.EXISTING_COMMENT_ID || "", 10);
  await upsertIssueComment({
    github,
    repo: context.repo,
    issueNumber,
    body,
    existingCommentId: Number.isInteger(existingId) && existingId > 0 ? existingId : null,
    tolerateNotFound: true,
  });
}
