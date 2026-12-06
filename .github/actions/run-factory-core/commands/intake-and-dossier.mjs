/**
 * Intake, CONWIP replenishment, and findings-buffer subcommands for `run-factory-core`.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import {
  aggregateBufferedFindings,
  buildIntakeDossierHandoffPayload,
  evaluateConwipReplenishment,
  evaluateDeterministicExistingFixPrecheck,
  evaluateIntakeDeduplication,
  evaluateIntakeDossierChain,
  INTAKE_DOSSIER_HANDOFF_ARTIFACT_NAME,
  isTrustedOrgActor,
  parseScopeKnowledgeBase,
  preclassifyIntakeIssue,
  renderDossierComment,
  renderIntakeTriageComment,
  renderStageStepSummary,
} from "../../../../packages/factory-core/src/index.mjs";
import { readPayload } from "./shared.mjs";

/** @param {Record<string, any>} ctx */
function handleEvaluateConwip(ctx) {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const plan = evaluateConwipReplenishment(/** @type {any} */ (payload));
  return {
    outputs: {
      "result-json": JSON.stringify(plan),
      "conwip-state": plan.state,
      "conwip-should-replenish": String(plan.shouldReplenish),
      "conwip-target-batch": String(plan.targetBatchSize),
    },
    summaryMarkdown: renderStageStepSummary({
      stageId: "conwip-replenishment",
      status: plan.enabled ? "pass" : "skip",
      summary: !plan.enabled
        ? "CONWIP auto-replenishment gated off until Wave 3.0 T25 gate"
        : plan.shouldReplenish
          ? `Ready queue (${plan.readyCount}) below low-water (${plan.lowWater}); target batch ${plan.targetBatchSize}`
          : `Ready queue (${plan.readyCount}) within band (${plan.state})`,
      metrics: {
        enabled: plan.enabled,
        readyCount: plan.readyCount,
        lowWater: plan.lowWater,
        highWater: plan.highWater,
        targetBatchSize: plan.targetBatchSize,
      },
    }),
  };
}

/** @param {Record<string, any>} ctx */
function handleAggregateFindings(ctx) {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const scopeFiles =
    payload.scopeFiles && typeof payload.scopeFiles === "object"
      ? /** @type {Record<string, string>} */ (payload.scopeFiles)
      : {};
  const scopeMemoryPaths = Array.isArray(payload.scopeMemoryPaths)
    ? payload.scopeMemoryPaths.filter((p) => typeof p === "string")
    : undefined;
  const scopeEntries = parseScopeKnowledgeBase(scopeFiles, scopeMemoryPaths);
  const result = aggregateBufferedFindings({
    findings: /** @type {any} */ (payload.findings ?? []),
    ...(typeof payload.threshold === "number"
      ? { threshold: payload.threshold }
      : {}),
    scopeEntries,
  });
  return {
    outputs: {
      "result-json": JSON.stringify(result),
    },
    summaryMarkdown: renderStageStepSummary({
      stageId: "findings-buffer",
      status: "pass",
      summary: `Aggregated ${result.totalInputCount} finding(s) into ${result.proposals.length} root-cause proposal(s) (${result.suppressedOutOfScopeIds.length} suppressed via scope KB)`,
      metrics: {
        totalFindings: result.totalInputCount,
        rootCauseProposals: result.proposals.length,
        bufferedGroups: result.bufferedGroups.length,
        suppressedOutOfScope: result.suppressedOutOfScopeIds.length,
      },
    }),
  };
}

/** @param {Record<string, any>} ctx */
function handleEvaluateIntakeDedup(ctx) {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const decision = evaluateIntakeDeduplication({
    title: String(payload.title ?? ""),
    body: String(payload.body ?? ""),
    labels: Array.isArray(payload.labels)
      ? payload.labels.map((l) => String(l ?? ""))
      : [],
    comments: Array.isArray(payload.comments) ? payload.comments : [],
    ...(Array.isArray(payload.trustedBots)
      ? { trustedBots: payload.trustedBots.map((b) => String(b ?? "")) }
      : {}),
    ...(typeof payload.nowMs === "number" ? { nowMs: payload.nowMs } : {}),
    ...(typeof payload.dedupWindowMs === "number"
      ? { dedupWindowMs: payload.dedupWindowMs }
      : {}),
  });
  return {
    outputs: {
      "result-json": JSON.stringify(decision),
      "already-triaged": String(decision.alreadyTriaged),
      "body-sha256": decision.bodySha256,
      "existing-comment-id":
        decision.existingCommentId !== null
          ? String(decision.existingCommentId)
          : "",
      "dedup-reason": decision.reason,
    },
    summaryMarkdown: "",
  };
}

