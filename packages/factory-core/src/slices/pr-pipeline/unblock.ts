/**
 * Pure Policy & Prompt Slice: evaluates bounded event-driven PR unblock eligibility
 * (`stages.unblock`) and renders strictly <3 KB targeted fix prompts.
 * Zero Node builtins, zero I/O.
 */

import type {
  UnblockEligibilityResult,
  UnblockStatus,
} from "../../shared/policy-types.ts";
import { MERGE_HOLD_LABELS } from "./auto-merge.ts";
import { SHA_PATTERN } from "./auto-merge-graphql.ts";
import { truncateUtf8ToBytes, utf8ByteLength } from "./diff-parser.ts";
import {
  formatUnblockRoundMarker,
  parseUnblockRoundMarkers,
  type UnblockComment,
} from "./unblock-markers.ts";

export { formatUnblockRoundMarker, parseUnblockRoundMarkers };

export const DEFAULT_UNBLOCK_MAX_ROUNDS = 3;
export const UNBLOCK_PROMPT_MAX_BYTES = 2800;

const HOLD_LABEL_SET = new Set(
  MERGE_HOLD_LABELS.map((label) => label.toLowerCase()),
);

function extractLabels(labels: readonly unknown[] | undefined): string[] {
  if (!Array.isArray(labels)) return [];
  const out: string[] = [];
  for (const item of labels) {
    const name =
      typeof item === "string"
        ? item
        : item && typeof item === "object" && "name" in item
          ? String((item as { name?: unknown }).name ?? "")
          : "";
    if (name.trim() !== "") out.push(name.trim());
  }
  return out;
}

export interface EvaluateUnblockInput {
  readonly unblockEnabled: boolean;
  readonly maxRounds?: number;
  readonly headSha: string;
  readonly prState?: string;
  readonly isDraft?: boolean;
  readonly isFork?: boolean;
  readonly isCrossRepository?: boolean;
  readonly headRepoFullName?: string;
  readonly baseRepoFullName?: string;
  readonly labels?: readonly (string | { readonly name?: string })[];
  readonly labelsTruncated?: boolean;
  readonly ciStatusFailed?: boolean;
  readonly pipelineOutcome?: string;
  readonly unresolvedThreadCount?: number;
  readonly priorUnblockRounds?: number;
  readonly attemptedHeadShas?: readonly string[];
  readonly comments?: readonly (string | UnblockComment)[];
}

/**
 * Evaluate whether an open PR is eligible for an autonomous bounded unblock round.
 */
