import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { normalizeWorkSize } from "#automation-core/capabilities/work-admission";
import { isTrustedAutomationBotComment, upsertIssueComment } from "#automation-core/code-hosting";

import { readTrustedList } from "../actions/check-trusted-trigger/trusted-actors.mjs";
import {
  isTrustedPerson,
  readCommentText,
  readIssueText,
  selectReporterContextComments,
} from "./automation-work-comments.mjs";
import { readIssueState, readLabelNames } from "./automation-work-markers.mjs";
import {
  fetchIssueComments,
  listAllOpenPullRequests,
  loadQueuePolicyConfig,
  withBoundedRetry,
} from "./automation-work-queue.mjs";

const ISSUE_WORK_STATUS_QUERY =
  "query($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) { issue(number: $number) { issueFieldValues(first: 20) { nodes { ... on IssueFieldSingleSelectValue { name field { ... on IssueFieldSingleSelect { name } } } } } } } }";

const FORBIDDEN_EXACT = new Set(["agent-ready", "provenance: untrusted"]);
const FORBIDDEN_PREFIXES = ["work-class:", "status:", "post-merge:"];
const INVESTIGATION_COMMAND_LABELS = new Set(["needs-exploration", "needs-research"]);

export function isForbiddenLabel(label) {
  const lower = label.toLowerCase();
  return (
    FORBIDDEN_EXACT.has(lower) || FORBIDDEN_PREFIXES.some((prefix) => lower.startsWith(prefix))
  );
}

function writeJson(file, value, indent) {
  fs.writeFileSync(file, JSON.stringify(value, null, indent), "utf8");
}