/** @param {Record<string, any>} ctx */
function handleRenderIntakeComment(ctx) {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const body = renderIntakeTriageComment({
    issueType: String(payload.issueType ?? "unknown"),
    labelsApplied: Array.isArray(payload.labelsApplied)
      ? payload.labelsApplied.map((l) => String(l ?? ""))
      : [],
    needsHuman: Boolean(payload.needsHuman),
    conwipEligible: Boolean(payload.conwipEligible),
    summary: String(payload.summary ?? "triage completed"),
    bodySha256: String(payload.bodySha256 ?? ""),
    ...(typeof payload.escalationReason === "string"
      ? { escalationReason: payload.escalationReason }
      : {}),
    ...(typeof payload.duplicateOf === "number"
      ? { duplicateOf: payload.duplicateOf }
      : {}),
    ...(typeof payload.dossierRecommendation === "string"
      ? { dossierRecommendation: payload.dossierRecommendation }
      : {}),
    ...(typeof payload.detailComment === "string"
      ? { detailComment: payload.detailComment }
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

/** @param {Record<string, any>} ctx */
function handlePreclassifyIntake(ctx) {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const labels = Array.isArray(payload.labels)
    ? payload.labels.map((l) => String(l ?? ""))
    : [];
  const preclassify = preclassifyIntakeIssue({
    title: String(payload.title ?? ""),
    issueTypeName: String(payload.issueTypeName ?? ""),
    labels,
  });
  const actor = isTrustedOrgActor({
    authorLogin: String(payload.authorLogin ?? ""),
    authorType: String(payload.authorType ?? ""),
    authorAssociation: String(payload.authorAssociation ?? ""),
    labels,
    ...(Array.isArray(payload.trustedOrgBots)
      ? { trustedOrgBots: payload.trustedOrgBots.map((b) => String(b ?? "")) }
      : {}),
  });
  return {
    outputs: {
      "result-json": JSON.stringify({ preclassify, actor }),
      "deterministic-feature": String(preclassify.matched),
      "preclassify-reason": preclassify.reason,
      "trusted-org-author": String(actor.trusted),
      "trusted-actor-reason": actor.reason,
    },
    summaryMarkdown: "",
  };
}

/** @param {Record<string, any>} ctx */
function handleEvaluateIntakeDossierChain(ctx) {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const decision = evaluateIntakeDossierChain({
    authorLogin: String(payload.authorLogin ?? ""),
    authorType: String(payload.authorType ?? ""),
    authorAssociation: String(payload.authorAssociation ?? ""),
    labels: Array.isArray(payload.labels)
      ? payload.labels.map((l) => String(l ?? ""))
      : [],
    ...(Array.isArray(payload.trustedOrgBots)
      ? { trustedOrgBots: payload.trustedOrgBots.map((b) => String(b ?? "")) }
      : {}),
    dossierCommand: String(payload.dossierCommand ?? ""),
    ...(typeof payload.dossierEnabled === "boolean"
      ? { dossierEnabled: payload.dossierEnabled }
      : {}),
    brokerUrl: String(payload.brokerUrl ?? ""),
    brokerAudience: String(payload.brokerAudience ?? ""),
  });
  return {
    outputs: {
      "result-json": JSON.stringify(decision),
      "dossier-chain-allowed": String(decision.shouldChain),
      "dossier-chain-reason": decision.reason,
      "trusted-org-author": String(decision.trustedAuthor),
    },
    summaryMarkdown: "",
  };
}

/** @param {Record<string, any>} ctx */
function handleEvaluateExistingFixPrecheck(ctx) {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const result = evaluateDeterministicExistingFixPrecheck({
    issueNumber: payload.issueNumber ?? "",
    openPullRequests: Array.isArray(payload.openPullRequests)
      ? payload.openPullRequests
      : [],
    recentCommits: Array.isArray(payload.recentCommits)
      ? payload.recentCommits
      : [],
  });
  return {
    outputs: {
      "result-json": JSON.stringify(result),
      "existing-fix-pivot": String(result.shouldPivot),
      "existing-fix-mode": result.mode,
      "existing-fix-evidence": result.evidenceSources.join(","),
    },
    summaryMarkdown: "",
  };
}

/** @param {Record<string, any>} ctx */
function handleRenderDossierComment(ctx) {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  /** @type {{ fileName: string; content: string }[]} */
  const files = Array.isArray(payload.files)
    ? payload.files
        .filter((f) => f && typeof f.fileName === "string")
        .map((f) => ({
          fileName: String(f.fileName),
          content: String(f.content ?? ""),
        }))
    : [];
  if (
    files.length === 0 &&
    typeof payload.stageDir === "string" &&
    payload.stageDir.trim() !== ""
  ) {
    for (const fileName of ["explore.md", "research.md"]) {
      const fullPath = path.join(payload.stageDir, fileName);
      if (existsSync(fullPath)) {
        files.push({ fileName, content: readFileSync(fullPath, "utf8") });
      }
    }
  }
  const events = Array.isArray(payload.events)
    ? payload.events.map((e) => String(e ?? ""))
    : typeof payload.events === "string"
      ? payload.events.split(",").filter(Boolean)
      : [];
  const rendered = renderDossierComment({
    branch: String(payload.branch ?? ""),
    owner: String(payload.owner ?? ""),
    repo: String(payload.repo ?? ""),
    events,
    ...(typeof payload.commandLabel === "string"
      ? { commandLabel: payload.commandLabel }
      : {}),
    pivot: Boolean(payload.pivot),
    files,
  });
  if (
    typeof payload.outputFile === "string" &&
    payload.outputFile.trim() !== ""
  ) {
    mkdirSync(path.dirname(payload.outputFile), { recursive: true });
    writeFileSync(payload.outputFile, rendered.body, "utf8");
  }
  return {
    outputs: {
      "result-json": JSON.stringify({
        length: rendered.body.length,
        publishedCount: rendered.publishedCount,
        events: rendered.events,
      }),
      "comment-body": rendered.body,
    },
    summaryMarkdown: "",
  };
}

/** @param {Record<string, any>} ctx */
function handleBuildIntakeDossierHandoff(ctx) {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const traceparent =
    typeof ctx.traceparent === "string" && ctx.traceparent.trim() !== ""
      ? ctx.traceparent.trim()
      : String(payload.traceparent ?? "");
  const handoff = buildIntakeDossierHandoffPayload({
    issueNumber: Number(payload.issueNumber),
    commandLabel: String(payload.commandLabel ?? ""),
    traceparent,
  });
  const encoded = `${JSON.stringify(handoff, null, 2)}\n`;
  if (
    typeof payload.outputFile === "string" &&
    payload.outputFile.trim() !== ""
  ) {
    mkdirSync(path.dirname(payload.outputFile), { recursive: true });
    writeFileSync(payload.outputFile, encoded, "utf8");
  }
  return {
    outputs: {
      "result-json": JSON.stringify(handoff),
      "handoff-artifact-name": INTAKE_DOSSIER_HANDOFF_ARTIFACT_NAME,
    },
    summaryMarkdown: "",
  };
}

export const INTAKE_AND_DOSSIER_COMMANDS = [
  ["evaluate-conwip", handleEvaluateConwip],
  ["aggregate-findings", handleAggregateFindings],
  ["evaluate-intake-dedup", handleEvaluateIntakeDedup],
  ["render-intake-comment", handleRenderIntakeComment],
  ["render-dossier-comment", handleRenderDossierComment],
  ["preclassify-intake", handlePreclassifyIntake],
  ["evaluate-intake-dossier-chain", handleEvaluateIntakeDossierChain],
  ["build-intake-dossier-handoff", handleBuildIntakeDossierHandoff],
  ["evaluate-existing-fix-precheck", handleEvaluateExistingFixPrecheck],
];
