"use strict";

const fs = require("node:fs");
const path = require("node:path");

const ISSUE_WORK_STATUS_QUERY =
  "query($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) { issue(number: $number) { issueFieldValues(first: 20) { nodes { ... on IssueFieldSingleSelectValue { name field { ... on IssueFieldSingleSelect { name } } } } } } } }";

const FORBIDDEN_EXACT = new Set([
  "agent-ready",
  "provenance: untrusted",
  "governance-managed",
]);
const FORBIDDEN_PREFIXES = [
  "work-class:",
  "status:",
  "merge-path:",
  "post-merge:",
];
const DOSSIER_COMMAND_LABELS = new Set([
  "needs-exploration",
  "needs-research",
  "needs-prototype",
]);

function isForbiddenLabel(label) {
  const lower = label.toLowerCase();
  return (
    FORBIDDEN_EXACT.has(lower) ||
    FORBIDDEN_PREFIXES.some((prefix) => lower.startsWith(prefix))
  );
}

function writeJson(file, value, indent) {
  fs.writeFileSync(file, JSON.stringify(value, null, indent), "utf8");
}

async function stageIntakeContext({
  github,
  context,
  core,
  env = process.env,
}) {
  const issueNumber = Number(env.ISSUE_NUMBER);
  const [issueRes, comments, fieldData] = await Promise.all([
    github.rest.issues.get({ ...context.repo, issue_number: issueNumber }),
    github.paginate(github.rest.issues.listComments, {
      ...context.repo,
      issue_number: issueNumber,
      per_page: 100,
    }),
    github.graphql(ISSUE_WORK_STATUS_QUERY, {
      owner: context.repo.owner,
      repo: context.repo.repo,
      number: issueNumber,
    }),
  ]);
  const issue = issueRes.data;
  const title = issue.title || "";
  const body = issue.body || "";
  const labels = (issue.labels || [])
    .map((l) => (typeof l === "string" ? l : l.name || ""))
    .filter(Boolean);
  const fieldNodes =
    fieldData?.repository?.issue?.issueFieldValues?.nodes || [];
  const workStatus = String(
    fieldNodes.find(
      (n) =>
        String(n?.field?.name || "")
          .trim()
          .toLowerCase() === "work status",
    )?.name || "",
  ).trim();
  fs.mkdirSync(env.CONTEXT_DIR, { recursive: true });
  writeJson(
    path.join(env.CONTEXT_DIR, "context.json"),
    {
      kind: "intake-triage",
      issue_number: issueNumber,
      title,
      body,
      author_login: issue.user?.login || "",
      labels,
      allowed_labels: (env.ALLOWED_LABELS || "")
        .split(",")
        .map((l) => l.trim())
        .filter(Boolean),
      comments: comments.slice(0, 30).map((c) => ({
        author_login: c.user?.login || "",
        author_type: c.user?.type || "User",
        body: c.body || "",
      })),
    },
    2,
  );
  writeJson(env.DEDUP_INPUT_FILE, {
    title,
    body,
    workStatus,
    trustedBots: ["github-actions", "melodic-automation-lanes"],
    comments: comments.map((c) => ({
      id: c.id,
      authorLogin: c.user?.login || "",
      authorType: c.user?.type || "User",
      body: c.body || "",
      createdAt: c.created_at || "",
      updatedAt: c.updated_at || "",
    })),
  });
  if (env.PRECHECK_INPUT_FILE) {
    writeJson(env.PRECHECK_INPUT_FILE, {
      title,
      issueTypeName: issue.type?.name || "",
      labels,
      authorLogin: issue.user?.login || "",
      authorType: issue.user?.type || "User",
      authorAssociation: issue.author_association || "",
    });
  }
  if (env.ADMISSION_INPUT_FILE) {
    let scopeMemoryPaths = [".out-of-scope/", "SCOPE.md"];
    try {
      const parsed = JSON.parse(env.SCOPE_MEMORY_PATHS || "[]");
      if (Array.isArray(parsed)) scopeMemoryPaths = parsed;
    } catch {}
    writeJson(env.ADMISSION_INPUT_FILE, {
      title,
      body,
      labels,
      needsHuman: false,
      scopeMemoryPaths,
    });
  }
  core.setOutput(
    "artifact-name",
    `factory-intake-context-${issueNumber}-${env.RUN_ATTEMPT}`,
  );
}

