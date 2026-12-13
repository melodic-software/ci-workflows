import type { CapabilityTier } from "#shared/configuration/index.ts";
import { parseIssueBodySections } from "#shared/presentation/index.ts";
import {
  hasHumanHoldLabel,
  isTrustedActor,
  type WorkItemSnapshot,
} from "#shared/work-tracking/index.ts";

export type TriageWorkType =
  | "bug"
  | "feature"
  | "refactor"
  | "docs"
  | "chore"
  | "security";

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

const SECURITY_TERMS = [
  "security",
  "vulnerability",
  "secret",
  "cve",
  "auth",
  "token",
];
const BUG_TERMS = ["bug", "fix", "regression", "crash", "broken", "fail"];
const DOCS_TERMS = ["docs", "readme", "documentation", "typo"];
const REFACTOR_TERMS = ["refactor", "cleanup", "simplify", "rename", "extract"];

/**
 * Evaluate admission preconditions for autonomous work triage: open state,
 * human hold labels, trusted author, and structured acceptance criteria.
 */
export function evaluateWorkTriageAdmission(
  workItem: WorkItemSnapshot,
  options: {
    readonly trustedBots?: readonly string[];
    readonly holdLabels?: readonly string[];
    readonly requireAcceptanceCriteria?: boolean;
  } = {},
): WorkTriageAdmissionDecision {
  const reasons: string[] = [];
  if (workItem.state !== "open") {
    return {
      admitted: false,
      outcome: "closed",
      reasons: ["Work item is closed"],
      hasAcceptanceCriteria: false,
    };
  }
  if (hasHumanHoldLabel(workItem.labels, options.holdLabels)) {
    return {
      admitted: false,
      outcome: "blocked-human-hold",
      reasons: ["Work item carries a human-hold or session-owned label"],
      hasAcceptanceCriteria: false,
    };
  }
  const actor = {
    login: workItem.authorLogin,
    ...(workItem.authorAssociation === undefined
      ? {}
      : { authorAssociation: workItem.authorAssociation }),
  };
  if (!isTrustedActor(actor, options)) {
    return {
      admitted: false,
      outcome: "untrusted-author",
      reasons: [
        "Author lacks collaborator trust or maintainer-approved triage label",
      ],
      hasAcceptanceCriteria: false,
    };
  }
  const sections = parseIssueBodySections(workItem.body);
  const criteriaText = sections["Acceptance Criteria"] ?? "";
  const hasAcceptanceCriteria = criteriaText.trim().length > 0;
  if ((options.requireAcceptanceCriteria ?? true) && !hasAcceptanceCriteria) {
    reasons.push("Missing non-empty Acceptance Criteria section");
    return {
      admitted: false,
      outcome: "needs-clarification",
      reasons,
      hasAcceptanceCriteria,
    };
  }
  return {
    admitted: true,
    outcome: "ready",
    reasons,
    hasAcceptanceCriteria,
  };
}

function classifyWorkType(
  corpus: string,
  labels: readonly string[],
): TriageWorkType {
  const lowerLabels = labels.map((label) => label.toLowerCase());
  if (
    lowerLabels.includes("security") ||
    SECURITY_TERMS.some((term) => corpus.includes(term))
  ) {
    return "security";
  }
  if (
    lowerLabels.includes("bug") ||
    BUG_TERMS.some((term) => corpus.includes(term))
  ) {
    return "bug";
  }
  if (
    lowerLabels.includes("documentation") ||
    DOCS_TERMS.some((term) => corpus.includes(term))
  ) {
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

/**
 * Deterministically pre-classify triage complexity and next capability route.
 * Never recommends `"fast"` tier for judged triage work.
 */
export function preclassifyWorkTriage(
  workItem: WorkItemSnapshot,
): WorkTriagePreclassification {
  const corpus = `${workItem.title}\n${workItem.body}`.toLowerCase();
  const workType = classifyWorkType(corpus, workItem.labels);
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
  const recommendedTier: CapabilityTier = complexArchitecture
    ? "frontier"
    : "balanced";

  return {
    workType,
    recommendedTier,
    needsExploration: workType !== "docs",
    needsResearch: complexArchitecture || workType === "feature",
    keywords: [...new Set(matchedKeywords)],
  };
}
