import {
  DEPENDABOT_USER_ID,
  DEPENDABOT_USER_LOGIN,
  normalizeBotBaseLogin,
  TRUSTED_AUTOMATION_BOT_BASE_LOGINS,
  TRUSTED_ORG_BOT_BASE_LOGINS,
  WEB_FLOW_USER_ID,
  WEB_FLOW_USER_LOGIN,
} from "#shared/code-hosting/github-bots.ts";

import type { ActorCommitProvenance, ActorTrustAssessment, ActorTrustInput } from "./types.ts";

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
  if (!input.authorIsBot || !/\[bot\]$/iu.test(normalizedLogin)) {
    return null;
  }
  const orgBotBases = new Set(
    [...DEFAULT_ORG_BOT_BASES, ...(input.knownOrgBotLogins ?? [])]
      .map((login) => normalizeBotBaseLogin(login))
      .filter(Boolean),
  );
  const baseLogin = normalizeBotBaseLogin(normalizedLogin);
  return baseLogin !== "" && orgBotBases.has(baseLogin) ? baseLogin : null;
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

function isTrustedCommitLogin(
  login: string,
  accountType: string | undefined,
  prAuthorLogin: string,
  trustedOwnerLogins: ReadonlySet<string>,
  orgBotBases: ReadonlySet<string>,
): boolean {
  if (login === "") return false;
  if (trustedOwnerLogins.has(login) || (prAuthorLogin !== "" && login === prAuthorLogin)) {
    return true;
  }
  if (!/\[bot\]$/iu.test(login)) return false;
  if (accountType !== undefined && accountType !== "" && accountType !== "Bot") return false;
  const base = normalizeBotBaseLogin(login);
  return base !== "" && orgBotBases.has(base);
}

function isTrustedCommitIdentity(params: {
  readonly id?: number | null | undefined;
  readonly login?: string | undefined;
  readonly accountType?: string | undefined;
  readonly allowWebFlow: boolean;
  readonly prAuthorId?: number | undefined;
  readonly prAuthorLogin: string;
  readonly trustedOwnerIds: ReadonlySet<number>;
  readonly trustedOwnerLogins: ReadonlySet<string>;
  readonly orgBotBases: ReadonlySet<string>;
}): boolean {
  const login = normalizeLogin(params.login);
  const isWebFlow =
    params.allowWebFlow && (params.id === WEB_FLOW_USER_ID || login === WEB_FLOW_USER_LOGIN);
  if (isWebFlow) return true;
  const trustedById =
    typeof params.id === "number" &&
    (params.trustedOwnerIds.has(params.id) || params.id === params.prAuthorId);
  if (trustedById) return true;
  return isTrustedCommitLogin(
    login,
    params.accountType,
    params.prAuthorLogin,
    params.trustedOwnerLogins,
    params.orgBotBases,
  );
}

function verifyCommitProvenance(
  input: ActorTrustInput,
  normalizedLogin: string,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  if (input.commitsTruncated) {
    return {
      ok: false,
      reason: "commit provenance list is truncated; cannot verify every head commit actor",
    };
  }
  if (input.commits === undefined) return { ok: true };
  if (input.commits.length === 0) {
    return { ok: false, reason: "commit provenance list is empty; cannot verify commit actors" };
  }
  const trustedOwnerIds = new Set(input.trustedOwnerIds ?? []);
  const trustedOwnerLogins = new Set(
    (input.trustedOwnerLogins ?? []).map((login) => normalizeLogin(login)).filter(Boolean),
  );
  const orgBotBases = new Set(
    [...DEFAULT_ORG_BOT_BASES, ...(input.knownOrgBotLogins ?? [])]
      .map((login) => normalizeBotBaseLogin(login))
      .filter(Boolean),
  );
  for (const commit of input.commits) {
    const failed = checkSingleCommitProvenance({
      commit,
      prAuthorId: input.authorId,
      prAuthorLogin: normalizedLogin,
      trustedOwnerIds,
      trustedOwnerLogins,
      orgBotBases,
    });
    if (failed !== null) return { ok: false, reason: failed };
  }
  return { ok: true };
}

function checkSingleCommitProvenance(params: {
  readonly commit: ActorCommitProvenance;
  readonly prAuthorId?: number | undefined;
  readonly prAuthorLogin: string;
  readonly trustedOwnerIds: ReadonlySet<number>;
  readonly trustedOwnerLogins: ReadonlySet<string>;
  readonly orgBotBases: ReadonlySet<string>;
}): string | null {
  if (!params.commit.verified) {
    return "commit provenance check failed: unsigned or unverified commit on PR branch";
  }
  const authorOk = isTrustedCommitIdentity({
    id: params.commit.authorId,
    login: params.commit.authorLogin,
    accountType: params.commit.authorType,
    allowWebFlow: false,
    prAuthorId: params.prAuthorId,
    prAuthorLogin: params.prAuthorLogin,
    trustedOwnerIds: params.trustedOwnerIds,
    trustedOwnerLogins: params.trustedOwnerLogins,
    orgBotBases: params.orgBotBases,
  });
  if (!authorOk) {
    return `commit provenance check failed: untrusted commit author (${params.commit.authorLogin || String(params.commit.authorId ?? "unknown")})`;
  }
  const committerOk = isTrustedCommitIdentity({
    id: params.commit.committerId,
    login: params.commit.committerLogin,
    accountType: params.commit.committerType,
    allowWebFlow: true,
    prAuthorId: params.prAuthorId,
    prAuthorLogin: params.prAuthorLogin,
    trustedOwnerIds: params.trustedOwnerIds,
    trustedOwnerLogins: params.trustedOwnerLogins,
    orgBotBases: params.orgBotBases,
  });
  if (!committerOk) {
    return `commit provenance check failed: untrusted committer (${params.commit.committerLogin || String(params.commit.committerId ?? "unknown")})`;
  }
  return null;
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
    const provenance = verifyCommitProvenance(input, normalizedLogin);
    if (!provenance.ok) {
      return Object.freeze({
        level: "untrusted-external",
        normalizedLogin,
        reason: provenance.reason,
      });
    }
    return Object.freeze({
      level: "org-automation-bot",
      normalizedLogin,
      reason: `verified org automation bot (${orgBot}) on same-repository branch`,
    });
  }

  if (isVerifiedTrustedOwner(input, normalizedLogin)) {
    const provenance = verifyCommitProvenance(input, normalizedLogin);
    if (!provenance.ok) {
      return Object.freeze({
        level: "untrusted-external",
        normalizedLogin,
        reason: provenance.reason,
      });
    }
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
