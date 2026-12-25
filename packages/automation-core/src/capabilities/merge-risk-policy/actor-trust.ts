import {
  DEPENDABOT_USER_ID,
  DEPENDABOT_USER_LOGIN,
  normalizeBotBaseLogin,
  TRUSTED_AUTOMATION_BOT_BASE_LOGINS,
  TRUSTED_ORG_BOT_BASE_LOGINS,
} from "#shared/code-hosting/github-bots.ts";

import type { ActorTrustAssessment, ActorTrustInput } from "./types.ts";

const DEFAULT_ORG_BOT_BASES: readonly string[] = Object.freeze([
  ...new Set([
    ...TRUSTED_ORG_BOT_BASE_LOGINS,
    ...TRUSTED_AUTOMATION_BOT_BASE_LOGINS,
    "melodic-standards-sync",
    "melodic-ai",
  ]),
]);

function normalizeLogin(raw: string | undefined): string {
  return (raw ?? "").trim().toLowerCase();
}

function isDependabot(input: ActorTrustInput, normalizedLogin: string): boolean {
  if (typeof input.authorId === "number" && input.authorId === DEPENDABOT_USER_ID) {
    return true;
  }
  return (
    normalizedLogin === DEPENDABOT_USER_LOGIN ||
    (Boolean(input.authorIsBot) && normalizedLogin === "dependabot")
  );
}

function matchVerifiedOrgBot(input: ActorTrustInput, normalizedLogin: string): string | null {
  const orgBotBases = new Set(
    [...DEFAULT_ORG_BOT_BASES, ...(input.knownOrgBotLogins ?? [])]
      .map((login) => normalizeBotBaseLogin(login))
      .filter(Boolean),
  );
  const baseLogin = normalizeBotBaseLogin(normalizedLogin);
  const looksLikeBot = Boolean(input.authorIsBot) || /\[bot\]$/iu.test(normalizedLogin);
  const matched =
    baseLogin !== "" &&
    orgBotBases.has(baseLogin) &&
    (looksLikeBot || orgBotBases.has(normalizedLogin));
  return matched ? baseLogin : null;
}

function isVerifiedTrustedOwner(input: ActorTrustInput, normalizedLogin: string): boolean {
  const trustedOwnerIds = new Set(input.trustedOwnerIds ?? []);
  if (typeof input.authorId === "number" && trustedOwnerIds.has(input.authorId)) {
    return true;
  }
  const trustedOwnerLogins = new Set(
    (input.trustedOwnerLogins ?? []).map((login) => normalizeLogin(login)).filter(Boolean),
  );
  if (normalizedLogin !== "" && trustedOwnerLogins.has(normalizedLogin)) {
    return true;
  }
  return (
    String(input.authorAssociation ?? "")
      .trim()
      .toUpperCase() === "OWNER"
  );
}

export function evaluateActorTrust(input: ActorTrustInput): ActorTrustAssessment {
  const normalizedLogin = normalizeLogin(input.authorLogin);

  if (!input.isSameRepo) {
    return Object.freeze({
      level: "untrusted-external",
      normalizedLogin,
      reason: "cross-repository fork pull request is untrusted-external",
    });
  }

  if (isDependabot(input, normalizedLogin)) {
    return Object.freeze({
      level: input.dependabotCommitsVerified ? "verified-dependabot" : "untrusted-external",
      normalizedLogin: DEPENDABOT_USER_LOGIN,
      reason: input.dependabotCommitsVerified
        ? "Dependabot pull request with GitHub-verified commits"
        : "Dependabot pull request lacks verified commit provenance",
    });
  }

  const orgBot = matchVerifiedOrgBot(input, normalizedLogin);
  if (orgBot !== null) {
    return Object.freeze({
      level: "org-automation-bot",
      normalizedLogin,
      reason: `verified org automation bot (${orgBot}) on same-repository branch`,
    });
  }

  if (isVerifiedTrustedOwner(input, normalizedLogin)) {
    return Object.freeze({
      level: "trusted-owner",
      normalizedLogin,
      reason: `verified trusted owner (${normalizedLogin || String(input.authorId ?? "owner")}) on same-repository branch`,
    });
  }

  return Object.freeze({
    level: "untrusted-external",
    normalizedLogin,
    reason: "author is not verified as trusted owner, org automation bot, or verified Dependabot",
  });
}
