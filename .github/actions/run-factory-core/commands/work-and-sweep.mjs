/**
 * Work allocation, bot-thread triage, and simplify-sweep subcommands for `run-factory-core`.
 */

import {
  allocateWipSlots,
  evaluateSimplifyCadence,
  renderStageStepSummary,
  triageBotThreads,
} from "../../../../packages/factory-core/src/index.mjs";
import {
  loadWorkspaceConfig,
  readOptionalPayload,
  readPayload,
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
  const { config } = loadWorkspaceConfig(workspaceDir, configPath);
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

export const WORK_AND_SWEEP_COMMANDS = [
  ["allocate-wip-slots", handleAllocateWipSlots],
  ["triage-bot-threads", handleTriageBotThreads],
  ["evaluate-simplify-cadence", handleEvaluateSimplifyCadence],
];
