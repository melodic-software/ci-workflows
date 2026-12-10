/**
 * Work allocation, bot-thread triage, and simplify-sweep subcommands for `run-factory-core`.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import {
  allocateWipSlots,
  evaluateSimplifyCadence,
  normalizePrBody,
  PR_TEMPLATE_CANDIDATE_PATHS,
  renderStageStepSummary,
  resolvePrTemplateMarkdown,
  triageBotThreads,
} from "#factory-core";
import {
  loadWorkspaceConfig,
  readOptionalPayload,
  readPayload,
  safeResolveWithin,
} from "./shared.mjs";

/** @param {Record<string, any>} ctx */
function handleAllocateWipSlots(ctx) {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const allocation = allocateWipSlots(/** @type {any} */ (payload));
  const first = allocation.assignments[0];
  return {
    outputs: {
      "result-json": JSON.stringify(allocation),
      "selected-issue": first ? String(first.issueNumber) : "",
      "slot-id": first ? first.slotId : "",
      "conwip-state": allocation.conwipState,
    },
    summaryMarkdown: renderStageStepSummary({
      stageId: "wip-slot-allocation",
      status: allocation.saturated ? "skip" : "pass",
      summary: first
        ? `Allocated ${first.slotId} to issue #${first.issueNumber}`
        : "No eligible issue allocated",
      metrics: {
        activeCount: allocation.activeCount,
        maxConcurrent: allocation.maxConcurrent,
        availableSlots: allocation.availableSlots,
        conwipState: allocation.conwipState,
      },
    }),
  };
}

/** @param {Record<string, any>} ctx */
function handleTriageBotThreads(ctx) {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const summary = triageBotThreads(/** @type {any} */ (payload.threads ?? []));
  return {
    outputs: {
      "result-json": JSON.stringify(summary),
      "auto-resolve-ids": JSON.stringify(summary.autoResolveIds),
      "fix-required-ids": JSON.stringify(summary.fixRequiredIds),
      "escalate-human-ids": JSON.stringify(summary.escalateHumanIds),
      "invariant-protected-count": String(summary.invariantProtectedCount),
    },
    summaryMarkdown: renderStageStepSummary({
      stageId: "bugbot-triage",
      status: "pass",
      summary: `Triaged ${summary.decisions.length} unresolved thread(s)`,
      metrics: {
        autoResolve: summary.autoResolveIds.length,
        fixRequired: summary.fixRequiredIds.length,
        escalateHuman: summary.escalateHumanIds.length,
        invariantProtected: summary.invariantProtectedCount,
      },
    }),
  };
}

/** @param {Record<string, any>} ctx */
function handleEvaluateSimplifyCadence(ctx) {
  const { workspaceDir, configPath, payloadFile, payload: inlinePayload } = ctx;
  const payload = readOptionalPayload(payloadFile, inlinePayload);
  const { config } = loadWorkspaceConfig(workspaceDir, configPath, {
    promoteStaleVerifiers: Boolean(
      ctx.promoteStaleVerifiers || payload.promoteStaleVerifiers,
    ),
  });
  const trigger =
    payload.trigger === "pre-review" ||
    payload.trigger === "post-merge-count" ||
    payload.trigger === "post-merge-interval"
      ? payload.trigger
      : config.conveyor.simplify.trigger;
  const everyMerges =
    typeof payload.everyMerges === "number"
      ? payload.everyMerges
      : config.conveyor.simplify.everyMerges;
  const intervalHours =
    typeof payload.intervalHours === "number"
      ? payload.intervalHours
      : config.conveyor.simplify.intervalHours;
  const decision = evaluateSimplifyCadence({
    trigger,
    everyMerges,
    intervalHours,
    mergesSinceSweep: Number(payload.mergesSinceSweep ?? 0),
    ...(typeof payload.lastSweepTimestampIso === "string"
      ? { lastSweepTimestampIso: payload.lastSweepTimestampIso }
      : {}),
    ...(typeof payload.nowIso === "string" ? { nowIso: payload.nowIso } : {}),
    hasOpenSweepPr: Boolean(payload.hasOpenSweepPr),
    ...(typeof payload.headSha === "string"
      ? { headSha: payload.headSha }
      : {}),
    ...(payload.lastCheckpoint && typeof payload.lastCheckpoint === "object"
      ? { lastCheckpoint: payload.lastCheckpoint }
      : {}),
  });
  return {
    outputs: {
      "result-json": JSON.stringify(decision),
      "simplify-should-run": String(decision.shouldRunPostMerge),
      "simplify-pre-review": String(decision.preReviewEnabled),
      "simplify-trigger": decision.trigger,
      "simplify-reason": decision.reason,
    },
    summaryMarkdown: "",
  };
}

/**
 * Read the first readable PR template inside `workspaceDir` (or an explicit relative path).
 * @param {string} workspaceDir
 * @param {string} [explicitPath]
 * @returns {string | null}
 */
function readLocalPrTemplate(workspaceDir, explicitPath = "") {
  const candidates = explicitPath
    ? [explicitPath]
    : [...PR_TEMPLATE_CANDIDATE_PATHS];
  for (const rel of candidates) {
    const fullPath = safeResolveWithin(workspaceDir, rel);
    if (!existsSync(fullPath)) continue;
    if (!statSync(fullPath).isFile()) continue;
    return readFileSync(fullPath, "utf8");
  }
  return null;
}

/** @param {Record<string, any>} ctx */
function handleResolvePrTemplate(ctx) {
  const payload = readOptionalPayload(ctx.payloadFile, ctx.payload);
  const explicitPath =
    typeof payload.templatePath === "string" ? payload.templatePath.trim() : "";
  const repoTemplate =
    typeof payload.repoTemplate === "string"
      ? payload.repoTemplate
      : readLocalPrTemplate(ctx.workspaceDir, explicitPath);
  const orgTemplate =
    typeof payload.orgTemplate === "string" ? payload.orgTemplate : null;
  const resolved = resolvePrTemplateMarkdown({ repoTemplate, orgTemplate });
  return {
    outputs: {
      "result-json": JSON.stringify(resolved),
      "pr-template-source": resolved.source,
      "pr-template-markdown": resolved.markdown,
      "required-sections": JSON.stringify(resolved.requiredSections),
    },
    summaryMarkdown: "",
  };
}

/** @param {Record<string, any>} ctx */
function handleNormalizePrBody(ctx) {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const body = normalizePrBody({
    body: String(payload.body ?? ""),
    ...(Array.isArray(payload.requiredSections)
      ? {
          requiredSections: payload.requiredSections.map((s) => String(s)),
        }
      : {}),
    ...(typeof payload.summary === "string"
      ? { summary: payload.summary }
      : {}),
    ...(payload.issueNumber !== undefined && payload.issueNumber !== null
      ? { issueNumber: String(payload.issueNumber) }
      : {}),
    ...(typeof payload.verificationNote === "string"
      ? { verificationNote: payload.verificationNote }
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
      "result-json": JSON.stringify({ body }),
      "pr-body": body,
    },
    summaryMarkdown: "",
  };
}

export const WORK_AND_SWEEP_COMMANDS = [
  ["allocate-wip-slots", handleAllocateWipSlots],
  ["triage-bot-threads", handleTriageBotThreads],
  ["evaluate-simplify-cadence", handleEvaluateSimplifyCadence],
  ["resolve-pr-template", handleResolvePrTemplate],
  ["normalize-pr-body", handleNormalizePrBody],
];
