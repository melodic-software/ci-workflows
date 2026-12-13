/**
 * Work slot allocation, bot-thread triage, PR templates, and simplify cadence subcommands.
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
  asWorkItemId,
  type BotReviewThread,
  containsNegatedClosingKeyword,
  evaluateSimplifyCadence,
  extractClosingIssueNumbers,
  normalizePrBody,
  type OpenWorkPullRequestInfo,
  parsePrTemplateSections,
  renderStageStepSummary,
  resolvePrTemplateMarkdown,
  type SimplifyTrigger,
  triageBotThreads,
  type WipCandidateWorkItem,
} from "#automation-core";
import type { CommandExecutionContext, CommandResult } from "./batch.ts";
import {
  loadWorkspaceConfig,
  readOptionalPayload,
  readPayload,
  safeResolveWithin,
} from "./shared.ts";

const PR_TEMPLATE_CANDIDATE_PATHS = Object.freeze([
  ".github/pull_request_template.md",
  ".github/PULL_REQUEST_TEMPLATE.md",
  "docs/pull_request_template.md",
  "PULL_REQUEST_TEMPLATE.md",
]);

function toStringArray(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((v): v is string => typeof v === "string" && v !== "");
}

function normalizeWipCandidates(raw: unknown): readonly WipCandidateWorkItem[] {
  if (!Array.isArray(raw)) return [];
  const list: WipCandidateWorkItem[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const rawId = rec.workItemId ?? rec.number ?? rec.id;
    if (rawId === undefined || rawId === null || String(rawId).trim() === "") {
      continue;
    }
    list.push({
      workItemId: asWorkItemId(String(rawId)),
      state:
        String(rec.state ?? "open").toLowerCase() === "closed"
          ? "closed"
          : "open",
      labels: toStringArray(rec.labels),
      alreadyClaimed: Boolean(rec.alreadyClaimed),
      activePullRequestExists: Boolean(rec.activePullRequestExists),
    });
  }
  return list;
}

function normalizeOpenWorkPrs(
  raw: unknown,
): readonly OpenWorkPullRequestInfo[] {
  if (!Array.isArray(raw)) return [];
  const list: OpenWorkPullRequestInfo[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const rawWorkId = rec.workItemId ?? rec.issueNumber;
    list.push({
      number: Number(rec.number ?? 0),
      headRefName: String(rec.headRefName ?? rec.headRef ?? ""),
      ...(typeof rec.slotId === "string" && rec.slotId
        ? { slotId: rec.slotId }
        : {}),
      ...(rawWorkId !== undefined &&
      rawWorkId !== null &&
      String(rawWorkId).trim() !== ""
        ? { workItemId: asWorkItemId(String(rawWorkId)) }
        : {}),
      isDraft: Boolean(rec.isDraft),
    });
  }
  return list;
}

function handleAllocateWipSlots(ctx: CommandExecutionContext): CommandResult {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const maxOpenWorkPullRequests = Number(
    payload.maxOpenWorkPullRequests ?? payload.maxConcurrent ?? 4,
  );
  const allocation = allocateWipSlots({
    candidates: normalizeWipCandidates(payload.candidates),
    openPullRequests: normalizeOpenWorkPrs(payload.openPullRequests),
    maxOpenWorkPullRequests,
    ...(Array.isArray(payload.availableSlotIds)
      ? { availableSlotIds: toStringArray(payload.availableSlotIds) }
      : {}),
    ...(Array.isArray(payload.readyLabels)
      ? { readyLabels: toStringArray(payload.readyLabels) }
      : {}),
    ...(Array.isArray(payload.holdLabels)
      ? { holdLabels: toStringArray(payload.holdLabels) }
      : {}),
  });
  const first = allocation.allocations[0];
  const occupiedCount = allocation.finalOccupiedSlotIds.size;
  const saturated = occupiedCount >= maxOpenWorkPullRequests;
  const workAdmissionState = first
    ? "admitted"
    : saturated
      ? "saturated"
      : "idle";
  return {
    outputs: {
      "result-json": JSON.stringify({
        ...allocation,
        finalOccupiedSlotIds: [...allocation.finalOccupiedSlotIds],
      }),
      "selected-issue": first ? String(first.workItemId) : "",
      "slot-id": first ? first.slotId : "",
      "work-admission-state": workAdmissionState,
    },
    summaryMarkdown: renderStageStepSummary({
      stageId: "wip-slot-allocation",
      status: saturated && !first ? "skip" : "pass",
      summary: first
        ? `Allocated ${first.slotId} to work item #${first.workItemId}`
        : "No eligible work item allocated",
      detailsBody: `occupied=${occupiedCount}/${maxOpenWorkPullRequests}, state=${workAdmissionState}`,
    }),
  };
}

function handleTriageBotThreads(ctx: CommandExecutionContext): CommandResult {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const rawThreads = Array.isArray(payload.threads) ? payload.threads : [];
  const threads: BotReviewThread[] = [];
  for (const item of rawThreads) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    threads.push({
      id: String(rec.id ?? ""),
      resolved: Boolean(rec.resolved ?? rec.isResolved),
      outdated: Boolean(rec.outdated ?? rec.isOutdated),
      ...(typeof rec.path === "string" ? { path: rec.path } : {}),
      ...(typeof rec.authorLogin === "string"
        ? { authorLogin: rec.authorLogin }
        : {}),
    });
  }
  const summary = triageBotThreads(
    threads,
    toStringArray(payload.extraTrustedBots),
  );
  const totalTriaged =
    summary.autoResolvableBotThreadIds.length +
    summary.activeBotThreadIds.length +
    summary.humanOpenThreadIds.length;
  return {
    outputs: {
      "result-json": JSON.stringify(summary),
      "auto-resolve-ids": JSON.stringify(summary.autoResolvableBotThreadIds),
      "fix-required-ids": JSON.stringify(summary.activeBotThreadIds),
      "escalate-human-ids": JSON.stringify(summary.humanOpenThreadIds),
      "invariant-protected-count": String(summary.humanOpenThreadIds.length),
    },
    summaryMarkdown: renderStageStepSummary({
      stageId: "bot-thread-triage",
      status: "pass",
      summary: `Triaged ${totalTriaged} unresolved thread(s)`,
      detailsBody: `autoResolve=${summary.autoResolvableBotThreadIds.length}, fixRequired=${summary.activeBotThreadIds.length}, escalateHuman=${summary.humanOpenThreadIds.length}`,
    }),
  };
}

function handleEvaluateSimplifyCadence(
  ctx: CommandExecutionContext,
): CommandResult {
  const { workspaceDir, configPath, payloadFile, payload: inlinePayload } = ctx;
  const payload = readOptionalPayload(payloadFile, inlinePayload);
  const { config } = loadWorkspaceConfig(workspaceDir, configPath, {
    promoteStaleVerifiers: Boolean(
      ctx.promoteStaleVerifiers || payload.promoteStaleVerifiers,
    ),
  });
  const trigger: SimplifyTrigger =
    payload.trigger === "pre-review" ||
    payload.trigger === "post-merge-count" ||
    payload.trigger === "post-merge-interval"
      ? payload.trigger
      : config.simplification.trigger;
  const everyMerges =
    typeof payload.everyMerges === "number"
      ? payload.everyMerges
      : config.simplification.everyMerges;
  const intervalHours =
    typeof payload.intervalHours === "number"
      ? payload.intervalHours
      : config.simplification.intervalHours;
  const kind =
    trigger === "post-merge-interval" ? "interval-hours" : "merge-count";
  const threshold =
    trigger === "post-merge-interval" ? intervalHours : everyMerges;
  const decision = evaluateSimplifyCadence({
    policy: {
      cadence: { kind, threshold },
      trigger,
      everyMerges,
      intervalHours,
    },
    mergesSinceLastRun: Number(
      payload.mergesSinceLastRun ?? payload.mergesSinceSweep ?? 0,
    ),
    commitsSinceLastRun: Number(payload.commitsSinceLastRun ?? 0),
    hoursSinceLastRun: Number(payload.hoursSinceLastRun ?? 0),
    preReviewRequested: Boolean(
      payload.preReviewRequested ?? trigger === "pre-review",
    ),
  });
  return {
    outputs: {
      "result-json": JSON.stringify(decision),
      "simplify-should-run": String(decision.due),
      "simplify-pre-review": String(decision.triggerMatched === "pre-review"),
      "simplify-trigger": decision.triggerMatched,
      "simplify-reason": decision.reason,
    },
    summaryMarkdown: "",
  };
}

function readLocalPrTemplate(
  workspaceDir: string,
  explicitPath = "",
): string | null {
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

function handleResolvePrTemplate(ctx: CommandExecutionContext): CommandResult {
  const payload = readOptionalPayload(ctx.payloadFile, ctx.payload);
  const explicitPath =
    typeof payload.templatePath === "string" ? payload.templatePath.trim() : "";
  const repoTemplate =
    typeof payload.repoTemplate === "string"
      ? payload.repoTemplate
      : readLocalPrTemplate(ctx.workspaceDir, explicitPath);
  const orgTemplate =
    typeof payload.orgTemplate === "string" ? payload.orgTemplate : null;
  const source =
    typeof repoTemplate === "string" && repoTemplate.trim() !== ""
      ? "repo"
      : typeof orgTemplate === "string" && orgTemplate.trim() !== ""
        ? "org"
        : "default";
  const rawTemplate =
    source === "repo"
      ? String(repoTemplate ?? "")
      : source === "org"
        ? String(orgTemplate ?? "")
        : "";
  const markdown = rawTemplate
    ? rawTemplate
    : resolvePrTemplateMarkdown(undefined, {
        summaryLines: [String(payload.summary ?? "Summary pending")],
        fixLines: ["Change details pending"],
        verificationLines: ["Checks pending"],
      });
  const requiredSections = rawTemplate
    ? [...parsePrTemplateSections(rawTemplate).keys()]
    : ["Summary", "Changes", "Verification"];
  return {
    outputs: {
      "result-json": JSON.stringify({ source, markdown, requiredSections }),
      "pr-template-source": source,
      "pr-template-markdown": markdown,
      "required-sections": JSON.stringify(requiredSections),
    },
    summaryMarkdown: "",
  };
}

function handleNormalizePrBody(ctx: CommandExecutionContext): CommandResult {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  let raw = String(payload.body ?? "").trim();
  if (!raw && typeof payload.summary === "string" && payload.summary.trim()) {
    raw = resolvePrTemplateMarkdown(undefined, {
      summaryLines: [payload.summary.trim()],
      fixLines: toStringArray(payload.fixLines),
      verificationLines: [
        String(payload.verificationNote ?? "Verified in CI prior to merge"),
      ],
      ...(payload.issueNumber !== undefined && payload.issueNumber !== null
        ? { closingRefs: [`#${String(payload.issueNumber).replace(/^#/, "")}`] }
        : {}),
    });
  } else {
    const issueStr =
      payload.issueNumber !== undefined && payload.issueNumber !== null
        ? String(payload.issueNumber).replace(/^#/, "").trim()
        : "";
    if (
      issueStr &&
      !containsNegatedClosingKeyword(raw) &&
      extractClosingIssueNumbers(raw).length === 0
    ) {
      raw = `${raw}\n\nCloses #${issueStr}`;
    }
    if (
      typeof payload.verificationNote === "string" &&
      payload.verificationNote.trim() !== "" &&
      !raw.includes(payload.verificationNote.trim())
    ) {
      raw = `${raw}\n\n## Verification\n- ${payload.verificationNote.trim()}`;
    }
  }
  const body = normalizePrBody(raw);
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

export const WORK_SIMPLIFY_COMMANDS: readonly [
  string,
  (ctx: CommandExecutionContext) => CommandResult,
][] = [
  ["allocate-wip-slots", handleAllocateWipSlots],
  ["triage-bot-threads", handleTriageBotThreads],
  ["evaluate-simplify-cadence", handleEvaluateSimplifyCadence],
  ["resolve-pr-template", handleResolvePrTemplate],
  ["normalize-pr-body", handleNormalizePrBody],
];
