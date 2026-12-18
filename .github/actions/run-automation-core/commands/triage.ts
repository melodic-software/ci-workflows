/**
 * Work-triage, scope admission, and investigation handoff subcommands for `run-automation-core`.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import {
  asWorkItemId,
  buildTriageInvestigationHandoffPayload,
  classifyActorTrust,
  evaluateTriageInvestigationChain,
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
import type { CommandExecutionContext, CommandResult } from "./batch.ts";
import { readPayload } from "./payload.ts";
import {
  buildWorkItemSnapshot,
  loadWorkspaceScopeFiles,
  normalizeOpenPrRefs,
  normalizeWorkComments,
  toStringArray,
} from "./triage-helpers.ts";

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
const COMMAND_NEXT_ACTIONS: ReadonlyMap<string, TriageNextAction> = new Map([
  ["needs-research", "research"],
  ["needs-exploration", "explore"],
  ["needs-prototype", "explore"],
  ["all", "explore"],
]);

const DEFAULT_SCOPE_PATHS = Object.freeze([".out-of-scope/", "SCOPE.md"]);

function handleEvaluateWorkTriageAdmission(
  ctx: CommandExecutionContext,
): CommandResult {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const scopeMemoryPaths = Array.isArray(payload.scopeMemoryPaths)
    ? payload.scopeMemoryPaths.filter(
        (p): p is string => typeof p === "string" && p.trim() !== "",
      )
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
      ...(Array.isArray(payload.paths)
        ? { paths: toStringArray(payload.paths) }
        : {}),
    },
    scopeEntries,
  );
  const decision = evaluateWorkTriageAdmission(workItem, {
    trustedBots: toStringArray(payload.trustedBots),
    holdLabels: toStringArray(payload.holdLabels),
    ...(typeof payload.requireAcceptanceCriteria === "boolean"
      ? { requireAcceptanceCriteria: payload.requireAcceptanceCriteria }
      : {}),
  });
  const admitted = decision.admitted && !scopeMatch.matched;
  const reason = scopeMatch.matched
    ? (scopeMatch.rationale ??
      scopeMatch.heading ??
      "matched out-of-scope rule")
    : decision.reasons.join("; ") || decision.outcome;
  return {
    outputs: {
      "result-json": JSON.stringify({ ...decision, admitted, scopeMatch }),
      "triage-admitted": String(admitted),
      "triage-bypassed-backpressure": String(
        Boolean(payload.bypassBackpressure),
      ),
      "triage-admission-reason": reason,
      "scope-excluded": String(scopeMatch.matched),
      "scope-exclusion-reason": scopeMatch.matched
        ? (scopeMatch.rationale ?? scopeMatch.heading ?? "")
        : "",
    },
    summaryMarkdown: "",
  };
}

function handleEvaluateWorkTriageDedup(
  ctx: CommandExecutionContext,
): CommandResult {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const workItem = buildWorkItemSnapshot(payload);
  const comments = normalizeWorkComments(payload.comments);
  const trustedTriage = findTrustedTriageComment(comments, {
    trustedBots: toStringArray(payload.trustedBots),
  });
  const lastTriagedBodySha =
    typeof payload.lastTriagedBodySha === "string" &&
    payload.lastTriagedBodySha !== ""
      ? payload.lastTriagedBodySha
      : trustedTriage?.marker.meta.body_sha;
  const decision = evaluateWorkTriageDeduplication({
    workItem,
    openPullRequests: normalizeOpenPrRefs(payload.openPullRequests),
    ...(lastTriagedBodySha ? { lastTriagedBodySha } : {}),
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
    },
    summaryMarkdown: "",
  };
}

function handleRenderTriageComment(
  ctx: CommandExecutionContext,
): CommandResult {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const workItemId = asWorkItemId(
    String(payload.workItemId ?? payload.issueNumber ?? "item-0"),
  );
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
    ...(Array.isArray(payload.reasons)
      ? { reasons: toStringArray(payload.reasons) }
      : {}),
    ...(typeof payload.details === "string"
      ? { details: payload.details }
      : {}),
  });
  if (
    typeof payload.outputFile === "string" &&
    payload.outputFile.trim() !== ""
  ) {
    mkdirSync(path.dirname(payload.outputFile), { recursive: true });
    writeFileSync(payload.outputFile, body, "utf8");
  }
  return {
    outputs: {
      "result-json": JSON.stringify({ length: body.length }),
      "comment-body": body,
    },
    summaryMarkdown: "",
  };
}

function handlePreclassifyWorkTriage(
  ctx: CommandExecutionContext,
): CommandResult {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const workItem = buildWorkItemSnapshot(payload);
  const pre = preclassifyWorkTriage(workItem);
  const trustClass = classifyActorTrust(
    {
      login: workItem.authorLogin,
      ...(workItem.authorAssociation !== undefined
        ? { authorAssociation: workItem.authorAssociation }
        : {}),
    },
    {
      trustedBots: toStringArray(payload.trustedOrgBots ?? payload.trustedBots),
    },
  );
  const isTrusted = trustClass !== "untrusted";
  const deterministicFeature =
    pre.workType === "feature" &&
    workItem.labels.some((l) => l.toLowerCase() === "feature");
  return {
    outputs: {
      "result-json": JSON.stringify({
        ...pre,
        trustClass,
        trusted: isTrusted,
        deterministicFeature,
      }),
      "deterministic-feature": String(deterministicFeature),
      "preclassify-reason": `workType=${pre.workType}, tier=${pre.recommendedTier}`,
      "trusted-org-author": String(isTrusted),
      "trusted-actor-reason": trustClass,
    },
    summaryMarkdown: "",
  };
}

function handleEvaluateTriageInvestigationChain(
  ctx: CommandExecutionContext,
): CommandResult {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const workItemId = asWorkItemId(
    String(payload.workItemId ?? payload.issueNumber ?? "item-0"),
  );
  const decision = evaluateTriageInvestigationChain({
    workItemId,
    admitted: payload.admitted !== false,
    explorationCompleted: Boolean(payload.explorationCompleted),
    researchCompleted: Boolean(payload.researchCompleted),
    existingFixVerified: Boolean(payload.existingFixVerified),
    requiresResearch: payload.requiresResearch !== false,
  });
  const trustClass = classifyActorTrust(
    {
      login: String(payload.authorLogin ?? ""),
      ...(typeof payload.authorAssociation === "string" &&
      payload.authorAssociation !== ""
        ? { authorAssociation: payload.authorAssociation }
        : {}),
    },
    {
      trustedBots: toStringArray(payload.trustedOrgBots ?? payload.trustedBots),
    },
  );
  const isTrusted = trustClass !== "untrusted";
  const shouldChain =
    (decision.nextAction === "explore" || decision.nextAction === "research") &&
    (payload.requireTrustedActor === true ? isTrusted : true);
  return {
    outputs: {
      "result-json": JSON.stringify({
        ...decision,
        shouldChain,
        trustedAuthor: isTrusted,
      }),
      "investigation-chain-allowed": String(shouldChain),
      "investigation-chain-reason": decision.reason,
      "trusted-org-author": String(isTrusted),
    },
    summaryMarkdown: "",
  };
}

function handleBuildTriageInvestigationHandoff(
  ctx: CommandExecutionContext,
): CommandResult {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const traceparent =
    typeof ctx.traceparent === "string" && ctx.traceparent.trim() !== ""
      ? ctx.traceparent.trim()
      : String(payload.traceparent ?? "");
  const workItemId = asWorkItemId(
    String(payload.workItemId ?? payload.issueNumber ?? "item-0"),
  );
  const cmdLabel = String(payload.commandLabel ?? "");
  const nextAction =
    payload.nextAction === undefined
      ? COMMAND_NEXT_ACTIONS.get(cmdLabel)
      : TRIAGE_NEXT_ACTIONS.find((a) => a === payload.nextAction);
  if (nextAction === undefined) {
    throw new Error(
      `build-triage-investigation-handoff needs a known nextAction or commandLabel, got ${JSON.stringify(payload.nextAction)} and ${JSON.stringify(cmdLabel)}`,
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
        ? { candidatePaths: toStringArray(payload.candidatePaths) }
        : {}),
      summary: String(
        payload.summary ?? `Handoff for ${cmdLabel || nextAction}`,
      ),
    }),
    ...(traceparent ? { traceparent } : {}),
  };
  const encoded = `${JSON.stringify(handoff, null, 2)}\n`;
  if (
    typeof payload.outputFile === "string" &&
    payload.outputFile.trim() !== ""
  ) {
    mkdirSync(path.dirname(payload.outputFile), { recursive: true });
    writeFileSync(payload.outputFile, encoded, "utf8");
  }
  const artifactName =
    typeof payload.artifactName === "string" &&
    payload.artifactName.trim() !== ""
      ? payload.artifactName.trim()
      : "automation-triage-handoff";
  return {
    outputs: {
      "result-json": JSON.stringify({ ...handoff, artifactName }),
      "handoff-artifact-name": artifactName,
    },
    summaryMarkdown: "",
  };
}

export const TRIAGE_COMMANDS: readonly [
  string,
  (ctx: CommandExecutionContext) => CommandResult,
][] = [
  ["evaluate-work-triage-admission", handleEvaluateWorkTriageAdmission],
  ["evaluate-work-triage-dedup", handleEvaluateWorkTriageDedup],
  ["render-triage-comment", handleRenderTriageComment],
  ["preclassify-work-triage", handlePreclassifyWorkTriage],
  [
    "evaluate-triage-investigation-chain",
    handleEvaluateTriageInvestigationChain,
  ],
  ["build-triage-investigation-handoff", handleBuildTriageInvestigationHandoff],
];
