import {
  BOT_ACTORS,
  CODEX_BOT_USER_ID,
  CODEX_BOT_USER_LOGIN,
  DEPENDABOT_USER_ID,
  DEPENDABOT_USER_LOGIN,
  GITHUB_BOT_ACCOUNTS,
  WEB_FLOW_USER_ID,
  WEB_FLOW_USER_LOGIN,
} from "#shared/kernel/index.ts";

export {
  BOT_ACTORS,
  CODEX_BOT_USER_ID,
  CODEX_BOT_USER_LOGIN,
  DEPENDABOT_USER_ID,
  DEPENDABOT_USER_LOGIN,
  GITHUB_BOT_ACCOUNTS,
  WEB_FLOW_USER_ID,
  WEB_FLOW_USER_LOGIN,
};

export interface ActorIdentityHint {
  readonly login?: string;
  readonly id?: number | string;
}

function matchesActor(
  actor: ActorIdentityHint,
  expectedLogin: string,
  expectedId: number | string,
): boolean {
  if (actor.id !== undefined && String(actor.id) === String(expectedId)) {
    return true;
  }
  return actor.login?.trim().toLowerCase() === expectedLogin.toLowerCase();
}

/** Identify whether an actor corresponds to the Codex review bot account. */
export function isCodexBotActor(actor: ActorIdentityHint): boolean {
  return matchesActor(actor, CODEX_BOT_USER_LOGIN, CODEX_BOT_USER_ID);
}

/** Identify whether an actor corresponds to the Dependabot account. */
export function isDependabotActor(actor: ActorIdentityHint): boolean {
  return matchesActor(actor, DEPENDABOT_USER_LOGIN, DEPENDABOT_USER_ID);
}

/** Identify whether an actor corresponds to GitHub's web-flow commit signing bot. */
export function isWebFlowBotActor(actor: ActorIdentityHint): boolean {
  return matchesActor(actor, WEB_FLOW_USER_LOGIN, WEB_FLOW_USER_ID);
}

export const TRUSTED_AUTOMATION_BOT_LOGINS: readonly string[] = Object.freeze([
  "github-actions[bot]",
  "melodic-automation-lanes[bot]",
]);

const KNOWN_AUTOMATION_BOT_LOGINS = new Set<string>(
  TRUSTED_AUTOMATION_BOT_LOGINS,
);

/** Check whether a login belongs to any known GitHub automation bot account. */
export function isKnownBotAccount(login: string): boolean {
  const normalized = login.trim().toLowerCase();
  if (normalized.length === 0) {
    return false;
  }
  if (KNOWN_AUTOMATION_BOT_LOGINS.has(normalized)) {
    return true;
  }
  if (
    Object.values(BOT_ACTORS).some(
      (actor) => actor.login.toLowerCase() === normalized,
    )
  ) {
    return true;
  }
  return Object.values(GITHUB_BOT_ACCOUNTS).some(
    (entry) =>
      typeof entry === "object" &&
      entry !== null &&
      "login" in entry &&
      typeof entry.login === "string" &&
      entry.login.toLowerCase() === normalized,
  );
}
