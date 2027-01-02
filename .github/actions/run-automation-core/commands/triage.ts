import {
  buildTriageInvestigationHandoffPayload,
  evaluateWorkTriageAdmission,
  evaluateWorkTriageDeduplication,
  findTrustedTriageComment,
  matchOutOfScopeProposal,
  parseScopeKnowledgeBase,
  preclassifyWorkTriage,
  renderTriageComment,
  type TriageCommentInput,
  type TriageNextAction,
} from "#automation-core";
import { readTextRules } from "#automation-core/text-rules";

import type { CommandExecutionContext, CommandResult } from "./batch.ts";
import {
  nonBlankString,
  readPayload,
  toNonEmptyStrings,
  writeRequestedOutputFile,
} from "./payload.ts";
import {
  buildWorkItemSnapshot,
  loadWorkspaceScopeFiles,
  normalizeOpenPrRefs,
  normalizeWorkComments,
  readWorkItemId,
} from "./triage-context.ts";

const TRIAGE_OUTCOMES = Object.keys({
  ready: true,
  "needs-clarification": true,
  blocked: true,
  "already-fixed": true,
} satisfies Record<
  TriageCommentInput["outcome"],
  true
>) as readonly TriageCommentInput["outcome"][];
const TRIAGE_NEXT_ACTIONS = Object.keys({
  explore: true,
  research: true,
  implement: true,
  "close-already-fixed": true,
  "hold-human": true,
} satisfies Record<TriageNextAction, true>) as readonly TriageNextAction[];
const INVESTIGATION_NEXT_ACTIONS: readonly TriageNextAction[] = ["research", "explore"];

const DEFAULT_SCOPE_PATHS = Object.freeze([".out-of-scope/", "SCOPE.md"]);

function handleEvaluateWorkTriageAdmission(ctx: CommandExecutionContext): CommandResult {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const scopeMemoryPaths = Array.isArray(payload.scopeMemoryPaths)
    ? payload.scopeMemoryPaths.filter((p): p is string => typeof p === "string" && p.trim() !== "")
    : [...DEFAULT_SCOPE_PATHS];
  const scopeFiles =
    payload.scopeFiles && typeof payload.scopeFiles === "object"
      ? (payload.scopeFiles as Record<string, string>)
      : loadWorkspaceScopeFiles(ctx.workspaceDir, scopeMemoryPaths);
  const combinedMarkdown = Object.values(scopeFiles).join("\n\n");
  const scopeEntries = parseScopeKnowledgeBase(combinedMarkdown);
  const workItem = buildWorkItemSnapshot(payload);
  const scopeMatch = matchOutOfScopeProposal(
    {
      title: workItem.title,
      summary: workItem.body,
      ...(Array.isArray(payload.paths) ? { paths: toNonEmptyStrings(payload.paths) } : {}),
    },
    scopeEntries,
  );
  const decision = evaluateWorkTriageAdmission(workItem, readTextRules(process.env.STANDARDS_DIR), {
    holdLabels: toNonEmptyStrings(payload.holdLabels),
    ...(typeof payload.requireAcceptanceCriteria === "boolean"
      ? { requireAcceptanceCriteria: payload.requireAcceptanceCriteria }
      : {}),
  });
  const admitted = decision.admitted && !scopeMatch.matched;
  const reason = scopeMatch.matched
    ? (scopeMatch.rationale ?? scopeMatch.heading ?? "matched out-of-scope rule")
    : decision.reasons.join("; ") || decision.outcome;
  return {
    outputs: {
      "result-json": JSON.stringify({ ...decision, admitted, scopeMatch }),
      "triage-admitted": String(admitted),
      "triage-bypassed-backpressure": String(Boolean(payload.bypassBackpressure)),
      "triage-admission-reason": reason,
      "triage-held": String(decision.outcome === "blocked-human-hold"),
      "scope-excluded": String(scopeMatch.matched),
      "scope-exclusion-reason": scopeMatch.matched
        ? (scopeMatch.rationale ?? scopeMatch.heading ?? "")
        : "",
    },
    summaryMarkdown: "",
  };
}

function handleEvaluateWorkTriageDedup(ctx: CommandExecutionContext): CommandResult {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const workItem = buildWorkItemSnapshot(payload);
  const comments = normalizeWorkComments(payload.comments);
  const trustedTriage = findTrustedTriageComment(comments);
  const lastTriagedBodySha =
    typeof payload.lastTriagedBodySha === "string" && payload.lastTriagedBodySha !== ""
      ? payload.lastTriagedBodySha
      : trustedTriage?.marker.meta.body_sha;
  const repository =
    nonBlankString(payload.repository)?.trim() ??
    nonBlankString(process.env.GITHUB_REPOSITORY)?.trim();
  const decision = evaluateWorkTriageDeduplication({
    workItem,
    openPullRequests: normalizeOpenPrRefs(payload.openPullRequests),
    ...(lastTriagedBodySha ? { lastTriagedBodySha } : {}),
    ...(repository ? { repository } : {}),
  });
  return {
    outputs: {
      "result-json": JSON.stringify({
        ...decision,
        existingCommentId: trustedTriage?.comment.id ?? null,
      }),
      "already-triaged": String(decision.skipTriage),
      "body-sha256": decision.bodySha256,
      "existing-comment-id": trustedTriage?.comment.id ?? "",
      "dedup-reason": decision.reason,
      "restore-todo": String(
        decision.reason === "body-unchanged" &&
          trustedTriage?.marker.meta.outcome === "ready" &&
          trustedTriage.marker.meta.next_action === "implement",
      ),
    },
    summaryMarkdown: "",
  };
}

