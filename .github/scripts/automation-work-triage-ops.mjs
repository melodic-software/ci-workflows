import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { RUN_IMPLEMENT_LABEL } from "#automation-core/work-tracking";

import { readTrustedList } from "../actions/check-trusted-trigger/trusted-actors.mjs";
import {
  isTrustedPerson,
  readCommentText,
  readIssueText,
  selectReporterContextComments,
} from "./automation-work-comments.mjs";
import { readIssueState, readLabelNames } from "./automation-work-markers.mjs";
import { applyOrgIssueFields } from "./automation-work-ops.mjs";
import { fetchIssueComments, listAllOpenPullRequests } from "./automation-work-queue.mjs";
import { recordDuplicate } from "./automation-work-triage-duplicate.mjs";
import {
  assessTriage,
  decideTriageResult,
  describeSkippedTriage,
  hasTrustedOrgAuthor,
  INVESTIGATION_COMMAND_LABELS,
  judgeTriageStage,
  planInvestigation,
  scopeExclusionReason,
} from "./automation-work-triage-plan.mjs";
import {
  applyTriageResult,
  endRequest,
  restoreTodoStatus,
} from "./automation-work-triage-result.mjs";
import { readTriageState } from "./automation-work-triage-state.mjs";
import { stageOwnerStops } from "./stage-owner-stops.mjs";

const FORBIDDEN_EXACT = new Set(["provenance: untrusted", RUN_IMPLEMENT_LABEL]);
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
  return {
    issueNumber,
    title: issue.title || "",
    body: issue.body || "",
    state: readIssueState(issue),
    issueTypeName: issue.type?.name || "",
    url: issue.html_url?.trim() || defaultIssueUrl(context, issueNumber),
    labels: readLabelNames(issue.labels),
    authorLogin: issue.user?.login || "",
    authorTrusted: isTrustedPerson(issue.user, issue.author_association, trustedList),
  };
}

