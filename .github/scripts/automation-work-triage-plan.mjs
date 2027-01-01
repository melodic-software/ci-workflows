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
  const needsHuman = data.issue_type === "Feature" || Boolean(data.needs_human);
  const isEligible = !needsHuman && Boolean(data.conwip_eligible);
  return {
    needsHuman,
    conwipAdmitted: isEligible && hasTrustedOrgAuthor(env) && env.TRIAGE_ADMITTED === "true",
  };
}

function explainHold(env) {
  if (env.SCOPE_EXCLUDED === "true") return `Out of scope: ${scopeExclusionReason(env)}`;
  const reason = env.TRIAGE_ADMITTED === "true" ? "" : env.TRIAGE_ADMISSION_REASON;
  return `Not admitted for autonomous implementation${reason ? `: ${reason}` : ""}`;
}

function explainDecision({ data, env, needsHuman, nextAction }) {
  if (needsHuman) {
    const reason = typeof data.escalation_reason === "string" ? data.escalation_reason.trim() : "";
    return [`Escalation: ${reason || "no reason given"}`];
  }
  return nextAction === "hold-human" ? [explainHold(env)] : [];
}

function chooseNextAction({ investigation, conwipAdmitted }) {
  if (investigation.isAllowed) return investigation.action;
  return conwipAdmitted ? "implement" : "hold-human";
}

export function buildTriageComment(input) {
  const { data, env, triage, investigation, labels, fieldsApplied, outcome } = input;
  const { needsHuman, conwipAdmitted, issueType, summary } = triage;
  const nextAction = chooseNextAction({ investigation, conwipAdmitted });
  const readyOutcome = nextAction === "hold-human" ? "blocked" : "ready";
  const isRecommended = investigation.command !== "" && !investigation.isAllowed;
  return {
    workItemId: String(Number(env.ISSUE_NUMBER)),
    outcome: needsHuman ? "needs-clarification" : readyOutcome,
    nextAction,
    summary,
    bodySha256: (fieldsApplied && outcome.saved && env.BODY_SHA256) || "",
    reasons: [
      `Type: ${issueType}`,
      ...(typeof data.priority === "string" ? [`Priority: ${data.priority}`] : []),
      ...(typeof data.size === "string" ? [`Size: ${data.size}`] : []),
      `Labels applied: ${labels.join(", ") || "none"}`,
      ...(fieldsApplied ? [] : ["Org issue fields could not be updated; next run will retry"]),
      ...explainDecision({ data, env, needsHuman, nextAction }),
      ...(outcome.line ? [outcome.line] : []),
      ...(Number.isInteger(data.duplicate_of) ? [`Possible duplicate: #${data.duplicate_of}`] : []),
      ...(isRecommended ? [`Recommended next: ${investigation.command}`] : []),
    ],
    details: typeof data.comment === "string" ? data.comment : "",
    outputFile: env.COMMENT_OUT,
  };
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
