// @ts-check
import {
  createGitHubClientFactory,
  graphQLReader,
  nextLink,
} from "../../scripts/github-api-client/github-client-core.mjs";
import { GitHubError, isFault } from "../../scripts/github-api-client/github-request-core.mjs";
import * as rateGuard from "../setup-api-budget/rate-guard.mjs";
import { printLine } from "./print-line.mjs";

/** @import { GitHub, TriggerPull } from "./types.ts" */
/** @typedef {{ token: string | undefined, apiUrl?: string | undefined }} Connection */
/** @typedef {{ commitPulls: (options: object) => Promise<TriggerPull[]>, createGitHub: (options: Connection) => GitHub }} Clients */
const createClients = /** @type {(options: object) => Clients} */ (
  /** @type {unknown} */ (createGitHubClientFactory)
);

const { commitPulls, createGitHub } = createClients({
  rateGuard,
  defaultLatch: () => rateGuard.createRateLimitLatch({ hold: true }),
  defaultLog: printLine,
});

export { commitPulls, createGitHub, GitHubError, graphQLReader, isFault, nextLink };