function writeAgentContext({ env, core, corePkg, trustedList, issue, facts, comments, readable }) {
  const shown = readable.slice(0, 30);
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
  const trustedList = readTrustedList(env, (message) => core.warning(message));
  const [corePkg, issueRes, threaded, openPullRequests] = await Promise.all([
    import("#automation-core"),
    github.rest.issues.get({
      ...context.repo,
      issue_number: issueNumber,
      mediaType: { format: "full" },
    }),
    fetchIssueComments(github, context.repo, issueNumber),
    listPullRequestsForDedup({ github, context, core, trustedList }),
  ]);
  const issue = issueRes.data;
  const facts = readTriageIssue({ issue, issueNumber, context, trustedList });
  const { title, body, state, issueTypeName, url, labels, authorLogin, authorTrusted } = facts;
  const readable = selectReporterContextComments(threaded, issue.user, corePkg, trustedList);
  writeAgentContext({
    env,
    core,
    corePkg,
    trustedList,
    issue,
    facts,
    comments: threaded,
    readable,
  });
  const repository = repositoryOf(context) || String(env.GITHUB_REPOSITORY || "").trim();
  writeJson(env.DEDUP_INPUT_FILE, {
    issueNumber,
    title,
    body,
    state,
    url,
    ...(repository ? { repository } : {}),
    issueTypeName,
    labels,
    openPullRequests,
    ...(await readTriageState({ github, context, issueNumber, comments: readable })),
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
  const restoreTodo =
    env.ENABLED === "true" &&
    env.RESTORE_TODO === "true" &&
    env.EVENT_ACTION === "reopened" &&
    env.TRIAGE_ADMITTED === "true";
  if (held) core.notice(`Issue #${env.ISSUE_NUMBER} has a hold label; not triaged.`);
  core.setOutput("run-apply", String(runApply || restoreTodo));
  core.setOutput("restore-todo", String(restoreTodo));
  core.setOutput("run-agent", String(runAgent));
}

function loadTriageData(env) {
  if (env.ENABLED !== "true" || env.ALREADY_TRIAGED === "true") return null;
  if (env.SCOPE_EXCLUDED === "true") {
    const reason = scopeExclusionReason(env);
    return {
      issue_type: "Task",
      labels: [],
      duplicate: null,
      question: null,
      conwip_eligible: false,
      triage_summary: `Excluded by repository out-of-scope knowledge base (${reason}); skipped LLM triage and CONWIP admission.`,
    };
  }
  if (env.DETERMINISTIC_FEATURE === "true") {
    const reason = env.PRECLASSIFY_REASON || "deterministic-feature-label";
    return {
      issue_type: "Feature",
      labels: [],
      duplicate: null,
      question: null,
      conwip_eligible: false,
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

async function applyNativeIssueType({ github, context, issueNumber }, issueType) {
  if (!VALID_ISSUE_TYPES.has(issueType)) return;
  const { data: issue } = await github.rest.issues.update({
    ...context.repo,
    issue_number: issueNumber,
    type: issueType,
  });
  if (issue.type?.name !== issueType) {
    throw new Error(
      `GitHub did not set the type of issue #${issueNumber} to ${issueType}. Fix: check that the organization has this type, then run this job again.`,
    );
  }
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

const describeApplied = (data) => ({
  applied: true,
  issueType: String(data.issue_type || "unknown"),
  summary: String(data.triage_summary || "triage completed")
    .replace(/\s*\u2014\s*/gu, " - ")
    .replaceAll(/@(?!\u200b)/gu, "@\u200b"),
});

async function applyOpenIssueTriage(options, data) {
  const { github, context, core, env, issueNumber } = options;
  const proposed = await selectTriageLabels({ github, context, env, data });
  const investigation = planInvestigation(proposed, env);
  const labels = hasTrustedOrgAuthor(env)
    ? proposed
    : proposed.filter((label) => !INVESTIGATION_COMMAND_LABELS.has(label));
  const assessment = assessTriage(data, env);
  writeInvestigationHandoff({ context, env, investigation });
  if (labels.length > 0) {
    await github.rest.issues.addLabels({ ...context.repo, issue_number: issueNumber, labels });
  }
  await applyNativeIssueType(options, data.issue_type);
  await applyTriageResult(
    options,
    decideTriageResult({ data, env, investigation, conwipAdmitted: assessment.conwipAdmitted }),
  );
  if (!(await applyOrgIssueFields({ github, context, core, issueNumber, data }))) {
    throw new Error(
      `The priority and size of issue #${issueNumber} could not be saved. The warning above names the cause. Fix: run this job again.`,
    );
  }
  return { ...assessment, investigation, labelsApplied: labels.length };
}

async function applyTriageData(options, data) {
  const applied = describeApplied(data);
  if (data.duplicate && (await recordDuplicate(options, data.duplicate))) {
    await endRequest(options);
    return { ...describeSkippedTriage(options.env), ...applied };
  }
  return { ...(await applyOpenIssueTriage(options, data)), ...applied };
}

export async function applyWorkTriage({ github, context, core, env = process.env }) {
  const options = { github, context, core, env, issueNumber: Number(env.ISSUE_NUMBER) };
  if (env.RESTORE_TODO === "true") await restoreTodoStatus(options);
  const data = loadTriageData(env);
  const result = data ? await applyTriageData(options, data) : describeSkippedTriage(env);
  const { investigation, conwipAdmitted, needsHuman, issueType, labelsApplied } = result;

  core.setOutput("triage-applied", String(result.applied));
  core.setOutput("needs-human", String(needsHuman));
  core.setOutput("work-admission-admitted", String(conwipAdmitted));
  core.setOutput("investigation-command", investigation.command);
  core.setOutput("investigation-chain-allowed", String(investigation.isAllowed));
  core.setOutput("investigation-chain-reason", investigation.reason);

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
