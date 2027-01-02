import { compareCodeUnits } from "#shared/kernel/index.ts";
import {
  normalizeEmDashes,
  renderIssueBody,
  renderStageStepSummary,
  renderStickyCard,
  sanitizeInlineText,
  sanitizeMultilineText,
} from "#shared/presentation/index.ts";
import { sha256ShortHex } from "#shared/runtime/index.ts";
import type { IssueTextNames } from "#shared/text-rules/index.ts";

import type { ArchitectureProposalCandidate } from "./disclosure-filter.ts";

export interface ExistingArchitectureIssue {
  readonly number: number;
  readonly title: string;
  readonly state: "open" | "closed" | string;
  readonly body?: string | undefined;
  readonly labels?: readonly string[] | undefined;
  readonly authorTrusted?: boolean | undefined;
}

export interface PlannedArchitectureProposal {
  readonly proposal: ArchitectureProposalCandidate;
  readonly fingerprint: string;
  readonly issueTitle: string;
  readonly issueBody: string;
  readonly labels: readonly string[];
}

export interface PlanArchitectureProposalsInput {
  readonly issueRules: IssueTextNames;
  readonly candidates: readonly ArchitectureProposalCandidate[];
  readonly existingIssues: readonly ExistingArchitectureIssue[];
  readonly maxOpenIssues?: number | undefined;
  readonly maxProposalsPerRun?: number | undefined;
  readonly defaultLabels?: readonly string[] | undefined;
  readonly headSha?: string | undefined;
}

export interface ArchitectureProposalPlan {
  readonly accepted: readonly PlannedArchitectureProposal[];
  readonly skippedDuplicates: readonly string[];
  readonly skippedCapacityCount: number;
  readonly openIssueCount: number;
  readonly issueSlotsAvailable: number;
}

export interface ArchitectureSummaryCardInput {
  readonly status: "pass" | "info" | "warn" | "fail";
  readonly summary: string;
  readonly accepted: readonly PlannedArchitectureProposal[];
  readonly skippedDuplicatesCount: number;
  readonly skippedCapacityCount: number;
  readonly droppedSecurityCount: number;
  readonly sealedArtifactName?: string | undefined;
  readonly telemetryAvailable: boolean;
  readonly headSha?: string | undefined;
  readonly model?: string | undefined;
  readonly provider?: string | undefined;
  readonly harness?: string | undefined;
  readonly workflowRunUrl?: string | undefined;
}

const FP_MARKER_PATTERN = /<!--\s*automation-arch-fp:([0-9a-f]{8,16})\s*-->/u;
const SCAN_MARKER = "<!-- automation-scan-architecture -->";
const TITLE_PREFIX_PATTERN = /^\[(?:arch(?:itecture)?|scan)\]\s*/iu;
const GENERIC_PROPOSAL_LABELS = new Set(["automation", "proposal"]);

export function normalizeProposalTitleKey(title: string): string {
  return title
    .toLowerCase()
    .replace(/^\[(?:arch(?:itecture)?|scan)\]\s*/u, "")
    .replace(/[^a-z0-9]+/gu, " ")
    .trim();
}

export function computeProposalFingerprint(proposal: ArchitectureProposalCandidate): string {
  const normalizedKey = normalizeProposalTitleKey(proposal.title);
  const pathsKey = [...proposal.targetPaths]
    .map((p) => p.trim().toLowerCase())
    .sort(compareCodeUnits)
    .join("|");
  return sha256ShortHex(`${normalizedKey}\n${pathsKey}`, 12);
}

