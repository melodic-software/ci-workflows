/**
 * Pure org-actor trust verification policy (zero Node builtins, zero I/O).
 * Authorizes org owners/members (`OWNER`/`MEMBER`) and verified org bots while
 * failing closed on external associations, unverified bots, missing fields,
 * and `provenance: untrusted`.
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

const TRUSTED_ASSOC_SET = new Set<string>(DEFAULT_TRUSTED_ORG_ASSOCIATIONS);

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

/** Normalize a GitHub account or app login for bot allowlist comparisons. */
export function normalizeBotBaseLogin(login: unknown): string {
  return String(login ?? "")
    .replace(/\[bot\]$/iu, "")
    .trim()
    .toLowerCase();
}

/** Normalize markdown/label arrays to trimmed lowercase non-empty tokens. */
export function normalizeLabels(
  labels: readonly string[] | undefined,
): string[] {
  return (labels ?? [])
    .map((label) =>
      String(label ?? "")
        .trim()
        .toLowerCase(),
    )
    .filter(Boolean);
}

/**
 * Verify whether an actor is a trusted org owner/member or trusted org bot.
 * Fails closed on external associations, unverified bots, missing fields, or
 * `provenance: untrusted`.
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
