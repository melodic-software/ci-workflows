import { existsSync, readFileSync, statSync } from "node:fs";

import {
  allocateWipSlots,
  boundPrBody,
  completePrContract,
  containsNegatedClosingKeyword,
  extractClosingIssueNumbers,
  normalizePrBody,
  parsePrTemplateSections,
  renderStageStepSummary,
  resolvePrTemplateMarkdown,
  triageBotThreads,
  withoutContradictingNoIssueLine,
} from "#automation-core";

import type { CommandExecutionContext, CommandResult } from "./batch.ts";
import {
  readOptionalPayload,
  readPayload,
  readTrimmedString,
  toNonEmptyStrings,
  writeRequestedOutputFile,
} from "./payload.ts";
import { safeResolveWithin } from "./shared.ts";
import { normalizeReviewThreads } from "./unblock-validate.ts";
import {
  normalizeActiveWork,
  normalizeClaimedWorkIds,
  normalizeOpenWorkPrs,
  normalizeWipCandidates,
} from "./work-wip-normalize.ts";

const PR_TEMPLATE_CANDIDATE_PATHS = Object.freeze([
  ".github/pull_request_template.md",
  ".github/PULL_REQUEST_TEMPLATE.md",
  "docs/pull_request_template.md",
  "PULL_REQUEST_TEMPLATE.md",
]);

function handleAllocateWipSlots(ctx: CommandExecutionContext): CommandResult {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const maxOpenWorkPullRequests = Number(
    payload.maxOpenWorkPullRequests ?? payload.maxConcurrent ?? 4,
  );
  const allocation = allocateWipSlots({
    candidates: normalizeWipCandidates(payload.candidates),
    openPullRequests: normalizeOpenWorkPrs(payload.openPullRequests),
    repository: process.env.GITHUB_REPOSITORY,
    ...(Array.isArray(payload.activeWork)
      ? { activeWork: normalizeActiveWork(payload.activeWork) }
      : {}),
    ...(Array.isArray(payload.claimedIssues)
      ? { claimedWorkItemIds: normalizeClaimedWorkIds(payload.claimedIssues) }
      : {}),
    maxOpenWorkPullRequests,
    ...(Array.isArray(payload.availableSlotIds)
      ? { availableSlotIds: toNonEmptyStrings(payload.availableSlotIds) }
      : {}),
    ...(Array.isArray(payload.readyLabels)
      ? { readyLabels: toNonEmptyStrings(payload.readyLabels) }
      : {}),
    ...(Array.isArray(payload.holdLabels)
      ? { holdLabels: toNonEmptyStrings(payload.holdLabels) }
      : {}),
  });
  for (const [workItemId, reason] of Object.entries(allocation.skipped)) {
    process.stderr.write(`Skipping work item #${workItemId}: ${reason}.\n`);
  }
  const first = allocation.allocations[0];
  const occupiedCount = allocation.finalOccupiedSlotIds.size;
  const saturated = occupiedCount >= maxOpenWorkPullRequests;
  const workAdmissionState = first ? "admitted" : saturated ? "saturated" : "idle";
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
  const summary = triageBotThreads(
    normalizeReviewThreads(payload.threads),
    toNonEmptyStrings(payload.extraTrustedBots),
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

function readLocalPrTemplate(workspaceDir: string, explicitPath = ""): string | null {
  const candidates = explicitPath ? [explicitPath] : [...PR_TEMPLATE_CANDIDATE_PATHS];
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
  const explicitPath = typeof payload.templatePath === "string" ? payload.templatePath.trim() : "";
  const repoTemplate =
    typeof payload.repoTemplate === "string"
      ? payload.repoTemplate
      : readLocalPrTemplate(ctx.workspaceDir, explicitPath);
  const orgTemplate = typeof payload.orgTemplate === "string" ? payload.orgTemplate : null;
  let source = "default";
  let rawTemplate = "";
  if (repoTemplate?.trim()) {
    source = "repo";
    rawTemplate = repoTemplate;
  } else if (orgTemplate?.trim()) {
    source = "org";
    rawTemplate = orgTemplate;
  }
  const markdown = rawTemplate
    ? rawTemplate
    : resolvePrTemplateMarkdown(undefined, {
        noIssueReason: "no issue named yet.",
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

function mergeVerificationNote(raw: string, note: string): string {
  const verificationHeading = /^##\s+Verification\b[^\n]*$/im;
  if (verificationHeading.test(raw)) {
    return raw.replace(verificationHeading, (heading) => `${heading}\n\n- ${note}`);
  }
  return `${raw}\n\n## Verification\n- ${note}`;
}

const NO_ISSUE_REASON = "work run without a selected issue.";

function issueNumber(payload: Readonly<Record<string, unknown>>): string {
  return String(payload.issueNumber ?? "")
    .replace(/^#/, "")
    .trim();
}

function composePrBody(payload: Readonly<Record<string, unknown>>, summary: string): string {
  const body = resolvePrTemplateMarkdown(undefined, {
    noIssueReason: NO_ISSUE_REASON,
    closingRefs: issueNumber(payload) === "" ? [] : [`#${issueNumber(payload)}`],
    summaryLines: [summary],
    fixLines: toNonEmptyStrings(payload.fixLines),
    verificationLines: toNonEmptyStrings([payload.verificationNote]),
    maxLines: Number.POSITIVE_INFINITY,
  });
  return boundPrBody(body);
}

function completePrBody(payload: Readonly<Record<string, unknown>>, written: string): string {
  const note = readTrimmedString(payload.verificationNote);
  const isNoted = note === "" || written.includes(note);
  return normalizePrBody(isNoted ? written : mergeVerificationNote(written, note));
}

function linkIssue(
  payload: Readonly<Record<string, unknown>>,
  written: string,
  body: string,
): string {
  const issue = issueNumber(payload);
  const lacksIssue =
    issue !== "" &&
    !containsNegatedClosingKeyword(written) &&
    [written || body, body].some((text) => extractClosingIssueNumbers(text).length === 0);
  return withoutContradictingNoIssueLine(
    lacksIssue ? boundPrBody(`Closes #${issue}\n\n${body}`.trim()) : body,
  );
}

function handleNormalizePrBody(ctx: CommandExecutionContext): CommandResult {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const written = String(payload.body ?? "").trim();
  const summary = readTrimmedString(payload.summary);
  // Invariant: a composed body is not sanitized again, which would let its summary close an issue.
  const text =
    written === "" && summary !== ""
      ? composePrBody(payload, summary)
      : completePrBody(payload, written);
  const issue = issueNumber(payload);
  const body = completePrContract(linkIssue(payload, written, text), {
    linkageLine: issue === "" ? `No related issue: ${NO_ISSUE_REASON}` : `Refs: #${issue}`,
    lines: {
      Summary: [summary],
      Fix: toNonEmptyStrings(payload.fixLines),
      Verification: toNonEmptyStrings([payload.verificationNote]),
    },
  });
  writeRequestedOutputFile(payload, body);
  return {
    outputs: { "result-json": JSON.stringify({ body }), "pr-body": body },
    summaryMarkdown: "",
  };
}

export const WORK_SIMPLIFY_COMMANDS: readonly [
  string,
  (ctx: CommandExecutionContext) => CommandResult,
][] = [
  ["allocate-wip-slots", handleAllocateWipSlots],
  ["triage-bot-threads", handleTriageBotThreads],
  ["resolve-pr-template", handleResolvePrTemplate],
  ["normalize-pr-body", handleNormalizePrBody],
];
