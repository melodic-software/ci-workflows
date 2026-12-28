import {
  matchSecurityDisclosureRule,
  sanitizeInlineText,
  sanitizeMultilineText,
  stripBiDiControlChars,
  visibleText,
} from "#shared/presentation/index.ts";

export type ArchitectureProposalCategory =
  | "boundary-leak"
  | "shallow-module"
  | "duplication"
  | "coupling"
  | "reliability"
  | "complexity"
  | "security";

export interface ArchitectureProposalCandidate {
  readonly title: string;
  readonly summary: string;
  readonly rationale: string;
  readonly targetPaths: readonly string[];
  readonly evidence: readonly string[];
  readonly acceptanceCriteria: readonly string[];
  readonly outOfScope?: readonly string[] | undefined;
  readonly category: ArchitectureProposalCategory;
  readonly priority?: "high" | "medium" | "low" | undefined;
  readonly securitySensitive: boolean;
  readonly partition?: string | undefined;
}

export interface SecurityDisclosureRecord {
  readonly kind: "proposal" | "gap";
  readonly reason: string;
  readonly matchedRule: string;
  readonly category?: ArchitectureProposalCategory | undefined;
  readonly title?: string | undefined;
  readonly summary: string;
  readonly rationale?: string | undefined;
  readonly targetPaths?: readonly string[] | undefined;
  readonly evidence?: readonly string[] | undefined;
  readonly partition?: string | undefined;
}

export interface SecurityDisclosureFilterInput {
  readonly proposals: readonly ArchitectureProposalCandidate[];
  readonly gaps?: readonly string[] | undefined;
}

export interface SecurityDisclosureFilterResult {
  readonly publicProposals: readonly ArchitectureProposalCandidate[];
  readonly droppedDisclosures: readonly SecurityDisclosureRecord[];
  readonly publicGaps: readonly string[];
  readonly droppedGapCount: number;
  readonly droppedProposalCount: number;
  readonly strippedCommentMarkersCount: number;
}

export interface SealedDisclosuresEnvelopePayload {
  readonly schemaVersion: 1;
  readonly generatedAt: string;
  readonly repository?: string | undefined;
  readonly workflowRunId?: string | undefined;
  readonly disclosureCount: number;
  readonly disclosures: readonly SecurityDisclosureRecord[];
}

function stripAndCountComments(value: string, counters: { commentsStripped: number }): string {
  const withoutComments = visibleText(value);
  if (withoutComments !== stripBiDiControlChars(value)) {
    counters.commentsStripped += 1;
  }
  return withoutComments;
}

function cleanTextField(value: string, counters: { commentsStripped: number }): string {
  return sanitizeMultilineText(stripAndCountComments(value, counters));
}

function stripAndSanitizeInline(value: string, counters: { commentsStripped: number }): string {
  return sanitizeInlineText(stripAndCountComments(value, counters))
    .replaceAll(/\s{2,}/gu, " ")
    .trim();
}

function cleanInlineList(
  items: readonly string[] | undefined,
  counters: { commentsStripped: number },
): readonly string[] {
  if (items === undefined) return [];
  const cleaned: string[] = [];
  for (const entry of items) {
    const sanitized = stripAndSanitizeInline(entry, counters);
    if (sanitized.length > 0) {
      cleaned.push(sanitized);
    }
  }
  return cleaned;
}

function sanitizeProposal(
  proposal: ArchitectureProposalCandidate,
  counters: { commentsStripped: number },
): ArchitectureProposalCandidate {
  const cleanedOutOfScope = cleanInlineList(proposal.outOfScope, counters);
  return {
    title: stripAndSanitizeInline(proposal.title, counters),
    summary: cleanTextField(proposal.summary, counters),
    rationale: cleanTextField(proposal.rationale, counters),
    targetPaths: cleanInlineList(proposal.targetPaths, counters),
    evidence: cleanInlineList(proposal.evidence, counters),
    acceptanceCriteria: cleanInlineList(proposal.acceptanceCriteria, counters),
    ...(cleanedOutOfScope.length > 0 ? { outOfScope: cleanedOutOfScope } : {}),
    category: proposal.category,
    ...(proposal.priority === undefined ? {} : { priority: proposal.priority }),
    securitySensitive: proposal.securitySensitive,
    ...(proposal.partition === undefined
      ? {}
      : { partition: sanitizeInlineText(proposal.partition) }),
  };
}

function inspectProposalDisclosure(
  proposal: ArchitectureProposalCandidate,
): { readonly reason: string; readonly matchedRule: string } | undefined {
  if (proposal.securitySensitive) {
    return {
      reason: "Candidate flagged securitySensitive=true",
      matchedRule: "explicit-security-flag",
    };
  }
  if (proposal.category === "security") {
    return {
      reason: 'Candidate classified under category="security"',
      matchedRule: "security-category",
    };
  }
  const combined = [
    proposal.title,
    proposal.summary,
    proposal.rationale,
    ...proposal.targetPaths,
    ...proposal.evidence,
    ...proposal.acceptanceCriteria,
    ...(proposal.outOfScope ?? []),
  ].join("\n");
  const matched = matchSecurityDisclosureRule(combined);
  if (matched !== undefined) {
    return {
      reason: `Matched security disclosure pattern "${matched}"`,
      matchedRule: matched,
    };
  }
  return undefined;
}

