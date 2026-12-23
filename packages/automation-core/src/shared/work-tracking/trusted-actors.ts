import {
  CODEX_BOT_USER_LOGIN,
  DEPENDABOT_USER_LOGIN,
  MERGE_HOLD_LABELS,
} from "#shared/kernel/index.ts";

export const DEFAULT_TRUSTED_BOT_LOGINS: readonly string[] = [
  "github-actions[bot]",
  DEPENDABOT_USER_LOGIN,
  CODEX_BOT_USER_LOGIN,
];

export const TRUSTED_AUTOMATION_ACTORS: readonly string[] = [
  ...DEFAULT_TRUSTED_BOT_LOGINS,
  "renovate[bot]",
];

const TRUSTED_AUTHOR_ASSOCIATIONS = new Set([
  "OWNER",
  "MEMBER",
  "COLLABORATOR",
]);

export type ActorTrustClassification =
  "owner" | "collaborator" | "trusted-bot" | "allowlisted-user" | "untrusted";

export interface ActorIdentity {
  readonly login: string;
  readonly authorAssociation?: string;
}

export interface ActorTrustOptions {
  readonly trustedBots?: readonly string[];
  readonly trustedUsers?: readonly string[];
  readonly holdLabels?: readonly string[];
}

/** Check whether a GitHub author_association represents maintainer/collaborator trust. */
export function isTrustedAuthorAssociation(
  authorAssociation: string | undefined,
): boolean {
  if (authorAssociation === undefined) {
    return false;
  }
  return TRUSTED_AUTHOR_ASSOCIATIONS.has(
    authorAssociation.trim().toUpperCase(),
  );
}

/** Check whether a login is in the configured trusted automation bot list. */
export function isTrustedBotLogin(
  login: string,
  trustedBots: readonly string[] = DEFAULT_TRUSTED_BOT_LOGINS,
): boolean {
  const normalized = login.trim().toLowerCase();
  if (normalized.length === 0) {
    return false;
  }
  return trustedBots.some((bot) => bot.trim().toLowerCase() === normalized);
}

/** Classify actor trust level deterministically for fail-closed prompt safety. */
export function classifyActorTrust(
  actor: ActorIdentity,
  options: ActorTrustOptions = {},
): ActorTrustClassification {
  const association = actor.authorAssociation?.trim().toUpperCase();
  if (association === "OWNER") {
    return "owner";
  }
  if (association === "MEMBER" || association === "COLLABORATOR") {
    return "collaborator";
  }
  if (isTrustedBotLogin(actor.login, options.trustedBots)) {
    return "trusted-bot";
  }
  const normalizedLogin = actor.login.trim().toLowerCase();
  if (
    normalizedLogin !== "" &&
    options.trustedUsers?.some(
      (user) => user.trim().toLowerCase() === normalizedLogin,
    )
  ) {
    return "allowlisted-user";
  }
  return "untrusted";
}

/** Determine whether an actor is trusted to drive automation triage or comments. */
export function isTrustedActor(
  actor: ActorIdentity,
  options: ActorTrustOptions = {},
): boolean {
  return classifyActorTrust(actor, options) !== "untrusted";
}

/** Check whether an issue/PR carries a label that places automation on human hold. */
export function hasHumanHoldLabel(
  labels: readonly string[],
  extraHoldLabels: readonly string[] = [],
): boolean {
  const holdSet = new Set(
    [...MERGE_HOLD_LABELS, ...extraHoldLabels].map((label) =>
      label.trim().toLowerCase(),
    ),
  );
  return labels.some((label) => holdSet.has(label.trim().toLowerCase()));
}
