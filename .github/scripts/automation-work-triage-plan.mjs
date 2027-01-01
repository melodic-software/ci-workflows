import { RUN_IMPLEMENT_LABEL } from "#automation-core/work-tracking";

export const INVESTIGATION_COMMAND_LABELS = new Set(["needs-exploration", "needs-research"]);

export function scopeExclusionReason(env) {
  return env.SCOPE_EXCLUSION_REASON || "matched repository out-of-scope memory";
}

export const hasTrustedOrgAuthor = (env) => env.TRUSTED_ORG_AUTHOR === "true";

export function planInvestigation(labels, env) {
  const commands = labels.filter((label) => INVESTIGATION_COMMAND_LABELS.has(label));
  const command = commands.length > 1 ? "all" : (commands[0] ?? "");
  const action = command === "needs-research" ? "research" : "explore";
  const refuse = (reason) => ({ command, action, isAllowed: false, reason });
  if (command === "") return refuse("no-investigation-command");
  if (!hasTrustedOrgAuthor(env)) {
    return refuse(env.TRUSTED_ACTOR_REASON || "untrusted-author-association");
  }
  if (env.INVESTIGATION_ENABLED !== "true") return refuse("investigation-stage-disabled");
  return { command, action, isAllowed: true, reason: "trusted-actor-handoff" };
}

export function assessTriage(data, env) {
  const needsHuman = data.issue_type === "Feature" || Boolean(data.question);
  const isEligible = !needsHuman && Boolean(data.conwip_eligible);
  return {
    needsHuman,
    conwipAdmitted: isEligible && hasTrustedOrgAuthor(env) && env.TRIAGE_ADMITTED === "true",
  };
}

const decision = (text, recommended) => ({ kind: "decision", text, recommended });
const manualStep = (text) => ({ kind: "manual-step", text });

function findMissingFact(env) {
  if (!hasTrustedOrgAuthor(env)) {
    return decision(
      "Does this issue go ahead? Its author is not a member of this organization.",
      `If it fits, add the label ${RUN_IMPLEMENT_LABEL}; otherwise close it`,
    );
  }
  if (env.TRIAGE_ADMITTED === "true") return undefined;
  const missing = env.TRIAGE_ADMISSION_REASON || "acceptance criteria or the steps of the bug";
  return manualStep(`Add to the issue: ${missing}`);
}

function listRequests({ data, env, investigation }) {
  if (env.SCOPE_EXCLUDED === "true") {
    return [
      decision(
        `Close this issue? It is out of scope: ${scopeExclusionReason(env)}`,
        "Close it as not planned",
      ),
    ];
  }
  const question = data.question && decision(data.question.text, data.question.recommended_answer);
  const missing = investigation.isAllowed ? undefined : findMissingFact(env);
  return [missing, question].filter(Boolean);
}

export function decideTriageResult({ data, env, investigation, conwipAdmitted }) {
  if (env.HELD === "true") return { kind: "held" };
  const items = listRequests({ data, env, investigation });
  if (items.length > 0) return { kind: "person", items };
  if (investigation.isAllowed || data.issue_type === "Feature") return { kind: "none" };
  if (conwipAdmitted) return { kind: "ready" };
  const narrow = `Add what makes this narrow, with unambiguous acceptance criteria, or add the label ${RUN_IMPLEMENT_LABEL} to order it`;
  return { kind: "person", items: [manualStep(narrow)] };
}

export function describeSkippedTriage(env) {
  return {
    applied: false,
    needsHuman: false,
    conwipAdmitted: false,
    investigation: planInvestigation([], env),
    issueType: "unknown",
    summary:
      env.ALREADY_TRIAGED === "true" ? "already triaged for current work item content" : "skipped",
    labelsApplied: 0,
  };
}

export function judgeTriageStage(env, result) {
  if (result.applied) {
    return { status: result.needsHuman ? "hold" : "pass", summary: result.summary };
  }
  const isExpected = env.ENABLED === "true" && env.ALREADY_TRIAGED !== "true";
  return isExpected && env.TRIAGE_RESULT !== "skipped"
    ? {
        status: "fail",
        summary:
          "The triage stage returned no output, so this work item was not triaged. See annotations for the failure class.",
      }
    : { status: "skip", summary: result.summary };
}
