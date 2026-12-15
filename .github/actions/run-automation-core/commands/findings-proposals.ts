/**
 * Work-admission replenishment and buffered findings proposal subcommands.
 */

import { createHash } from "node:crypto";

import {
  aggregateBufferedFindings,
  type BufferedFindingInput,
  evaluateConwipReplenishment,
  parseScopeKnowledgeBase,
  renderStageStepSummary,
} from "#automation-core";
import type { CommandExecutionContext, CommandResult } from "./batch.ts";
import { readPayload } from "./payload.ts";

const DEFAULT_MAX_PROPOSALS = 5;

function sanitizeIssueText(raw: string): string {
  return String(raw ?? "")
    .replace(/\s*\u2014\s*/gu, " - ")
    .replaceAll(/@(?!\u200b)/gu, "@\u200b");
}

function toStringArray(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((v): v is string => typeof v === "string" && v !== "");
}

function toSeverity(raw: unknown): BufferedFindingInput["severity"] {
  if (
    raw === "critical" ||
    raw === "high" ||
    raw === "medium" ||
    raw === "low" ||
    raw === "info"
  ) {
    return raw;
  }
  return "medium";
}

function normalizeFindings(raw: unknown): readonly BufferedFindingInput[] {
  if (!Array.isArray(raw)) return [];
  const findings: BufferedFindingInput[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    findings.push({
      title: String(rec.title ?? rec.message ?? "Finding"),
      summary: String(rec.summary ?? rec.message ?? ""),
      severity: toSeverity(rec.severity),
      ...(typeof rec.path === "string" ? { path: rec.path } : {}),
      ...(typeof rec.ruleId === "string" ? { ruleId: rec.ruleId } : {}),
      sourceCapability: String(rec.sourceCapability ?? rec.category ?? "sweep"),
    });
  }
  return findings;
}

function handleEvaluateWorkAdmission(
  ctx: CommandExecutionContext,
): CommandResult {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const rawPolicy =
    payload.policy &&
    typeof payload.policy === "object" &&
    !Array.isArray(payload.policy)
      ? (payload.policy as Record<string, unknown>)
      : {};
  const enabled = Boolean(rawPolicy.enabled ?? payload.enabled ?? true);
  const lowWater = Number(rawPolicy.lowWater ?? payload.lowWater ?? 1);
  const highWater = Number(rawPolicy.highWater ?? payload.highWater ?? 3);
  const openWorkPullRequests = Number(payload.openWorkPullRequests ?? 0);
  const readyWorkItemsCount = Number(
    payload.readyWorkItemsCount ?? payload.readyCount ?? 0,
  );

  const plan = evaluateConwipReplenishment({
    openWorkPullRequests,
    readyWorkItemsCount,
    ...(typeof payload.urgentBypassCount === "number"
      ? { urgentBypassCount: payload.urgentBypassCount }
      : {}),
    policy: {
      enabled,
      lowWater,
      highWater,
      bypassTags: toStringArray(rawPolicy.bypassTags ?? payload.bypassTags),
      scopeMemoryPaths: toStringArray(
        rawPolicy.scopeMemoryPaths ?? payload.scopeMemoryPaths,
      ),
    },
  });
  const state =
    openWorkPullRequests <= lowWater
      ? "below-low"
      : openWorkPullRequests >= highWater
        ? "above-high"
        : "in-band";

  return {
    outputs: {
      "result-json": JSON.stringify({ ...plan, state }),
      "work-admission-state": state,
      "work-admission-should-replenish": String(plan.shouldReplenish),
      "work-admission-target-batch": String(plan.targetSlotsToFill),
    },
    summaryMarkdown: renderStageStepSummary({
      stageId: "work-admission",
      status: enabled ? "pass" : "skip",
      summary: !enabled
        ? "Work admission replenishment gated off"
        : plan.shouldReplenish
          ? `Ready queue (${readyWorkItemsCount}) below low-water (${lowWater}); target batch ${plan.targetSlotsToFill}`
          : `Ready queue (${readyWorkItemsCount}) within band (${state})`,
      detailsBody: `openWorkPrs=${openWorkPullRequests}, highWater=${highWater}`,
    }),
  };
}

