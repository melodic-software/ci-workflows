/**
 * Pure intake pre-classification and trusted-actor dossier chaining policy
 * (zero Node builtins, zero I/O):
 * - Deterministic `Feature` pre-classifier ahead of intake LLM legs.
 * - Strict Q3 fail-closed trusted org actor + explicit broker verification for
 *   direct `factory-intake -> factory-dossier` `workflow_call` chaining.
 */

export const DEFAULT_TRUSTED_ORG_ASSOCIATIONS = Object.freeze([
  "OWNER",
  "MEMBER",
] as const);

export const DEFAULT_TRUSTED_ORG_BOTS = Object.freeze([
  "github-actions",
  "melodic-automation-lanes",
  "melodic-release",
] as const);

export const DETERMINISTIC_FEATURE_LABELS = Object.freeze([
  "feature",
  "feature-request",
  "type: feature",
  "type:feature",
  "kind/feature",
  "kind: feature",
  "work-class: feature",
  "enhancement",
] as const);

export const CONFLICTING_NON_FEATURE_LABELS = Object.freeze([
  "bug",
  "type: bug",
  "type:bug",
  "kind/bug",
  "kind: bug",
  "security",
  "main-red",
] as const);

const VALID_DOSSIER_COMMANDS = new Set<string>([
  "needs-exploration",
  "needs-research",
  "needs-prototype",
  "all",
]);

const HTTPS_BROKER_URL_RE =
  /^https:\/\/[A-Za-z0-9.-]+(?::[0-9]+)?(?:\/[A-Za-z0-9._/-]*)?$/u;
const BROKER_AUDIENCE_RE = /^[A-Za-z0-9._:-]+$/u;

const TRUSTED_ASSOC_SET = new Set<string>(DEFAULT_TRUSTED_ORG_ASSOCIATIONS);
const FEATURE_LABEL_SET = new Set<string>(DETERMINISTIC_FEATURE_LABELS);
const NON_FEATURE_LABEL_SET = new Set<string>(CONFLICTING_NON_FEATURE_LABELS);

export interface TrustedOrgActorInput {
  readonly authorLogin?: string | undefined;
  readonly authorType?: string | undefined;
  readonly authorAssociation?: string | undefined;
  readonly labels?: readonly string[] | undefined;
  readonly trustedOrgBots?: readonly string[] | undefined;
}

export interface TrustedOrgActorDecision {
  readonly trusted: boolean;
  readonly actorKind:
    | "org-member"
    | "org-bot"
    | "untrusted-bot"
    | "external"
    | "untrusted";
  readonly reason: string;
}

export interface IntakeDossierChainInput extends TrustedOrgActorInput {
  readonly dossierCommand?: string | undefined;
  readonly dossierEnabled?: boolean | undefined;
  readonly brokerUrl?: string | undefined;
  readonly brokerAudience?: string | undefined;
}

export interface IntakeDossierChainDecision {
  readonly shouldChain: boolean;
  readonly trustedAuthor: boolean;
  readonly brokerConfigured: boolean;
  readonly commandLabel: string;
  readonly recommendationOnly: boolean;
  readonly reason: string;
}

export interface IntakePreclassifyInput {
  readonly title?: string | undefined;
  readonly issueTypeName?: string | undefined;
  readonly labels?: readonly string[] | undefined;
}

export interface IntakePreclassifyDecision {
  readonly matched: boolean;
  readonly skipLlm: boolean;
  readonly issueType: "Feature" | null;
  readonly needsHuman: boolean;
  readonly conwipEligible: boolean;
  readonly reason: string;
  readonly summary: string;
  readonly escalationReason: string;
}

function normalizeBotBaseLogin(login: unknown): string {
  return String(login ?? "")
    .replace(/\[bot\]$/iu, "")
    .trim()
    .toLowerCase();
}

function normalizeLabels(labels: readonly string[] | undefined): string[] {
  return (labels ?? [])
    .map((label) =>
      String(label ?? "")
        .trim()
        .toLowerCase(),
    )
    .filter(Boolean);
}

/**
 * Verify whether an issue author is a trusted org owner/member or trusted org bot.
 * Fails closed on external associations (`COLLABORATOR`, `CONTRIBUTOR`, `NONE`, etc.),
 * unverified bots, missing fields, or the `provenance: untrusted` label.
 */