function handleRenderTriageComment(ctx: CommandExecutionContext): CommandResult {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const workItemId = readWorkItemId(payload);
  const outcome = TRIAGE_OUTCOMES.find((o) => o === payload.outcome);
  const nextAction = TRIAGE_NEXT_ACTIONS.find((a) => a === payload.nextAction);
  if (outcome === undefined || nextAction === undefined) {
    throw new Error(
      `render-triage-comment needs a known outcome and nextAction, got ${JSON.stringify(payload.outcome)} and ${JSON.stringify(payload.nextAction)}`,
    );
  }
  const body = renderTriageComment({
    workItemId,
    outcome,
    nextAction,
    bodySha256: String(payload.bodySha256 ?? ""),
    summary: String(payload.summary ?? "Work item triaged"),
    ...(Array.isArray(payload.reasons) ? { reasons: toNonEmptyStrings(payload.reasons) } : {}),
    ...(typeof payload.details === "string" ? { details: payload.details } : {}),
  });
  writeRequestedOutputFile(payload, body);
  return {
    outputs: { "result-json": JSON.stringify({ length: body.length }), "comment-body": body },
    summaryMarkdown: "",
  };
}

function handlePreclassifyWorkTriage(ctx: CommandExecutionContext): CommandResult {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const workItem = buildWorkItemSnapshot(payload);
  const pre = preclassifyWorkTriage(workItem);
  const trusted = workItem.authorTrusted ?? false;
  const hasFeatureType = workItem.issueTypeName?.trim().toLowerCase() === "feature";
  const hasFeatureLabel = workItem.labels.some((l) => l.toLowerCase() === "feature");
  const deterministicFeature = hasFeatureType || (pre.workType === "feature" && hasFeatureLabel);
  return {
    outputs: {
      "result-json": JSON.stringify({ ...pre, trusted, deterministicFeature }),
      "deterministic-feature": String(deterministicFeature),
      "preclassify-reason": hasFeatureType
        ? `native-issue-type=Feature, workType=${pre.workType}, level=${pre.recommendedLevel}`
        : `workType=${pre.workType}, level=${pre.recommendedLevel}`,
      "trusted-org-author": String(trusted),
      "trusted-actor-reason": trusted ? "trusted" : "untrusted",
    },
    summaryMarkdown: "",
  };
}

function handleBuildTriageInvestigationHandoff(ctx: CommandExecutionContext): CommandResult {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const traceparent = nonBlankString(ctx.traceparent)?.trim() ?? String(payload.traceparent ?? "");
  const workItemId = readWorkItemId(payload);
  const cmdLabel = String(payload.commandLabel ?? "");
  const nextAction = INVESTIGATION_NEXT_ACTIONS.find((a) => a === payload.nextAction);
  if (nextAction === undefined) {
    throw new Error(
      `build-triage-investigation-handoff needs nextAction research or explore, got ${JSON.stringify(payload.nextAction)}`,
    );
  }
  const handoff = {
    ...buildTriageInvestigationHandoffPayload({
      workItemRef: {
        provider: String(payload.provider ?? "github"),
        id: workItemId,
        url: String(payload.url ?? ""),
      },
      nextAction,
      bodySha256: String(payload.bodySha256 ?? "sha256-pending"),
      ...(Array.isArray(payload.candidatePaths)
        ? { candidatePaths: toNonEmptyStrings(payload.candidatePaths) }
        : {}),
      summary: String(payload.summary ?? `Handoff for ${cmdLabel || nextAction}`),
    }),
    ...(traceparent ? { traceparent } : {}),
  };
  const encoded = `${JSON.stringify(handoff, null, 2)}\n`;
  writeRequestedOutputFile(payload, encoded);
  const artifactName = nonBlankString(payload.artifactName)?.trim() ?? "automation-triage-handoff";
  return {
    outputs: {
      "result-json": JSON.stringify({ ...handoff, artifactName }),
      "handoff-artifact-name": artifactName,
    },
    summaryMarkdown: "",
  };
}

export const TRIAGE_COMMANDS: readonly [string, (ctx: CommandExecutionContext) => CommandResult][] =
  [
    ["evaluate-work-triage-admission", handleEvaluateWorkTriageAdmission],
    ["evaluate-work-triage-dedup", handleEvaluateWorkTriageDedup],
    ["render-triage-comment", handleRenderTriageComment],
    ["preclassify-work-triage", handlePreclassifyWorkTriage],
    ["build-triage-investigation-handoff", handleBuildTriageInvestigationHandoff],
  ];