export async function stageWorkTriageContext({ github, context, core, env = process.env }) {
  const issueNumber = Number(env.ISSUE_NUMBER);
  const policyConfig = loadQueuePolicyConfig(env, core);
  const statusFieldLower = policyConfig.statusField.toLowerCase();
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
    typeof github.rest?.pulls?.list === "function"
      ? listAllOpenPullRequests(github, context.repo, trustedList).catch((error) => {
          core?.warning?.(
            `Could not list open pull requests for triage deduplication (${error?.message || error}); skipping active-open-pr dedup.`,
          );
          return [];
        })
      : Promise.resolve([]),
  ]);
  const issue = issueRes.data;
  const authorTrusted = isTrustedPerson(issue.user, issue.author_association, trustedList);
  const shown = selectReporterContextComments(threaded, issue.user, corePkg, trustedList).slice(
    0,
    30,
  );
  const title = issue.title || "";
  const body = issue.body || "";
  const state = readIssueState(issue);
  const issueTypeName = issue.type?.name || "";
  const url =
    typeof issue.html_url === "string" && issue.html_url.trim() !== ""
      ? issue.html_url.trim()
      : context?.repo?.owner && context?.repo?.repo
        ? `https://github.com/${context.repo.owner}/${context.repo.repo}/issues/${issueNumber}`
        : "";
  const labels = readLabelNames(issue.labels);
  const fieldNodes = fieldData?.repository?.issue?.issueFieldValues?.nodes || [];
  const workStatus = String(
    fieldNodes.find(
      (n) =>
        String(n?.field?.name || "")
          .trim()
          .toLowerCase() === statusFieldLower,
    )?.name || "",
  ).trim();
  fs.mkdirSync(env.CONTEXT_DIR, { recursive: true });
  writeJson(
    path.join(env.CONTEXT_DIR, "context.json"),
    {
      kind: "work-triage",
      issue_number: issueNumber,
      ...readIssueText(corePkg, issue, core, trustedList),
      author_login: issue.user?.login || "",
      labels,
      allowed_labels: (env.ALLOWED_LABELS || "")
        .split(",")
        .map((l) => l.trim())
        .filter(Boolean),
      comments: shown.map((c) => {
        const author = c.author ?? c.user;
        return {
          author_login: author.login,
          author_type: author.__typename ?? author.type,
          body: readCommentText(corePkg, c, trustedList),
        };
      }),
      comments_not_shown: threaded.length - shown.length,
    },
    2,
  );
  const repository =
    context?.repo?.owner && context?.repo?.repo
      ? `${context.repo.owner}/${context.repo.repo}`
      : String(env.GITHUB_REPOSITORY || "").trim();
  writeJson(env.DEDUP_INPUT_FILE, {
    issueNumber,
    title,
    body,
    state,
    workStatus,
    url,
    ...(repository ? { repository } : {}),
    openPullRequests,
    comments: threaded
      .filter((c) => c && typeof c === "object")
      .map((c) => {
        const actor = c.author ?? c.user;
        return {
          id: c.databaseId ?? c.id ?? "",
          authorLogin: actor?.login || "",
          authorType: actor?.__typename ?? actor?.type ?? "User",
          authorTrusted: isTrustedAutomationBotComment(c),
          body: c.body || "",
          createdAt: c.createdAt ?? c.created_at ?? "",
          updatedAt: c.lastEditedAt ?? c.updated_at ?? "",
        };
      }),
  });
  if (env.PRECHECK_INPUT_FILE) {
    writeJson(env.PRECHECK_INPUT_FILE, {
      issueNumber,
      title,
      issueTypeName,
      labels,
      state,
      url,
      authorLogin: issue.user?.login || "",
      authorType: issue.user?.type || "User",
      authorTrusted,
    });
  }
  if (env.ADMISSION_INPUT_FILE) {
    let scopeMemoryPaths = [".out-of-scope/", "SCOPE.md"];
    try {
      const parsed = JSON.parse(env.SCOPE_MEMORY_PATHS || "[]");
      if (Array.isArray(parsed)) scopeMemoryPaths = parsed;
    } catch {}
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
      authorLogin: issue.user?.login || "",
      authorTrusted,
      needsHuman: false,
      scopeMemoryPaths,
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

function scopeExclusionReason(env) {
  return env.SCOPE_EXCLUSION_REASON || "matched repository out-of-scope memory";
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

const ISSUE_FIELDS_QUERY = `query($owner: String!, $repo: String!) {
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

function buildOrgFieldValues(nodes, data, workStatus, statusField = "Work status") {
  const statusKey = String(statusField || "Work status")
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

async function applyOrgIssueFields({
  github,
  context,
  core,
  issueNumber,
  data,
  workStatus,
  statusField,
}) {
  if (typeof github.graphql !== "function" || typeof github.request !== "function") {
    return true;
  }
  try {
    const res = await withBoundedRetry(() =>
      github.graphql(ISSUE_FIELDS_QUERY, {
        owner: context.repo.owner,
        repo: context.repo.repo,
      }),
    );
    const values = buildOrgFieldValues(
      res?.repository?.issueFields?.nodes || [],
      data,
      workStatus,
      statusField,
    );
    if (values.length === 0) return true;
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
    core?.warning?.(
      `Could not apply org issue fields on #${issueNumber} (continuing triage comment publication): ${err?.message || err}`,
    );
    return false;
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

export async function applyWorkTriage({ github, context, core, env = process.env }) {
  const alreadyTriaged = env.ALREADY_TRIAGED === "true";
  const deterministicFeature = env.DETERMINISTIC_FEATURE === "true";
  const trustedOrgAuthor = env.TRUSTED_ORG_AUTHOR === "true";
  const out = {
    applied: false,
    needsHuman: false,
    conwipAdmitted: false,
    investigationCommand: "",
    investigationChainAllowed: false,
    investigationChainReason: "no-investigation-command",
    issueType: "unknown",
    summary: alreadyTriaged ? "already triaged for current work item content" : "skipped",
    labelsApplied: 0,
  };
  const data = loadTriageData(env);
  if (data) {
    const isFeature = data.issue_type === "Feature";
    const needsHuman = isFeature || Boolean(data.needs_human);
    const conwipAdmitted =
      !isFeature &&
      Boolean(data.conwip_eligible && !needsHuman) &&
      trustedOrgAuthor &&
      env.TRIAGE_ADMITTED === "true";
    const allow = new Set(
      (env.ALLOWED_LABELS || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    );
    const labels = [];
    if (allow.size > 0) {
      const repoLabels = await github.paginate(github.rest.issues.listLabelsForRepo, {
        ...context.repo,
        per_page: 100,
      });
      const existing = new Set(repoLabels.map((l) => l.name));
      for (const l of Array.isArray(data.labels) ? data.labels : []) {
        if (
          typeof l === "string" &&
          !isForbiddenLabel(l) &&
          allow.has(l) &&
          existing.has(l) &&
          !labels.includes(l)
        ) {
          labels.push(l);
        }
      }
    }
    const matchedCmd = labels.filter((l) => INVESTIGATION_COMMAND_LABELS.has(l));
    out.investigationCommand =
      matchedCmd.length === 0 ? "" : matchedCmd.length === 1 ? matchedCmd[0] : "all";
    if (out.investigationCommand !== "") {
      if (!trustedOrgAuthor) {
        out.investigationChainReason = env.TRUSTED_ACTOR_REASON || "untrusted-author-association";
      } else if (env.INVESTIGATION_ENABLED === "true") {
        out.investigationChainAllowed = true;
        out.investigationChainReason = "trusted-actor-handoff";
      } else {
        out.investigationChainReason = "investigation-stage-disabled";
      }
    }
    const labelsToApply = trustedOrgAuthor
      ? labels
      : labels.filter((l) => !INVESTIGATION_COMMAND_LABELS.has(l));
    const issueNumber = Number(env.ISSUE_NUMBER);
    const policyConfig = loadQueuePolicyConfig(env, core);
    const issueUrl =
      String(env.ISSUE_URL || "").trim() ||
      (context?.repo?.owner && context?.repo?.repo
        ? `https://github.com/${context.repo.owner}/${context.repo.repo}/issues/${issueNumber}`
        : "");
    const investigationAction =
      out.investigationCommand === "needs-research" ? "research" : "explore";
    if (out.investigationCommand !== "" && out.investigationChainAllowed && env.HANDOFF_INPUT) {
      writeJson(env.HANDOFF_INPUT, {
        issueNumber,
        commandLabel: out.investigationCommand,
        nextAction: investigationAction,
        bodySha256: env.BODY_SHA256 || "",
        url: issueUrl,
        outputFile: env.HANDOFF_OUT || "",
      });
    }
    if (labelsToApply.length > 0) {
      await github.rest.issues.addLabels({
        ...context.repo,
        issue_number: issueNumber,
        labels: labelsToApply,
      });
    }
    const fieldsApplied = await applyNativeIssueTypeAndFields({
      github,
      context,
      core,
      issueNumber,
      data,
      needsHuman,
      conwipAdmitted,
      investigationCommand: out.investigationCommand,
      statusField: policyConfig.statusField,
    });
    const sanitizedSummary = String(data.triage_summary || "triage completed")
      .replace(/\s*\u2014\s*/gu, " - ")
      .replaceAll(/@(?!\u200b)/gu, "@\u200b");
    out.issueType = String(data.issue_type || "unknown");
    out.labelsApplied = labelsToApply.length;
    out.applied = true;
    out.needsHuman = needsHuman;
    out.conwipAdmitted = conwipAdmitted;
    out.summary = sanitizedSummary;
    const escalationReason =
      typeof data.escalation_reason === "string" ? data.escalation_reason.trim() : "";
    const investigationRecommendation =
      out.investigationCommand !== "" && !out.investigationChainAllowed
        ? out.investigationCommand
        : "";
    const nextAction = out.investigationChainAllowed
      ? investigationAction
      : conwipAdmitted
        ? "implement"
        : "hold-human";
    writeJson(env.COMMENT_PAYLOAD, {
      workItemId: String(issueNumber),
      outcome: needsHuman
        ? "needs-clarification"
        : nextAction === "hold-human"
          ? "blocked"
          : "ready",
      nextAction,
      summary: sanitizedSummary,
      bodySha256: fieldsApplied ? env.BODY_SHA256 || "" : "",
      reasons: [
        `Type: ${out.issueType}`,
        ...(typeof data.priority === "string" ? [`Priority: ${data.priority}`] : []),
        ...(typeof data.size === "string" ? [`Size: ${data.size}`] : []),
        `Labels applied: ${labelsToApply.join(", ") || "none"}`,
        ...(fieldsApplied ? [] : ["Org issue fields could not be updated; next run will retry"]),
        ...(needsHuman ? [`Escalation: ${escalationReason || "no reason given"}`] : []),
        ...(!needsHuman && nextAction === "hold-human"
          ? [
              env.SCOPE_EXCLUDED === "true"
                ? `Out of scope: ${scopeExclusionReason(env)}`
                : env.TRIAGE_ADMITTED !== "true" && env.TRIAGE_ADMISSION_REASON
                  ? `Not admitted for autonomous implementation: ${env.TRIAGE_ADMISSION_REASON}`
                  : "Not admitted for autonomous implementation",
            ]
          : []),
        ...(Number.isInteger(data.duplicate_of)
          ? [`Possible duplicate: #${data.duplicate_of}`]
          : []),
        ...(investigationRecommendation
          ? [`Recommended next: ${investigationRecommendation}`]
          : []),
      ],
      details: typeof data.comment === "string" ? data.comment : "",
      outputFile: env.COMMENT_OUT,
    });
  }

  core.setOutput("triage-applied", String(out.applied));
  core.setOutput("needs-human", String(out.needsHuman));
  core.setOutput("work-admission-admitted", String(out.conwipAdmitted));
  core.setOutput("investigation-command", out.investigationCommand);
  core.setOutput("investigation-chain-allowed", String(out.investigationChainAllowed));
  core.setOutput("investigation-chain-reason", out.investigationChainReason);
  core.setOutput("should-comment", String(out.applied));

  const triageLegMissing = env.ENABLED === "true" && !alreadyTriaged && data === null;
  const triageFailed = triageLegMissing && env.TRIAGE_RESULT !== "skipped";
  writeJson(env.SUMMARY_PAYLOAD, {
    stageId: `triage-work-item (#${env.ISSUE_NUMBER})`,
    status: triageFailed
      ? "fail"
      : env.ENABLED !== "true" || alreadyTriaged || triageLegMissing
        ? "skip"
        : out.needsHuman
          ? "hold"
          : "pass",
    summary: triageFailed
      ? "The triage stage returned no output, so this work item was not triaged. See annotations for the failure class."
      : out.summary,
    metrics: {
      enabled: env.ENABLED === "true",
      alreadyTriaged,
      deterministicFeature,
      trustedOrgAuthor,
      investigationChainAllowed: out.investigationChainAllowed,
      issueType: out.issueType,
      labelsApplied: out.labelsApplied,
      needsHuman: out.needsHuman,
      conwipAdmitted: out.conwipAdmitted,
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