const asBullet = (item: string): string => `- ${item}`;
const asCheckbox = (item: string): string => `- [ ] ${item}`;
const asCode = (item: string): string => `- \`${item}\``;
const boldHeadings = (text: string): string =>
  text.replace(/^[ \t]*#{1,6}[ \t]+(.+)$/gmu, "**$1**");

function renderList(items: readonly string[], render: (item: string) => string): string {
  return items
    .map((item) => sanitizeInlineText(item))
    .filter((item) => item !== "")
    .map(render)
    .join("\n");
}

export function renderArchitectureProposalIssue(
  proposal: ArchitectureProposalCandidate,
  fingerprint: string,
  issueRules: IssueTextNames,
  headSha?: string,
): string {
  const shortSha = headSha && headSha.length >= 7 ? headSha.slice(0, 7) : undefined;
  const body = renderIssueBody(
    {
      summary:
        boldHeadings(sanitizeMultilineText(proposal.summary).trim()) ||
        sanitizeInlineText(proposal.title),
      motivation: boldHeadings(sanitizeMultilineText(proposal.rationale).trim()),
      acceptanceCriteria: renderList(
        [
          ...proposal.acceptanceCriteria,
          `Run existing repository checks after refactoring ${proposal.targetPaths.map((p) => `\`${sanitizeInlineText(p)}\``).join(", ")}.`,
          "Confirm public module contracts remain backward-compatible and zero new cross-slice imports are introduced.",
        ],
        asCheckbox,
      ),
      constraints: renderList(
        [
          "Source: architecture-improve",
          `Category: ${proposal.category}`,
          `Tier 2 proposal-only finding (${shortSha ? `scan ${shortSha}` : "scheduled/manual scan"})`,
          "Preserve module line budgets (< 400 LOC) and vertical-slice boundaries.",
        ],
        asBullet,
      ),
      outOfScope: renderList(
        proposal.outOfScope ?? ["Unrelated behavioral feature changes outside the cited modules."],
        asBullet,
      ),
      text: [
        `Files likely affected:\n\n${renderList(proposal.targetPaths, asCode)}`,
        `Evidence:\n\n${renderList(proposal.evidence, asCode)}`,
        ...(shortSha ? [`Scanned commit: \`${shortSha}\``] : []),
      ].join("\n\n"),
    },
    issueRules,
  );

  return [
    normalizeEmDashes(body),
    "",
    SCAN_MARKER,
    `<!-- automation-arch-fp:${fingerprint} -->`,
  ].join("\n");
}

function isArchitectureProposalIssue(
  issue: ExistingArchitectureIssue,
  trackedLabels: ReadonlySet<string>,
): boolean {
  if (
    issue.authorTrusted &&
    (issue.body?.includes(SCAN_MARKER) ||
      FP_MARKER_PATTERN.test(issue.body ?? "") ||
      TITLE_PREFIX_PATTERN.test(issue.title))
  ) {
    return true;
  }
  return (issue.labels ?? []).some((label) => trackedLabels.has(label.trim().toLowerCase()));
}

function collectKnownFingerprintsAndTitles(
  existingIssues: readonly ExistingArchitectureIssue[],
  configuredLabels: readonly string[],
): {
  readonly openCount: number;
  readonly fingerprints: Set<string>;
  readonly normalizedTitles: Set<string>;
} {
  const trackedLabels = new Set(
    configuredLabels
      .map((l) => l.trim().toLowerCase())
      .filter((l) => l !== "" && !GENERIC_PROPOSAL_LABELS.has(l)),
  );
  trackedLabels.add("architecture");
  let openCount = 0;
  const fingerprints = new Set<string>();
  const normalizedTitles = new Set<string>();

  for (const issue of existingIssues) {
    if (issue.state === "open" && isArchitectureProposalIssue(issue, trackedLabels)) {
      openCount += 1;
    }
    normalizedTitles.add(normalizeProposalTitleKey(issue.title));
    if (issue.authorTrusted && issue.body !== undefined) {
      const markerMatch = FP_MARKER_PATTERN.exec(issue.body);
      if (markerMatch?.[1] !== undefined) {
        fingerprints.add(markerMatch[1]);
      }
    }
  }
  return { openCount, fingerprints, normalizedTitles };
}

