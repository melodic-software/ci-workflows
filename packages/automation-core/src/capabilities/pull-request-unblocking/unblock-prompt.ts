import type { JudgeProvenance, PrSnapshotIR } from "#shared/kernel/index.ts";
import {
  dualReadStickyMarker,
  renderStickyCard,
  renderUnblockStickyComment,
  type StickyCardLink,
  type StickyMarkerMatch,
  sanitizeInlineText,
  sanitizeMultilineText,
} from "#shared/presentation/index.ts";
import { truncateUtf8ToBytes, utf8ByteLength } from "#shared/runtime/index.ts";
import type { NormalizedFailingCheck } from "./check-normalizer.ts";
import type { UnblockTargetMode } from "./unblock-eligibility.ts";

const DEFAULT_PROMPT_MAX_BYTES = 24_576;
const PROMPT_CUT_NOTE = "\n\n(cut: context.json has the full context)";

export interface UnblockPromptInput {
  readonly snapshot: PrSnapshotIR;
  readonly targetMode: UnblockTargetMode;
  readonly failingChecks: readonly NormalizedFailingCheck[];
  readonly unresolvedThreadNotes?: readonly string[];
  readonly extraContext?: string;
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
}

/**
 * Locate the newest unblock status sticky comment, dual-reading canonical
 * `<!-- automation-unblock-pull-request -->` and legacy `<!-- factory-unblock-status -->`.
 */
export function parseLatestUnblockMarker(
  commentBodies: readonly string[],
): UnblockMarkerLookup {
  for (let index = commentBodies.length - 1; index >= 0; index -= 1) {
    const body = commentBodies[index] ?? "";
    const match = dualReadStickyMarker(body, "unblock-pull-request");
    if (match.found) {
      const attemptRaw = Number(match.meta.attempt ?? "");
      return {
        found: true,
        source: match.source,
        ...(Number.isFinite(attemptRaw) && attemptRaw > 0
          ? { attempt: Math.trunc(attemptRaw) }
          : {}),
        ...(match.meta.sha === undefined ? {} : { sha: match.meta.sha }),
      };
    }
  }
  return { found: false, source: "none" };
}

/**
 * Pure 0-I/O unblock prompt builder (CQS-clean: constructs prompt text with D4
 * elided logs and zero disk mutation). Callers persist prompt artifacts separately.
 */
export function buildUnblockPrompt(
  input: UnblockPromptInput,
): UnblockPromptArtifact {
  const maxBytes = Math.max(
    512,
    Math.trunc(input.maxBytes ?? DEFAULT_PROMPT_MAX_BYTES),
  );
  const includedCheckNames: string[] = [];
  const sections: string[] = [
    `Unblock pull request #${input.snapshot.number} at HEAD ${sanitizeInlineText(input.snapshot.headSha)} (base: ${sanitizeInlineText(input.snapshot.baseRef)}, mode: ${input.targetMode}).`,
  ];

  if (
    input.unresolvedThreadNotes !== undefined &&
    input.unresolvedThreadNotes.length > 0
  ) {
    const items = input.unresolvedThreadNotes.map(
      (note) => `- ${sanitizeInlineText(note)}`,
    );
    sections.push(`## Unresolved review threads\n${items.join("\n")}`);
  }

  for (const check of input.failingChecks) {
    includedCheckNames.push(check.name);
    const logBlock =
      check.elidedLog.trim().length > 0
        ? sanitizeMultilineText(check.elidedLog)
        : "(no failure log output provided)";
    sections.push(
      `## Failing check: ${sanitizeInlineText(check.name)}\n\`\`\`\n${logBlock}\n\`\`\``,
    );
  }

  if (
    input.extraContext !== undefined &&
    input.extraContext.trim().length > 0
  ) {
    sections.push(`## Notes\n${sanitizeMultilineText(input.extraContext)}`);
  }

  const rawPrompt = sections.join("\n\n");
  const rawBytes = utf8ByteLength(rawPrompt);
  const truncated = rawBytes > maxBytes;
  const promptText = truncated
    ? `${truncateUtf8ToBytes(rawPrompt, maxBytes - utf8ByteLength(PROMPT_CUT_NOTE))}${PROMPT_CUT_NOTE}`
    : rawPrompt;

  return {
    promptText,
    bytes: utf8ByteLength(promptText),
    truncated,
    includedCheckNames,
  };
}

/** Render a canonical `<!-- automation-unblock-pull-request -->` sticky status card. */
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
  const render =
    input.outcome === "resolved"
      ? renderUnblockStickyComment
      : renderStickyCard;
  return render({
    capability: "unblock-pull-request",
    heading: `Unblock Pull Request - ${input.outcome}`,
    outcome: stickyOutcome,
    sha: input.sha,
    meta: {
      pr: input.prNumber,
      sha: input.sha,
      outcome: input.outcome,
      attempt: input.attempt,
    },
    summary: input.summary,
    ...(input.judgeProvenance === undefined
      ? {}
      : { judgeProvenance: input.judgeProvenance }),
    ...(input.links === undefined ? {} : { links: input.links }),
    detailsSummary: "Unblock attempt details",
    ...(input.details === undefined ? {} : { bulletItems: input.details }),
  });
}