export function evaluateUnblockEligibility(
  input: EvaluateUnblockInput,
): UnblockEligibilityResult {
  const maxRounds =
    typeof input.maxRounds === "number" &&
    Number.isInteger(input.maxRounds) &&
    input.maxRounds >= 1 &&
    input.maxRounds <= 10
      ? input.maxRounds
      : DEFAULT_UNBLOCK_MAX_ROUNDS;

  const headSha = String(input.headSha ?? "")
    .trim()
    .toLowerCase();
  const parsedMarkers = parseUnblockRoundMarkers(input.comments);
  const explicitPrior =
    typeof input.priorUnblockRounds === "number" &&
    Number.isInteger(input.priorUnblockRounds) &&
    input.priorUnblockRounds >= 0
      ? input.priorUnblockRounds
      : 0;
  const priorRounds = Math.max(
    explicitPrior,
    parsedMarkers.totalRounds,
    parsedMarkers.highestRound,
  );
  const attemptedHeads = new Set(parsedMarkers.attemptedHeads);
  if (Array.isArray(input.attemptedHeadShas)) {
    for (const sha of input.attemptedHeadShas) {
      const normalized = String(sha ?? "")
        .trim()
        .toLowerCase();
      if (SHA_PATTERN.test(normalized)) attemptedHeads.add(normalized);
    }
  }

  const labelNames = extractLabels(input.labels);
  const matchedHoldLabels = labelNames.filter((name) =>
    HOLD_LABEL_SET.has(name.toLowerCase()),
  );

  const buildDecision = (
    status: UnblockStatus,
    reason: string,
    shouldEscalate = false,
  ): UnblockEligibilityResult =>
    Object.freeze({
      status,
      eligible: status === "eligible",
      shouldEscalate,
      reason,
      nextRound: status === "eligible" ? priorRounds + 1 : priorRounds,
      priorRounds,
      maxRounds,
      matchedHoldLabels: Object.freeze(matchedHoldLabels),
      marker:
        status === "eligible" && SHA_PATTERN.test(headSha)
          ? formatUnblockRoundMarker({ round: priorRounds + 1, headSha })
          : "",
    });

  if (input.unblockEnabled !== true) {
    return buildDecision("skipped", "stages.unblock.enabled is false");
  }
  if (!SHA_PATTERN.test(headSha)) {
    return buildDecision(
      "skipped",
      "head-sha is missing or not a 40-hex commit SHA",
    );
  }
  if (String(input.prState ?? "") !== "OPEN") {
    return buildDecision(
      "skipped",
      `pull request state is '${String(input.prState ?? "")}' (expected OPEN)`,
    );
  }
  if (input.isDraft === true) {
    return buildDecision("skipped", "pull request is a draft");
  }

  const headRepo = String(input.headRepoFullName ?? "").trim();
  const baseRepo = String(input.baseRepoFullName ?? "").trim();
  const isFork =
    input.isFork === true ||
    input.isCrossRepository === true ||
    (baseRepo !== "" &&
      (headRepo === "" || headRepo.toLowerCase() !== baseRepo.toLowerCase()));
  if (isFork) {
    return buildDecision("skipped", "pull request is from a fork");
  }
  if (input.labelsTruncated === true) {
    return buildDecision(
      "skipped",
      "pull request labels list was truncated (fail-closed)",
    );
  }
  if (matchedHoldLabels.length > 0) {
    return buildDecision(
      "skipped",
      `human hold label(s) present: ${matchedHoldLabels.join(", ")}`,
    );
  }

  const outcome = String(input.pipelineOutcome ?? "")
    .trim()
    .toLowerCase();
  const unresolvedCount =
    typeof input.unresolvedThreadCount === "number" &&
    Number.isInteger(input.unresolvedThreadCount) &&
    input.unresolvedThreadCount >= 0
      ? input.unresolvedThreadCount
      : 0;
  const isActionable =
    input.ciStatusFailed === true ||
    outcome === "fail" ||
    outcome === "hold" ||
    unresolvedCount > 0;
  if (!isActionable) {
    return buildDecision(
      "skipped",
      "no actionable failure, hold, or unresolved review thread trigger",
    );
  }

  if (attemptedHeads.has(headSha)) {
    return buildDecision(
      "already-attempted-head",
      `head ${headSha.slice(0, 7)} already attempted in an earlier unblock round`,
    );
  }
  if (priorRounds >= maxRounds) {
    return buildDecision(
      "escalate-max-rounds",
      `unblock round budget exhausted (${priorRounds}/${maxRounds})`,
      true,
    );
  }

  return buildDecision(
    "eligible",
    `admitted for unblock round ${priorRounds + 1} of ${maxRounds}`,
  );
}

function formatLocation(
  path: string | undefined,
  line: number | undefined,
): string {
  return path ? `${path}${line ? `:${line}` : ""}` : "";
}

export interface BuildUnblockPromptContext {
  readonly prNumber: number | string;
  readonly headSha: string;
  readonly baseRef?: string;
  readonly headRef?: string;
  readonly round: number;
  readonly maxRounds?: number;
  readonly failingChecks?: readonly {
    readonly name?: string;
    readonly conclusion?: string;
    readonly excerpt?: string;
  }[];
  readonly reviewFindings?: readonly {
    readonly severity?: string;
    readonly path?: string;
    readonly line?: number;
    readonly message?: string;
  }[];
  readonly unresolvedThreads?: readonly {
    readonly id?: string;
    readonly authorLogin?: string;
    readonly path?: string;
    readonly line?: number;
    readonly body?: string;
  }[];
}

/**
 * Format bounded sections into a strictly <3 KB prompt focused exclusively on
 * root-cause remediation of failing checks, review findings, and unresolved threads.
 */