export function planArchitectureProposals(
  input: PlanArchitectureProposalsInput,
): ArchitectureProposalPlan {
  const maxOpen = Math.max(1, Math.trunc(input.maxOpenIssues ?? 10));
  const maxPerRun = Math.max(1, Math.trunc(input.maxProposalsPerRun ?? 5));
  const baseLabels =
    input.defaultLabels && input.defaultLabels.length > 0 ? input.defaultLabels : [];

  const { openCount, fingerprints, normalizedTitles } = collectKnownFingerprintsAndTitles(
    input.existingIssues,
    baseLabels,
  );
  const slotsAvailable = Math.max(0, maxOpen - openCount);
  const runBudget = Math.min(slotsAvailable, maxPerRun);

  const accepted: PlannedArchitectureProposal[] = [];
  const skippedDuplicates: string[] = [];
  let skippedCapacityCount = 0;

  for (const proposal of input.candidates) {
    const fp = computeProposalFingerprint(proposal);
    const titleKey = normalizeProposalTitleKey(proposal.title);
    if (fingerprints.has(fp) || normalizedTitles.has(titleKey)) {
      skippedDuplicates.push(proposal.title);
      continue;
    }
    if (accepted.length >= runBudget) {
      skippedCapacityCount += 1;
      continue;
    }
    fingerprints.add(fp);
    normalizedTitles.add(titleKey);
    const cleanTitle = sanitizeInlineText(proposal.title);
    const issueTitle = cleanTitle.replace(TITLE_PREFIX_PATTERN, "");
    accepted.push({
      proposal,
      fingerprint: fp,
      issueTitle,
      issueBody: renderArchitectureProposalIssue(proposal, fp, input.issueRules, input.headSha),
      labels: baseLabels,
    });
  }

  return {
    accepted,
    skippedDuplicates,
    skippedCapacityCount,
    openIssueCount: openCount,
    issueSlotsAvailable: slotsAvailable,
  };
}

export function renderArchitectureSummaryCard(input: ArchitectureSummaryCardInput): {
  readonly cardMarkdown: string;
  readonly stepSummaryMarkdown: string;
} {
  const sealedNote =
    input.droppedSecurityCount > 0
      ? `${input.droppedSecurityCount} security-sensitive disclosure(s) stripped from public output and routed to sealed artifact ${input.sealedArtifactName ?? "(sealed envelope)"}.`
      : "0 security disclosures detected.";

  const proposalLines =
    input.accepted.length === 0
      ? ["No new non-duplicate architecture proposals queued."]
      : input.accepted.map(
          (item) =>
            `- **${sanitizeInlineText(item.issueTitle)}** (\`${item.proposal.category}\`, targets: ${item.proposal.targetPaths.map((p) => `\`${sanitizeInlineText(p)}\``).join(", ")})`,
        );

  const detailsBody = [
    `- Telemetry hotspots signal: ${input.telemetryAvailable ? "loaded" : "absent (degraded cleanly)"}`,
    `- Proposals accepted: ${input.accepted.length}`,
    `- Skipped duplicates: ${input.skippedDuplicatesCount}`,
    `- Skipped due to open-issue capacity: ${input.skippedCapacityCount}`,
    `- Disclosure isolation: ${sealedNote}`,
    "",
    ...proposalLines,
  ].join("\n");

  const cardMarkdown = renderStickyCard({
    capability: "scan-architecture",
    heading: "Architecture Scan Report",
    outcome: input.status,
    ...(input.headSha === undefined ? {} : { sha: input.headSha }),
    summary: input.summary,
    meta: {
      ...(input.model === undefined ? {} : { model: input.model }),
      ...(input.provider === undefined ? {} : { provider: input.provider }),
      ...(input.harness === undefined ? {} : { harness: input.harness }),
      proposals: input.accepted.length,
      sealedDisclosures: input.droppedSecurityCount,
    },
    ...(input.workflowRunUrl === undefined
      ? {}
      : { links: [{ label: "Workflow run", url: input.workflowRunUrl }] }),
    detailsSummary: `Scan details (${input.accepted.length} proposal(s), ${input.droppedSecurityCount} sealed)`,
    detailsBody,
  });

  const stepSummaryMarkdown = renderStageStepSummary({
    stageId: "architecture-scanning",
    status: input.status === "warn" ? "skip" : input.status,
    summary: input.summary,
    sha: input.headSha,
    detailsBody,
  });

  return { cardMarkdown, stepSummaryMarkdown };
}