export function dropSecurityDisclosures(
  input: SecurityDisclosureFilterInput,
): SecurityDisclosureFilterResult {
  const counters = { commentsStripped: 0 };
  const publicProposals: ArchitectureProposalCandidate[] = [];
  const droppedDisclosures: SecurityDisclosureRecord[] = [];
  const publicGaps: string[] = [];
  let droppedGapCount = 0;
  let droppedProposalCount = 0;

  for (const rawProposal of input.proposals) {
    const cleanProposal = sanitizeProposal(rawProposal, counters);
    const disclosure = inspectProposalDisclosure(cleanProposal);
    if (disclosure !== undefined) {
      droppedProposalCount += 1;
      droppedDisclosures.push({
        kind: "proposal",
        reason: disclosure.reason,
        matchedRule: disclosure.matchedRule,
        category: cleanProposal.category,
        title: cleanProposal.title,
        summary: cleanProposal.summary,
        rationale: cleanProposal.rationale,
        targetPaths: cleanProposal.targetPaths,
        evidence: cleanProposal.evidence,
        ...(cleanProposal.partition === undefined ? {} : { partition: cleanProposal.partition }),
      });
      continue;
    }
    if (
      cleanProposal.title.length > 0 &&
      cleanProposal.targetPaths.length > 0 &&
      cleanProposal.evidence.length > 0
    ) {
      publicProposals.push(cleanProposal);
    }
  }

  for (const rawGap of input.gaps ?? []) {
    const cleanGap = stripAndSanitizeInline(rawGap, counters);
    if (cleanGap.length === 0) continue;
    const matched = matchSecurityDisclosureRule(cleanGap);
    if (matched !== undefined) {
      droppedGapCount += 1;
      droppedDisclosures.push({
        kind: "gap",
        reason: `Gap entry matched security disclosure pattern "${matched}"`,
        matchedRule: matched,
        summary: cleanGap,
      });
      continue;
    }
    publicGaps.push(cleanGap);
  }

  return {
    publicProposals,
    droppedDisclosures,
    publicGaps,
    droppedGapCount,
    droppedProposalCount,
    strippedCommentMarkersCount: counters.commentsStripped,
  };
}

export function buildSealedDisclosuresPayload(
  disclosures: readonly SecurityDisclosureRecord[],
  metadata: {
    readonly generatedAt: string;
    readonly repository?: string | undefined;
    readonly workflowRunId?: string | undefined;
  },
): SealedDisclosuresEnvelopePayload {
  return {
    schemaVersion: 1,
    generatedAt: metadata.generatedAt,
    ...(metadata.repository === undefined ? {} : { repository: metadata.repository }),
    ...(metadata.workflowRunId === undefined ? {} : { workflowRunId: metadata.workflowRunId }),
    disclosureCount: disclosures.length,
    disclosures,
  };
}

function asStringList(raw: unknown): readonly string[] {
  return Array.isArray(raw)
    ? raw.filter((v): v is string => typeof v === "string" && v.trim() !== "")
    : [];
}

const VALID_CATEGORIES = new Set<ArchitectureProposalCategory>([
  "boundary-leak",
  "shallow-module",
  "duplication",
  "coupling",
  "reliability",
  "complexity",
  "security",
]);

export function normalizeArchitectureScanOutput(
  raw: unknown,
  partition?: string,
): {
  readonly proposals: readonly ArchitectureProposalCandidate[];
  readonly gaps: readonly string[];
  readonly harnessProblems: readonly string[];
} {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { proposals: [], gaps: [], harnessProblems: [] };
  }
  const obj = raw as Readonly<Record<string, unknown>>;
  const rawProposals = Array.isArray(obj.proposals) ? obj.proposals : [];
  const proposals: ArchitectureProposalCandidate[] = [];

  for (const item of rawProposals) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      continue;
    }
    const rec = item as Readonly<Record<string, unknown>>;
    const categoryRaw = typeof rec.category === "string" ? rec.category : "";
    const category: ArchitectureProposalCategory = VALID_CATEGORIES.has(
      categoryRaw as ArchitectureProposalCategory,
    )
      ? (categoryRaw as ArchitectureProposalCategory)
      : "coupling";
    const priority =
      rec.priority === "high" || rec.priority === "medium" || rec.priority === "low"
        ? rec.priority
        : undefined;
    const outOfScope = asStringList(rec.out_of_scope ?? rec.outOfScope);

    proposals.push({
      title: typeof rec.title === "string" ? rec.title : "",
      summary: typeof rec.summary === "string" ? rec.summary : "",
      rationale: typeof rec.rationale === "string" ? rec.rationale : "",
      targetPaths: asStringList(rec.target_paths ?? rec.targetPaths),
      evidence: asStringList(rec.evidence),
      acceptanceCriteria: asStringList(rec.acceptance_criteria ?? rec.acceptanceCriteria),
      ...(outOfScope.length > 0 ? { outOfScope } : {}),
      category,
      ...(priority === undefined ? {} : { priority }),
      securitySensitive: rec.security_sensitive === true || rec.securitySensitive === true,
      ...(partition === undefined ? {} : { partition }),
    });
  }

  return {
    proposals,
    gaps: asStringList(obj.gaps),
    harnessProblems: asStringList(obj.harness_problems ?? obj.harnessProblems),
  };
}