function handleAggregateFindings(ctx: CommandExecutionContext): CommandResult {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const scopeFiles =
    payload.scopeFiles && typeof payload.scopeFiles === "object"
      ? (payload.scopeFiles as Record<string, string>)
      : {};
  const combinedScopeMarkdown = Object.values(scopeFiles).join("\n\n");
  const scopeKnowledgeBase = combinedScopeMarkdown.trim()
    ? parseScopeKnowledgeBase(combinedScopeMarkdown)
    : undefined;
  const inputFindings = normalizeFindings(payload.findings);
  const result = aggregateBufferedFindings(inputFindings, scopeKnowledgeBase);
  const proposals = result.admittedFindings.map((entry) => ({
    signature: entry.fingerprint,
    ruleId: entry.ruleId ?? entry.fingerprint,
    category: entry.sourceCapability,
    occurrenceCount: entry.occurrenceCount,
    affectedPaths: entry.path ? [entry.path] : [],
    proposedAction: entry.summary,
  }));
  return {
    outputs: {
      "result-json": JSON.stringify({
        ...result,
        totalInputCount: inputFindings.length,
        proposals,
      }),
    },
    summaryMarkdown: renderStageStepSummary({
      stageId: "aggregate-findings",
      status: "pass",
      summary: `Aggregated ${inputFindings.length} finding(s) into ${proposals.length} proposal(s)`,
      detailsBody: `deduplicated=${result.deduplicatedCount}, deferredOutOfScope=${result.deferredOutOfScopeCount}`,
    }),
  };
}

function handleRenderFindingsProposals(
  ctx: CommandExecutionContext,
): CommandResult {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  let rawProposals = Array.isArray(payload.proposals) ? payload.proposals : [];
  if (
    rawProposals.length === 0 &&
    typeof payload.aggregateResultJson === "string" &&
    payload.aggregateResultJson.trim() !== ""
  ) {
    const parsed = JSON.parse(payload.aggregateResultJson) as {
      readonly proposals?: unknown;
    };
    if (Array.isArray(parsed?.proposals)) rawProposals = parsed.proposals;
  }
  const hasExplicitCap =
    payload.maxProposals !== undefined && payload.maxProposals !== null;
  const rawCap = hasExplicitCap ? Number(payload.maxProposals) : Number.NaN;
  const selected =
    hasExplicitCap && Number.isFinite(rawCap) && rawCap > 0
      ? rawProposals.slice(
          0,
          Math.min(DEFAULT_MAX_PROPOSALS, Math.trunc(rawCap)),
        )
      : rawProposals;

  const drafts = selected.map((proposal: Record<string, unknown>) => {
    const signature = String(proposal.signature ?? proposal.ruleId ?? "smell");
    const ruleId = sanitizeIssueText(String(proposal.ruleId ?? "smell"));
    const category = sanitizeIssueText(
      String(proposal.category ?? "sweep-buffer"),
    );
    const hash = createHash("sha256")
      .update(signature)
      .digest("hex")
      .slice(0, 16);
    const marker = `<!-- automation-findings-proposal:${hash} -->`;
    const findingIds = Array.isArray(proposal.findingIds)
      ? proposal.findingIds.map((id) => sanitizeIssueText(String(id)))
      : [];
    const affectedPaths = Array.isArray(proposal.affectedPaths)
      ? proposal.affectedPaths.map((p) => sanitizeIssueText(String(p)))
      : [];
    const proposedAction = sanitizeIssueText(
      String(
        proposal.proposedAction ??
          `Add root-cause ${category} ratchet/fix for '${ruleId}'`,
      ),
    );
    const count = Number(proposal.occurrenceCount ?? findingIds.length);
    const title = `chore(simplify): root-cause ${category} fix for ${ruleId} (${count} findings)`;
    const body = [
      marker,
      "## Context",
      "",
      `Automation findings aggregator aggregated **${count}** recurring finding(s) for \`${ruleId}\` (\`${category}\`).`,
      "",
      "## Proposed work",
      "",
      `- ${proposedAction}`,
      ...(affectedPaths.length > 0
        ? [
            `- Affected paths: ${affectedPaths.map((p) => `\`${p}\``).join(", ")}`,
          ]
        : []),
      ...(findingIds.length > 0
        ? [`- Buffered findings: ${findingIds.join(", ")}`]
        : []),
      "",
      "## Acceptance criteria",
      "",
      `- [ ] Address root cause for \`${ruleId}\` via lint, ratchet, or architectural fix so recurring point fixes stop.`,
      "",
    ].join("\n");
    return { signature, marker, title, body };
  });

  return {
    outputs: {
      "result-json": JSON.stringify({ count: drafts.length, drafts }),
      "proposals-count": String(drafts.length),
      "proposals-json": JSON.stringify(drafts),
    },
    summaryMarkdown: "",
  };
}

export const FINDINGS_COMMANDS: readonly [
  string,
  (ctx: CommandExecutionContext) => CommandResult,
][] = [
  ["evaluate-work-admission", handleEvaluateWorkAdmission],
  ["aggregate-findings", handleAggregateFindings],
  ["render-findings-proposals", handleRenderFindingsProposals],
];