function loadTriageData(env) {
  if (env.ENABLED !== "true" || env.ALREADY_TRIAGED === "true") return null;
  if (env.SCOPE_EXCLUDED === "true") {
    const reason =
      env.SCOPE_EXCLUSION_REASON || "matched repository out-of-scope memory";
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
      triage_summary: `Deterministically classified as Feature (${reason}); escalated for human approval without launching an LLM leg.`,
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

async function applyIntakeTriage({ github, context, core, env = process.env }) {
  const alreadyTriaged = env.ALREADY_TRIAGED === "true";
  const deterministicFeature = env.DETERMINISTIC_FEATURE === "true";
  const trustedOrgAuthor = env.TRUSTED_ORG_AUTHOR === "true";
  const out = {
    applied: "false",
    needsHuman: "false",
    conwipAdmitted: "false",
    dossierCommand: "",
    dossierChainAllowed: "false",
    dossierChainReason: "no-dossier-command",
    issueType: "unknown",
    summary: alreadyTriaged
      ? "already triaged for current issue content"
      : "skipped",
    labelsApplied: 0,
    shouldComment: "false",
  };
  const data = loadTriageData(env);
  if (data) {
    const isFeature = data.issue_type === "Feature";
    const needsHuman = isFeature || Boolean(data.needs_human);
    const conwipAdmitted =
      !isFeature && Boolean(data.conwip_eligible && !needsHuman);
    const allow = new Set(
      (env.ALLOWED_LABELS || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    );
    const labels = [];
    if (allow.size > 0) {
      const repoLabels = await github.paginate(
        github.rest.issues.listLabelsForRepo,
        {
          ...context.repo,
          per_page: 100,
        },
      );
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
      if (
        needsHuman &&
        allow.has("needs-human") &&
        existing.has("needs-human") &&
        !isForbiddenLabel("needs-human") &&
        !labels.includes("needs-human")
      ) {
        labels.push("needs-human");
      }
    }
    const matchedDossier = labels.filter((l) => DOSSIER_COMMAND_LABELS.has(l));
    out.dossierCommand =
      matchedDossier.length === 0
        ? ""
        : matchedDossier.length === 1
          ? matchedDossier[0]
          : "all";
    if (out.dossierCommand !== "") {
      if (!trustedOrgAuthor) {
        out.dossierChainAllowed = "false";
        out.dossierChainReason =
          env.TRUSTED_ACTOR_REASON || "untrusted-author-association";
      } else if (env.DOSSIER_ENABLED !== "true") {
        out.dossierChainAllowed = "false";
        out.dossierChainReason = "dossier-stage-disabled";
      } else {
        out.dossierChainAllowed = "true";
        out.dossierChainReason = "trusted-actor-handoff";
      }
    }
    const labelsToApply = trustedOrgAuthor
      ? labels
      : labels.filter((l) => !DOSSIER_COMMAND_LABELS.has(l));
    const issueNumber = Number(env.ISSUE_NUMBER);
    if (
      out.dossierCommand !== "" &&
      out.dossierChainAllowed === "true" &&
      env.HANDOFF_INPUT
    ) {
      writeJson(env.HANDOFF_INPUT, {
        issueNumber,
        commandLabel: out.dossierCommand,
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
    const sanitizedSummary = String(data.triage_summary || "triage completed")
      .replace(/\s*\u2014\s*/gu, " - ")
      .replaceAll(/@(?!\u200b)/gu, "@\u200b");
    out.issueType = String(data.issue_type || "unknown");
    out.labelsApplied = labelsToApply.length;
    out.applied = "true";
    out.needsHuman = String(needsHuman);
    out.conwipAdmitted = String(conwipAdmitted);
    out.summary = sanitizedSummary;
    out.shouldComment = "true";
    writeJson(env.COMMENT_PAYLOAD, {
      issueType: out.issueType,
      labelsApplied: labelsToApply,
      needsHuman,
      conwipEligible: conwipAdmitted,
      summary: sanitizedSummary,
      bodySha256: env.BODY_SHA256 || "",
      escalationReason:
        typeof data.escalation_reason === "string"
          ? data.escalation_reason
          : "",
      duplicateOf: Number.isInteger(data.duplicate_of)
        ? data.duplicate_of
        : null,
      dossierRecommendation:
        out.dossierCommand !== "" && out.dossierChainAllowed !== "true"
          ? out.dossierCommand
          : "",
      detailComment: typeof data.comment === "string" ? data.comment : "",
      outputFile: env.COMMENT_OUT,
    });
  }
  core.setOutput("triage-applied", out.applied);
  core.setOutput("needs-human", out.needsHuman);
  core.setOutput("conwip-admitted", out.conwipAdmitted);
  core.setOutput("dossier-command", out.dossierCommand);
  core.setOutput("dossier-chain-allowed", out.dossierChainAllowed);
  core.setOutput("dossier-chain-reason", out.dossierChainReason);
  core.setOutput("should-comment", out.shouldComment);
  const triageLegMissing =
    env.ENABLED === "true" && !alreadyTriaged && data === null;
  const triageFailed = triageLegMissing && env.TRIAGE_RESULT !== "skipped";
  writeJson(env.SUMMARY_PAYLOAD, {
    stageId: `factory-intake (#${env.ISSUE_NUMBER})`,
    status: triageFailed
      ? "fail"
      : env.ENABLED !== "true" || alreadyTriaged || triageLegMissing
        ? "skip"
        : out.needsHuman === "true"
          ? "hold"
          : "pass",
    summary: triageFailed
      ? "The triage leg returned no output, so this issue was not triaged. See the leg's annotation for the failure class."
      : out.summary,
    metrics: {
      enabled: env.ENABLED === "true",
      alreadyTriaged,
      deterministicFeature,
      trustedOrgAuthor,
      dossierChainAllowed: out.dossierChainAllowed === "true",
      issueType: out.issueType,
      labelsApplied: out.labelsApplied,
      needsHuman: out.needsHuman === "true",
      conwipAdmitted: out.conwipAdmitted === "true",
    },
  });
}

async function postIntakeComment({ github, context, env = process.env }) {
  const issueNumber = Number(env.ISSUE_NUMBER);
  const body = fs.readFileSync(env.COMMENT_OUT, "utf8");
  const existingId = Number.parseInt(env.EXISTING_COMMENT_ID || "", 10);
  let persisted = false;
  if (Number.isInteger(existingId) && existingId > 0) {
    try {
      await github.rest.issues.updateComment({
        ...context.repo,
        comment_id: existingId,
        body,
      });
      persisted = true;
    } catch (err) {
      if (err?.status !== 404 && err?.response?.status !== 404) throw err;
    }
  }
  if (!persisted) {
    await github.rest.issues.createComment({
      ...context.repo,
      issue_number: issueNumber,
      body,
    });
  }
}

module.exports = {
  applyIntakeTriage,
  isForbiddenLabel,
  postIntakeComment,
  stageIntakeContext,
};
