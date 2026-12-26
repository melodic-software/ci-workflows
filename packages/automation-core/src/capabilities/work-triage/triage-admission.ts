import type { CapabilityTier } from "#shared/configuration/index.ts";
import {
  ACCEPTANCE_CRITERIA_HEADINGS,
  extractMarkdownSectionByHeadings,
} from "#shared/presentation/index.ts";
import { hasIssueHoldLabel, type WorkItemSnapshot } from "#shared/work-tracking/index.ts";

export type TriageWorkType = "bug" | "feature" | "refactor" | "docs" | "chore" | "security";

export interface WorkTriageAdmissionDecision {
  readonly admitted: boolean;
  readonly outcome:
    | "ready"
    | "needs-clarification"
    | "blocked-human-hold"
    | "untrusted-author"
    | "closed";
  readonly reasons: readonly string[];
  readonly hasAcceptanceCriteria: boolean;
}

export interface WorkTriagePreclassification {
  readonly workType: TriageWorkType;
  readonly recommendedTier: CapabilityTier;
  readonly needsExploration: boolean;
  readonly needsResearch: boolean;
  readonly keywords: readonly string[];
}

const SECURITY_TERMS = ["security", "vulnerability", "secret", "cve", "auth", "token"];
const BUG_TERMS = ["bug", "fix", "regression", "crash", "broken", "fail"];
const DOCS_TERMS = ["docs", "readme", "documentation", "typo"];
const REFACTOR_TERMS = ["refactor", "cleanup", "simplify", "rename", "extract"];

const BUG_REPRO_HEADING_GROUPS: readonly (readonly string[])[] = Object.freeze([
  ["Steps to reproduce"],
  ["Expected behavior"],
  ["Actual behavior"],
]);

function isNonEmptySection(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.length > 0 && trimmed.toLowerCase() !== "_no response_";
}

function isBugWorkItem(workItem: WorkItemSnapshot): boolean {
  if (workItem.issueTypeName?.trim().toLowerCase() === "bug") {
    return true;
  }
  return workItem.labels.some((label) => label.trim().toLowerCase() === "bug");
}

function hasCompleteBugReproSections(body: string): boolean {
  return BUG_REPRO_HEADING_GROUPS.every((headings) =>
    isNonEmptySection(extractMarkdownSectionByHeadings(body, headings)),
  );
}

export function evaluateWorkTriageAdmission(
  workItem: WorkItemSnapshot,
  options: {
    readonly holdLabels?: readonly string[];
    readonly requireAcceptanceCriteria?: boolean;
  } = {},
): WorkTriageAdmissionDecision {
  if (workItem.state !== "open") {
    return {
      admitted: false,
      outcome: "closed",
      reasons: ["Work item is closed"],
      hasAcceptanceCriteria: false,
    };
  }
  if (hasIssueHoldLabel(workItem.labels, options.holdLabels)) {
    return {
      admitted: false,
      outcome: "blocked-human-hold",
      reasons: ["Work item carries a human-hold or session-owned label"],
      hasAcceptanceCriteria: false,
    };
  }
  if (!workItem.authorTrusted) {
    return {
      admitted: false,
      outcome: "untrusted-author",
      reasons: ["Author is neither an organization member nor a listed person"],
      hasAcceptanceCriteria: false,
    };
  }
  const criteriaText = extractMarkdownSectionByHeadings(
    workItem.body,
    ACCEPTANCE_CRITERIA_HEADINGS,
  );
  const hasAcceptanceCriteria = isNonEmptySection(criteriaText);
  const bugIssue = isBugWorkItem(workItem);
  const hasBugRepro = bugIssue && hasCompleteBugReproSections(workItem.body);
  if ((options.requireAcceptanceCriteria ?? true) && !hasAcceptanceCriteria && !hasBugRepro) {
    return {
      admitted: false,
      outcome: "needs-clarification",
      reasons: [
        bugIssue
          ? "Missing non-empty Acceptance Criteria or Bug reproduction sections (Steps to reproduce, Expected behavior, Actual behavior)"
          : "Missing non-empty Acceptance Criteria section",
      ],
      hasAcceptanceCriteria,
    };
  }
  return {
    admitted: true,
    outcome: "ready",
    reasons: [],
    hasAcceptanceCriteria,
  };
}

function classifyWorkType(
  corpus: string,
  labels: readonly string[],
  issueTypeName?: string,
): TriageWorkType {
  const lowerLabels = labels.map((label) => label.toLowerCase());
  const normalizedType = issueTypeName?.trim().toLowerCase() ?? "";
  if (lowerLabels.includes("security") || SECURITY_TERMS.some((term) => corpus.includes(term))) {
    return "security";
  }
  if (normalizedType === "feature") {
    return "feature";
  }
  if (normalizedType === "bug") {
    return "bug";
  }
  if (normalizedType === "docs") {
    return "docs";
  }
  if (normalizedType === "chore") {
    return "chore";
  }
  if (lowerLabels.includes("bug") || BUG_TERMS.some((term) => corpus.includes(term))) {
    return "bug";
  }
  if (lowerLabels.includes("documentation") || DOCS_TERMS.some((term) => corpus.includes(term))) {
    return "docs";
  }
  if (REFACTOR_TERMS.some((term) => corpus.includes(term))) {
    return "refactor";
  }
  if (lowerLabels.includes("chore") || lowerLabels.includes("ci")) {
    return "chore";
  }
  return "feature";
}

export function preclassifyWorkTriage(workItem: WorkItemSnapshot): WorkTriagePreclassification {
  const corpus = `${workItem.title}\n${workItem.body}`.toLowerCase();
  const workType = classifyWorkType(corpus, workItem.labels, workItem.issueTypeName);
  const matchedKeywords = [
    ...SECURITY_TERMS,
    ...BUG_TERMS,
    ...DOCS_TERMS,
    ...REFACTOR_TERMS,
  ].filter((term) => corpus.includes(term));

  const complexArchitecture =
    workType === "security" ||
    corpus.includes("architecture") ||
    corpus.includes("schema") ||
    corpus.includes("migration");
  const recommendedTier: CapabilityTier = complexArchitecture ? "frontier" : "balanced";

  return {
    workType,
    recommendedTier,
    needsExploration: workType !== "docs",
    needsResearch: complexArchitecture || workType === "feature",
    keywords: [...new Set(matchedKeywords)],
  };
}
