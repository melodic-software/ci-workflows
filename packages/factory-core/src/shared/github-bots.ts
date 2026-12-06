/**
 * Canonical GitHub account IDs and logins for trusted platform bots.
 * Single source of truth across `factory-core`, `run-factory-core`, and workflows.
 * 100% pure TypeScript — zero Node builtins, zero slice imports.
 */

export interface GitHubBotAccount {
  readonly id: number;
  readonly login: string;
}

export const GITHUB_BOT_ACCOUNTS = Object.freeze({
  DEPENDABOT: Object.freeze({
    id: 49699333,
    login: "dependabot[bot]",
  }) satisfies GitHubBotAccount,
  WEB_FLOW: Object.freeze({
    id: 19864447,
    login: "web-flow",
  }) satisfies GitHubBotAccount,
  CODEX_CONNECTOR: Object.freeze({
    id: 199175422,
    login: "chatgpt-codex-connector[bot]",
  }) satisfies GitHubBotAccount,
});

export const DEPENDABOT_USER_ID: number = GITHUB_BOT_ACCOUNTS.DEPENDABOT.id;
export const DEPENDABOT_USER_LOGIN: string =
  GITHUB_BOT_ACCOUNTS.DEPENDABOT.login;
export const WEB_FLOW_USER_ID: number = GITHUB_BOT_ACCOUNTS.WEB_FLOW.id;
export const WEB_FLOW_USER_LOGIN: string = GITHUB_BOT_ACCOUNTS.WEB_FLOW.login;
export const CODEX_BOT_USER_ID: number = GITHUB_BOT_ACCOUNTS.CODEX_CONNECTOR.id;
export const CODEX_BOT_USER_LOGIN: string =
  GITHUB_BOT_ACCOUNTS.CODEX_CONNECTOR.login;
