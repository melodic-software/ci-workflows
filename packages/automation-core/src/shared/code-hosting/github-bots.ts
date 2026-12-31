export const DEPENDABOT_USER_ID: number = 49699333;
export const DEPENDABOT_USER_LOGIN: string = "dependabot[bot]";
export const WEB_FLOW_USER_ID: number = 19864447;
export const WEB_FLOW_USER_LOGIN: string = "web-flow";
export const CODEX_BOT_USER_ID: number = 199175422;
export const CODEX_BOT_USER_LOGIN: string = "chatgpt-codex-connector[bot]";

interface BotActorAccount {
  readonly id: number;
  readonly login: string;
}

export const BOT_ACTORS = Object.freeze({
  DEPENDABOT: Object.freeze({
    id: DEPENDABOT_USER_ID,
    login: DEPENDABOT_USER_LOGIN,
  }) satisfies BotActorAccount,
  WEB_FLOW: Object.freeze({
    id: WEB_FLOW_USER_ID,
    login: WEB_FLOW_USER_LOGIN,
  }) satisfies BotActorAccount,
  CODEX_CONNECTOR: Object.freeze({
    id: CODEX_BOT_USER_ID,
    login: CODEX_BOT_USER_LOGIN,
  }) satisfies BotActorAccount,
});

export interface ActorIdentityHint {
  readonly login?: string;
  readonly id?: number | string;
}

export interface PullRequestOrigin {
  readonly headRefName: string;
  readonly authorLogin?: string | undefined;
}

const DEPENDENCY_BOT_LOGINS: ReadonlySet<string> = new Set([
  DEPENDABOT_USER_LOGIN,
  "renovate[bot]",
]);
const DEPENDENCY_BOT_BRANCH_PREFIXES = ["dependabot/", "renovate/"];

export function isPullRequestFromBot(
  pr: PullRequestOrigin,
  logins: ReadonlySet<string>,
  branchPrefixes: readonly string[],
): boolean {
  const branch = pr.headRefName.trim().toLowerCase();
  return (
    logins.has((pr.authorLogin ?? "").trim().toLowerCase()) ||
    branchPrefixes.some((prefix) => branch.startsWith(prefix))
  );
}

export function isDependencyBotPullRequest(pr: PullRequestOrigin): boolean {
  return isPullRequestFromBot(pr, DEPENDENCY_BOT_LOGINS, DEPENDENCY_BOT_BRANCH_PREFIXES);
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

export function isCodexBotActor(actor: ActorIdentityHint): boolean {
  return matchesActor(actor, CODEX_BOT_USER_LOGIN, CODEX_BOT_USER_ID);
}

export function isDependabotActor(actor: ActorIdentityHint): boolean {
  return matchesActor(actor, DEPENDABOT_USER_LOGIN, DEPENDABOT_USER_ID);
}

export function isWebFlowBotActor(actor: ActorIdentityHint): boolean {
  return matchesActor(actor, WEB_FLOW_USER_LOGIN, WEB_FLOW_USER_ID);
}

export const TRUSTED_AUTOMATION_BOT_BASE_LOGINS: readonly string[] = Object.freeze([
  "github-actions",
  "melodic-automation-lanes",
]);

export const TRUSTED_ORG_BOT_BASE_LOGINS: readonly string[] = Object.freeze([
  ...TRUSTED_AUTOMATION_BOT_BASE_LOGINS,
  "melodic-release",
]);

export const TRUSTED_AUTOMATION_BOT_LOGINS: readonly string[] = Object.freeze(
  TRUSTED_AUTOMATION_BOT_BASE_LOGINS.map((login) => `${login}[bot]`),
);

const KNOWN_AUTOMATION_BOT_LOGINS = new Set<string>(TRUSTED_AUTOMATION_BOT_LOGINS);

const TRUSTED_AUTOMATION_BOT_BASE_SET = new Set<string>(TRUSTED_AUTOMATION_BOT_BASE_LOGINS);

export function normalizeBotBaseLogin(login: string | undefined): string {
  return String(login ?? "")
    .trim()
    .replace(/\[bot\]$/iu, "")
    .toLowerCase();
}

const STANDARDS_SYNC_BOT_BASE_LOGIN = "melodic-standards-sync";
const STANDARDS_SYNC_HEAD_REF = "chore/standards-sync";

export function isStandardsSyncPullRequest(pullRequest: {
  readonly authorLogin: string;
  readonly headRef?: string | undefined;
}): boolean {
  return (
    normalizeBotBaseLogin(pullRequest.authorLogin) === STANDARDS_SYNC_BOT_BASE_LOGIN &&
    pullRequest.headRef === STANDARDS_SYNC_HEAD_REF
  );
}

export function isTrustedAutomationBotLogin(
  login: string | undefined,
  extraBaseLogins: readonly string[] = [],
): boolean {
  const base = normalizeBotBaseLogin(login);
  if (base.length === 0) return false;
  if (TRUSTED_AUTOMATION_BOT_BASE_SET.has(base)) return true;
  return extraBaseLogins.some((entry) => normalizeBotBaseLogin(entry) === base);
}

export interface TrustedBotCommentOptions {
  readonly requireBotType?: boolean;
  readonly extraBaseLogins?: readonly string[];
}

export function isTrustedAutomationBotComment(
  comment: unknown,
  options: TrustedBotCommentOptions = {},
): boolean {
  if (!comment || typeof comment !== "object") return false;
  const record = comment as {
    readonly author?: { readonly login?: string; readonly __typename?: string };
    readonly user?: { readonly login?: string; readonly type?: string };
  };
  const actor =
    record.author && typeof record.author === "object"
      ? { login: record.author.login, type: record.author.__typename }
      : record.user && typeof record.user === "object"
        ? { login: record.user.login, type: record.user.type }
        : null;
  if (!actor) return false;
  const requireBotType = options.requireBotType ?? true;
  if (requireBotType && actor.type !== "Bot") return false;
  return isTrustedAutomationBotLogin(actor.login, options.extraBaseLogins);
}

export function isKnownBotAccount(login: string, type?: string): boolean {
  const base = normalizeBotBaseLogin(login);
  if (base.length === 0) {
    return false;
  }
  const normalized = type === "Bot" ? `${base}[bot]` : login.trim().toLowerCase();
  if (KNOWN_AUTOMATION_BOT_LOGINS.has(normalized)) {
    return true;
  }
  return Object.values(BOT_ACTORS).some((actor) => actor.login.toLowerCase() === normalized);
}