export function buildUnblockPrompt(context: BuildUnblockPromptContext): string {
  const maxRounds = context.maxRounds ?? DEFAULT_UNBLOCK_MAX_ROUNDS;
  const header = [
    `# Unblock PR #${context.prNumber} (Round ${context.round}/${maxRounds})`,
    `Target head SHA: ${String(context.headSha ?? "").slice(0, 12)}${context.headRef ? ` | branch: ${context.headRef}` : ""}${context.baseRef ? ` -> ${context.baseRef}` : ""}`,
    "",
    "Rules:",
    "- Fix root causes cleanly; never retry blindly or ignore errors.",
    "- Do not weaken tests or security checks.",
    "- Run affected tests locally before finishing and produce a clean git diff.",
  ].join("\n");

  const sections: string[] = [];
  const findings = Array.isArray(context.reviewFindings)
    ? context.reviewFindings.slice(0, 8)
    : [];
  if (findings.length > 0) {
    sections.push(
      [
        "## Review Findings",
        ...findings.map((f) => {
          const prefix = [
            f.severity || "finding",
            formatLocation(f.path, f.line),
          ]
            .filter(Boolean)
            .join(" ");
          return `- [${prefix}] ${truncateUtf8ToBytes(String(f.message ?? "").replace(/\s+/gu, " "), 220)}`;
        }),
      ].join("\n"),
    );
  }
  const threads = Array.isArray(context.unresolvedThreads)
    ? context.unresolvedThreads.slice(0, 8)
    : [];
  if (threads.length > 0) {
    sections.push(
      [
        "## Unresolved Review Threads",
        ...threads.map((t) => {
          const loc = formatLocation(t.path, t.line);
          const who = t.authorLogin ? `@${t.authorLogin}` : "reviewer";
          const tid = t.id ? ` [id=${t.id}]` : "";
          return `- ${who}${loc ? ` (${loc})` : ""}${tid}: ${truncateUtf8ToBytes(String(t.body ?? "").replace(/\s+/gu, " "), 220)}`;
        }),
      ].join("\n"),
    );
  }
  const checks = Array.isArray(context.failingChecks)
    ? context.failingChecks.slice(0, 8)
    : [];
  if (checks.length > 0) {
    sections.push(
      [
        "## Failing Checks",
        ...checks.map((c) => {
          const excerpt = c.excerpt
            ? `: ${truncateUtf8ToBytes(String(c.excerpt).replace(/\s+/gu, " "), 180)}`
            : "";
          return `- ${String(c.name ?? "check")} (${String(c.conclusion ?? "failure")})${excerpt}`;
        }),
      ].join("\n"),
    );
  }

  const combined =
    sections.length > 0
      ? `${header}\n\n${sections.join("\n\n")}\n`
      : `${header}\n`;
  if (utf8ByteLength(combined) <= UNBLOCK_PROMPT_MAX_BYTES) {
    return combined;
  }
  return `${truncateUtf8ToBytes(combined, UNBLOCK_PROMPT_MAX_BYTES - 1)}\n`;
}

const RESTRICTED_PATCH_PREFIX = /^(?:\.github|\.git|\.claude|\.githooks)\//i;
const RESTRICTED_PATCH_EXACT = new Set([
  ".gitmodules",
  ".factory.json",
  "lefthook.yml",
  ".lefthook.yml",
]);

export interface UnblockPatchValidation {
  readonly allowed: boolean;
  readonly blockedPaths: readonly string[];
  readonly reason: string;
}

/**
 * Pure patch path/mode validator for staged unblock diffs.
 */
export function validateUnblockPatch({
  stagedPaths,
  summary = "",
}: {
  readonly stagedPaths: readonly string[];
  readonly summary?: string;
}): UnblockPatchValidation {
  if (/\b120000\b/.test(String(summary))) {
    return Object.freeze({
      allowed: false,
      blockedPaths: Object.freeze([]),
      reason: "patch contains symlink mode 120000",
    });
  }
  const paths = Array.isArray(stagedPaths)
    ? stagedPaths.map((p) => String(p)).filter(Boolean)
    : [];
  if (paths.length === 0) {
    return Object.freeze({
      allowed: false,
      blockedPaths: Object.freeze([]),
      reason: "patch contains no valid file entries",
    });
  }
  const blocked: string[] = [];
  for (const raw of paths) {
    const normalized = raw.replace(/^\.\//, "");
    const segments = normalized.split("/");
    if (
      normalized.startsWith("/") ||
      normalized.includes("\\") ||
      segments.includes("..") ||
      RESTRICTED_PATCH_PREFIX.test(normalized) ||
      RESTRICTED_PATCH_EXACT.has(normalized.toLowerCase())
    ) {
      blocked.push(raw);
    }
  }
  if (blocked.length > 0) {
    return Object.freeze({
      allowed: false,
      blockedPaths: Object.freeze(blocked),
      reason: `patch touches restricted CI/config path(s): ${blocked.join(", ")}`,
    });
  }
  return Object.freeze({
    allowed: true,
    blockedPaths: Object.freeze([]),
    reason: "",
  });
}
