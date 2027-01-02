import type { JudgeProvenance, PrSnapshotIR } from "#shared/kernel/index.ts";
import {
  listStickyMarkers,
  renderStickyCard,
  renderUnblockStickyComment,
  type StickyCardLink,
  type StickyMarkerMatch,
  sanitizeInlineText,
  sanitizeMultilineText,
} from "#shared/presentation/index.ts";
import { truncateUtf8ToBytes, utf8ByteLength } from "#shared/runtime/index.ts";

import type { NormalizedFailingCheck } from "./check-normalizer.ts";
import type { MaintainerOrder } from "./maintainer-order.ts";
import { describeSubmittedReview } from "./submitted-review.ts";
import type { UnblockTargetMode } from "./unblock-eligibility.ts";

const DEFAULT_PROMPT_MAX_BYTES = 24_576;
const PROMPT_CUT_NOTE = "\n\n(cut: context.json has the full context)";

export interface UnblockPromptInput {
  readonly snapshot: PrSnapshotIR;
  readonly targetMode: UnblockTargetMode;
  readonly failingChecks: readonly NormalizedFailingCheck[];
  readonly unresolvedThreadNotes?: readonly string[];
  readonly extraContext?: string;
  readonly order?: MaintainerOrder;
  readonly maxBytes?: number;
}

export interface UnblockPromptArtifact {
  readonly promptText: string;
  readonly bytes: number;
  readonly truncated: boolean;
  readonly includedCheckNames: readonly string[];
}

export interface UnblockMarkerLookup {
  readonly found: boolean;
  readonly source: StickyMarkerMatch["source"];
  readonly attempt?: number;
  readonly sha?: string;
  readonly attemptedKeys?: readonly string[];
}

function collectMarkerKeys(match: StickyMarkerMatch, sha: string, seenKeys: Set<string>): void {
  seenKeys.add(sha.toLowerCase());
  for (const key of (match.meta.keys ?? "").split(",")) {
    const normalized = key.trim().toLowerCase();
    if (normalized !== "") {
      seenKeys.add(normalized);
    }
  }
}

export function parseLatestUnblockMarker(commentBodies: readonly string[]): UnblockMarkerLookup {
  let latest: { source: StickyMarkerMatch["source"]; attempt: number; sha: string } | undefined;
  const seenKeys = new Set<string>();
  const markers = commentBodies
    .slice()
    .reverse()
    .flatMap((body) => listStickyMarkers(body, "unblock-pull-request"));
  for (const match of markers) {
    const attempt = Number(match.meta.attempt ?? "");
    const sha = match.meta.sha;
    if (!sha || !Number.isInteger(attempt) || attempt <= 0) continue;
    latest ??= { source: match.source, attempt, sha };
    collectMarkerKeys(match, sha, seenKeys);
  }
  return latest === undefined
    ? { found: false, source: "none" }
    : { found: true, ...latest, attemptedKeys: [...seenKeys] };
}

function describeOrder(order: MaintainerOrder): string {
  return order.mode === "resolve-rejection"
    ? `## Decision of a maintainer\nA maintainer rejected the merge with the comment below. It is the finding to solve; the other findings and threads of the review are advisory.\n\n${order.comment}`
    : `## Review of a maintainer\nA maintainer submitted the review below. Its comments are the findings to solve; the other findings and threads are advisory.\n\n${describeSubmittedReview(order.review)}`;
}

export function buildUnblockPrompt(input: UnblockPromptInput): UnblockPromptArtifact {
  const maxBytes = Math.max(512, Math.trunc(input.maxBytes ?? DEFAULT_PROMPT_MAX_BYTES));
  const includedCheckNames: string[] = [];
  const sections: string[] = [
    `Unblock pull request #${input.snapshot.number} at HEAD ${sanitizeInlineText(input.snapshot.headSha)} (base: ${sanitizeInlineText(input.snapshot.baseRef)}, mode: ${input.targetMode}).`,
  ];

  if (input.order !== undefined) {
    sections.push(describeOrder(input.order));
  }

  if (input.extraContext !== undefined && input.extraContext.trim().length > 0) {
    sections.push(`## Notes\n${sanitizeMultilineText(input.extraContext)}`);
  }

  if (input.unresolvedThreadNotes !== undefined && input.unresolvedThreadNotes.length > 0) {
    const items = input.unresolvedThreadNotes.map((note) => `- ${sanitizeInlineText(note)}`);
    sections.push(`## Unresolved review threads\n${items.join("\n")}`);
  }

  for (const check of input.failingChecks) {
    includedCheckNames.push(check.name);
    const logBlock =
      check.elidedLog.trim().length > 0
        ? sanitizeMultilineText(check.elidedLog)
        : "(no failure log output provided)";
    const sourceSuffix = check.source === "merge_group" ? " (source: merge_group)" : "";
    sections.push(
      `## Failing check: ${sanitizeInlineText(check.name)}${sourceSuffix}\n\`\`\`\n${logBlock}\n\`\`\``,
    );
  }

  const rawPrompt = sections.join("\n\n");
  const rawBytes = utf8ByteLength(rawPrompt);
  const truncated = rawBytes > maxBytes;
  const promptText = truncated
    ? `${truncateUtf8ToBytes(rawPrompt, maxBytes - utf8ByteLength(PROMPT_CUT_NOTE))}${PROMPT_CUT_NOTE}`
    : rawPrompt;

  return { promptText, bytes: utf8ByteLength(promptText), truncated, includedCheckNames };
}

export function renderUnblockStatusComment(input: {
  readonly prNumber: number;
  readonly sha: string;
  readonly outcome: "resolved" | "blocked" | "failed";
  readonly attempt: number;
  readonly summary: string;
  readonly details?: readonly string[];
  readonly judgeProvenance?: JudgeProvenance;
  readonly links?: readonly StickyCardLink[];
}): string {
  const stickyOutcome = input.outcome === "resolved" ? "pass" : input.outcome;
  const render = input.outcome === "resolved" ? renderUnblockStickyComment : renderStickyCard;
  return render({
    capability: "unblock-pull-request",
    heading: `Unblock Pull Request - ${input.outcome}`,
    outcome: stickyOutcome,
    sha: input.sha,
    meta: { pr: input.prNumber, sha: input.sha, outcome: input.outcome, attempt: input.attempt },
    summary: input.summary,
    ...(input.judgeProvenance === undefined ? {} : { judgeProvenance: input.judgeProvenance }),
    ...(input.links === undefined ? {} : { links: input.links }),
    detailsSummary: "Unblock attempt details",
    ...(input.details === undefined ? {} : { bulletItems: input.details }),
  });
}