export function isTrustedOrgActor(
  input: TrustedOrgActorInput,
): TrustedOrgActorDecision {
  const labels = normalizeLabels(input.labels);
  if (labels.includes("provenance: untrusted")) {
    return Object.freeze({
      trusted: false,
      actorKind: "untrusted",
      reason: "untrusted-provenance-label",
    });
  }

  const authorType = String(input.authorType ?? "").trim();
  const baseLogin = normalizeBotBaseLogin(input.authorLogin);
  if (authorType === "Bot") {
    const trustedBots = new Set(
      (input.trustedOrgBots ?? DEFAULT_TRUSTED_ORG_BOTS)
        .map(normalizeBotBaseLogin)
        .filter(Boolean),
    );
    if (baseLogin !== "" && trustedBots.has(baseLogin)) {
      return Object.freeze({
        trusted: true,
        actorKind: "org-bot",
        reason: "verified-org-bot",
      });
    }
    return Object.freeze({
      trusted: false,
      actorKind: "untrusted-bot",
      reason: "untrusted-bot-author",
    });
  }

  const association = String(input.authorAssociation ?? "")
    .trim()
    .toUpperCase();
  if (
    (authorType === "User" || authorType === "") &&
    baseLogin !== "" &&
    TRUSTED_ASSOC_SET.has(association)
  ) {
    return Object.freeze({
      trusted: true,
      actorKind: "org-member",
      reason: "verified-org-association",
    });
  }

  return Object.freeze({
    trusted: false,
    actorKind: "external",
    reason: "untrusted-author-association",
  });
}

/**
 * Enforce Q3 fail-closed chaining policy from `factory-intake.yml` to `factory-dossier.yml`:
 * direct `workflow_call` chaining is permitted ONLY when the issue author is a verified
 * trusted org actor AND explicit HTTPS broker grant minting inputs are configured.
 */
export function evaluateIntakeDossierChain(
  input: IntakeDossierChainInput,
): IntakeDossierChainDecision {
  const commandLabel = String(input.dossierCommand ?? "").trim();
  const hasValidCommand = VALID_DOSSIER_COMMANDS.has(commandLabel);
  const brokerUrl = String(input.brokerUrl ?? "").trim();
  const brokerAudience = String(input.brokerAudience ?? "").trim();
  const brokerConfigured =
    HTTPS_BROKER_URL_RE.test(brokerUrl) &&
    BROKER_AUDIENCE_RE.test(brokerAudience);

  const actor = isTrustedOrgActor(input);
  if (!actor.trusted) {
    return Object.freeze({
      shouldChain: false,
      trustedAuthor: false,
      brokerConfigured,
      commandLabel: hasValidCommand ? commandLabel : "",
      recommendationOnly: hasValidCommand,
      reason: actor.reason,
    });
  }

  if (!hasValidCommand) {
    return Object.freeze({
      shouldChain: false,
      trustedAuthor: true,
      brokerConfigured,
      commandLabel: "",
      recommendationOnly: false,
      reason: "no-dossier-command",
    });
  }

  if (input.dossierEnabled === false) {
    return Object.freeze({
      shouldChain: false,
      trustedAuthor: true,
      brokerConfigured,
      commandLabel,
      recommendationOnly: true,
      reason: "dossier-stage-disabled",
    });
  }

  if (!brokerConfigured) {
    return Object.freeze({
      shouldChain: false,
      trustedAuthor: true,
      brokerConfigured: false,
      commandLabel,
      recommendationOnly: true,
      reason: "broker-not-configured",
    });
  }

  return Object.freeze({
    shouldChain: true,
    trustedAuthor: true,
    brokerConfigured: true,
    commandLabel,
    recommendationOnly: false,
    reason: "trusted-actor-with-broker",
  });
}

/**
 * Deterministically pre-classify unambiguous `Feature` issues before launching
 * an intake LLM leg. Features never auto-promote under Q2 policy, so explicit
 * Feature native types or labels escalate directly to `needs-human`.
 */
export function preclassifyIntakeIssue(
  input: IntakePreclassifyInput,
): IntakePreclassifyDecision {
  const labels = normalizeLabels(input.labels);
  const issueTypeName = String(input.issueTypeName ?? "")
    .trim()
    .toLowerCase();

  if (
    issueTypeName === "bug" ||
    issueTypeName === "task" ||
    labels.some((label) => NON_FEATURE_LABEL_SET.has(label))
  ) {
    return Object.freeze({
      matched: false,
      skipLlm: false,
      issueType: null,
      needsHuman: false,
      conwipEligible: false,
      reason: "requires-llm-triage",
      summary: "",
      escalationReason: "",
    });
  }

  const matchedFeatureLabel = labels.find((label) =>
    FEATURE_LABEL_SET.has(label),
  );
  const matchReason =
    issueTypeName === "feature"
      ? "native-issue-type-feature"
      : matchedFeatureLabel
        ? `deterministic-feature-label:${matchedFeatureLabel}`
        : "";

  if (matchReason === "") {
    return Object.freeze({
      matched: false,
      skipLlm: false,
      issueType: null,
      needsHuman: false,
      conwipEligible: false,
      reason: "requires-llm-triage",
      summary: "",
      escalationReason: "",
    });
  }

  return Object.freeze({
    matched: true,
    skipLlm: true,
    issueType: "Feature",
    needsHuman: true,
    conwipEligible: false,
    reason: matchReason,
    summary: `Deterministically classified as Feature (${matchReason}); escalated for human approval without launching an LLM leg.`,
    escalationReason:
      "Feature issues require human design approval before autonomous work (deterministic pre-classification).",
  });
}
